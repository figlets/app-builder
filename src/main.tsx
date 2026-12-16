import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

// Opening a WebContainer preview in a new tab goes through this page, which
// relays the connection to the App Builder tab that owns the sandbox.
if (window.location.pathname.startsWith("/webcontainer/connect/")) {
  import("@webcontainer/api/connect").then(({ setupConnect }) => {
    setupConnect({ editorOrigin: window.location.origin });
  });
} else {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
