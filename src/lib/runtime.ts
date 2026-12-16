// Owns the single WebContainer instance: boots it per project, installs
// dependencies, runs the Vite dev server and exposes file/shell helpers
// that the agent's tools call.
import { WebContainer, type FileSystemTree, type WebContainerProcess } from "@webcontainer/api";
import type { FileMap } from "./template";
import { PREVIEW_PROBE_SCRIPT } from "./preview";

export type RuntimeStatus = "idle" | "booting" | "installing" | "starting" | "ready" | "error";

export interface RuntimeState {
  projectId: string | null;
  status: RuntimeStatus;
  message: string;
  previewUrl: string | null;
  buildUrl: string | null;
  building: boolean;
  previewNonce: number; // bump to force the preview iframe to reload
  logs: string; // everything, for the Terminal tab
  activity: string | null; // the sandbox job running now (install, build, command…), if any
  waiting: number; // jobs queued behind it
}

const IGNORED_DIRS = new Set(["node_modules", "dist", ".git", ".vite", ".cache", ".app-builder"]);
// App Builder's own build output, kept apart from the project's dist/ (which agents build into).
const PUBLISH_DIR = ".app-builder/publish";
const BUILD_DIR = ".app-builder/build";
const VITE_BIN = "node_modules/vite/bin/vite.js";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|wav|ogg|zip|gz|tgz|pdf|wasm)$/i;
const MAX_LOG = 200_000;
const DEV_PORT = 5173;
const BUILD_PORT = 4173;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[=>]/g;

/** Append terminal output to a buffer, stripping colors and honoring \r line rewrites. */
export function appendTerminal(buffer: string, chunk: string): string {
  const parts = chunk.replace(ANSI, "").replace(/\r\n/g, "\n").split("\r");
  let buf = buffer + parts[0];
  for (let i = 1; i < parts.length; i++) {
    buf = buf.slice(0, buf.lastIndexOf("\n") + 1) + parts[i];
  }
  return buf;
}

export function normalizePath(p: string): string {
  const clean = p.trim().replace(/^\.?\/+/, "").replace(/\/+$/, "");
  if (!clean || clean.split("/").some((seg) => seg === "..")) {
    throw new Error(`Invalid path: "${p}"`);
  }
  return clean;
}

function toTree(files: FileMap): FileSystemTree {
  const root: FileSystemTree = {};
  for (const [path, contents] of Object.entries(files)) {
    const segs = path.split("/");
    let node = root;
    for (const seg of segs.slice(0, -1)) {
      if (!node[seg]) node[seg] = { directory: {} };
      node = (node[seg] as { directory: FileSystemTree }).directory;
    }
    node[segs[segs.length - 1]] = { file: { contents } };
  }
  return root;
}

function depsKey(pkgJson: string): string {
  try {
    const pkg = JSON.parse(pkgJson);
    return JSON.stringify([pkg.dependencies ?? {}, pkg.devDependencies ?? {}]);
  } catch {
    return pkgJson;
  }
}

class Runtime {
  private wc: WebContainer | null = null;
  private devProc: WebContainerProcess | null = null;
  private buildProc: WebContainerProcess | null = null;
  private gen = 0;
  private queue: Promise<void> = Promise.resolve();
  // Sandbox work (installs, builds, shell commands, dev-server restarts) runs one job at a time.
  private jobs: Promise<unknown> = Promise.resolve();
  // Set while a publish build runs: file writes wait for it, so a build never sees half an edit.
  private writeGate: Promise<void> | null = null;
  private installedDeps = "";
  private devLog = "";
  private listeners = new Set<() => void>();

  state: RuntimeState = {
    projectId: null,
    status: "idle",
    message: "",
    previewUrl: null,
    buildUrl: null,
    building: false,
    previewNonce: 0,
    logs: "",
    activity: null,
    waiting: 0,
  };

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = () => this.state;

  /**
   * Run sandbox work one job at a time (two `npm install`s, or a build and a command, must
   * not overlap). A job queued for a project that has since been switched away is refused.
   */
  private exclusive<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const wc = this.wc;
    this.set({ waiting: this.state.waiting + 1 });
    const job = this.jobs.then(async () => {
      this.set({ waiting: Math.max(0, this.state.waiting - 1), activity: label });
      try {
        if (wc !== this.wc) throw new Error("The project was switched before this could run.");
        return await fn();
      } finally {
        if (this.state.activity === label) this.set({ activity: null });
      }
    });
    this.jobs = job.catch(() => {});
    return job;
  }

  /** Hold file writes (writeFile/remove) until `fn` is done. */
  private async holdingWrites<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    this.writeGate = gate;
    try {
      return await fn();
    } finally {
      if (this.writeGate === gate) this.writeGate = null;
      release();
    }
  }

  private async waitForWrites() {
    while (this.writeGate) await this.writeGate;
  }

  private set(patch: Partial<RuntimeState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  private log(chunk: string) {
    let logs = appendTerminal(this.state.logs, chunk);
    if (logs.length > MAX_LOG) logs = logs.slice(-MAX_LOG);
    this.set({ logs });
  }

  private pipe(proc: WebContainerProcess, alsoDevLog = false) {
    proc.output
      .pipeTo(
        new WritableStream({
          write: (data) => {
            this.log(data);
            if (alsoDevLog) this.devLog = appendTerminal(this.devLog, data).slice(-50_000);
          },
        }),
      )
      .catch(() => {});
  }

  private get container(): WebContainer {
    if (!this.wc) throw new Error("Sandbox is not running yet");
    return this.wc;
  }

  /** Boot a fresh sandbox for this project, install deps, start the dev server. */
  open(projectId: string, files: FileMap): Promise<void> {
    const gen = ++this.gen;
    this.queue = this.queue.then(() => this.doOpen(gen, projectId, files)).catch((err) => {
      if (gen === this.gen) {
        this.set({ status: "error", message: String(err?.message ?? err) });
        this.log(`\n[error] ${err?.message ?? err}\n`);
      }
    });
    return this.queue;
  }

  private async doOpen(gen: number, projectId: string, files: FileMap) {
    if (gen !== this.gen) return;
    this.set({
      projectId,
      status: "booting",
      message: "Starting sandbox…",
      previewUrl: null,
      buildUrl: null,
      building: false,
      logs: "",
    });
    this.devLog = "";
    // Jobs from the previous sandbox may never finish once it's torn down: start a fresh queue.
    this.jobs = Promise.resolve();
    this.writeGate = null;
    this.set({ activity: null, waiting: 0 });
    if (this.wc) {
      this.wc.teardown();
      this.wc = null;
      this.devProc = null;
      this.buildProc = null;
    }
    if (!window.crossOriginIsolated) {
      throw new Error(
        "This page isn't cross-origin isolated, so the in-browser sandbox can't start. " +
          "Reload the page; if this persists, the host must send COOP/COEP headers (see README).",
      );
    }
    const wc = await WebContainer.boot({ coep: "require-corp", workdirName: "app", forwardPreviewErrors: true });
    if (gen !== this.gen) {
      wc.teardown();
      return;
    }
    this.wc = wc;
    // Lets the agents see and use the running app (snapshot, screenshot, interactions).
    await wc.setPreviewScript(PREVIEW_PROBE_SCRIPT).catch((e) => this.log(`[probe not installed: ${e?.message ?? e}]\n`));
    wc.on("server-ready", (port, url) => {
      if (gen !== this.gen) return;
      if (port === BUILD_PORT) this.set({ buildUrl: url });
      else if (port === DEV_PORT) this.set({ previewUrl: url, status: "ready", message: "" });
    });
    wc.on("preview-message", (msg) => {
      const m = msg as { type?: string; message?: string; stack?: string; args?: unknown[] };
      const text =
        m.message ||
        (m.args ?? []).map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") ||
        "";
      const type = (m.type ?? "message").replace(/^PREVIEW_/, "").toLowerCase();
      const line = `[preview ${type}] ${text}${m.stack ? "\n" + m.stack.split("\n").slice(0, 6).join("\n") : ""}\n`;
      this.devLog = (this.devLog + line).slice(-50_000);
      this.log(line);
    });
    wc.on("error", (e) => this.log(`[sandbox error] ${e.message}\n`));

    await wc.mount(toTree(files));
    if (gen !== this.gen) return;
    // One job, so the preview comes up before any commands queued meanwhile.
    await this.exclusive("npm install", async () => {
      await this.install(gen);
      if (gen !== this.gen) return;
      await this.startDevNow();
    });
  }

  private async install(gen: number) {
    const wc = this.container;
    this.set({ status: "installing", message: "Installing dependencies…" });
    this.log("$ npm install\n");
    const proc = await wc.spawn("npm", ["install", "--no-audit", "--no-fund"]);
    this.pipe(proc);
    const code = await proc.exit;
    if (gen !== this.gen) return;
    if (code !== 0) throw new Error(`npm install failed (exit ${code})`);
    this.installedDeps = depsKey(await wc.fs.readFile("package.json", "utf-8"));
  }

  startDev() {
    return this.exclusive("restarting the dev server", () => this.startDevNow());
  }

  private async startDevNow() {
    const wc = this.container;
    // Stop the previous server and wait until it's gone, so the port is free again.
    const old = this.devProc;
    this.devProc = null;
    if (old) {
      old.kill();
      await Promise.race([old.exit, sleep(3000)]);
    }
    this.devLog = "";
    this.set({ status: "starting", message: "Starting dev server…", previewUrl: null });
    // Run Vite's own entry point as a single process: killing `npm run dev` would leave
    // its Vite child running (and holding the port). Fall back to the npm script.
    const viteBin = VITE_BIN;
    const hasVite = await wc.fs.readFile(viteBin, "utf-8").then(() => true, () => false);
    const args = ["--port", String(DEV_PORT), "--strictPort"];
    this.log(hasVite ? `$ vite ${args.join(" ")}\n` : "$ npm run dev\n");
    const proc = hasVite
      ? await wc.spawn("node", [viteBin, ...args])
      : await wc.spawn("npm", ["run", "dev", "--", ...args]);
    this.devProc = proc;
    this.pipe(proc, true);
    proc.exit.then((code) => {
      if (this.devProc === proc) {
        this.log(`\n[dev server exited with code ${code}]\n`);
        this.set({ status: "error", message: "Dev server stopped", previewUrl: null });
      }
    });
  }

  /** Re-run npm install + restart the dev server if package.json deps changed. */
  async syncDependencies() {
    if (!this.wc) return;
    await this.exclusive("npm install", async () => {
      let pkg: string;
      try {
        pkg = await this.container.fs.readFile("package.json", "utf-8");
      } catch {
        return;
      }
      if (depsKey(pkg) === this.installedDeps) return;
      await this.install(this.gen);
      await this.startDevNow();
    });
  }

  // ---- file helpers (used by the agent) ----

  async readFile(path: string): Promise<string> {
    return this.container.fs.readFile(normalizePath(path), "utf-8");
  }

  async writeFile(path: string, content: string) {
    await this.waitForWrites();
    const p = normalizePath(path);
    const dir = p.split("/").slice(0, -1).join("/");
    if (dir) await this.container.fs.mkdir(dir, { recursive: true });
    await this.container.fs.writeFile(p, content);
  }

  async remove(path: string) {
    await this.waitForWrites();
    await this.container.fs.rm(normalizePath(path), { recursive: true, force: true });
  }

  async listFiles(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      const entries = await this.container.fs.readdir(dir || ".", { withFileTypes: true });
      for (const e of entries) {
        const p = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!IGNORED_DIRS.has(e.name)) await walk(p);
        } else {
          out.push(p);
        }
      }
    };
    await walk("");
    return out.sort();
  }

  /** All text files (minus node_modules etc.) for persistence and zip export. */
  async snapshot(): Promise<FileMap> {
    const files: FileMap = {};
    for (const p of await this.listFiles()) {
      if (BINARY_EXT.test(p) || p === "package-lock.json") continue;
      const content = await this.container.fs.readFile(p, "utf-8");
      if (content.length < 1_000_000) files[p] = content;
    }
    return files;
  }

  /** Run a shell command to completion (after any sandbox job ahead of it), returning combined output. */
  async run(command: string, timeoutMs = 120_000): Promise<{ exitCode: number | null; output: string }> {
    const queuedAt = Date.now();
    const ahead = this.state.activity;
    return this.exclusive(`$ ${command}`, async () => {
      const waited = Date.now() - queuedAt;
      const r = await this.runNow(command, timeoutMs);
      if (ahead && waited > 1500) {
        r.output = `[waited for the sandbox to finish: ${ahead}]\n` + r.output;
      }
      return r;
    });
  }

  private async runNow(command: string, timeoutMs: number): Promise<{ exitCode: number | null; output: string }> {
    const wc = this.container;
    this.log(`$ ${command}\n`);
    const proc = await wc.spawn("jsh", ["-c", command], { env: { CI: "1", FORCE_COLOR: "0" } });
    let output = "";
    proc.output
      .pipeTo(
        new WritableStream({
          write: (data) => {
            output = appendTerminal(output, data);
            this.log(data);
          },
        }),
      )
      .catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const exitCode = await Promise.race([proc.exit, timeout]);
    clearTimeout(timer);
    if (exitCode === null) {
      proc.kill();
      output += `\n[killed after ${Math.round(timeoutMs / 1000)}s timeout]`;
    }
    // Vite keeps showing a stale "failed to resolve import" overlay after installs.
    if (exitCode === 0 && /\b(npm|pnpm|yarn)\s+(i|install|add|uninstall|remove|rm)\b/.test(command)) {
      this.reloadPreview();
    }
    return { exitCode, output };
  }

  reloadPreview() {
    this.set({ previewNonce: this.state.previewNonce + 1 });
  }

  getDevLog(): string {
    return this.devLog;
  }

  /**
   * Build for publishing: a snapshot of the source plus a production build served from `base`
   * (e.g. "./" for any sub-path), as raw bytes. Runs as a sandbox job, into App Builder's own
   * folder (not dist/), with file writes held so the snapshot and the build match.
   */
  async buildForPublish(
    base = "./",
    onStart?: () => void,
  ): Promise<{ files: Record<string, Uint8Array>; source: FileMap }> {
    if (!/^(\.\/|\/[\w\-/]*)$/.test(base)) throw new Error(`Invalid base path: ${base}`);
    return this.exclusive("building for publish", () =>
      this.holdingWrites(async () => {
        onStart?.();
        const source = await this.snapshot();
        const { exitCode, output } = await this.runNow(
          `npx vite build --base=${base} --outDir ${PUBLISH_DIR} --emptyOutDir`,
          300_000,
        );
        if (exitCode !== 0) {
          throw new Error(`Build failed (exit ${exitCode ?? "timeout"}). ${output.trim().split("\n").slice(-3).join(" ")}`);
        }
        const fs = this.container.fs;
        const files: Record<string, Uint8Array> = {};
        const walk = async (dir: string, rel: string) => {
          for (const e of await fs.readdir(dir, { withFileTypes: true })) {
            const abs = `${dir}/${e.name}`;
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) await walk(abs, r);
            else files[r] = await fs.readFile(abs);
          }
        };
        await walk(PUBLISH_DIR, "");
        if (!files["index.html"]) throw new Error("The build produced no index.html");
        return { files, source };
      }),
    );
  }

  /** Production build into App Builder's own folder, then serve it with `vite preview` on its own port. */
  async build(): Promise<boolean> {
    this.set({ building: true, buildUrl: null });
    try {
      return await this.exclusive("building", async () => {
        const old = this.buildProc;
        this.buildProc = null;
        if (old) {
          old.kill();
          await Promise.race([old.exit, sleep(3000)]);
        }
        const { exitCode } = await this.runNow(`npx vite build --outDir ${BUILD_DIR} --emptyOutDir`, 300_000);
        if (exitCode !== 0) return false;
        const wc = this.container;
        const args = ["preview", "--outDir", BUILD_DIR, "--port", String(BUILD_PORT), "--strictPort"];
        const hasVite = await wc.fs.readFile(VITE_BIN, "utf-8").then(() => true, () => false);
        const proc = hasVite ? await wc.spawn("node", [VITE_BIN, ...args]) : await wc.spawn("npx", ["vite", ...args]);
        this.buildProc = proc;
        this.pipe(proc);
        return true;
      });
    } finally {
      this.set({ building: false });
    }
  }
}

export const runtime = new Runtime();

// Handy for debugging from the browser console during development.
if (import.meta.env.DEV) (window as unknown as { __runtime: Runtime }).__runtime = runtime;
