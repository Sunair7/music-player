// Lets the app open without internet. Network first, so updates arrive by themselves.
const CACHE = 'app-v1';
const FILES = ['./', 'index.html', 'style.css', 'lib.js', 'db.js', 'engine.js', 'app.js',
  'analysis.js', 'analyzer.js', 'worker.js', 'mix.js',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })),
  );
});
