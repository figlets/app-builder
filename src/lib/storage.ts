// Projects (files + chat history) live in IndexedDB; settings in localStorage.
import type { FileMap } from "./template";
import type { ChatMessage } from "./agent";
import type { FigpackPublish } from "./figpack";

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  files: FileMap;
  messages: ChatMessage[];
  publishes?: FigpackPublish[]; // every figpack publish, oldest first
}

export type ProjectSummary = Pick<Project, "id" | "name" | "createdAt" | "updatedAt">;

const DB_NAME = "app-builder";
const STORE = "projects";

let dbPromise: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(STORE, { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const req = fn(d.transaction(STORE, mode).objectStore(STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const all = await tx<Project[]>("readonly", (s) => s.getAll());
  return all
    .map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getProject(id: string): Promise<Project | undefined> {
  return tx<Project | undefined>("readonly", (s) => s.get(id));
}

export async function saveProject(p: Project): Promise<void> {
  await tx("readwrite", (s) => s.put(p));
}

export async function deleteProject(id: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(id));
}

// ---- settings ----

export interface Settings {
  apiKey: string;
  model: string; // empty = pick the default once the model list loads
  figpackApiKey: string;
}

const DEFAULT_SETTINGS: Settings = {
  apiKey: "",
  model: "",
  figpackApiKey: "",
};

const SETTINGS_KEY = "app-builder:settings";

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const { apiKey = "", model = "", figpackApiKey = "" } = JSON.parse(raw);
      return { ...DEFAULT_SETTINGS, apiKey, model, figpackApiKey };
    }
  } catch {
    /* storage unavailable */
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(s: Settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}
