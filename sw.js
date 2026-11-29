/* Hop : service worker. Réseau d'abord, cache en secours pour les fichiers de l'appli. */
const VERSION = 'hop-v4';
const SHELL = ['./', 'index.html', 'app.js', 'styles.css', 'manifest.webmanifest',
  'vendor/leaflet.js', 'vendor/leaflet.css', 'vendor/mqtt.min.js',
  'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req.url, { cache: 'no-cache' }).then(res => {   // toujours revalider : une mise à jour arrive tout de suite
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req.url, copy)); }
      return res;
    }).catch(() => caches.match(req.url, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    if (cs.length) return cs[0].focus();
    return self.clients.openWindow('./index.html');
  }));
});
