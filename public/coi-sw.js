// Cross-origin isolation for static hosts that can't set response headers
// (e.g. GitHub Pages). WebContainers need SharedArrayBuffer, which needs the
// page to be served with COOP/COEP. This service worker adds those headers to
// the site's own responses. index.html registers it and reloads once.
//
// /webcontainer/connect/* (the relay page for opening previews in a new tab)
// is left without COOP/COEP because it needs window.opener.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // only our own files

  event.respondWith(
    fetch(request).then((response) => {
      if (response.status === 0) return response; // opaque
      const headers = new Headers(response.headers);
      if (!url.pathname.includes("/webcontainer/connect/")) {
        headers.set("Cross-Origin-Embedder-Policy", "require-corp");
        headers.set("Cross-Origin-Opener-Policy", "same-origin");
      }
      headers.set("Cross-Origin-Resource-Policy", "same-origin");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }),
  );
});
