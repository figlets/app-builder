import { useState, useSyncExternalStore } from "react";
import type { ProjectSummary } from "../lib/storage";
import { bridge } from "../lib/bridge";

interface Props {
  projects: ProjectSummary[];
  currentId: string | null;
  disabled: boolean;
  hasKey: boolean;
  onNew: () => void;
  onImport: (url: string) => Promise<void>;
  onSelect: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onSettings: () => void;
  onClaudeCode: () => void;
}

const BRIDGE_LABEL = { off: "", connecting: "Claude Code: connecting…", connected: "Claude Code connected", error: "Claude Code: not connected" };

export default function Sidebar(props: Props) {
  const { projects, currentId, disabled, hasKey } = props;
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [importing, setImporting] = useState<null | { url: string; busy: boolean; error: string | null }>(null);
  const link = useSyncExternalStore(bridge.subscribe, bridge.getState);

  const runImport = async () => {
    if (!importing?.url.trim()) return;
    setImporting({ ...importing, busy: true, error: null });
    try {
      await props.onImport(importing.url.trim());
      setImporting(null);
    } catch (err) {
      setImporting({ ...importing, busy: false, error: (err as Error)?.message ?? String(err) });
    }
  };

  const commit = () => {
    if (editing) props.onRename(editing, draft);
    setEditing(null);
  };

  return (
    <aside className="sidebar">
      <div className="brand">
        <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={22} height={22} />
        <span>App Builder</span>
      </div>
      <button className="btn btn-primary new-project" onClick={props.onNew} disabled={disabled}>
        + New project
      </button>
      {importing ? (
        <div className="import-box">
          <input
            autoFocus
            placeholder="figpack figure URL"
            value={importing.url}
            disabled={importing.busy}
            onChange={(e) => setImporting({ ...importing, url: e.target.value, error: null })}
            onKeyDown={(e) => {
              if (e.key === "Enter") runImport();
              if (e.key === "Escape") setImporting(null);
            }}
          />
          {importing.error && <div className="import-error">{importing.error}</div>}
          <div className="import-actions">
            <button className="link-btn" onClick={() => setImporting(null)} disabled={importing.busy}>
              Cancel
            </button>
            <button className="btn btn-small btn-primary" onClick={runImport} disabled={importing.busy || !importing.url.trim()}>
              {importing.busy ? "Importing…" : "Import"}
            </button>
          </div>
        </div>
      ) : (
        <button
          className="link-btn import-link"
          onClick={() => setImporting({ url: "", busy: false, error: null })}
          disabled={disabled}
          title="Open the source of an app published to figpack as a new project"
        >
          Import from figpack
        </button>
      )}
      <nav className="project-list" aria-label="Projects">
        {projects.map((p) => (
          <div
            key={p.id}
            className={"project-item" + (p.id === currentId ? " active" : "") + (disabled ? " disabled" : "")}
            onClick={() => editing !== p.id && props.onSelect(p.id)}
            onDoubleClick={() => {
              setEditing(p.id);
              setDraft(p.name);
            }}
            title="Double-click to rename"
          >
            {editing === p.id ? (
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commit}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commit();
                  if (e.key === "Escape") setEditing(null);
                }}
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <>
                <span className="project-name">{p.name}</span>
                <button
                  className="icon-btn delete"
                  aria-label={`Delete ${p.name}`}
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (confirm(`Delete "${p.name}"? Its files and chat history will be removed.`)) props.onDelete(p.id);
                  }}
                >
                  ×
                </button>
              </>
            )}
          </div>
        ))}
      </nav>
      {link.status !== "off" && (
        <button
          className={"bridge-chip " + (link.mismatch ? "error" : link.status)}
          onClick={props.onClaudeCode}
          title={link.message}
        >
          <span className="dot" />
          <span className="bridge-chip-text">
            {link.status === "connected" && link.mismatch ? "Claude Code: version mismatch" : BRIDGE_LABEL[link.status]}
            {link.status === "connected" && link.activity && <small>{link.activity}</small>}
          </span>
        </button>
      )}
      <button className="settings-btn" onClick={props.onSettings}>
        <span className={"dot " + (hasKey ? "ok" : "warn")} />
        {hasKey ? "Settings" : "Add OpenRouter key"}
      </button>
    </aside>
  );
}
