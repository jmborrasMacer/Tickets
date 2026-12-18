const CACHE = 'tickets-v25';
const ASSETS = [
  './',
  './index.html',
  './style.css?v=25',
  './app.js',
  './lector.js',
  './sync.js', './bancos.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

// Motor de lectura de tickets (≈6 MB). Se descarga una vez y queda en caché para usarlo sin conexión.
const VENDOR = [
  './vendor/firebase.js',
  './vendor/xlsx.js',
  './vendor/pdf.min.js',
  './vendor/pdf.worker.min.js',
  './vendor/tesseract.min.js',
  './vendor/worker.min.js',
  './vendor/tesseract-core-simd-lstm.wasm.js',
  './vendor/spa.traineddata.gz'
];

// Al instalar se pide siempre a la red ({cache:'reload'}), saltándose la caché HTTP del navegador,
// para no guardar versiones antiguas de los archivos.
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(ASSETS.map((u) => c.add(new Request(u, { cache: 'reload' }))));
    await Promise.allSettled(VENDOR.map((u) => c.add(new Request(u, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function guardar(req, res) {
  if (res && res.ok) {
    const copia = res.clone();
    caches.open(CACHE).then((c) => c.put(req, copia)).catch(() => {});
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  // Motor de lectura (grande y que no cambia): primero la caché.
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => guardar(req, res))));
    return;
  }

  // Resto de la app: primero la red (siempre lo último, revalidando), y sin conexión la copia guardada.
  // Los datos del usuario no pasan por aquí: están en IndexedDB.
  e.respondWith(
    fetch(new Request(req.url, { cache: 'no-cache' }))
      .then((res) => guardar(req, res))
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
  );
});
