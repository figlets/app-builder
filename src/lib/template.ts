// Starter React + Vite project that every new project begins from.
// Vite 6 is pinned because it is known to run well inside WebContainers.

export type FileMap = Record<string, string>;

export const TEMPLATE_FILES: FileMap = {
  "package.json": JSON.stringify(
    {
      name: "my-app",
      private: true,
      version: "0.0.0",
      type: "module",
      scripts: {
        dev: "vite",
        build: "vite build",
        preview: "vite preview",
      },
      dependencies: {
        react: "^19.1.0",
        "react-dom": "^19.1.0",
      },
      devDependencies: {
        "@vitejs/plugin-react": "^4.5.0",
        vite: "^6.3.5",
      },
    },
    null,
    2,
  ) + "\n",

  "vite.config.ts": `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
});
`,

  "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>My App</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,

  "tsconfig.json": JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        module: "ESNext",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["src"],
    },
    null,
    2,
  ) + "\n",

  "src/main.tsx": `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,

  "src/App.tsx": `export default function App() {
  return (
    <main className="empty">
      <h1>New app</h1>
      <p>Describe what you want in the chat and the agent will build it here.</p>
    </main>
  );
}
`,

  "src/index.css": `:root {
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: #1f2328;
  background: #ffffff;
}
body {
  margin: 0;
}
.empty {
  min-height: 100vh;
  display: grid;
  place-content: center;
  text-align: center;
  color: #6b7280;
}
.empty h1 {
  color: #1f2328;
  margin: 0 0 8px;
}
`,
};
