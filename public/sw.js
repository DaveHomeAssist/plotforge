// Bump the version when the shell changes so old caches are dropped.
const CACHE_NAME = "plotforge-shell-v2";
const SCOPE_URL = self.registration.scope;
const SHELL_URLS = ["./", "./manifest.webmanifest", "./favicon.svg"].map(path => new URL(path, SCOPE_URL).toString());

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  // Only cache PlotForge's own files. Cross origin requests (GDTF links and
  // similar) pass straight through so the cache cannot grow without limit.
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then(response => response || caches.match(new URL("./", SCOPE_URL).toString()))),
  );
});
