const CACHE_NAME = 'viajecontrol-v12';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './seed.js',
  './fx.js',
  './maps.js',
  './budget.js',
  './pdf-export.js',
  './app.js',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Network-first para que las actualizaciones en GitHub Pages lleguen al iPhone automáticamente, con caché para modo offline.
  // cache: 'no-cache' obliga a preguntarle al servidor si hay una versión nueva (si no cambió, responde
  // "sin cambios" y no se descarga de nuevo), así no queda una página vieja guardada por el navegador.
  event.respondWith(
    fetch(event.request.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then((response) => {
        if (response && response.status === 200) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
