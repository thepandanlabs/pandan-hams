// Offline copy of the page and engine. Same-origin files: network first, the cached copy when offline.
// The speech model is cached by app.js (Cache Storage), so it is not handled here.
const SHELL = "hams-shell-v4";
const FILES = ["./", "index.html", "app.css", "app.js", "engine/worker.js", "engine/helper.js",
  "engine/tinyasr.wasm", "engine/tinyasr-relaxed.wasm", "engine/tinyasr-mt.wasm", "engine/tinyasr-mt-relaxed.wasm",
  "fonts/inter-latin-opsz-normal.woff2", "brand/emblem-sage.png", "brand/hams.svg"];
self.addEventListener("install", e => e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== location.origin || new URL(r.url).pathname.startsWith("/api/")) return;
  e.respondWith(fetch(r).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(SHELL).then(c => c.put(r, copy)); }
    return res;
  }).catch(() => caches.match(r, { ignoreSearch: true }).then(hit => hit || caches.match("index.html"))));
});
