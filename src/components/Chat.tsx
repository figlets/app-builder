import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatMessage, ContentPart, ToolCall } from "../lib/agent";
import type { Project } from "../lib/storage";
import { formatPrice, type ModelInfo } from "../lib/openrouter";

interface Props {
  project: Project | null;
  running: boolean;
  canSend: boolean;
  hasKey: boolean;
  model: ModelInfo | null;
  modelId: string;
  onSend: (text: string) => void;
  onStop: () => void;
  onOpenSettings: () => void;
  onClear: () => void;
}

const SUGGESTIONS = [
  "A hello world app",
  "Browse DANDI:000232: pick a session and show its subject, metadata and what's in the NWB file",
  "A units dashboard for a DANDI:000232 session: trials, licks and a spike raster on a shared timeline, with a units table",
  "Auditory cortex (DANDI:000986): play the tones and show pupil, running speed and spikes in sync",
  "Sleep in DANDI:000061: sleep states, ripples and LFP on a timeline with a playhead",
  "An IBL session (DANDI:000409) in 3D: the brain with probes and units, synced to the trial timeline",
];

export default function Chat(props: Props) {
  const { project, running, canSend, hasKey, model, modelId } = props;
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const messages = project?.messages ?? [];

  const results = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of messages) if (m.role === "tool") map.set(m.tool_call_id, m.content);
    return map;
  }, [messages]);

  const totalCost = messages.reduce((sum, m) => sum + (m.role === "assistant" ? m._meta?.cost ?? 0 : 0), 0);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 200) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const submit = (text = input) => {
    const t = text.trim();
    if (!t || running || !canSend) return;
    props.onSend(t);
    setInput("");
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    });
  };

  return (
    <section className="chat">
      <header className="chat-header">
        <div className="chat-title" title={project?.name}>
          {project?.name ?? "…"}
        </div>
        <button
          className="icon-btn clear-chat"
          onClick={props.onClear}
          disabled={running || !messages.length}
          title="Clear chat (keeps the app and its files)"
          aria-label="Clear chat"
        >
          Clear
        </button>
        <button className="model-chip" onClick={props.onOpenSettings} title="Change model">
          <span className="model-name">{model?.name ?? (modelId || "Choose model")}</span>
          {model && (
            <span className="model-price">
              {formatPrice(model.promptPrice)} / {formatPrice(model.completionPrice)}
            </span>
          )}
        </button>
      </header>

      <div className="messages" ref={scrollRef}>
        {messages.length === 0 && (
          <div className="chat-empty">
            <h2>What should we build?</h2>
            <p>Describe an app. The agent writes the code, builds it in an in-browser sandbox, and shows it on the right.</p>
            {!hasKey && (
              <button className="btn btn-primary" onClick={props.onOpenSettings}>
                Connect OpenRouter to start
              </button>
            )}
            <div className="suggestions">
              {SUGGESTIONS.map((s) => (
                <button key={s} className="suggestion" onClick={() => setInput(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, i) => (
          <MessageView key={i} message={m} results={results} live={running && i === messages.length - 1} />
        ))}
        {running && messages[messages.length - 1]?.role !== "assistant" && <div className="thinking">Working…</div>}
      </div>

      <footer className="composer">
        <textarea
          value={input}
          placeholder={canSend ? "Describe what to build or change…" : "Starting sandbox…"}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          rows={3}
        />
        <div className="composer-bar">
          <span className="cost" title="Total OpenRouter cost for this project's chat">
            {totalCost > 0 ? `$${totalCost.toFixed(4)} spent` : ""}
          </span>
          {running ? (
            <button className="btn" onClick={props.onStop}>
              Stop
            </button>
          ) : (
            <button className="btn btn-primary" onClick={() => submit()} disabled={!input.trim() || !canSend}>
              Send
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}

function MessageView({ message, results, live }: { message: ChatMessage; results: Map<string, string>; live: boolean }) {
  if (message.role === "tool") return null;
  if (message.role === "user") {
    if (typeof message.content !== "string") return <ScreenshotMessage parts={message.content} />;
    return <div className="msg user">{message.content}</div>;
  }
  if (message.role === "note") return <ClaudeCodeNote content={message.content} actions={message.actions ?? []} />;
  const { content, tool_calls, _meta } = message;
  return (
    <div className="msg assistant">
      {content && <div className="msg-text">{renderMarkdown(content)}</div>}
      {tool_calls?.map((c) => <ToolRow key={c.id} call={c} result={results.get(c.id)} live={live} />)}
      {live && !content && !tool_calls?.length && <div className="thinking">Thinking…</div>}
      {_meta?.error && <div className="msg-error">{_meta.error}</div>}
    </div>
  );
}

/** A message Claude Code posted through the bridge, or a collapsed row of the changes it made. */
function ClaudeCodeNote({ content, actions }: { content: string; actions: string[] }) {
  const [open, setOpen] = useState(false);
  if (content) {
    return (
      <div className="msg note">
        <div className="note-from">
          <span className="note-mark" aria-hidden="true">
            ›_
          </span>
          Claude Code
        </div>
        <div className="msg-text">{renderMarkdown(content)}</div>
      </div>
    );
  }
  const last = actions[actions.length - 1] ?? "";
  return (
    <div className="tool note-activity">
      <button className="tool-head" onClick={() => setOpen(!open)} title="Changes made by Claude Code">
        <span className="note-mark" aria-hidden="true">
          ›_
        </span>
        <span className="tool-label">Claude Code</span>
        <span className="tool-detail">
          {actions.length > 1 ? `${actions.length} changes · ${last}` : last}
        </span>
      </button>
      {open && (
        <ul className="note-actions">
          {actions.map((a, i) => (
            <li key={i}>{a}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

const TOOL_LABELS: Record<string, string> = {
  list_files: "Listed files",
  read_file: "Read",
  write_file: "Wrote",
  edit_file: "Edited",
  delete_file: "Deleted",
  run_command: "Ran",
  get_dev_server_logs: "Checked dev server logs",
  view_preview: "Looked at the preview",
  interact_preview: "Used the preview:",
};

/** A screenshot the agent took of the preview (added automatically after view_preview). */
function ScreenshotMessage({ parts }: { parts: ContentPart[] }) {
  const [big, setBig] = useState(false);
  const images = parts.filter((p): p is Extract<ContentPart, { type: "image_url" }> => p.type === "image_url");
  if (!images.length) return null;
  return (
    <div className="msg screenshot">
      <div className="screenshot-label">Preview screenshot</div>
      {images.map((p, i) => (
        <img
          key={i}
          src={p.image_url.url}
          alt="Screenshot of the preview the agent looked at"
          className={big ? "big" : ""}
          onClick={() => setBig(!big)}
          title={big ? "Click to shrink" : "Click to enlarge"}
        />
      ))}
    </div>
  );
}

function ToolRow({ call, result, live }: { call: ToolCall; result?: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  let detail = "";
  try {
    const args = JSON.parse(call.function.arguments || "{}");
    detail =
      args.path ??
      args.command ??
      (call.function.name === "interact_preview" ? [args.action, args.ref ?? args.selector, args.text].filter(Boolean).join(" ") : "");
  } catch {
    /* still streaming */
  }
  const failed = result != null && /^(Error|Refused)|exit code: (?!0\b)/.test(result);
  const state = result == null ? (live ? "pending" : "cancelled") : failed ? "failed" : "done";
  return (
    <div className={`tool ${state}`}>
      <button className="tool-head" onClick={() => setOpen(!open)} disabled={result == null}>
        <span className="tool-icon">{state === "pending" ? "◌" : state === "failed" ? "!" : "✓"}</span>
        <span className="tool-label">{TOOL_LABELS[call.function.name] ?? call.function.name}</span>
        {detail && <code className="tool-detail">{detail}</code>}
      </button>
      {open && result != null && <pre className="tool-result">{result}</pre>}
    </div>
  );
}

/** Tiny markdown renderer: code fences, inline code, bold, bullet lists. */
function renderMarkdown(text: string): ReactNode {
  const parts = text.split(/```[\w-]*\n?/);
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <pre key={i} className="md-code">
        {part.replace(/\n$/, "")}
      </pre>
    ) : (
      <Fragment key={i}>
        {part
          .split(/\n{2,}/)
          .filter((p) => p.trim())
          .map((para, j) => {
            const lines = para.split("\n");
            if (lines.every((l) => /^\s*([-*]|\d+\.)\s/.test(l))) {
              return (
                <ul key={j}>
                  {lines.map((l, k) => (
                    <li key={k}>{inline(l.replace(/^\s*([-*]|\d+\.)\s/, ""))}</li>
                  ))}
                </ul>
              );
            }
            return <p key={j}>{inline(para)}</p>;
          })}
      </Fragment>
    ),
  );
}

function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((t, i) => {
    if (t.startsWith("`") && t.endsWith("`") && t.length > 1) return <code key={i}>{t.slice(1, -1)}</code>;
    if (t.startsWith("**") && t.endsWith("**") && t.length > 3) return <strong key={i}>{t.slice(2, -2)}</strong>;
    return t;
  });
}
