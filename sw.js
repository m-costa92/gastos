// Guarda la app en el celular para que abra sin señal.
// Los gastos no pasan por aquí: su cola está en app.js.
//
// VERSION la cambia sola herramientas/publicar.js. Cuando cambia, el celular baja la
// app nueva completa en segundo plano y la usa la próxima vez que se abre.
const VERSION = '43bfc7567f';
const GUARDADO = 'app-' + VERSION;
const ARCHIVOS = ['./', 'estilo.css', 'config.js', 'app.js', 'manifest.webmanifest', 'iconos/icono-192.png', 'iconos/icono-512.png', 'iconos/icono-iphone.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(GUARDADO)
    .then((c) => c.addAll(ARCHIVOS.map((a) => new Request(a, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((todos) => Promise.all(todos.filter((n) => n.startsWith('app-') && n !== GUARDADO).map((n) => caches.delete(n))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // lo de Google va directo
  const buscado = e.request.mode === 'navigate' ? './' : e.request;
  e.respondWith(caches.open(GUARDADO)
    .then((c) => c.match(buscado, { ignoreSearch: true }))
    .then((r) => r || fetch(e.request)));
});
