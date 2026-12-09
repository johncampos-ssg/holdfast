// Holdfast service worker: alerts (Web Push) and a tiny offline shell. Live data is never cached.
const SHELL = "holdfast-shell-v1";
const FILES = ["/", "/app.css", "/app.js", "/charts.js", "/scene.js", "/icon.svg", "/icon-192.png"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  // Network first, so a new version shows at once; the cache only covers an unreachable bridge.
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && FILES.includes(u.pathname)) { const c = r.clone(); caches.open(SHELL).then((ca) => ca.put(e.request, c)); } return r; })
    .catch(() => caches.match(e.request).then((r) => r || caches.match("/"))));
});
self.addEventListener("push", (e) => {
  let d = {}; try { d = e.data.json(); } catch { d = { title: "Holdfast", body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "Holdfast", { body: d.body, tag: d.tag, renotify: !!d.tag, icon: "/icon-192.png", badge: "/icon-192.png", data: { url: d.url || "/" }, ...(d.image && { image: d.image }) }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((cs) => { const c = cs.find((x) => "focus" in x); return c ? c.focus() : self.clients.openWindow(e.notification.data?.url || "/"); }));
});
