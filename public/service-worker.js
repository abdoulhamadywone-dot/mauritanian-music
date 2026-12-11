const CACHE_NAME = "mauritanian-music-shell-v3";
const APP_SHELL = ["/", "/manifest.webmanifest", "/favicon.svg"];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(key => key.startsWith("mauritanian-music-") && key !== CACHE_NAME)
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  // Never cache catalogue, account, upload, or audio API responses.
  if (url.pathname.startsWith("/api/")) return;
  // Public share pages (/t/…, /a/…) are their own documents, not the app
  // shell: leave them to the network so they never replace the cached "/".
  if (/^\/[ta]\//.test(url.pathname)) return;

  // Always ask the server first for the document so a new release is visible
  // on the next navigation; use the cached shell only when offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request, { cache: "no-cache" })
        .then(response => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put("/", copy));
          }
          return response;
        })
        .catch(async () => (await caches.match("/")) || Response.error())
    );
    return;
  }

  const isAppAsset = ["script", "style", "image", "font"].includes(request.destination);
  if (!isAppAsset) return;

  // Network-first keeps the installed app current; cached assets are an
  // offline fallback, not a reason to serve an older release while online.
  event.respondWith(
    fetch(request, { cache: "no-cache" }).then(response => {
      if (response.ok && response.type === "basic") {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
      }
      return response;
    }).catch(async () => (await caches.match(request)) || Response.error())
  );
});
