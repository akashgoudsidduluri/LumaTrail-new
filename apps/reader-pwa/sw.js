// Offline shell only. User-fetched URLs and pasted text are never cached.
const CACHE = 'lumatrail-reader-shell-v1';
const SHELL = ['./', 'index.html', 'app.js', 'extract.mjs', 'manifest.webmanifest', 'icon.svg', 'icon-128.png'];
self.addEventListener('install', e =>
  e.waitUntil(
    caches
      .open(CACHE)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  ),
);
self.addEventListener('activate', e =>
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))),
);
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return; // user URL fetches go straight out, uncached
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
});
