const SHELL_CACHE = 'yidot-shell-v1';

function classifyStrategy(pathname, method) {
  if (method !== 'GET') return 'network_only';
  if (pathname === '/api' || pathname.startsWith('/api/')) return 'network_only';
  if (pathname.startsWith('/assets/')) return 'cache_first';
  return 'network_first';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(['/manifest.webmanifest', '/icon.svg'])),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const strategy = classifyStrategy(url.pathname, req.method);
  if (strategy === 'network_only') {
    // INV-WEB-08: Never cache dynamic API or approval responses.
    return;
  }

  if (strategy === 'cache_first') {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const fresh = await fetch(req);
        if (fresh.ok) {
          cache.put(req, fresh.clone());
        }
        return fresh;
      }),
    );
    return;
  }

  // network_first for HTML navigation shell
  event.respondWith(
    fetch(req)
      .then(async (fresh) => {
        if (fresh.ok) {
          const cache = await caches.open(SHELL_CACHE);
          cache.put(req, fresh.clone());
        }
        return fresh;
      })
      .catch(async () => {
        const cache = await caches.open(SHELL_CACHE);
        const hit = await cache.match(req);
        if (hit) return hit;
        return new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain' } });
      }),
  );
});
