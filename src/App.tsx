import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { executeTool, runAgent, type ChatMessage } from "./lib/agent";
import { runtime, type RuntimeStatus } from "./lib/runtime";
import { bridge, type BridgeHandler } from "./lib/bridge";
import { previewFrameReady, probe, type Snapshot } from "./lib/preview";
import {
  deleteProject,
  getProject,
  listProjects,
  loadSettings,
  saveProject,
  saveSettings,
  type Project,
  type ProjectSummary,
  type Settings,
} from "./lib/storage";
import { TEMPLATE_FILES } from "./lib/template";
import { fetchFigureSource, publishToFigpack, refreshFigure, type FigpackPublish } from "./lib/figpack";
import { completeOAuthIfPresent, defaultModel, fetchModels, type ModelInfo } from "./lib/openrouter";
import Sidebar from "./components/Sidebar";
import Chat from "./components/Chat";
import PreviewPanel from "./components/PreviewPanel";
import SettingsModal from "./components/SettingsModal";

const UNTITLED = "Untitled app";

/** Poll the sandbox until it reaches one of `until` (or times out); returns the last status. */
async function waitForSandbox(until: RuntimeStatus[], timeoutMs: number): Promise<RuntimeStatus> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = runtime.getState().status;
    if (until.includes(s) || Date.now() > end) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Wait (up to timeoutMs) until the probe inside the preview page answers and the page has been laid out. */
async function waitForPreviewProbe(timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  let laidOutAt = 0;
  while (Date.now() < end) {
    if (previewFrameReady()) {
      try {
        const snap = await probe<Snapshot>("snapshot", {}, 1500);
        if (snap.viewport.w > 0 && snap.viewport.h > 0) {
          laidOutAt ||= Date.now();
          // Give the app a moment to render something (a blank app still returns after 3 s).
          const empty = !snap.text.trim() && !snap.interactive.length && !snap.canvases.length;
          if (!empty || Date.now() - laidOutAt > 3000) return;
        }
      } catch {
        /* page still loading: the request was lost */
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Compact transcript of a project's chat, for Claude Code's get_chat tool. */
function formatChat(messages: ChatMessage[], limit: number): string {
  const lines: string[] = [];
  const shown = messages.slice(-limit);
  if (shown.length < messages.length) lines.push(`(${messages.length - shown.length} earlier messages omitted)`);
  for (const m of shown) {
    if (m.role === "user") lines.push(`USER: ${m.content}`);
    else if (m.role === "note") {
      if (m.content) lines.push(`CLAUDE CODE: ${m.content}`);
      for (const a of m.actions ?? []) lines.push(`  [Claude Code: ${a}]`);
    }
    else if (m.role === "assistant") {
      if (m.content) lines.push(`AGENT: ${m.content}`);
      for (const c of m.tool_calls ?? []) {
        let detail = "";
        try {
          const a = JSON.parse(c.function.arguments || "{}");
          detail = a.path ?? a.command ?? "";
        } catch {
          /* partial */
        }
        lines.push(`  [${c.function.name}${detail ? ` ${detail}` : ""}]`);
      }
      if (m._meta?.error) lines.push(`  (error: ${m._meta.error})`);
    }
  }
  return lines.join("\n") || "(no messages yet)";
}

/** One-line summary of a bridge tool call that changed something, for the chat's activity row. */
function describeAction(name: string, args: Record<string, unknown>, result: string): string | null {
  switch (name) {
    case "write_file":
      return `Wrote ${args.path}`;
    case "edit_file":
      return `Edited ${args.path}`;
    case "delete_file":
      return `Deleted ${args.path}`;
    case "run_command": {
      const code = /^exit code: (\S+)/.exec(result)?.[1];
      return `Ran ${String(args.command ?? "").slice(0, 200)}${code && code !== "0" ? ` (exit ${code})` : ""}`;
    }
    default:
      return null; // reads and log checks aren't worth showing
  }
}

function newProject(name = UNTITLED): Project {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name,
    createdAt: now,
    updatedAt: now,
    files: { ...TEMPLATE_FILES },
    messages: [],
  };
}

export default function App() {
  const [settings, setSettingsState] = useState<Settings>(loadSettings);
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  const [running, setRunning] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState<false | "openrouter" | "figpack" | "claude">(false);
  const [confirmPublish, setConfirmPublish] = useState<null | ((ok: boolean) => void)>(null);
  const [publishStatus, setPublishStatus] = useState<string | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const rt = useSyncExternalStore(runtime.subscribe, runtime.getState);

  const projectRef = useRef<Project | null>(null);
  projectRef.current = project;
  const abortRef = useRef<AbortController | null>(null);

  const setSettings = useCallback((patch: Partial<Settings>) => {
    setSettingsState((s) => {
      const next = { ...s, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const refreshList = useCallback(async () => setProjects(await listProjects()), []);

  const openProject = useCallback(async (p: Project) => {
    setProject(p);
    return runtime.open(p.id, p.files); // resolves once the dev server is starting
  }, []);

  // ---- startup: OAuth callback, model catalog, projects ----
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;

    completeOAuthIfPresent()
      .then((key) => {
        if (key) {
          setSettings({ apiKey: key });
          setNotice("Connected to OpenRouter.");
        }
      })
      .catch((e) => setNotice(String(e.message ?? e)));

    fetchModels()
      .then((list) => {
        setModels(list);
        setSettingsState((s) => {
          if (s.model && list.some((m) => m.id === s.model)) return s;
          const next = { ...s, model: defaultModel(list) };
          saveSettings(next);
          return next;
        });
      })
      .catch((e) => setModelsError(String(e.message ?? e)));

    (async () => {
      let list = await listProjects();
      if (!list.length) {
        await saveProject(newProject());
        list = await listProjects();
      }
      setProjects(list);
      const p = await getProject(list[0].id);
      if (p) openProject(p);
    })();
  }, [openProject, setSettings]);

  // ---- persistence ----
  const persist = useCallback(
    async (patch: Partial<Project>) => {
      const cur = projectRef.current;
      if (!cur) return;
      const next = { ...cur, ...patch, updatedAt: Date.now() };
      projectRef.current = next;
      setProject(next);
      await saveProject(next);
      refreshList();
    },
    [refreshList],
  );

  const snapshotTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleSnapshot = useCallback(() => {
    clearTimeout(snapshotTimer.current);
    snapshotTimer.current = setTimeout(async () => {
      try {
        const files = await runtime.snapshot();
        await persist({ files });
      } catch {
        /* sandbox restarting */
      }
    }, 400);
  }, [persist]);

  // ---- actions ----
  const handleNew = async () => {
    const p = newProject();
    await saveProject(p);
    await refreshList();
    openProject(p);
  };

  /** Create a new project from the source embedded in a published figure. */
  const handleImport = async (url: string) => {
    const { source, figureUrl } = await fetchFigureSource(url); // throws with a readable message
    const p = newProject(source.name || UNTITLED);
    p.files = source.files;
    p.messages = [
      {
        role: "assistant",
        content: `Imported this project from the figpack figure ${figureUrl} (published ${new Date(source.createdAt).toLocaleString()}). Tell me what you'd like to change.`,
      },
    ];
    await saveProject(p);
    await refreshList();
    openProject(p);
  };

  const handleSelect = async (id: string) => {
    if (running || publishStatus || id === project?.id) return;
    const p = await getProject(id);
    if (p) openProject(p);
  };

  const handleRename = async (id: string, name: string) => {
    const p = id === project?.id ? project : await getProject(id);
    if (!p) return;
    const next = { ...p, name: name.trim() || UNTITLED };
    if (id === project?.id) setProject(next);
    await saveProject(next);
    refreshList();
  };

  const handleDelete = async (id: string) => {
    await deleteProject(id);
    const list = await listProjects();
    setProjects(list);
    if (id === project?.id) {
      if (list.length) {
        const p = await getProject(list[0].id);
        if (p) openProject(p);
      } else {
        handleNew();
      }
    }
  };

  // ---- notes from Claude Code (shown in the chat, saved with it) ----
  // While the built-in agent runs it owns the message list, so notes wait and are added after its turn.
  const agentRunning = useRef(false);
  const noteQueue = useRef<Extract<ChatMessage, { role: "note" }>[]>([]);

  const flushNotes = useCallback(() => {
    const cur = projectRef.current;
    if (!cur || agentRunning.current || !noteQueue.current.length) return;
    const messages = [...cur.messages];
    for (const note of noteQueue.current.splice(0)) {
      const last = messages[messages.length - 1];
      // Consecutive actions collapse into one activity row.
      if (note.actions && !note.content && last?.role === "note" && last.actions && !last.content) {
        messages[messages.length - 1] = { ...last, actions: [...last.actions, ...note.actions].slice(-50) };
      } else {
        messages.push(note);
      }
    }
    persist({ messages });
  }, [persist]);

  const addNote = useCallback(
    (note: { content?: string; actions?: string[] }) => {
      noteQueue.current.push({ role: "note", from: "claude-code", content: note.content ?? "", actions: note.actions });
      flushNotes();
    },
    [flushNotes],
  );

  const send = async (text: string) => {
    const cur = projectRef.current;
    if (!cur || running) return;
    if (!settings.apiKey) {
      setSettingsOpen("openrouter");
      return;
    }
    const history: ChatMessage[] = [...cur.messages, { role: "user", content: text }];
    const named = cur.name !== UNTITLED || cur.messages.some((m) => m.role === "user");
    const name = named ? cur.name : text.slice(0, 40);
    agentRunning.current = true;
    await persist({ messages: history, name });

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    try {
      const final = await runAgent({
        apiKey: settings.apiKey,
        model: settings.model,
        history,
        signal: controller.signal,
        onUpdate: (messages) => {
          if (projectRef.current?.id === cur.id) {
            projectRef.current = { ...projectRef.current, messages };
            setProject(projectRef.current);
          }
        },
        onFilesChanged: scheduleSnapshot,
        vision: models?.find((m) => m.id === settings.model)?.vision,
      });
      await persist({ messages: final });
      // Restarts the dev server only if package.json's dependencies changed. No forced reload:
      // hot reload picks up edits, package installs reload the preview themselves, and reloading
      // after every turn would throw away the app's state (what the user and agent were looking at).
      await runtime.syncDependencies().catch(() => {});
      scheduleSnapshot();
    } finally {
      agentRunning.current = false;
      setRunning(false);
      abortRef.current = null;
      flushNotes();
    }
  };

  const stop = () => abortRef.current?.abort();

  /** Start a fresh conversation; the project's files, preview and publishes stay as they are. */
  const clearChat = async () => {
    const cur = projectRef.current;
    if (!cur || running || !cur.messages.length) return;
    if (!confirm("Clear this chat? The app and its files stay as they are; only the conversation is removed.")) return;
    await persist({ messages: [] });
  };

  /** Returns the new publish, or an error message. */
  const publish = async (): Promise<FigpackPublish | string> => {
    const cur = projectRef.current;
    if (!cur) return "No project is open.";
    if (publishStatus) return "A publish is already in progress.";
    if (!settings.figpackApiKey) {
      setSettingsOpen("figpack");
      return "No figpack API key is set. The user needs to add one in Settings.";
    }
    setPublishError(null);
    // Waits for any sandbox job ahead of it (an install, an agent's command or build) first.
    setPublishStatus(runtime.getState().activity ? "Waiting for the sandbox…" : "Building…");
    try {
      // Relative base: figures live at .../figures/default/<id>/index.html. The source snapshot
      // (embedded so the figure can be imported back later) is taken with the build, edits held.
      const { files, source } = await runtime.buildForPublish("./", () => setPublishStatus("Building…"));
      const pub = await publishToFigpack({
        apiKey: settings.figpackApiKey,
        files,
        title: cur.name,
        source,
        onStatus: setPublishStatus,
      });
      await persist({ files: source, publishes: [...(projectRef.current?.publishes ?? []), pub] });
      if (pub.sourceError) {
        setNotice(`Published, but the source wasn't included, so this figure can't be imported. ${pub.sourceError}`);
      } else {
        setNotice("Published to figpack.");
      }
      return pub;
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      setPublishError(msg);
      return msg;
    } finally {
      setPublishStatus(null);
    }
  };

  // ---- Claude Code bridge: requests from a paired Claude Code session ----
  const depsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const bridgeHandler = useRef<BridgeHandler>(null!);
  bridgeHandler.current = async (method, params) => {
    const busy = running ? "App Builder's own agent is working on this project right now. " : "";
    switch (method) {
      case "status": {
        const cur = projectRef.current;
        const s = runtime.getState();
        return {
          text: [
            `Project: ${cur ? `${cur.name} (id ${cur.id})` : "(none open)"}`,
            `Sandbox: ${s.status}${s.message ? ` (${s.message})` : ""}`,
            `Built-in agent: ${running ? "running" : "idle"}`,
            publishStatus ? `Publishing: ${publishStatus}` : "",
            cur?.publishes?.length ? `Last published: ${cur.publishes[cur.publishes.length - 1].figureUrl}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        };
      }
      case "list_projects": {
        const list = await listProjects();
        const cur = projectRef.current?.id;
        return {
          text: list
            .map((p) => `${p.id}  ${p.name}  (updated ${new Date(p.updatedAt).toLocaleString()})${p.id === cur ? "  [open]" : ""}`)
            .join("\n"),
        };
      }
      case "open_project":
      case "create_project": {
        if (running || publishStatus) return { text: `${busy}Can't switch projects while it is busy.`, isError: true };
        let p: Project | undefined;
        if (method === "open_project") {
          p = await getProject(String(params.id ?? ""));
          if (!p) return { text: `No project with id "${params.id}". Use list_projects.`, isError: true };
        } else {
          p = newProject(String(params.name ?? "").trim() || UNTITLED);
          await saveProject(p);
          await refreshList();
        }
        if (p.id !== projectRef.current?.id || runtime.getState().status === "error") await openProject(p);
        const s = await waitForSandbox(["ready", "error"], 280_000);
        return {
          text: `Opened "${p.name}" (id ${p.id}). Sandbox: ${s}${runtime.getState().message ? ` (${runtime.getState().message})` : ""}`,
          isError: s === "error",
        };
      }
      case "tool": {
        if (!projectRef.current) return { text: "No project is open yet.", isError: true };
        const s = await waitForSandbox(["installing", "starting", "ready", "error"], 60_000);
        if (s === "idle" || s === "booting") return { text: "The sandbox is still starting. Try again shortly.", isError: true };
        const name = String(params.name ?? "");
        const args = (params.args ?? {}) as Record<string, unknown>;
        if (name === "view_preview" || name === "interact_preview") {
          // The preview exists only once the dev server is up (e.g. right after a reload or project switch).
          if ((await waitForSandbox(["ready", "error"], 120_000)) === "ready") await waitForPreviewProbe(20_000);
        }
        const { result, changed, image } = await executeTool(name, JSON.stringify(args));
        const failed = /^(Error|Refused)\b/.test(result);
        const action = failed ? null : describeAction(name, args, result);
        if (action) addNote({ actions: [action] });
        if (changed) {
          scheduleSnapshot();
          // A new dependency in package.json: reinstall and restart the dev server (debounced).
          if (args.path === "package.json" || args.path === "./package.json") {
            clearTimeout(depsTimer.current);
            depsTimer.current = setTimeout(() => runtime.syncDependencies().catch(() => {}), 1500);
          }
        }
        // view_preview's screenshot comes back as a data URL; the bridge sends it to Claude Code as an image.
        const shot = image && /^data:([\w/+.-]+);base64,(.+)$/s.exec(image);
        return {
          text: (busy && changed ? `Note: ${busy}\n` : "") + result,
          isError: failed,
          ...(shot ? { images: [{ mimeType: shot[1], data: shot[2] }] } : {}),
        };
      }
      case "post_message": {
        const text = String(params.text ?? "").trim().slice(0, 8000);
        if (!text) return { text: "Nothing to post: text is empty.", isError: true };
        if (!projectRef.current) return { text: "No project is open yet.", isError: true };
        addNote({ content: text });
        return { text: agentRunning.current ? "Posted (shown after App Builder's agent finishes its turn)." : "Posted." };
      }
      case "get_chat": {
        const limit = Math.min(Math.max(Number(params.limit) || 30, 1), 500);
        return { text: formatChat(projectRef.current?.messages ?? [], limit) };
      }
      case "reload_preview":
        runtime.reloadPreview();
        return { text: "Reloaded the preview." };
      case "publish": {
        const cur = projectRef.current;
        if (!cur) return { text: "No project is open.", isError: true };
        if (!settings.figpackApiKey) {
          setSettingsOpen("figpack");
          return { text: "No figpack API key is set. Ask the user to add one in App Builder's Settings.", isError: true };
        }
        const ok = await new Promise<boolean>((resolve) => setConfirmPublish(() => resolve));
        if (!ok) return { text: "The user declined to publish.", isError: true };
        const res = await publish();
        if (typeof res === "string") return { text: `Publish failed: ${res}`, isError: true };
        addNote({ actions: [`Published to ${res.figureUrl}`] });
        return {
          text: `Published "${cur.name}" to ${res.figureUrl}` + (res.sourceError ? `\n(source not included: ${res.sourceError})` : ""),
        };
      }
      default:
        return { text: `Unknown request "${method}". The bridge may be newer than this App Builder page; reload it.`, isError: true };
    }
  };

  useEffect(() => {
    bridge.setHandler((method, params) => bridgeHandler.current(method, params));
    bridge.resume(); // reconnect after a reload if the user paired earlier
    return () => bridge.setHandler(null);
  }, []);

  const answerPublish = (ok: boolean) => {
    confirmPublish?.(ok);
    setConfirmPublish(null);
  };

  // Pick up pins/renewals made in figpack-manage for the open project's figures.
  const refreshedFor = useRef<string | null>(null);
  useEffect(() => {
    const cur = project;
    if (!cur || refreshedFor.current === cur.id) return;
    refreshedFor.current = cur.id; // once per project open
    if (!cur.publishes?.length || !settings.figpackApiKey) return;
    const recent = cur.publishes.slice(-10);
    Promise.all(recent.map((p) => refreshFigure(settings.figpackApiKey, p).catch(() => p))).then((updated) => {
      if (projectRef.current?.id !== cur.id) return;
      const before = projectRef.current.publishes ?? [];
      const all = before.map((p) => updated.find((u) => u.figureUrl === p.figureUrl) ?? p);
      if (JSON.stringify(all) !== JSON.stringify(before)) persist({ publishes: all });
    });
  }, [project, settings.figpackApiKey, persist]);

  const modelInfo = models?.find((m) => m.id === settings.model);
  const sandboxUp = rt.status !== "idle" && rt.status !== "booting";

  return (
    <div className="app">
      <Sidebar
        projects={projects}
        currentId={project?.id ?? null}
        disabled={running || !!publishStatus}
        onNew={handleNew}
        onImport={handleImport}
        onSelect={handleSelect}
        onRename={handleRename}
        onDelete={handleDelete}
        onSettings={() => setSettingsOpen("openrouter")}
        onClaudeCode={() => setSettingsOpen("claude")}
        hasKey={!!settings.apiKey}
      />
      <Chat
        project={project}
        onClear={clearChat}
        running={running}
        canSend={sandboxUp}
        hasKey={!!settings.apiKey}
        model={modelInfo ?? null}
        modelId={settings.model}
        onSend={send}
        onStop={stop}
        onOpenSettings={() => setSettingsOpen("openrouter")}
      />
      <PreviewPanel
        runtime={rt}
        files={project?.files ?? {}}
        projectName={project?.name ?? "app"}
        publishes={project?.publishes ?? []}
        publishStatus={publishStatus}
        publishError={publishError}
        onPublish={publish}
        onDismissPublishError={() => setPublishError(null)}
      />
      {settingsOpen && (
        <SettingsModal
          settings={settings}
          focus={settingsOpen}
          models={models}
          modelsError={modelsError}
          onChange={setSettings}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {confirmPublish && (
        <div className="modal-backdrop">
          <div className="modal confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
            <header className="modal-header">
              <h2 id="confirm-title">Publish to figpack?</h2>
            </header>
            <section className="settings-section">
              <p className="confirm-text">
                Claude Code wants to publish <strong>{project?.name ?? "this project"}</strong> to figpack with your
                figpack API key. It becomes a new public figure on figures.figpack.org, which expires after 24 hours
                unless you pin or renew it.
              </p>
              <div className="confirm-actions">
                <button className="btn" onClick={() => answerPublish(false)}>
                  Don't publish
                </button>
                <button className="btn btn-primary" autoFocus onClick={() => answerPublish(true)}>
                  Publish
                </button>
              </div>
            </section>
          </div>
        </div>
      )}
      {notice && (
        <div className="toast" role="status" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
    </div>
  );
}
