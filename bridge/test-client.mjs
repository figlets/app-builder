#!/usr/bin/env node
// Manual end-to-end check: starts the bridge over stdio (as Claude Code does),
// waits for an App Builder tab to pair, then calls the given tools in order.
//
//   node bridge/test-client.mjs [--token T] [--wait SECONDS] <tool> [json-args] [<tool> [json-args]]...
//
// e.g. node bridge/test-client.mjs status list_files read_file '{"path":"package.json"}'
// With a fixed --token the pairing code stays the same between runs, and an
// already-paired tab reconnects by itself.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
let token = "devtest123";
let waitSeconds = 120;
const calls = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--token") token = argv[++i];
  else if (argv[i] === "--wait") waitSeconds = Number(argv[++i]);
  else {
    const name = argv[i];
    let args = {};
    if (argv[i + 1]?.startsWith("{")) args = JSON.parse(argv[++i]);
    calls.push({ name, args });
  }
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("./app-builder-bridge.mjs", import.meta.url)), "--token", token],
  env: { ...process.env }, // pass APP_BUILDER_ORIGINS etc. through
  stderr: "inherit",
});
const client = new Client({ name: "bridge-test", version: "0.0.0" });
await client.connect(transport);

// Images are summarized; set SAVE_IMAGES=<dir> to write them out for a look.
let imageCount = 0;
const text = (res) =>
  res.content
    .map((c) => {
      if (c.type !== "image") return c.text;
      const file = process.env.SAVE_IMAGES
        ? join(process.env.SAVE_IMAGES, `image-${++imageCount}.${c.mimeType.split("/")[1]}`)
        : "";
      if (file) writeFileSync(file, Buffer.from(c.data, "base64"));
      return `[image ${c.mimeType}, ${Math.round((c.data.length * 3) / 4 / 1024)} KB${file ? ` → ${file}` : ""}]`;
    })
    .join("\n");

const { tools } = await client.listTools();
console.log(`tools: ${tools.map((t) => t.name).join(", ")}`);

// Wait for a tab to pair.
const deadline = Date.now() + waitSeconds * 1000;
for (;;) {
  const s = text(await client.callTool({ name: "status", arguments: {} }));
  if (s.startsWith("Connected")) break;
  if (Date.now() > deadline) {
    console.log(s);
    console.error("No tab connected in time.");
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 1000));
}

let failed = 0;
for (const { name, args } of calls) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 15 * 60_000 });
  if (res.isError) failed++;
  console.log(`\n=== ${name} ${JSON.stringify(args).slice(0, 80)} (${Date.now() - t0} ms)${res.isError ? " ERROR" : ""}`);
  console.log(text(res).slice(0, 3000));
}
await client.close();
process.exit(failed ? 1 : 0);
