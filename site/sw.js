// Offline copy of the page and engine. Same-origin files: network first, the cached copy when offline.
// The speech model and the speaker model (models/) are cached by app.js (Cache Storage), so they are not handled here.
const SHELL = "hams-shell-v10";
const FILES = ["./", "index.html", "app.css", "app.js", "engine/worker.js", "engine/helper.js",
  "engine/tinyasr.wasm", "engine/tinyasr-relaxed.wasm", "engine/tinyasr-mt.wasm", "engine/tinyasr-mt-relaxed.wasm",
  "engine/tinydam-worker.js", "engine/tinydam.wasm", "engine/tinydam-mt.wasm",
  "fonts/plex-arabic-arabic-400.woff2", "fonts/plex-arabic-arabic-500.woff2", "fonts/plex-arabic-arabic-600.woff2", "fonts/plex-arabic-arabic-700.woff2", "fonts/plex-arabic-latin-400.woff2", "fonts/plex-arabic-latin-600.woff2", "fonts/plex-arabic-latin-700.woff2", "brand/emblem-sage.png", "brand/hams.svg"];
self.addEventListener("install", e => e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== location.origin || new URL(r.url).pathname.startsWith("/api/") || new URL(r.url).pathname.startsWith("/models/")) return;
  e.respondWith(fetch(r).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(SHELL).then(c => c.put(r, copy)); }
    return res;
  }).catch(() => caches.match(r, { ignoreSearch: true }).then(hit => hit || caches.match("index.html"))));
});
