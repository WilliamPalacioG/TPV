const ROOT = new URL("./", self.location.href);

const PREFIX = "swp-offline:" + ROOT.pathname + ":";

const CACHE = PREFIX + "v2";

const FILES = [ "offline.html", "js/offline.js", "js/offline-store.js", "js/navigation.js", "js/config.js", "css/styles.css", "css/offline.css" ];

const URLS = FILES.map(p => new URL(p, ROOT).href);

self.addEventListener("install", event => event.waitUntil(caches.open(CACHE).then(c => c.addAll(URLS))));

self.addEventListener("activate", event => event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(n => n.startsWith(PREFIX) && n !== CACHE).map(n => caches.delete(n)));
    await self.clients.claim();
})()));

self.addEventListener("fetch", event => {
    const r = event.request, u = new URL(r.url);
    if (r.method !== "GET" || u.origin !== ROOT.origin || !u.pathname.startsWith(ROOT.pathname)) return;
    if (URLS.includes(u.href)) event.respondWith(caches.open(CACHE).then(async c => await c.match(r) || fetch(r))); else if (r.mode === "navigate" && (u.pathname === ROOT.pathname || u.pathname === ROOT.pathname + "index.html")) {
        event.respondWith(fetch(r).catch(() => caches.open(CACHE).then(c => c.match(new URL("offline.html", ROOT).href))));
    }
});
