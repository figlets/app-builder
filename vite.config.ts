import { defineConfig, type Connect, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// WebContainers need cross-origin isolation (SharedArrayBuffer), so the app is
// served with COOP/COEP. The exception is /webcontainer/connect/*, the relay page
// used when a preview is opened in a new tab: it needs `window.opener`, which
// COOP: same-origin would cut. Any host serving the built app must do the same.
const isolation: Connect.NextHandleFunction = (req, res, next) => {
  const url = (req as { url?: string }).url ?? "";
  if (!url.startsWith("/webcontainer/connect/")) {
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  }
  next();
};

const crossOriginIsolation: Plugin = {
  name: "cross-origin-isolation",
  configureServer: (server) => void server.middlewares.use(isolation),
  configurePreviewServer: (server) => void server.middlewares.use(isolation),
};

export default defineConfig({
  plugins: [react(), crossOriginIsolation],
  server: { port: 5317, strictPort: true },
  preview: { port: 5318 },
});
