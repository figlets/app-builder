import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

declare global {
  interface Window {
    __coiPending?: boolean;
  }
}

function render() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

// Opening a WebContainer preview in a new tab goes through this page, which
// relays the connection to the App Builder tab that owns the sandbox.
if (window.location.pathname.includes("/webcontainer/connect/")) {
  import("@webcontainer/api/connect").then(({ setupConnect }) => {
    setupConnect({ editorOrigin: window.location.origin });
  });
} else if (window.__coiPending) {
  // index.html is installing the cross-origin-isolation service worker and will
  // reload; render anyway if that doesn't happen within a few seconds.
  const started = Date.now();
  const wait = setInterval(() => {
    if (!window.__coiPending || Date.now() - started > 5000) {
      clearInterval(wait);
      render();
    }
  }, 100);
} else {
  render();
}
