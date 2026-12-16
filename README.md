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

## Run

```bash
npm install
npm run dev        # http://localhost:5317
```

## How it works

| Piece | File |
| --- | --- |
| Agent loop: streaming OpenRouter chat completions + tool calls | `src/lib/agent.ts` |
| WebContainer: boot, `npm install`, dev server, file/shell helpers | `src/lib/runtime.ts` |
| Model catalog, suggested models, OAuth PKCE | `src/lib/openrouter.ts` |
| IndexedDB projects, localStorage settings | `src/lib/storage.ts` |
| Starter template for new projects (Vite 6 + React 19) | `src/lib/template.ts` |
| figpack publish (create figure, signed-URL uploads, manifest, finalize) | `src/lib/figpack.ts` |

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
