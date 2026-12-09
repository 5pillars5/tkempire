// TK Empire Service Worker v8
// Freshness rule: pages, data, scripts and styles always come from the network first,
// so every deploy reaches visitors automatically. The cache is only an offline fallback.
// Images and fonts (which rarely change) are served cache-first for speed.
const CACHE = 'tkempire-v8';

const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/about.html',
  '/results.html',
  '/research.html',
  '/learn.html',
  '/dashboard.html',
  '/portfolio.html',
  '/community.html',
  '/recovery.html',
  '/join.html',
  '/empire.js',
  '/manifest.json'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const stale = keys.filter(key => key !== CACHE);
    await Promise.all(stale.map(key => caches.delete(key)));
    await self.clients.claim();
    // Upgrading from an older worker that served stale scripts: reload open tabs once
    // so visitors see the current site without having to refresh themselves.
    if (stale.some(key => key.startsWith('tkempire-'))) {
      const windows = await self.clients.matchAll({ type: 'window' });
      for (const client of windows) {
        try { await client.navigate(client.url); } catch (e) {}
      }
    }
  })());
});

function networkFirst(request, fallback) {
  return fetch(request, { cache: 'no-store' })
    .then(response => {
      if (response && response.status === 200 && response.type === 'basic') {
        const copy = response.clone();
        caches.open(CACHE).then(cache => cache.put(request, copy)).catch(() => {});
      }
      return response;
    })
    .catch(() => caches.match(request).then(cached => cached || fallback()));
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Only manage this site's own files; third-party requests go straight to the network.
  if (url.origin !== self.location.origin) return;

  const isHtml = request.mode === 'navigate' || request.destination === 'document';
  const isLiveData =
    url.pathname.startsWith('/api/') ||
    url.pathname.includes('/data/') ||
    url.pathname.endsWith('.json');

  if (isLiveData) {
    event.respondWith(
      fetch(request, { cache: 'no-store' }).catch(() =>
        new Response(JSON.stringify({ error: 'offline' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    );
    return;
  }

  if (isHtml) {
    event.respondWith(networkFirst(request, () => caches.match('/index.html')));
    return;
  }

  if (request.destination === 'image' || request.destination === 'font') {
    event.respondWith(
      caches.match(request).then(cached => cached || fetch(request).then(response => {
        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(request, copy)).catch(() => {});
        }
        return response;
      }))
    );
    return;
  }

  // Scripts, styles and everything else: always the latest deploy.
  event.respondWith(networkFirst(request, () => Response.error()));
});

self.addEventListener('push', event => {
  const data = event.data ? event.data.json() : {};
  const title = data.title || '⚡ TK Empire Genesis';

  const options = {
    body: data.body || 'New Genesis update available. Open the app to review it.',
    icon: '/assets/img/icon-192.png',
    badge: '/assets/img/favicon-32.png',
    vibrate: [200, 100, 200],
    data: { url: data.url || '/' },
    actions: [
      { action: 'view', title: 'Open Genesis' },
      { action: 'dismiss', title: 'Dismiss' }
    ]
  };

  event.waitUntil(
    self.registration.showNotification(title, options)
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();

  if (event.action === 'view') {
    event.waitUntil(
      clients.openWindow(event.notification.data.url || '/')
    );
  }
});
