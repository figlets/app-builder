// Connection to a Claude Code session through the local app-builder-bridge
// (bridge/app-builder-bridge.mjs). The user opts in by pasting a pairing code
// ("<port>-<secret>") that Claude Code shows; we then open
// ws://127.0.0.1:<port>, prove we know the secret, and answer the bridge's
// requests with `handler`. Requests only ever flow from the bridge to us.

export type BridgeStatus = "off" | "connecting" | "connected" | "error";

export interface BridgeState {
  status: BridgeStatus;
  message: string; // shown under the status
  code: string; // the pairing code in use (also remembered across reloads)
  activity: string; // last thing Claude Code did, e.g. "wrote src/App.tsx"
  mismatch: boolean; // connected, but the bridge and this page speak different protocol versions
}

export interface BridgeResult {
  text: string;
  isError?: boolean;
  // Optional images (e.g. a preview screenshot). Bridges older than 0.3.0 ignore this field.
  images?: { data: string; mimeType: string }[]; // base64, no data: prefix
}

export type BridgeHandler = (method: string, params: Record<string, unknown>) => Promise<BridgeResult>;

const STORAGE_KEY = "app-builder:claude-code-bridge";
// The bridge↔tab message protocol this page speaks (PROTOCOL in bridge/app-builder-bridge.mjs).
const PROTOCOL = 1;
export const PLUGIN_UPDATE_COMMAND = "claude plugin update app-builder@figlets";

/** What to tell the user about the bridge's version, from its welcome message. */
export function bridgeVersionMessage(protocol: unknown, version: unknown): { ok: boolean; message: string } {
  const p = Number(protocol);
  const v = typeof version === "string" && version ? ` (bridge ${version})` : "";
  if (!Number.isFinite(p) || p < PROTOCOL)
    return {
      ok: false,
      message:
        `Connected, but this Claude Code bridge${v} is older than this page. Update it with ` +
        `"${PLUGIN_UPDATE_COMMAND}" and restart Claude Code.`,
    };
  if (p > PROTOCOL)
    return { ok: false, message: `Connected, but the Claude Code bridge${v} is newer than this page. Reload the page.` };
  return { ok: true, message: `Claude Code can now work on the open project.${v}` };
}
const CODE_RE = /^\s*(\d{4,5})-([a-z0-9]{6,64})\s*$/i;
const RETRY_FOR_MS = 2 * 60_000; // keep retrying this long after an unexpected drop

export function parsePairingCode(code: string): { port: number; secret: string } | null {
  const m = CODE_RE.exec(code);
  if (!m) return null;
  const port = Number(m[1]);
  return port >= 1024 && port <= 65535 ? { port, secret: m[2] } : null;
}

function describe(method: string, params: Record<string, unknown>): string {
  if (method !== "tool") return method.replace(/_/g, " ");
  const name = String(params.name ?? "");
  const args = (params.args ?? {}) as Record<string, unknown>;
  switch (name) {
    case "read_file":
      return `read ${args.path}`;
    case "write_file":
      return `wrote ${args.path}`;
    case "edit_file":
      return `edited ${args.path}`;
    case "delete_file":
      return `deleted ${args.path}`;
    case "run_command":
      return `ran ${String(args.command ?? "").slice(0, 60)}`;
    default:
      return name.replace(/_/g, " ");
  }
}

class BridgeClient {
  private ws: WebSocket | null = null;
  private handler: BridgeHandler | null = null;
  private listeners = new Set<() => void>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryUntil = 0;
  private wanted = false; // the user wants to be connected

  state: BridgeState = { status: "off", message: "", code: "", activity: "", mismatch: false };

  constructor() {
    try {
      this.state.code = localStorage.getItem(STORAGE_KEY) ?? "";
    } catch {
      /* storage unavailable */
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = () => this.state;

  private set(patch: Partial<BridgeState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  setHandler(h: BridgeHandler | null) {
    this.handler = h;
  }

  /** Reconnect with the remembered code (after a reload), retrying briefly. */
  resume() {
    if (this.state.code && !this.ws) {
      this.retryUntil = Date.now() + 15_000;
      this.connect(this.state.code);
    }
  }

  /** Connect with a pairing code from Claude Code. */
  connect(code: string) {
    const parsed = parsePairingCode(code);
    if (!parsed) {
      this.set({ status: "error", message: "That doesn't look like a pairing code (it looks like 51735-abc123…)." });
      return;
    }
    this.wanted = true;
    clearTimeout(this.retryTimer);
    this.closeSocket();
    const normalized = code.trim();
    try {
      localStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      /* storage unavailable */
    }
    this.set({ status: "connecting", message: `Connecting to 127.0.0.1:${parsed.port}…`, code: normalized, mismatch: false });

    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${parsed.port}`);
    } catch (err) {
      this.set({ status: "error", message: String((err as Error)?.message ?? err) });
      return;
    }
    this.ws = ws;
    let welcomed = false;
    let rejected = "";

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "hello", secret: parsed.secret, href: location.href, version: PROTOCOL }));
    };

    ws.onmessage = (ev) => {
      let msg: {
        type?: string;
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        reason?: string;
        protocol?: unknown;
        version?: unknown;
      };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "welcome") {
        welcomed = true;
        this.retryUntil = 0;
        const check = bridgeVersionMessage(msg.protocol, msg.version);
        this.set({ status: "connected", message: check.message, mismatch: !check.ok });
      } else if (msg.type === "rejected") {
        rejected = msg.reason ?? "Rejected by the bridge.";
      } else if (msg.type === "request" && welcomed && typeof msg.id === "number") {
        this.handle(ws, msg.id, msg.method ?? "", msg.params ?? {});
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return; // superseded
      this.ws = null;
      if (!this.wanted) return;
      if (rejected || ev.code === 4001) {
        this.wanted = false;
        this.set({ status: "error", message: rejected || "Wrong pairing code." });
        return;
      }
      if (ev.code === 4002) {
        this.wanted = false;
        this.set({ status: "off", message: "Another App Builder tab connected to this Claude Code session." });
        return;
      }
      if (welcomed) this.retryUntil = Date.now() + RETRY_FOR_MS;
      if (Date.now() < this.retryUntil) {
        this.set({
          status: "connecting",
          message: welcomed ? "Connection lost. Reconnecting…" : "Waiting for Claude Code…",
        });
        this.retryTimer = setTimeout(() => this.wanted && this.connect(normalized), 3000);
      } else {
        this.wanted = false;
        this.set({
          status: "error",
          message: welcomed
            ? "Disconnected. If the Claude Code session ended, start it again and paste its new pairing code."
            : "Couldn't reach the bridge. Check that Claude Code is running with the app-builder MCP server, " +
              "that the code is current, and that the browser was allowed to connect to this device.",
        });
      }
    };
  }

  disconnect() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.closeSocket();
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* storage unavailable */
    }
    this.set({ status: "off", message: "", code: "", activity: "", mismatch: false });
  }

  private closeSocket() {
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close(1000, "Disconnected by the user");
  }

  private async handle(ws: WebSocket, id: number, method: string, params: Record<string, unknown>) {
    let reply: { type: "response"; id: number; result?: BridgeResult; error?: string };
    try {
      if (!this.handler) throw new Error("App Builder is still starting. Try again in a moment.");
      this.set({ activity: describe(method, params) });
      reply = { type: "response", id, result: await this.handler(method, params) };
    } catch (err) {
      reply = { type: "response", id, error: String((err as Error)?.message ?? err) };
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
  }
}

export const bridge = new BridgeClient();
