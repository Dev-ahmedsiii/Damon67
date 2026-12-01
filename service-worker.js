const CACHE = "Damon-v2";
const ASSETS = [
  "/",
  "/pair",
  "/manifest.json",
  "/service-worker.js"
];

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(ASSETS))
  );
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.map(key => {
          if (key !== CACHE) return caches.delete(key);
        })
      )
    )
  );
});

self.addEventListener("fetch", e => {
  if (e.request.url.includes("/code")) return;
  e.respondWith(
    fetch(e.request).catch(() => caches.match(e.request))
  );
});
