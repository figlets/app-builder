#!/usr/bin/env node
// App Builder bridge: an MCP server (stdio, started by Claude Code) that relays
// tool calls to an App Builder tab in the user's browser over a WebSocket.
//
//   Claude Code ──stdio/MCP──▶ this process ◀──ws://127.0.0.1:<port>── App Builder tab
//
// The tab connects out to us after the user pastes a pairing code into
// Settings → Claude Code. Commands only flow from Claude Code to the tab; the
// WebSocket side can only answer requests. We listen on 127.0.0.1 only, accept
// only allowed browser Origins, and require the pairing code.
//
// Options (flags or environment variables):
//   --port <n>            APP_BUILDER_BRIDGE_PORT    first port to try (default 51735; tries the next 9 too)
//   --allow-origin <url>  APP_BUILDER_ORIGINS        extra allowed page origins (comma-separated in the env var)
//   --token <secret>      APP_BUILDER_BRIDGE_TOKEN   fixed pairing secret, so the code survives restarts
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer } from "ws";
import { z } from "zod";

// The bundled copy in plugin/ gets the version baked in (build-plugin.mjs); run from source, read package.json.
const VERSION =
  typeof __BRIDGE_VERSION__ === "string"
    ? __BRIDGE_VERSION__
    : JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
// Bump when the messages between the bridge and the tab change incompatibly (src/lib/bridge.ts checks it).
const PROTOCOL = 1;
const DEFAULT_ORIGINS = [
  "https://figlets.github.io", // GitHub Pages deployment
  "http://localhost:5317", // npm run dev
  "http://127.0.0.1:5317",
  "http://localhost:5318", // npm run preview
  "http://127.0.0.1:5318",
];
const APP_URLS = "https://figlets.github.io/app-builder/ (or http://localhost:5317 when running it locally)";

// ---- options ----

function parseArgs(argv) {
  const opts = { port: undefined, origins: [], token: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--port") opts.port = Number(next());
    else if (a === "--allow-origin") opts.origins.push(next());
    else if (a === "--token") opts.token = next();
    else if (a === "--help" || a === "-h") {
      process.stderr.write(
        "Usage: app-builder-bridge [--port N] [--allow-origin URL]... [--token SECRET]\n" +
          "Started by Claude Code as an MCP server, normally from the app-builder plugin:\n" +
          "  claude plugin marketplace add figlets/app-builder && claude plugin install app-builder@figlets\n",
      );
      process.exit(0);
    } else fail(`Unknown option: ${a}`);
  }
  return opts;
}

function fail(msg) {
  process.stderr.write(`app-builder-bridge: ${msg}\n`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const firstPort = args.port ?? Number(process.env.APP_BUILDER_BRIDGE_PORT || 51735);
if (!Number.isInteger(firstPort) || firstPort < 1024 || firstPort > 65525) fail(`Invalid port: ${firstPort}`);

const allowedOrigins = new Set(
  [...DEFAULT_ORIGINS, ...args.origins, ...(process.env.APP_BUILDER_ORIGINS ?? "").split(",")]
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean),
);

const secret = (args.token ?? process.env.APP_BUILDER_BRIDGE_TOKEN ?? "").trim() || randomSecret();
if (!/^[a-z0-9]{6,64}$/i.test(secret)) fail("The token must be 6-64 letters or digits");

function randomSecret() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"; // no look-alikes
  return Array.from(randomBytes(10), (b) => alphabet[b % alphabet.length]).join("");
}

const log = (msg) => process.stderr.write(`[app-builder-bridge] ${msg}\n`);

// ---- WebSocket side ----

let port = 0; // set once listening
let page = null; // { ws, info } for the paired tab
let nextId = 1;
const pending = new Map(); // id -> { resolve, reject, timer }

const pairingCode = () => `${port}-${secret}`;

function sameSecret(given) {
  const a = Buffer.from(String(given ?? ""));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function listen(p) {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({
      host: "127.0.0.1",
      port: p,
      maxPayload: 64 * 1024 * 1024,
      // Browsers always send Origin; refusing unknown ones keeps other websites out.
      verifyClient: ({ origin }, cb) => {
        const ok = allowedOrigins.has(String(origin ?? "").replace(/\/+$/, ""));
        if (!ok) log(`refused a connection from origin ${origin ?? "(none)"}`);
        cb(ok, 403, "Origin not allowed");
      },
    });
    wss.once("listening", () => resolve(wss));
    wss.once("error", reject);
  });
}

async function startWebSocket() {
  // Every Claude Code session with the plugin runs its own bridge, so the preferred range can fill up.
  // The port is part of the pairing code, so after the range any free port (chosen by the OS) works too.
  for (let p = firstPort; p <= firstPort + 10; p++) {
    const tryPort = p < firstPort + 10 ? p : 0;
    try {
      const wss = await listen(tryPort);
      port = wss.address().port;
      wss.on("connection", onConnection);
      return;
    } catch (err) {
      if (err?.code !== "EADDRINUSE") throw err;
    }
  }
  fail("Couldn't find a free port");
}

function onConnection(ws, req) {
  const origin = req.headers.origin;
  let paired = false;
  const helloTimer = setTimeout(() => ws.close(4000, "No hello"), 10_000);

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!paired) {
      if (msg?.type !== "hello") return;
      clearTimeout(helloTimer);
      if (!sameSecret(msg.secret)) {
        ws.send(JSON.stringify({ type: "rejected", reason: "Wrong pairing code. Ask Claude Code for the current one." }));
        ws.close(4001, "Wrong pairing code");
        log(`rejected a tab from ${origin}: wrong pairing code`);
        return;
      }
      paired = true;
      if (page) {
        page.ws.close(4002, "Replaced by another App Builder tab");
        dropPage(page.ws, "replaced by another tab");
      }
      page = { ws, info: { origin, href: String(msg.href ?? ""), version: String(msg.version ?? "") } };
      ws.send(JSON.stringify({ type: "welcome", protocol: PROTOCOL, version: VERSION }));
      log(`App Builder tab connected from ${origin}`);
      return;
    }
    if (msg?.type === "response" && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(String(msg.error)));
      else p.resolve(msg.result ?? {});
    }
  });

  // Detect tabs that vanish without a close frame (sleep, crash).
  let alive = true;
  ws.on("pong", () => (alive = true));
  const heartbeat = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 20_000);

  ws.on("close", () => {
    clearTimeout(helloTimer);
    clearInterval(heartbeat);
    if (page?.ws === ws) {
      dropPage(ws, "disconnected");
      log("App Builder tab disconnected");
    }
  });
  ws.on("error", () => {});
}

function dropPage(ws, why) {
  if (page?.ws === ws) page = null;
  for (const [id, p] of pending) {
    if (p.ws !== ws) continue;
    pending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error(`The App Builder tab ${why} before answering.`));
  }
}

/** Send a request to the tab and wait for its answer: { text, isError? }. */
function callPage(method, params = {}, timeoutMs = 120_000) {
  if (!page) return Promise.reject(new NotConnected());
  const { ws } = page;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`App Builder did not answer "${method}" within ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, ws });
    ws.send(JSON.stringify({ type: "request", id, method, params }));
  });
}

class NotConnected extends Error {}

function notConnectedText() {
  return (
    "No App Builder tab is connected to this Claude Code session.\n" +
    `Ask the user to open App Builder at ${APP_URLS}, click Settings → Claude Code, ` +
    `and paste this pairing code:\n\n    ${pairingCode()}\n\n` +
    "Then try again. (Chrome and Firefox may ask once to allow the site to reach this device; the user should allow it. " +
    "Safari blocks this from the https site, so Safari users need the local copy at http://localhost:5317.)"
  );
}

// ---- MCP side ----

const server = new McpServer(
  { name: "app-builder", version: VERSION },
  {
    instructions:
      "These tools act on the project open in the user's App Builder browser tab: a React + Vite + TypeScript app " +
      "running in a WebContainer (Node.js in the browser). A Vite dev server is already running there with hot " +
      "reload, so never start one yourself. Changes you make show up live in the tab and are saved with the project. " +
      "run_command runs in a limited shell (jsh: npm, npx, node, ls, cat, mkdir, rm); commands must terminate. " +
      "Paths are relative to the project root. After changes, run `npm run build` and check get_dev_server_logs. " +
      "Apps are published as static files under an arbitrary sub-path, so use relative URLs and hash routing. " +
      "You can see and use the running app: view_preview (outline + screenshot) and interact_preview (click, type, " +
      "by ref from the latest outline). Use them after meaningful UI changes, not after every edit. " +
      "The user may be watching the tab: use post_message for brief progress updates at meaningful steps " +
      "(what you are about to do, a milestone, a question or blocker, a summary when done). Your file changes and " +
      "commands already appear in the tab's chat automatically, so don't narrate each one. " +
      "If a tool says no tab is connected, show the user the pairing code it gives.",
  },
);

/** Register a tool that forwards to the tab. */
function tool(name, description, inputSchema, { method, timeoutMs, annotations } = {}) {
  server.registerTool(name, { description, inputSchema, annotations }, async (input) => {
    try {
      const params = method ? input : { name, args: input };
      const res = await callPage(method ?? "tool", params, timeoutMs);
      let text = String(res.text ?? "");
      if (res.isError && /unknown (tool|request)/i.test(text))
        text += "\nThe App Builder page is probably older than this bridge. Ask the user to reload the page.";
      const images = (Array.isArray(res.images) ? res.images : [])
        .filter((im) => typeof im?.data === "string" && /^image\/[\w.+-]+$/.test(String(im?.mimeType)))
        .map((im) => ({ type: "image", data: im.data, mimeType: im.mimeType }));
      return { content: [{ type: "text", text }, ...images], isError: !!res.isError };
    } catch (err) {
      const text = err instanceof NotConnected ? notConnectedText() : `Error: ${err?.message ?? err}`;
      return { content: [{ type: "text", text }], isError: true };
    }
  });
}

const readOnly = { readOnlyHint: true };

server.registerTool(
  "status",
  {
    description:
      "Whether an App Builder tab is connected, and if so which project is open and the state of its sandbox and dev server. " +
      "When no tab is connected, returns the pairing code to give the user.",
    inputSchema: {},
    annotations: readOnly,
  },
  async () => {
    if (!page) return { content: [{ type: "text", text: notConnectedText() }] };
    try {
      const res = await callPage("status", {}, 15_000);
      const tabProtocol = Number(page.info.version);
      const mismatch =
        tabProtocol === PROTOCOL
          ? ""
          : tabProtocol > PROTOCOL
            ? "\nThis bridge is older than the App Builder page. Ask the user to run " +
              "`claude plugin update app-builder@figlets` and restart Claude Code."
            : "\nThe App Builder page is older than this bridge. Ask the user to reload the page.";
      const text = `Connected to ${page.info.href || page.info.origin} (bridge ${VERSION})\n${res.text}${mismatch}`;
      return { content: [{ type: "text", text }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err?.message ?? err}` }], isError: true };
    }
  },
);

tool("list_projects", "List the projects saved in this App Builder tab's browser, newest first. The open one is marked.", {}, {
  method: "list_projects",
  annotations: readOnly,
});

tool(
  "open_project",
  "Switch the tab to another project (by id from list_projects). Boots a fresh sandbox, installs dependencies and starts the dev server; waits until it is ready.",
  { id: z.string().describe("Project id from list_projects") },
  { method: "open_project", timeoutMs: 300_000 },
);

tool(
  "create_project",
  "Create a new project from the starter template (Vite + React + TypeScript) and open it in the tab. Waits until its dev server is ready.",
  { name: z.string().optional().describe("Project name shown in the sidebar") },
  { method: "create_project", timeoutMs: 300_000 },
);

tool("list_files", "List all files in the open project (excluding node_modules and dist).", {}, { annotations: readOnly });

tool(
  "read_file",
  "Read a text file from the open project.",
  { path: z.string().describe("Path relative to the project root, e.g. src/App.tsx") },
  { annotations: readOnly },
);

tool(
  "write_file",
  "Create or overwrite a file with the complete given content. Parent folders are created automatically.",
  { path: z.string().describe("Path relative to the project root"), content: z.string().describe("Full file content") },
);

tool(
  "edit_file",
  "Replace one exact occurrence of old_string with new_string in a file. old_string must match exactly (including whitespace) and be unique in the file.",
  { path: z.string(), old_string: z.string(), new_string: z.string() },
);

tool("delete_file", "Delete a file or folder from the open project.", { path: z.string() });

tool(
  "run_command",
  'Run a shell command in the project root inside the browser sandbox and return its output, e.g. "npm install zustand" or "npm run build". Must terminate within 2 minutes; never start servers.',
  { command: z.string() },
  { timeoutMs: 150_000 },
);

tool(
  "get_dev_server_logs",
  "Recent output of the running Vite dev server, plus uncaught errors and console errors forwarded from the preview.",
  {},
  { annotations: readOnly },
);

tool(
  "view_preview",
  "Look at the running app in the tab's preview: a text outline (visible text, interactive elements with refs like " +
    "[e12], canvases, recent console messages) plus a screenshot of the visible viewport. Use it after meaningful UI " +
    "changes to check the layout and that data actually loaded. Screenshots cost tokens: don't take one after every " +
    "small edit, and pass screenshot: false for a cheap text-only look. After edits, hot reload may need a moment.",
  { screenshot: z.boolean().optional().describe("Include a screenshot (default true)") },
  { annotations: readOnly, timeoutMs: 60_000 },
);

tool(
  "interact_preview",
  "Interact with the running app in the tab's preview (click, type, select, press a key, scroll, hover), then return " +
    "the updated text outline. Target an element by ref from the latest outline (view_preview or a previous " +
    "interact_preview), a CSS selector, or viewport x/y. With a ref, x/y are offsets inside that element (e.g. a point " +
    "on a canvas). Refs change when the page re-renders, so use the newest outline.",
  {
    action: z.enum(["click", "type", "select", "press", "scroll", "hover"]),
    ref: z.string().optional().describe("Element ref such as e12"),
    selector: z.string().optional().describe("CSS selector (alternative to ref)"),
    x: z.number().optional(),
    y: z.number().optional(),
    text: z.string().optional().describe("Text to type, or the option to select (value or label)"),
    submit: z.boolean().optional().describe("With type: press Enter / submit the form afterwards"),
    key: z.string().optional().describe('With press: the key, e.g. Enter, Escape, ArrowRight, " " (space)'),
    deltaX: z.number().optional().describe("With scroll: pixels to scroll right"),
    deltaY: z.number().optional().describe("With scroll: pixels to scroll down (negative = up)"),
    waitMs: z.number().optional().describe("How long to wait before reading the page again (default 500)"),
  },
  { timeoutMs: 60_000 },
);

tool(
  "get_chat",
  "Read the chat between the user and App Builder's built-in agent for the open project (useful for context on what was built and why).",
  { limit: z.number().int().positive().optional().describe("Only the last N messages (default 30)") },
  { method: "get_chat", annotations: readOnly },
);

tool(
  "post_message",
  "Show a short update in the App Builder tab's chat, marked as coming from Claude Code, so the user watching the tab " +
    "can follow along. It is saved with the project's chat, and App Builder's built-in agent sees it as context later. " +
    "Post at meaningful steps: a one-line plan when you start a task, a milestone, a question or blocker, and a brief " +
    "summary when done. Don't post after every action: file writes, edits, deletes and commands already appear in the " +
    "chat automatically as a compact activity row. Markdown subset: paragraphs, bullet lists, `code`, **bold**, code fences.",
  { text: z.string().min(1).max(8000).describe("The message, a few sentences at most") },
  { method: "post_message" },
);

tool(
  "reload_preview",
  "Reload the preview iframe in the tab (e.g. after a change hot reload did not pick up).",
  {},
  { method: "reload_preview" },
);

tool(
  "publish",
  "Publish the open project to figpack (figures.figpack.org) with the user's figpack key, the same as the Publish button. " +
    "The tab asks the user to confirm first. Returns the new figure URL. Only call this when the user asked to publish.",
  {},
  { method: "publish", timeoutMs: 15 * 60_000 },
);

// ---- start ----

await startWebSocket();
log(`listening on ws://127.0.0.1:${port} (allowed origins: ${[...allowedOrigins].join(", ")})`);
log(`pairing code: ${pairingCode()}`);

const transport = new StdioServerTransport();
await server.connect(transport);

// Claude Code closes stdin when the session ends; exit so the port is freed.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
