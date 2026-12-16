// Publish a built app (contents of dist/) as a figpack figure, straight from
// the browser, using the user's own figpack API key. Same flow as figpack's
// Python uploader (figpack/core/_upload_bundle.py):
//   1. POST /figures/create        -> new figure URL (new on every publish)
//   2. POST /upload (batches)      -> signed URLs, then PUT each file
//   3. upload manifest.json the same way
//   4. POST /figures/finalize
// Figures are not pinned: unpinned figures expire (24h by default) unless
// pinned or renewed in figpack-manage.

const API = "https://figpack-api.figpack.org";
const BUCKET = "figpack-figures";
const BATCH_SIZE = 20;
const CONCURRENCY = 6;

export interface FigpackPublish {
  figureUrl: string; // .../figures/default/<id>/index.html
  title: string;
  createdAt: number;
  expiration: number; // ms since epoch; 0 = never (pinned)
  pinned?: boolean;
  hasSource?: boolean; // app-builder-source.json was uploaded with it
  sourceError?: string; // why the source could not be included
}

/** Project source stored inside each published figure, so it can be imported back. */
export const SOURCE_FILE = "app-builder-source.json";

export interface AppSource {
  format: "app-builder-source";
  version: 1;
  name: string;
  createdAt: string;
  files: Record<string, string>; // path -> text content (no node_modules / dist)
}

interface FigureInfo {
  figureUrl: string;
  status: "uploading" | "completed" | "failed";
  expiration?: number;
  pinned?: boolean;
}

interface ApiResponse {
  success: boolean;
  message?: string;
}

async function call<T extends ApiResponse>(apiKey: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "x-api-key": apiKey },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Could not reach the figpack API (network error).");
  }
  let data: T | null = null;
  try {
    data = (await res.json()) as T;
  } catch {
    /* not JSON */
  }
  if (!res.ok || !data?.success) {
    const msg = data?.message ?? `HTTP ${res.status}`;
    if (res.status === 401 || /api key/i.test(msg)) throw new Error(`figpack: ${msg}. Check your API key in Settings.`);
    throw new Error(`figpack: ${msg}`);
  }
  return data;
}

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html",
  js: "application/javascript",
  mjs: "application/javascript",
  css: "text/css",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  txt: "text/plain",
  csv: "text/csv",
  wasm: "application/wasm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  webm: "video/webm",
  ogg: "audio/ogg",
  wav: "audio/wav",
};

function contentType(path: string): string {
  const ext = path.split("/").pop()!.split(".").pop()!.toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

async function putWithRetry(url: string, path: string, bytes: Uint8Array, retries = 3) {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { method: "PUT", headers: { "Content-Type": contentType(path) }, body: bytes as BlobPart });
    } catch {
      // The browser hides the reason, but if even the first file can't be sent while the
      // figpack API itself works, it is almost always the storage bucket's CORS policy.
      if (attempt >= 1) {
        throw new Error(
          `The storage bucket refused the upload of ${path} from this page (likely CORS). ` +
            `Its CORS policy must allow PUT from ${window.location.origin} with the Content-Type header.`,
        );
      }
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (res.ok) return;
    if (attempt >= retries) throw new Error(`Upload of ${path} failed (HTTP ${res.status})`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
}

/** Get signed URLs for a batch of files and upload them. */
async function uploadBatch(apiKey: string, figureUrl: string, batch: [string, Uint8Array][]) {
  const resp = await call<ApiResponse & { mode?: string; signedUrls?: { relativePath: string; signedUrl: string }[] }>(
    apiKey,
    "/upload",
    { figureUrl, files: batch.map(([relativePath, b]) => ({ relativePath, size: b.length })) },
  );
  if (resp.mode === "client-signed") {
    throw new Error("This figpack bucket needs client-side credentials, which App Builder doesn't support.");
  }
  const urls = new Map((resp.signedUrls ?? []).map((s) => [s.relativePath, s.signedUrl]));
  const queue = [...batch];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const [path, bytes] = item;
      const url = urls.get(path);
      if (!url) throw new Error(`figpack returned no upload URL for ${path}`);
      await putWithRetry(url, path, bytes);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batch.length) }, worker));
}

/**
 * Injected into every published index.html:
 *  - a tiny, faint corner link to this figure's figpack-manage page (pin/renew);
 *  - an expiry gate like figpack's own viewer: the page stays hidden until
 *    ./figpack.json is checked; an expired or deleted figure shows a notice
 *    instead of the app (files stay on the server, so renewing brings it back).
 *    If the check can't complete (no figpack.json, offline, 3 s timeout) the
 *    app is shown normally.
 * The figure URL is derived from the page's own address at view time.
 */
const HEAD_SNIPPET = `<style id="figpack-gate">body{visibility:hidden}</style>`;

const BODY_SNIPPET = `
<script>
(function () {
  var figureUrl = location.origin + location.pathname.replace(/\\/$/, "/index.html");
  var manageUrl = "https://manage.figpack.org/figure?figure_url=" + encodeURIComponent(figureUrl);
  var font = "font-family:system-ui,-apple-system,sans-serif";

  function reveal() {
    var g = document.getElementById("figpack-gate");
    if (g) g.remove();
  }

  function addManageLink() {
    var a = document.createElement("a");
    a.href = manageUrl;
    a.target = "_blank";
    a.rel = "noopener";
    // No title attribute: some browsers render its native tooltip as a blank white box.
    a.setAttribute("aria-label", "Manage this figure on figpack (pin, renew)");
    a.textContent = "figpack";
    a.style.cssText = [
      "all:initial", "position:fixed", "right:6px", "bottom:6px", "z-index:2147483647",
      "font:500 10px/1 system-ui,-apple-system,sans-serif", "letter-spacing:.02em",
      "padding:3px 6px", "border-radius:999px", "cursor:pointer", "text-decoration:none",
      "color:#fff", "background:rgba(0,0,0,.45)", "opacity:.35", "transition:opacity .15s"
    ].join(";");
    a.onmouseenter = a.onfocus = function () { a.style.opacity = "1"; };
    a.onmouseleave = a.onblur = function () { a.style.opacity = ".35"; };
    document.body.appendChild(a);
  }

  function showNotice(title, text, linkText) {
    for (var i = document.body.children.length - 1; i >= 0; i--) {
      var el = document.body.children[i];
      if (el.tagName !== "SCRIPT") el.style.display = "none";
    }
    var box = document.createElement("div");
    box.setAttribute("role", "alert");
    box.style.cssText = "all:initial;position:fixed;inset:0;display:flex;align-items:center;justify-content:center;" +
      "background:#f7f6f3;color:#1f1e1c;z-index:2147483647;" + font;
    var inner = '<div style="max-width:420px;padding:24px;text-align:center;line-height:1.5">' +
      '<div style="font-size:20px;font-weight:600;margin-bottom:6px">' + title + "</div>" +
      '<div style="color:#6f6b63;font-size:14px;margin-bottom:16px">' + text + "</div>";
    if (linkText) {
      inner += '<a href="' + manageUrl + '" target="_blank" rel="noopener" style="display:inline-block;padding:8px 14px;' +
        'border-radius:8px;background:#c8623f;color:#fff;text-decoration:none;font-size:14px;font-weight:500">' +
        linkText + "</a>";
    }
    box.innerHTML = inner + "</div>";
    document.body.appendChild(box);
  }

  var done = false;
  function finish(info) {
    if (done) return;
    done = true;
    // expiration: ms since epoch (or a date string); 0/absent = never; pinned never expires
    var e = info ? info.expiration : 0;
    var n = Number(e);
    var exp = info && info.pinned ? 0 : isFinite(n) ? n : Date.parse(e) || 0;
    if (info && info.deleted) {
      showNotice("This app has been removed", "Its figpack figure was deleted.", null);
    } else if (exp > 0 && Date.now() > exp) {
      showNotice("This app has expired", "Its figpack figure is no longer live. The owner can renew or pin it to bring it back.", "Renew on figpack");
    } else {
      addManageLink();
    }
    reveal();
  }

  setTimeout(function () { finish(null); }, 3000);
  fetch("./figpack.json?cb=" + Date.now(), { cache: "no-store" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(finish, function () { finish(null); });
})();
</script>
`;

const SHIM_MARKER = 'id="figpack-gate"';

export function injectFigpackShim(html: string): string {
  if (html.includes(SHIM_MARKER)) return html;
  const h = html.indexOf("</head>");
  let out = h >= 0 ? html.slice(0, h) + HEAD_SNIPPET + html.slice(h) : HEAD_SNIPPET + html;
  const b = out.lastIndexOf("</body>");
  out = b >= 0 ? out.slice(0, b) + BODY_SNIPPET + out.slice(b) : out + BODY_SNIPPET;
  return out;
}

export async function publishToFigpack(opts: {
  apiKey: string;
  files: Record<string, Uint8Array>; // dist/ contents, paths relative to dist/
  title: string;
  source?: Record<string, string>; // project source files to embed for later import
  onStatus?: (s: string) => void;
}): Promise<FigpackPublish> {
  const { apiKey, title, onStatus } = opts;
  for (const reserved of ["manifest.json", "figpack.json"]) {
    if (opts.files[reserved]) {
      throw new Error(`The build contains ${reserved}, which figpack reserves. Rename or remove it (often public/${reserved}).`);
    }
  }
  const files = { ...opts.files };
  delete files[SOURCE_FILE];
  if (files["index.html"]) {
    files["index.html"] = new TextEncoder().encode(injectFigpackShim(new TextDecoder().decode(files["index.html"])));
  }
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  const sourceBytes = opts.source
    ? new TextEncoder().encode(
        JSON.stringify({
          format: "app-builder-source",
          version: 1,
          name: title,
          createdAt: new Date().toISOString(),
          files: opts.source,
        } satisfies AppSource),
      )
    : null;
  const totalSize = entries.reduce((n, [, b]) => n + b.length, 0) + (sourceBytes?.length ?? 0);

  onStatus?.("Creating figure…");
  const created = await call<ApiResponse & { figure: FigureInfo }>(apiKey, "/figures/create", {
    figpackVersion: "app-builder",
    bucket: BUCKET,
    totalFiles: entries.length + (sourceBytes ? 1 : 0),
    totalSize,
    title: title.slice(0, 200),
  });
  const figure = created.figure;
  const figureUrl = figure.figureUrl;
  let hasSource = false;
  let sourceError: string | undefined;

  if (figure.status !== "completed") {
    let done = 0;
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const batch = entries.slice(i, i + BATCH_SIZE);
      onStatus?.(`Uploading ${Math.min(done + batch.length, entries.length)}/${entries.length}…`);
      await uploadBatch(apiKey, figureUrl, batch);
      done += batch.length;
    }

    // The source goes up on its own, so a server that doesn't accept it yet
    // (older upload allowlist) doesn't block publishing the app itself.
    const uploaded = [...entries];
    if (sourceBytes) {
      onStatus?.("Uploading source…");
      try {
        await uploadBatch(apiKey, figureUrl, [[SOURCE_FILE, sourceBytes]]);
        uploaded.push([SOURCE_FILE, sourceBytes]);
        hasSource = true;
      } catch (err) {
        sourceError = (err as Error)?.message ?? String(err);
      }
    }

    const manifest = {
      timestamp: Date.now() / 1000,
      files: uploaded.map(([path, b]) => ({ path, size: b.length })),
      total_size: uploaded.reduce((n, [, b]) => n + b.length, 0),
      total_files: uploaded.length,
    };
    await uploadBatch(apiKey, figureUrl, [["manifest.json", new TextEncoder().encode(JSON.stringify(manifest, null, 2))]]);

    onStatus?.("Finalizing…");
    await call(apiKey, "/figures/finalize", { figureUrl });
  }

  return {
    figureUrl,
    title,
    createdAt: Date.now(),
    expiration: figure.expiration ?? Date.now() + 24 * 60 * 60 * 1000,
    pinned: figure.pinned ?? false,
    hasSource,
    ...(sourceError ? { sourceError } : {}),
  };
}

/**
 * Accepts a figure URL (".../index.html", ".../<id>/", ".../<id>") or a
 * figpack-manage link (manage.figpack.org/figure?figure_url=...) and returns
 * the figure folder URL with a trailing slash.
 */
export function figureFolderUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("That doesn't look like a URL.");
  }
  const inner = url.searchParams.get("figure_url");
  if (inner) return figureFolderUrl(inner);
  let path = url.pathname.replace(/\/index\.html$/, "/");
  if (!path.endsWith("/")) path += "/";
  return url.origin + path;
}

/** Load the project source embedded in a published figure. */
export async function fetchFigureSource(input: string): Promise<{ source: AppSource; figureUrl: string }> {
  const folder = figureFolderUrl(input);
  let res: Response;
  try {
    res = await fetch(folder + SOURCE_FILE + "?cb=" + Date.now(), { cache: "no-store" });
  } catch {
    throw new Error("Could not reach the figure (network or CORS error).");
  }
  if (res.status === 404 || res.status === 403) {
    throw new Error("This figure has no App Builder source. It was published before source embedding, or by another tool.");
  }
  if (!res.ok) throw new Error(`Could not load the figure's source (HTTP ${res.status}).`);
  let data: AppSource;
  try {
    data = await res.json();
  } catch {
    throw new Error("The figure's source file isn't valid JSON.");
  }
  if (data?.format !== "app-builder-source" || typeof data.files !== "object" || !data.files) {
    throw new Error("The figure's source file isn't in App Builder's format.");
  }
  for (const [path, content] of Object.entries(data.files)) {
    if (typeof content !== "string" || !path || path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`The figure's source contains an invalid file entry: ${path}`);
    }
  }
  return { source: data, figureUrl: folder + "index.html" };
}

/** Current expiration / pinned state (the user may have pinned or renewed it in figpack-manage). */
export async function refreshFigure(apiKey: string, p: FigpackPublish): Promise<FigpackPublish> {
  const resp = await call<ApiResponse & { figure: FigureInfo }>(
    apiKey,
    `/figures/get?figureUrl=${encodeURIComponent(p.figureUrl)}`,
  );
  return { ...p, expiration: resp.figure.expiration ?? p.expiration, pinned: !!resp.figure.pinned };
}

export function manageUrl(figureUrl: string): string {
  return `https://manage.figpack.org/figure?figure_url=${encodeURIComponent(figureUrl)}`;
}

/** e.g. "expires in 23h", "expired", "pinned" */
export function expiryLabel(p: FigpackPublish, now = Date.now()): string {
  if (p.pinned || p.expiration === 0) return "pinned";
  const ms = p.expiration - now;
  if (ms <= 0) return "expired";
  const h = Math.floor(ms / 3_600_000);
  if (h >= 48) return `expires in ${Math.round(h / 24)}d`;
  if (h >= 1) return `expires in ${h}h`;
  return `expires in ${Math.max(1, Math.round(ms / 60_000))}m`;
}
