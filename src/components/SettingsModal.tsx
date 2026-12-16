import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { Settings } from "../lib/storage";
import { formatPrice, startOAuth, suggestedModels, type ModelInfo } from "../lib/openrouter";
import { bridge, PLUGIN_UPDATE_COMMAND } from "../lib/bridge";

const SETUP_CMDS = ["claude plugin marketplace add figlets/app-builder", "claude plugin install app-builder@figlets"];

/** Pair this tab with a Claude Code session running the app-builder MCP server. */
function ClaudeCodeSection({ sectionRef }: { sectionRef: RefObject<HTMLElement | null> }) {
  const link = useSyncExternalStore(bridge.subscribe, bridge.getState);
  const [code, setCode] = useState(link.code);
  const active = link.status === "connected" || link.status === "connecting";
  const connect = () => code.trim() && bridge.connect(code);

  return (
    <section className="settings-section" ref={sectionRef}>
      <h3>Claude Code</h3>
      <p className="hint">
        Let a Claude Code session in your terminal read and change the open project: files, shell commands, dev-server
        logs and switching projects. Install the app-builder plugin in Claude Code once (Setup, below), then ask Claude
        for the pairing code and paste it here. The connection goes only to 127.0.0.1 on this computer.
      </p>
      <div className="key-row">
        <input
          placeholder="Pairing code, e.g. 51735-k3f9x2p8q7"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && connect()}
          autoComplete="off"
          spellCheck={false}
          disabled={active}
        />
        {active ? (
          <button className="btn" onClick={() => bridge.disconnect()}>
            Disconnect
          </button>
        ) : (
          <button className="btn btn-primary" onClick={connect} disabled={!code.trim()}>
            Connect
          </button>
        )}
      </div>
      <div className="key-actions">
        <details className="bridge-setup">
          <summary>Setup</summary>
          {SETUP_CMDS.map((cmd) => (
            <code key={cmd}>{cmd}</code>
          ))}
          <span>
            Then start a new Claude Code session. To update later: <code>{PLUGIN_UPDATE_COMMAND}</code> (or turn on
            auto-update for the figlets marketplace under /plugin → Marketplaces).
          </span>
          <span>
            Chrome and Firefox ask once to let this site reach your device; allow it. Safari blocks this from the https
            site, so run App Builder locally (<code>npm run dev</code>) to use Claude Code with Safari.
          </span>
        </details>
        <span className={"key-status bridge-status " + (link.mismatch ? "error" : link.status)}>
          {link.status === "off" ? "Not connected" : link.message || link.status}
        </span>
      </div>
    </section>
  );
}

interface Props {
  settings: Settings;
  focus: false | "openrouter" | "figpack" | "claude";
  models: ModelInfo[] | null;
  modelsError: string | null;
  onChange: (patch: Partial<Settings>) => void;
  onClose: () => void;
}

type SortKey = "price" | "newest" | "name";

export default function SettingsModal({ settings, focus, models, modelsError, onChange, onClose }: Props) {
  const [keyDraft, setKeyDraft] = useState(settings.apiKey);
  const [figpackDraft, setFigpackDraft] = useState(settings.figpackApiKey);
  const [showFigpack, setShowFigpack] = useState(false);
  const figpackRef = useRef<HTMLElement>(null);
  const claudeRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const target = focus === "figpack" ? figpackRef.current : focus === "claude" ? claudeRef.current : null;
    if (target) {
      target.scrollIntoView({ block: "nearest" });
      target.querySelector("input")?.focus();
    }
  }, [focus]);
  const [showKey, setShowKey] = useState(false);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"suggested" | "all">("suggested");
  const [sort, setSort] = useState<SortKey>("price");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const suggested = useMemo(() => (models ? suggestedModels(models) : []), [models]);

  const list = useMemo(() => {
    if (!models) return [];
    const q = query.trim().toLowerCase();
    const base = view === "suggested" && !q ? suggested : models;
    const filtered = q ? base.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)) : base;
    return [...filtered].sort((a, b) =>
      sort === "price"
        ? a.promptPrice + a.completionPrice - (b.promptPrice + b.completionPrice)
        : sort === "newest"
          ? b.created - a.created
          : a.name.localeCompare(b.name),
    );
  }, [models, suggested, query, view, sort]);

  const saveKey = () => onChange({ apiKey: keyDraft.trim() });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <header className="modal-header">
          <h2 id="settings-title">Settings</h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </header>

        <section className="settings-section">
          <h3>OpenRouter API key</h3>
          <p className="hint">
            Usage is billed to your own OpenRouter account. The key is stored only in this browser and sent only to
            openrouter.ai.
          </p>
          <div className="key-row">
            <input
              type={showKey ? "text" : "password"}
              placeholder="sk-or-v1-…"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && saveKey()}
              autoComplete="off"
              spellCheck={false}
            />
            <button className="btn" onClick={() => setShowKey(!showKey)}>
              {showKey ? "Hide" : "Show"}
            </button>
            <button className="btn btn-primary" onClick={saveKey} disabled={keyDraft.trim() === settings.apiKey}>
              Save
            </button>
          </div>
          <div className="key-actions">
            <button className="btn" onClick={() => startOAuth()}>
              Connect with OpenRouter
            </button>
            <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noreferrer">
              Get a key ↗
            </a>
            {settings.apiKey && (
              <button
                className="link-btn danger"
                onClick={() => {
                  setKeyDraft("");
                  onChange({ apiKey: "" });
                }}
              >
                Remove key
              </button>
            )}
            <span className={"key-status " + (settings.apiKey ? "ok" : "")}>{settings.apiKey ? "Key saved" : "No key"}</span>
          </div>
        </section>

        <section className="settings-section" ref={figpackRef}>
          <h3>figpack API key</h3>
          <p className="hint">
            Used by "Publish to figpack". Each publish becomes a new figure on figures.figpack.org. Figures expire
            after 24 hours unless you pin or renew them in figpack-manage. The key is stored only in this browser and
            sent only to figpack-api.figpack.org.
          </p>
          <div className="key-row">
            <input
              type={showFigpack ? "text" : "password"}
              placeholder="figpack API key"
              value={figpackDraft}
              onChange={(e) => setFigpackDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && onChange({ figpackApiKey: figpackDraft.trim() })}
              autoComplete="off"
              spellCheck={false}
            />
            <button className="btn" onClick={() => setShowFigpack(!showFigpack)}>
              {showFigpack ? "Hide" : "Show"}
            </button>
            <button
              className="btn btn-primary"
              onClick={() => onChange({ figpackApiKey: figpackDraft.trim() })}
              disabled={figpackDraft.trim() === settings.figpackApiKey}
            >
              Save
            </button>
          </div>
          <div className="key-actions">
            <a href="https://manage.figpack.org" target="_blank" rel="noreferrer">
              figpack-manage ↗
            </a>
            {settings.figpackApiKey && (
              <button
                className="link-btn danger"
                onClick={() => {
                  setFigpackDraft("");
                  onChange({ figpackApiKey: "" });
                }}
              >
                Remove key
              </button>
            )}
            <span className={"key-status " + (settings.figpackApiKey ? "ok" : "")}>
              {settings.figpackApiKey ? "Key saved" : "No key"}
            </span>
          </div>
        </section>

        <ClaudeCodeSection sectionRef={claudeRef} />

        <section className="settings-section models-section">
          <h3>Model</h3>
          <p className="hint">Only models that support tool calling are listed. Prices are USD per 1M input / output tokens.</p>
          <div className="model-controls">
            <input type="search" placeholder="Search models…" value={query} onChange={(e) => setQuery(e.target.value)} />
            <div className="segmented">
              <button className={view === "suggested" ? "active" : ""} onClick={() => setView("suggested")}>
                Suggested
              </button>
              <button className={view === "all" ? "active" : ""} onClick={() => setView("all")}>
                All{models ? ` (${models.length})` : ""}
              </button>
            </div>
            <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort models">
              <option value="price">Cheapest</option>
              <option value="newest">Newest</option>
              <option value="name">Name</option>
            </select>
          </div>
          <div className="model-list" role="listbox" aria-label="Models">
            {modelsError && <div className="banner error">{modelsError}</div>}
            {!models && !modelsError && <div className="hint">Loading models…</div>}
            {list.map((m) => {
              const family = suggested.find((s) => s.id === m.id)?.family;
              return (
                <button
                  key={m.id}
                  role="option"
                  aria-selected={m.id === settings.model}
                  className={"model-row" + (m.id === settings.model ? " selected" : "")}
                  onClick={() => onChange({ model: m.id })}
                >
                  <span className="model-row-main">
                    <span className="model-row-name">
                      {m.name}
                      {family && <span className="tag">{family}</span>}
                      {m.vision && (
                        <span className="tag" title="Accepts images: the agent can see screenshots of the preview">
                          images
                        </span>
                      )}
                    </span>
                    <code className="model-row-id">{m.id}</code>
                  </span>
                  <span className="model-row-price">
                    {formatPrice(m.promptPrice)} / {formatPrice(m.completionPrice)}
                    <small>{m.contextLength ? `${Math.round(m.contextLength / 1000)}K ctx` : ""}</small>
                  </span>
                </button>
              );
            })}
            {models && !list.length && <div className="hint">No models match.</div>}
          </div>
        </section>
      </div>
    </div>
  );
}
