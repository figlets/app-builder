import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { runAgent, type ChatMessage } from "./lib/agent";
import { runtime } from "./lib/runtime";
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
import { fetchFigureSource, publishToFigpack, refreshFigure } from "./lib/figpack";
import { completeOAuthIfPresent, defaultModel, fetchModels, type ModelInfo } from "./lib/openrouter";
import Sidebar from "./components/Sidebar";
import Chat from "./components/Chat";
import PreviewPanel from "./components/PreviewPanel";
import SettingsModal from "./components/SettingsModal";

const UNTITLED = "Untitled app";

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
  const [settingsOpen, setSettingsOpen] = useState<false | "openrouter" | "figpack">(false);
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
    runtime.open(p.id, p.files);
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

  const send = async (text: string) => {
    const cur = projectRef.current;
    if (!cur || running) return;
    if (!settings.apiKey) {
      setSettingsOpen("openrouter");
      return;
    }
    const history: ChatMessage[] = [...cur.messages, { role: "user", content: text }];
    const name = cur.name === UNTITLED && !cur.messages.length ? text.slice(0, 40) : cur.name;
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
      });
      await persist({ messages: final });
      await runtime.syncDependencies().catch(() => {});
      runtime.reloadPreview();
      scheduleSnapshot();
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  const stop = () => abortRef.current?.abort();

  const publish = async () => {
    const cur = projectRef.current;
    if (!cur || publishStatus) return;
    if (!settings.figpackApiKey) {
      setSettingsOpen("figpack");
      return;
    }
    setPublishError(null);
    setPublishStatus("Building…");
    try {
      // Relative base: figures live at .../figures/default/<id>/index.html
      const source = await runtime.snapshot(); // embedded so the figure can be imported back later
      const files = await runtime.buildDist("./");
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
    } catch (err) {
      setPublishError((err as Error)?.message ?? String(err));
    } finally {
      setPublishStatus(null);
    }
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
        hasKey={!!settings.apiKey}
      />
      <Chat
        project={project}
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
      {notice && (
        <div className="toast" role="status" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
    </div>
  );
}
