# App Builder

A browser-only app builder: chat with an AI agent that writes a React + Vite app,
compiles it in an in-browser Node sandbox ([WebContainers](https://webcontainers.io)),
and shows a live preview.

- **Bring your own OpenRouter key.** Paste a key or use "Connect with OpenRouter" (OAuth PKCE).
  The key is stored only in your browser's localStorage and sent only to openrouter.ai.
- **Any tool-capable model.** The picker lists every OpenRouter model that supports tool calling, with prices.
  The default is the newest Claude Haiku, which is inexpensive.
- **Multiple projects.** Files and chat history are saved in IndexedDB, in this browser only.
- **Preview / Code / Terminal** tabs, open-in-new-tab, production **Build** (`vite build` + `vite preview`),
  and **Zip** download of the source.
- **Publish to figpack.** Paste your figpack API key in Settings. Publish builds the app (relative asset paths)
  and uploads `dist/` straight from the browser as a new figure on figures.figpack.org. Every publish gets a
  new URL, and earlier versions are listed. Figures are not pinned, so they expire after 24 hours unless you pin
  or renew them in [figpack-manage](https://manage.figpack.org).
  Each published page gets a faint "figpack" link in the corner (to that figure's figpack-manage page) and,
  like figpack's own viewer, checks its `figpack.json`: an expired or deleted figure shows a notice instead of
  the app. The files stay on the server, so renewing or pinning brings the app back.
- **Import from figpack.** Each publish also uploads the project's source as `app-builder-source.json` inside
  the figure. "Import from figpack" in the sidebar takes a figure URL (or a figpack-manage link) and opens that
  source as a new project, so you can keep changing it with the agent. (Text files only: binary files such as
  images aren't stored in projects yet.)

- **figlets library.** The agent knows about [@figlets/lib1](https://github.com/figlets/lib1) (widgets and
  utilities for scientific visualization: NWB/DANDI data in the browser, timelines, plots, 3D, ephys). For a
  matching app it installs it from the URL in `https://figlets.github.io/lib1/versions.json` and reads the docs
  and examples shipped in `node_modules/@figlets/lib1/` before writing code.

## Run

```bash
npm install
npm run dev        # http://localhost:5317
```

## Use with Claude Code

Claude Code in your terminal can work on the project open in an App Builder tab: list, read, write, edit and
delete files, run shell commands in the sandbox, read dev-server logs and preview errors, read the built-in
agent's chat, list, create and switch projects, reload the preview, and publish to figpack (the tab asks you to
confirm first). Changes show up live in the tab: the preview hot-reloads, the Code tab updates, the project is
saved, and editing `package.json` reinstalls dependencies.

Claude Code can also see and use the running app, like the built-in agent. `view_preview` returns a text outline
of the page and a screenshot as an image. The outline lists visible text, interactive elements with refs like
`[e12]`, canvases and recent console messages. `interact_preview` clicks, types, selects, presses keys, scrolls or
hovers. It targets an element by ref, CSS selector or x/y; with a ref, x/y are offsets inside it, for example a
point on a canvas. It then returns the updated outline. These tools wait for the dev server and the preview page
to be ready first. They need bridge 0.3.0 or later (`claude plugin update app-builder@figlets`) and a reloaded
App Builder page.

The chat in the tab shows what Claude Code is doing. Its file changes and commands appear as one compact
"Claude Code" row that you can expand, and Claude can post short progress messages with the `post_message` tool.
Both are marked as coming from Claude Code and are saved with the project's chat. App Builder's own agent sees them
on its next turn as context, in a user-role note marked "not a request", so it knows what changed. They aren't
assistant turns, because the in-app agent didn't write them. While the in-app agent is running, these updates wait
and appear after its turn, so they never land in the middle of it.

It works through a small local MCP server (the "bridge") that ships as a Claude Code plugin. Claude Code starts
it, and the App Builder tab connects to it at `ws://127.0.0.1` after you paste a pairing code.

**Install (once).** Needs Node 18+ on your `PATH`. This repository is also a Claude Code plugin marketplace:

```bash
claude plugin marketplace add figlets/app-builder
```

```bash
claude plugin install app-builder@figlets
```

Then start a new Claude Code session (or run `/reload-plugins` in an open one). The plugin is installed for your
user, so it's available in every project. If you set the bridge up from a clone before, remove that copy so
there aren't two: `claude mcp remove --scope user app-builder`.

**Update.** The plugin carries the bridge's version, and Claude Code installs a new one when that changes:

```bash
claude plugin update app-builder@figlets
```

Or let Claude Code do it: in a session, open `/plugin` → **Marketplaces** → **figlets** and turn on auto-update
(off by default for third-party marketplaces). Updates apply in new sessions, or after `/reload-plugins`. If the
bridge and the page ever disagree about their protocol version, the tab says so in the sidebar and in
Settings → Claude Code, and the bridge's `status` tool tells Claude which side to update.

**Connect.**

1. Start Claude Code and ask it to connect to App Builder (or to do anything with it). The tools reply with a
   pairing code such as `51735-k3f9x2p8q7` until a tab is connected, and Claude shows it to you.
2. In App Builder, open **Settings → Claude Code**, paste the code and click **Connect**. Chrome and Firefox
   ask once whether the site may reach apps on this device; allow it.
3. A "Claude Code connected" badge appears in the sidebar, with the last thing Claude did.

The tab remembers the code and reconnects after a reload, or after a short drop, for as long as that Claude
Code session runs. A new session prints a new code. To keep one code across sessions, set a fixed secret in
the environment Claude Code starts from: `APP_BUILDER_BRIDGE_TOKEN=<6-64 letters or digits>`.

**Browsers.** Chrome and Firefox allow `https://figlets.github.io` to open `ws://127.0.0.1` because loopback
addresses are exempt from mixed-content blocking, behind a one-time local-network permission prompt. Safari
blocks it from https pages, so with Safari run App Builder locally (`npm run dev`) and use
http://localhost:5317.

**Security.**
- The bridge listens on 127.0.0.1 only.
- It accepts WebSocket connections only from the App Builder origins: `https://figlets.github.io`,
  `http://localhost:5317` and `5318`, and `127.0.0.1` on the same ports. Every other website is refused,
  and so is any connection without an Origin header.
- The tab must then send the pairing code, which is a random secret per bridge process.
- Commands only flow from Claude Code to the tab. Nothing on the WebSocket side can call tools or reach
  Claude Code's machine; the tab only answers requests.
- One tab is connected at a time. A newer tab replaces the older one.

**Options.** Set the environment variables where Claude Code is started; the plugin passes them to the bridge.
The flags are for running the bridge by hand.

| Flag | Env var | Default |
| --- | --- | --- |
| `--port N` | `APP_BUILDER_BRIDGE_PORT` | 51735; if taken, the next free port up to 51744, then any free port (each Claude Code session runs its own bridge; the port is part of the code) |
| `--allow-origin URL` | `APP_BUILDER_ORIGINS` (comma-separated) | extra page origins to accept, e.g. a self-hosted copy |
| `--token SECRET` | `APP_BUILDER_BRIDGE_TOKEN` | random per run |

To try the bridge without Claude Code, run `node bridge/test-client.mjs status list_files`. It starts the bridge
with the code `51735-devtest123`, waits for a tab to pair, and calls the tools listed.

**Changing the bridge.** Edit `bridge/app-builder-bridge.mjs`, bump `version` in `bridge/package.json`, then
build the plugin and commit what it writes:

```bash
cd bridge && npm install && npm run plugin
```

That bundles the bridge and its dependencies into one file, `plugin/bridge/app-builder-bridge.mjs` (a plugin
install copies files but doesn't run `npm install`), and stamps the version into `plugin/.claude-plugin/plugin.json`
and `.claude-plugin/marketplace.json`. Users only get a change once the version changes. CI rebuilds the plugin
and fails if the committed copy is out of date. If a change breaks the messages between the bridge and the tab,
also bump `PROTOCOL` in both `bridge/app-builder-bridge.mjs` and `src/lib/bridge.ts`. To try the plugin before
pushing: `claude --plugin-dir plugin`.

## How it works

| Piece | File |
| --- | --- |
| Agent loop: streaming OpenRouter chat completions + tool calls | `src/lib/agent.ts` |
| WebContainer: boot, `npm install`, dev server, file/shell helpers | `src/lib/runtime.ts` |
| Model catalog, suggested models, OAuth PKCE | `src/lib/openrouter.ts` |
| IndexedDB projects, localStorage settings | `src/lib/storage.ts` |
| Starter template for new projects (Vite 6 + React 19) | `src/lib/template.ts` |
| figpack publish (create figure, signed-URL uploads, manifest, finalize) | `src/lib/figpack.ts` |
| Claude Code connection: pairing, WebSocket client, request handling | `src/lib/bridge.ts`, `src/App.tsx` |
| Claude Code MCP server (stdio) + local WebSocket bridge | `bridge/app-builder-bridge.mjs` |
| Claude Code plugin (bundled bridge) and marketplace | `plugin/`, `.claude-plugin/marketplace.json`, `bridge/build-plugin.mjs` |

The agent's tools are `list_files`, `read_file`, `write_file`, `edit_file`, `delete_file`,
`run_command` (shell inside the sandbox, e.g. `npm install x`, `npm run build`) and
`get_dev_server_logs` (Vite output plus uncaught errors forwarded from the preview).
Everything runs inside the browser tab; nothing touches your machine's filesystem.

## Deploying

Pushing to `main` deploys to GitHub Pages via `.github/workflows/deploy-pages.yml`
(live at https://figlets.github.io/app-builder/). GitHub Pages can't send response headers, so
`public/coi-sw.js`, a small service worker registered from `index.html`, adds COOP/COEP to the
site's own responses; on a visitor's first load the page installs it and reloads once.
On GitHub Pages, "Open in new tab" for previews is not available: WebContainers redirect it to
`<origin>/webcontainer/connect/…`, which is outside the `/app-builder/` path.

For other hosts:

The page must be cross-origin isolated for WebContainers. Any host must send:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

except on `/webcontainer/connect/*` (the relay page used when a preview opens in a new tab), which must be
served *without* them; `vite.config.ts` does this for the dev and preview servers.

WebContainers is free for personal, open-source and prototype use; commercial
production use requires a license from StackBlitz.

In dev mode the runtime is exposed as `window.__runtime` for debugging.
