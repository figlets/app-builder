// The coding agent: a streaming tool-use loop against OpenRouter's
// OpenAI-compatible chat completions API. Tools act on the WebContainer.
import { runtime } from "./runtime";
import { formatSnapshot, interactPreview, screenshotPreview, snapshotPreview, type InteractArgs } from "./preview";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface AssistantMeta {
  model?: string;
  cost?: number;
  error?: string;
}

export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export type ChatMessage =
  // `screenshot`: added automatically after view_preview, to show the model the preview image
  | { role: "user"; content: string | ContentPart[]; _meta?: { screenshot?: true } }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[]; _meta?: AssistantMeta }
  | { role: "tool"; tool_call_id: string; content: string }
  // Posted by Claude Code through the bridge: a message (`content`) or a run of actions it took (`actions`).
  | { role: "note"; from: "claude-code"; content: string; actions?: string[] };

const MAX_STEPS = 40;
const MAX_TOOL_OUTPUT = 12_000;

// ---- figlets: a scientific-visualization library the agent can install ----
// Not on npm. versions.json (GitHub Pages) names the current release; "install" is its jsDelivr URL,
// which npm inside the WebContainer can fetch (GitHub Pages rejects npm's CORS preflight).
const FIGLETS_SITE = "https://figlets.github.io/lib1";
const FIGLETS_FALLBACK = "https://cdn.jsdelivr.net/gh/figlets/lib1@v0.1.1/releases/figlets-lib1-0.1.1.tgz";
// Re-read at most once a minute, so a release made while the tab is open reaches the agent.
const FIGLETS_REFRESH_MS = 60_000;
let figletsInstallUrl: Promise<string> | null = null;
let figletsFetchedAt = 0;
let figletsLastGood = FIGLETS_FALLBACK;
function getFigletsInstallUrl(): Promise<string> {
  if (!figletsInstallUrl || Date.now() - figletsFetchedAt > FIGLETS_REFRESH_MS) {
    figletsFetchedAt = Date.now();
    figletsInstallUrl = Promise.race([
      fetch(`${FIGLETS_SITE}/versions.json`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((v: { install?: string }) => v.install || Promise.reject()),
      new Promise<string>((_, reject) => setTimeout(reject, 4000)),
    ]).then(
      (url) => (figletsLastGood = url),
      () => figletsLastGood,
    );
  }
  return figletsInstallUrl;
}

function figletsSection(installUrl: string) {
  return `

Scientific visualization library (figlets):
- For apps that visualize scientific experiments or datasets (especially neuroscience: NWB files on DANDI, trials,
  spikes and units, timelines with a shared playhead, canvas plots such as rasters/PSTHs/heatmaps, 3D scenes, brain
  atlas and probes, sound), use the figlets library, @figlets/lib1. Don't use it for unrelated apps.
- Install it with run_command: npm install ${installUrl}
  (it's not on npm; use exactly this URL. react, three and @react-three/fiber come with it as peer dependencies).
  This is the current release. If the app already depends on an older @figlets/lib1 URL (check package.json), and
  especially when asked to update figlets, run the same npm install command with this URL to upgrade.
- Add its Vite plugin in vite.config.ts: import figlets from "@figlets/lib1/vite"; then plugins: [react(), figlets()].
- Before writing code with it, read node_modules/@figlets/lib1/docs/recipes.md (how to build an app, in order) and
  node_modules/@figlets/lib1/docs/catalog.md (every widget and utility with props) with read_file. Complete example
  apps are in node_modules/@figlets/lib1/examples/<name>/src (units-dashboard, auditory-cortex, amygdala-sleep,
  ibl-session, gallery): read and adapt the closest one.
- Import from subpaths: "@figlets/lib1/core", "@figlets/lib1/nwb", "@figlets/lib1/plots", "@figlets/lib1/timeline",
  "@figlets/lib1/layout", "@figlets/lib1/ephys", etc. For the brain atlas, pass ATLAS_URL from "@figlets/lib1/ephys".
- Data streams from DANDI in the browser; there is no server. Use the library's types (read the .d.ts files under
  node_modules/@figlets/lib1/dist/<module>/ if the catalog isn't enough).`;
}

const SYSTEM_PROMPT = `You are an expert front-end engineer working inside a browser-based app builder.
You build and modify a React + Vite + TypeScript project that runs in a WebContainer (Node.js in the browser).

Environment:
- The project root contains package.json, vite.config.ts, index.html and src/. Entry point: src/main.tsx -> src/App.tsx.
- A Vite dev server is ALREADY running and managed for you; the user sees a live preview with hot reload. Never run "npm run dev", "vite", or other long-running servers.
- To add a dependency, use run_command with "npm install <package>". Prefer few, well-known packages.
- run_command uses a limited shell (jsh). Common commands work: npm, npx, node, ls, cat, mkdir, rm.
- There is no network access from the app at runtime besides what the browser allows.
- Apps are published as static files under an arbitrary sub-path (e.g. https://host/figures/default/abc123/index.html),
  on an origin shared with other apps. So: reference files via relative paths or import.meta.env.BASE_URL (never
  absolute "/file" URLs); if you add client-side routing, use hash-based routing (e.g. HashRouter); and prefix any
  localStorage/IndexedDB keys with a short, app-specific name. Do not create public/manifest.json (reserved).

How to work:
- Start by looking at the relevant files (list_files, read_file) unless the task is trivial.
- Use edit_file for small, targeted changes; use write_file for new files or full rewrites. Always write complete file contents.
- Keep code clean and organized into components. Make the UI look polished: good spacing, typography, and responsive layout. Plain CSS is fine.
- After making changes, run "npm run build" to catch compile errors, and call get_dev_server_logs to check for runtime errors. Fix any problems you find.
- You can see the running app. view_preview returns a text outline of the page (visible text, interactive elements with
  refs like [e12], console messages) and, with models that accept images, a screenshot. Use it after meaningful UI
  changes to check the layout and that data actually loaded; use interact_preview to click, type, select, scroll or
  press keys (by ref from the latest outline) to test behaviour. Screenshots cost tokens: don't take one after every
  small edit. After edits, hot reload may need a moment before the preview shows them.
- The conversation may have been cleared while the project kept its files: if the project already contains an app,
  read the relevant files (and look at the preview) before changing it.
- When done, reply with a short summary of what you built or changed (a few sentences, no code dumps).`;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List all project files (excluding node_modules and dist).",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file from the project.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Path relative to project root, e.g. src/App.tsx" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file with the complete given content. Parent folders are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to project root" },
          content: { type: "string", description: "Full file content" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace one exact occurrence of old_string with new_string in a file. old_string must match exactly (including whitespace) and be unique in the file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a file or folder.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        'Run a shell command in the project root and return its output, e.g. "npm install zustand" or "npm run build". Must terminate; never start servers.',
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  },
  {
    type: "function",
    function: {
      name: "get_dev_server_logs",
      description: "Recent output of the running Vite dev server, plus uncaught errors from the preview page.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "view_preview",
      description:
        "Look at the running app in the preview: a text outline (visible text, interactive elements with refs, canvases, " +
        "recent console messages) plus a screenshot of the visible viewport when the model accepts images.",
      parameters: {
        type: "object",
        properties: {
          screenshot: { type: "boolean", description: "Include a screenshot (default true). Use false for a cheap text-only look." },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "interact_preview",
      description:
        "Interact with the running app, then return the updated text outline. Target an element by ref (from the latest " +
        "outline), CSS selector, or viewport x/y. With a ref, x/y are offsets inside that element (e.g. a point on a canvas).",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["click", "type", "select", "press", "scroll", "hover"] },
          ref: { type: "string", description: "Element ref such as e12" },
          selector: { type: "string", description: "CSS selector (alternative to ref)" },
          x: { type: "number" },
          y: { type: "number" },
          text: { type: "string", description: "Text to type, or the option to select (value or label)" },
          submit: { type: "boolean", description: "With type: press Enter / submit the form afterwards" },
          key: { type: "string", description: "With press: the key, e.g. Enter, Escape, ArrowRight, \" \" (space)" },
          deltaY: { type: "number", description: "With scroll: pixels to scroll down (negative = up)" },
          waitMs: { type: "number", description: "How long to wait before reading the page again (default 500)" },
        },
        required: ["action"],
      },
    },
  },
];

function truncate(s: string, max = MAX_TOOL_OUTPUT): string {
  if (s.length <= max) return s;
  return `[…${s.length - max} earlier characters omitted…]\n` + s.slice(-max);
}

/**
 * Execute one tool call. Returns the text result, whether files may have changed, and for
 * view_preview a screenshot (JPEG data URL) when `vision` isn't false.
 */
export async function executeTool(
  name: string,
  rawArgs: string,
  ctx: { vision?: boolean } = {},
): Promise<{ result: string; changed: boolean; image?: string }> {
  let args: Record<string, string>;
  try {
    args = rawArgs.trim() ? JSON.parse(rawArgs) : {};
  } catch {
    return { result: `Error: arguments were not valid JSON: ${rawArgs.slice(0, 200)}`, changed: false };
  }
  try {
    switch (name) {
      case "list_files":
        return { result: (await runtime.listFiles()).join("\n") || "(no files)", changed: false };
      case "read_file":
        return { result: truncate(await runtime.readFile(args.path), 100_000), changed: false };
      case "write_file":
        await runtime.writeFile(args.path, args.content ?? "");
        return { result: `Wrote ${args.path} (${(args.content ?? "").length} chars)`, changed: true };
      case "edit_file": {
        const content = await runtime.readFile(args.path);
        const count = content.split(args.old_string).length - 1;
        if (!args.old_string || count === 0)
          return { result: `Error: old_string not found in ${args.path}. Read the file and try again.`, changed: false };
        if (count > 1)
          return {
            result: `Error: old_string appears ${count} times in ${args.path}. Include more surrounding context.`,
            changed: false,
          };
        await runtime.writeFile(args.path, content.replace(args.old_string, () => args.new_string ?? ""));
        return { result: `Edited ${args.path}`, changed: true };
      }
      case "delete_file":
        await runtime.remove(args.path);
        return { result: `Deleted ${args.path}`, changed: true };
      case "run_command": {
        const cmd = (args.command ?? "").trim();
        if (/^(npm\s+(run\s+)?(dev|start)|npx\s+vite\s*$|vite\s*$)/.test(cmd))
          return { result: "Refused: the dev server is already running and managed for you.", changed: false };
        const { exitCode, output } = await runtime.run(cmd);
        return {
          result: `exit code: ${exitCode ?? "timeout"}\n${truncate(output.trim()) || "(no output)"}`,
          changed: true,
        };
      }
      case "get_dev_server_logs": {
        const s = runtime.getState();
        return {
          result: `dev server status: ${s.status}${s.message ? ` (${s.message})` : ""}\n` +
            (truncate(runtime.getDevLog().trim(), 6000) || "(no output yet)"),
          changed: false,
        };
      }
      case "view_preview": {
        const snap = await snapshotPreview();
        const text = formatSnapshot(snap);
        const wantShot = (args.screenshot as unknown) !== false && ctx.vision !== false;
        if (!wantShot) {
          const note = ctx.vision === false ? "\n\n(Screenshots aren't available: the current model doesn't accept images.)" : "";
          return { result: truncate(text) + note, changed: false };
        }
        try {
          const shot = await screenshotPreview();
          return { result: truncate(text) + `\n\nA screenshot (${shot.width}×${shot.height}) follows.`, changed: false, image: shot.dataUrl };
        } catch (err) {
          return { result: truncate(text) + `\n\n(Screenshot failed: ${(err as Error)?.message ?? err})`, changed: false };
        }
      }
      case "interact_preview": {
        const snap = await interactPreview(args as unknown as InteractArgs);
        return { result: truncate(formatSnapshot(snap)), changed: false };
      }
      default:
        return { result: `Error: unknown tool "${name}"`, changed: false };
    }
  } catch (err) {
    return { result: `Error: ${(err as Error)?.message ?? String(err)}`, changed: false };
  }
}

/** Convert stored history into what the API accepts (drop UI-only fields and empty turns). */
function toApiMessages(history: ChatMessage[], figletsUrl: string) {
  const out: unknown[] = [{ role: "system", content: SYSTEM_PROMPT + figletsSection(figletsUrl) }];
  // Only the newest screenshot is sent as an image; older ones become a short placeholder.
  let lastShot = -1;
  history.forEach((m, i) => {
    if (m.role === "user" && m._meta?.screenshot) lastShot = i;
  });
  let noteMsg: { role: "user"; content: string } | null = null; // consecutive notes share one message
  for (const [i, m] of history.entries()) {
    if (m.role !== "note") noteMsg = null;
    if (m.role === "assistant") {
      const hasTools = !!m.tool_calls?.length;
      if (!m.content && !hasTools) continue;
      out.push({ role: "assistant", content: m.content || null, ...(hasTools ? { tool_calls: m.tool_calls } : {}) });
    } else if (m.role === "note") {
      // Context, not a request: another agent (Claude Code) changed the project from outside this chat.
      const body = [m.content, ...(m.actions ?? []).map((a) => `- ${a}`)].filter(Boolean).join("\n");
      if (noteMsg) noteMsg.content += `\n${body}`;
      else {
        noteMsg = {
          role: "user",
          content: `[Update from Claude Code, a separate coding agent the user runs in their terminal that also works on this project. For context only; not a request to you.]\n${body}`,
        };
        out.push(noteMsg);
      }
    } else if (m.role === "user") {
      if (m._meta?.screenshot && i !== lastShot) {
        out.push({ role: "user", content: "[An earlier preview screenshot, omitted to save tokens.]" });
      } else {
        out.push({ role: "user", content: m.content });
      }
    } else {
      out.push(m);
    }
  }
  return out;
}

interface StreamDelta {
  content?: string | null;
  tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

/** Stream one completion, mutating `msg` as tokens arrive. */
async function streamCompletion(opts: {
  apiKey: string;
  model: string;
  history: ChatMessage[];
  msg: Extract<ChatMessage, { role: "assistant" }>;
  signal: AbortSignal;
  onDelta: () => void;
}) {
  const { apiKey, model, history, msg, signal, onDelta } = opts;
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": window.location.origin,
      "X-Title": "App Builder",
    },
    body: JSON.stringify({
      model,
      messages: toApiMessages(history, await getFigletsInstallUrl()),
      tools: TOOLS,
      stream: true,
      usage: { include: true },
    }),
  });
  if (!res.ok || !res.body) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      detail = j?.error?.message ?? detail;
    } catch {
      /* not JSON */
    }
    throw new Error(`OpenRouter error: ${detail}`);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const calls: ToolCall[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue; // ignore keep-alive comments
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let chunk: {
        choices?: { delta?: StreamDelta }[];
        usage?: { cost?: number };
        error?: { message?: string };
      };
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new Error(`OpenRouter error: ${chunk.error.message ?? "unknown"}`);
      if (chunk.usage?.cost != null) msg._meta = { ...msg._meta, cost: (msg._meta?.cost ?? 0) + chunk.usage.cost };
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) msg.content = (msg.content ?? "") + delta.content;
      for (const tc of delta.tool_calls ?? []) {
        const call = (calls[tc.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
      }
      if (calls.length) msg.tool_calls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
      onDelta();
    }
  }
}

export interface RunAgentOptions {
  apiKey: string;
  model: string;
  history: ChatMessage[]; // must end with the new user message
  signal: AbortSignal;
  onUpdate: (messages: ChatMessage[]) => void;
  onFilesChanged: () => void;
  vision?: boolean; // the model accepts images (false: view_preview sends text only)
}

/** Run the agent until it stops calling tools. Returns the full updated history. */
export async function runAgent(opts: RunAgentOptions): Promise<ChatMessage[]> {
  const { apiKey, model, signal, onUpdate, onFilesChanged, vision } = opts;
  const history = [...opts.history];
  const emit = () => onUpdate(history.map((m) => ({ ...m })));

  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const msg: Extract<ChatMessage, { role: "assistant" }> = { role: "assistant", content: "", _meta: { model } };
      history.push(msg);
      await streamCompletion({ apiKey, model, history: history.slice(0, -1), msg, signal, onDelta: emit });
      emit();
      if (!msg.tool_calls?.length) return history;

      const images: string[] = [];
      for (const call of msg.tool_calls) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const { result, changed, image } = await executeTool(call.function.name, call.function.arguments, { vision });
        history.push({ role: "tool", tool_call_id: call.id, content: result });
        if (image) images.push(image);
        emit();
        if (changed) onFilesChanged();
      }
      // Tool results are text-only for many providers, so screenshots follow as a user message.
      if (images.length) {
        history.push({
          role: "user",
          content: [
            { type: "text", text: "Screenshot of the preview (from view_preview):" },
            ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
          ],
          _meta: { screenshot: true },
        });
        emit();
      }
    }
    history.push({
      role: "assistant",
      content: `Stopped after ${MAX_STEPS} steps. Send a message to let me continue.`,
      _meta: { model },
    });
    return history;
  } catch (err) {
    const aborted = (err as Error)?.name === "AbortError";
    const last = history[history.length - 1];
    const note = aborted ? "Stopped by user." : (err as Error)?.message ?? String(err);
    if (last?.role === "assistant" && !last.tool_calls?.length) {
      last._meta = { ...last._meta, error: note };
    } else {
      history.push({ role: "assistant", content: null, _meta: { model, error: note } });
    }
    return history;
  } finally {
    // Every tool call needs a matching result, or the next request is rejected.
    const answered = new Set(history.filter((m) => m.role === "tool").map((m) => (m as { tool_call_id: string }).tool_call_id));
    for (let i = 0; i < history.length; i++) {
      const m = history[i];
      if (m.role !== "assistant" || !m.tool_calls) continue;
      const missing = m.tool_calls.filter((c) => !answered.has(c.id));
      if (!missing.length) continue;
      // insert right after the assistant turn and any results that follow it
      let j = i + 1;
      while (j < history.length && history[j].role === "tool") j++;
      history.splice(j, 0, ...missing.map((c) => ({ role: "tool" as const, tool_call_id: c.id, content: "Cancelled." })));
      missing.forEach((c) => answered.add(c.id));
    }
    emit();
  }
}
