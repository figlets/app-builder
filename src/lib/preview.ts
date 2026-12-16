// Talk to the running app in the preview iframe through the probe injected into every preview
// page (preview-probe.js). Used by App Builder's agent (view_preview / interact_preview) and by
// the Claude Code bridge, so both see the same thing.

import probeSource from "./preview-probe.js?raw";

export const PREVIEW_PROBE_SCRIPT: string = probeSource;

export interface SnapshotItem {
  ref: string;
  role: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  offscreen?: boolean;
  disabled?: boolean;
  checked?: boolean;
  value?: string;
  options?: string[];
}

export interface Snapshot {
  title: string;
  url: string;
  viewport: { w: number; h: number; scrollX: number; scrollY: number; pageHeight: number };
  text: string;
  interactive: SnapshotItem[];
  canvases: { ref: string; x: number; y: number; w: number; h: number }[];
  logs: { level: string; t: number; text: string }[];
}

export interface Screenshot {
  dataUrl: string; // image/jpeg
  width: number;
  height: number;
  viewport: { w: number; h: number };
}

export interface InteractArgs {
  action: "click" | "type" | "select" | "press" | "scroll" | "hover";
  ref?: string;
  selector?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  submit?: boolean;
  deltaX?: number;
  deltaY?: number;
  waitMs?: number;
}

// ---- the preview iframe (registered by PreviewPanel) ----

let frame: HTMLIFrameElement | null = null;
export function setPreviewFrame(el: HTMLIFrameElement | null) {
  frame = el;
}
/** True once the preview iframe is mounted and pointed at the dev server. */
export const previewFrameReady = () => !!frame?.src && !!frame.contentWindow;

let seq = 0;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

window.addEventListener("message", (e) => {
  const d = e.data as { __appBuilderProbe?: string; id?: number; ok?: boolean; result?: unknown; error?: string };
  if (d?.__appBuilderProbe !== "res" || typeof d.id !== "number") return;
  if (!frame || e.source !== frame.contentWindow) return;
  const p = pending.get(d.id);
  if (!p) return;
  pending.delete(d.id);
  clearTimeout(p.timer);
  if (d.ok) p.resolve(d.result);
  else p.reject(new Error(d.error || "The preview reported an error"));
});

/** Send one request to the probe in the preview and wait for its answer. */
export function probe<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
  const win = frame?.contentWindow;
  if (!frame || !win || !frame.src) return Promise.reject(new Error("The preview isn't running yet."));
  let origin = "*";
  try {
    origin = new URL(frame.src).origin;
  } catch {
    /* keep "*" */
  }
  return new Promise<T>((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(
        new Error(
          "The preview didn't answer. It may still be loading or showing a build error; check get_dev_server_logs, " +
            "or reload the preview.",
        ),
      );
    }, timeoutMs);
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
    win.postMessage({ __appBuilderProbe: "req", id, cmd, args }, origin);
  });
}

export const snapshotPreview = () => probe<Snapshot>("snapshot");
export const screenshotPreview = async (maxWidth = 1024): Promise<Screenshot> => {
  const shot = await probe<Screenshot>("screenshot", { maxWidth }, 30_000);
  // Right after a reload (or while the tab is hidden) the viewport can be 0 px tall: the image is empty.
  if (!shot.width || !shot.height || !/^data:image\/[\w.+-]+;base64,./.test(shot.dataUrl))
    throw new Error("the preview has no visible area right now (it may still be loading); try again in a moment");
  return shot;
};
export const interactPreview = (args: InteractArgs) => probe<Snapshot>("interact", args as unknown as Record<string, unknown>, 20_000);

// ---- text form for models ----

export function formatSnapshot(s: Snapshot, opts: { logs?: boolean } = {}): string {
  const lines: string[] = [];
  const v = s.viewport;
  lines.push(`Page: ${s.title || "(untitled)"}  ${s.url}`);
  lines.push(
    `Viewport ${v.w}×${v.h}, scrolled to y=${v.scrollY} of ${v.pageHeight}px` +
      (s.canvases.length ? `; ${s.canvases.length} canvas(es)` : ""),
  );
  lines.push("", "Visible text:", s.text || "(none)");
  lines.push("", `Interactive elements (refs for interact_preview)${s.interactive.length ? "" : ": none"}`);
  for (const it of s.interactive) {
    const bits = [`[${it.ref}] ${it.role} "${it.label}"`];
    if (it.value !== undefined) bits.push(`value="${it.value}"`);
    if (it.checked !== undefined) bits.push(it.checked ? "checked" : "unchecked");
    if (it.options) bits.push(`options: ${it.options.join(" | ")}`);
    if (it.disabled) bits.push("disabled");
    bits.push(`at ${it.x},${it.y} ${it.w}×${it.h}`);
    if (it.offscreen) bits.push("(offscreen)");
    lines.push("- " + bits.join(" "));
  }
  if (s.canvases.length) {
    lines.push("", "Canvases:");
    for (const c of s.canvases) lines.push(`- [${c.ref}] at ${c.x},${c.y} ${c.w}×${c.h}`);
  }
  if (opts.logs !== false && s.logs.length) {
    lines.push("", "Recent console messages:");
    for (const l of s.logs) lines.push(`- ${l.level}: ${l.text}`);
  }
  return lines.join("\n");
}
