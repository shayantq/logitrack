// Keep a cache per registered scope so updating one work page leaves other registrations usable.
const scope = new URL(self.registration.scope).pathname.replace(/\/$/, "");
const cachePrefix = `pasineh-${scope.split("/").pop()}-offline-`;
const cacheName = `${cachePrefix}v3`;
const fallbackPage = "/driver-offline.html";
const fallbackScript = "/driver-offline.js";

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([fallbackPage, fallbackScript].map(url => new Request(url, { cache: "reload", credentials: "omit" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(cachePrefix) && name !== cacheName).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== "GET") return;
  if (request.mode === "navigate" && url.pathname.replace(/\/$/, "") === scope) {
    event.respondWith((async () => {
      if (self.navigator.onLine !== false) {
        try {
          const response = await fetch(request, { cache: "no-store" });
          if (response.status < 500) return response;
        } catch { /* use the offline page */ }
      }
      return (await caches.match(fallbackPage, { cacheName })) ?? Response.error();
    })());
  } else if (url.pathname === fallbackScript) {
    event.respondWith(caches.match(fallbackScript, { cacheName }).then(response => response ?? fetch(request)));
  }
});
