/* Офлайн-оболочка: интерфейс открывается мгновенно, данные — из локального кэша. */
const CACHE = "print-parts-v11";
const BASE = self.registration.scope;

const SHELL = [
  "",
  "index.html",
  "styles.css?v=11",
  "app.js?v=11",
  "manifest.webmanifest",
  "icon.svg",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
  "icon-180.png",
].map((path) => new URL(path, BASE).href);

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Кэшируем по одному: если один файл не скачался, остальные всё равно
      // попадут в кэш, и установка не сорвётся.
      await Promise.allSettled(
        SHELL.map(async (url) => {
          try {
            const response = await timeout(fetch(url, { cache: "reload" }), 8000);
            if (response.ok) await cache.put(url, response);
          } catch {}
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

function timeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}
async function networkFirst(request, ms) {
  const cache = await caches.open(CACHE);
  try {
    const response = await timeout(fetch(request), ms);
    if (response && response.ok) cache.put(request, response.clone()).catch(() => {});
    return response;
  } catch {
    return (
      (await cache.match(request)) ||
      (await cache.match(BASE)) ||
      (await cache.match(new URL("index.html", BASE).href)) ||
      Response.error()
    );
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) {
    fetch(request)
      .then((response) => {
        if (response.ok) cache.put(request, response).catch(() => {});
      })
      .catch(() => {});
    return cached;
  }

  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone()).catch(() => {});
    return response;
  } catch {
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  // Страницу обновляем из сети, но не ждём дольше 4 секунд: если сеть
  // зависла, показываем сохранённую копию. Остальные файлы — из кэша.
  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request, 4000));
  } else {
    event.respondWith(cacheFirst(request));
  }
});
