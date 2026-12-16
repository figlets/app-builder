import { useEffect, useRef, useState } from "react";
import { zipSync, strToU8 } from "fflate";
import { runtime, type RuntimeState } from "../lib/runtime";
import { setPreviewFrame } from "../lib/preview";
import type { FileMap } from "../lib/template";
import { expiryLabel, manageUrl, type FigpackPublish } from "../lib/figpack";

type Tab = "preview" | "code" | "terminal";

const STATUS_TEXT: Record<RuntimeState["status"], string> = {
  idle: "Idle",
  booting: "Booting",
  installing: "Installing",
  starting: "Starting",
  ready: "Live",
  error: "Error",
};

interface Props {
  runtime: RuntimeState;
  files: FileMap;
  projectName: string;
  publishes: FigpackPublish[];
  publishStatus: string | null;
  publishError: string | null;
  onPublish: () => void;
  onDismissPublishError: () => void;
}

export default function PreviewPanel(props: Props) {
  const { runtime: rt, files, projectName, publishes, publishStatus, publishError } = props;
  const latest = publishes[publishes.length - 1];
  const [showVersions, setShowVersions] = useState(false);
  const [tab, setTab] = useState<Tab>("preview");
  const [reloadKey, setReloadKey] = useState(0);
  const [buildFailed, setBuildFailed] = useState(false);
  const [fullPage, setFullPage] = useState(false);
  const [showBuild, setShowBuild] = useState(false);
  // Under a sub-path (e.g. GitHub Pages), WebContainer previews can't open in a
  // new tab: they redirect to <origin>/webcontainer/connect/, outside the app.
  const canOpenTabs = import.meta.env.BASE_URL === "/";
  const frameUrl = showBuild && rt.buildUrl ? rt.buildUrl : rt.previewUrl;

  useEffect(() => {
    if (!fullPage) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setFullPage(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullPage]);

  useEffect(() => {
    if (!rt.buildUrl) setShowBuild(false);
  }, [rt.buildUrl]);

  const build = async () => {
    setBuildFailed(false);
    const ok = await runtime.build().catch(() => false);
    if (!ok) {
      setBuildFailed(true);
      setTab("terminal");
    }
  };

  const download = async () => {
    const snapshot = await runtime.snapshot().catch(() => files);
    const zip = zipSync(Object.fromEntries(Object.entries(snapshot).map(([p, c]) => [p, strToU8(c)])));
    const url = URL.createObjectURL(new Blob([zip as BlobPart], { type: "application/zip" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${projectName.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "app"}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <section className={"preview" + (fullPage ? " full-page" : "")}>
      <header className="preview-header">
        <div className="tabs" role="tablist">
          {(["preview", "code", "terminal"] as Tab[]).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {t[0].toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
        <span
          className={`status status-${rt.status}`}
          title={[rt.message, rt.activity && `Busy: ${rt.activity}`, rt.waiting > 0 && `${rt.waiting} more queued`].filter(Boolean).join(" · ")}
        >
          <span className="dot" />
          {STATUS_TEXT[rt.status]}
          {rt.activity && rt.status === "ready" && (
            <span className="status-activity">
              · {rt.activity.length > 28 ? rt.activity.slice(0, 27) + "…" : rt.activity}
              {rt.waiting > 0 ? ` (+${rt.waiting})` : ""}
            </span>
          )}
        </span>
        <div className="preview-actions">
          <button className="icon-btn" title="Reload preview" onClick={() => setReloadKey((k) => k + 1)} disabled={!frameUrl}>
            ↻
          </button>
          <button
            className="icon-btn"
            title="Full page (Esc to exit)"
            aria-label="Full page"
            onClick={() => {
              setTab("preview");
              setFullPage(true);
            }}
            disabled={!frameUrl}
          >
            ⤢
          </button>
          {canOpenTabs &&
            (rt.previewUrl ? (
              <a className="btn btn-small" href={rt.previewUrl} target="_blank" rel="noreferrer" title="Works while this tab stays open">
                Open in new tab ↗
              </a>
            ) : (
              <button className="btn btn-small" disabled>
                Open in new tab ↗
              </button>
            ))}
          <button className="btn btn-small" onClick={build} disabled={rt.building || rt.status === "booting" || rt.status === "installing"}>
            {rt.building ? "Building…" : "Build"}
          </button>
          {rt.buildUrl &&
            (canOpenTabs ? (
              <a className="btn btn-small btn-primary" href={rt.buildUrl} target="_blank" rel="noreferrer">
                Open build ↗
              </a>
            ) : (
              <button
                className={"btn btn-small" + (showBuild ? " btn-primary" : "")}
                onClick={() => {
                  setTab("preview");
                  setShowBuild(!showBuild);
                }}
                title={showBuild ? "Back to the live dev preview" : "Show the production build in the preview"}
              >
                {showBuild ? "View dev" : "View build"}
              </button>
            ))}
          <button className="btn btn-small" onClick={download} title="Download source as .zip">
            ⤓ Zip
          </button>
          <button
            className="btn btn-small btn-primary"
            onClick={props.onPublish}
            disabled={!!publishStatus || rt.status === "booting" || rt.status === "installing"}
            title="Build and publish as a new figpack figure (new URL each time)"
          >
            {publishStatus ?? (latest ? "Publish again" : "Publish to figpack")}
          </button>
        </div>
      </header>
      {latest && (
        <div className="banner published">
          <span>Published</span>
          <a href={latest.figureUrl} target="_blank" rel="noreferrer" title={latest.figureUrl}>
            {shortFigureUrl(latest.figureUrl)} ↗
          </a>
          <span className={"expiry " + expiryClass(latest)}>{expiryLabel(latest)}</span>
          <span className="banner-actions">
            <a className="muted-link" href={manageUrl(latest.figureUrl)} target="_blank" rel="noreferrer" title="Pin, renew or delete in figpack-manage">
              Manage ↗
            </a>
            {publishes.length > 1 && (
              <button className="link-btn" onClick={() => setShowVersions(!showVersions)}>
                {showVersions ? "Hide" : "Earlier"} versions ({publishes.length - 1})
              </button>
            )}
          </span>
          {showVersions && (
            <ul className="versions">
              {publishes
                .slice(0, -1)
                .reverse()
                .map((p) => (
                  <li key={p.figureUrl}>
                    <span className="version-date">{new Date(p.createdAt).toLocaleString()}</span>
                    <a href={p.figureUrl} target="_blank" rel="noreferrer" title={p.figureUrl}>
                      {shortFigureUrl(p.figureUrl)}
                    </a>
                    <span className={"expiry " + expiryClass(p)}>{expiryLabel(p)}</span>
                    <a className="muted-link" href={manageUrl(p.figureUrl)} target="_blank" rel="noreferrer">
                      Manage
                    </a>
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
      {publishError && (
        <div className="banner error" onClick={props.onDismissPublishError} title="Click to dismiss">
          Publish failed: {publishError}
        </div>
      )}
      {buildFailed && <div className="banner error">Build failed. See the Terminal tab, or ask the agent to fix it.</div>}
      <div className="preview-body">
        {fullPage && (
          <button className="full-page-exit" onClick={() => setFullPage(false)} title="Exit full page (Esc)">
            ✕ Exit full page
          </button>
        )}
        <div className="pane preview-pane" hidden={tab !== "preview"}>
          {frameUrl ? (
            <iframe ref={setPreviewFrame} key={`${reloadKey}-${rt.previewNonce}`} src={frameUrl!} title="App preview" allow="cross-origin-isolated; clipboard-write" />
          ) : (
            <div className="preview-placeholder">
              {rt.status === "error" ? (
                <>
                  <strong>Something went wrong</strong>
                  <span>{rt.message}</span>
                  <button className="btn" onClick={() => setTab("terminal")}>
                    View terminal
                  </button>
                </>
              ) : (
                <>
                  <div className="spinner" />
                  <span>{rt.message || "Waiting for sandbox…"}</span>
                </>
              )}
            </div>
          )}
        </div>
        {tab === "code" && <CodeView files={files} />}
        {tab === "terminal" && <TerminalView logs={rt.logs} />}
      </div>
    </section>
  );
}

function CodeView({ files }: { files: FileMap }) {
  const paths = Object.keys(files).sort();
  const [selected, setSelected] = useState<string | null>(null);
  const current = selected && files[selected] != null ? selected : paths.find((p) => p.endsWith("App.tsx")) ?? paths[0];
  return (
    <div className="pane code-view">
      <ul className="file-list">
        {paths.map((p) => (
          <li key={p} className={p === current ? "active" : ""} onClick={() => setSelected(p)} title={p}>
            {p}
          </li>
        ))}
      </ul>
      <pre className="file-content">{current ? files[current] : "No files"}</pre>
    </div>
  );
}

function TerminalView({ logs }: { logs: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [logs]);
  return (
    <pre className="pane terminal" ref={ref}>
      {logs || "No output yet."}
    </pre>
  );
}

/** ".../figures/default/abc123/index.html" -> "figures.figpack.org/…/abc123" */
function shortFigureUrl(url: string): string {
  const m = /^https?:\/\/([^/]+)\/.*\/([^/]+)\/index\.html$/.exec(url);
  return m ? `${m[1]}/…/${m[2]}` : url.replace(/^https?:\/\//, "");
}

function expiryClass(p: FigpackPublish): string {
  const label = expiryLabel(p);
  return label === "pinned" ? "pinned" : label === "expired" ? "expired" : "";
}
