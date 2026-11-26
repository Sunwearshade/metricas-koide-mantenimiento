// Service worker de Métricas de Mantenimiento (:4173).
//
// Red primero: con conexión siempre se usa lo más nuevo del servidor; la copia
// guardada solo se usa si la red falla (la app abre y avisa que no hay conexión).
// NUNCA toca /api: datos, sesión, atención de paros y fotos siempre van al servidor
// (no hay cola de envíos sin conexión, para no registrar nada dos veces ni tarde).
// No guarda respuestas redirigidas (sin sesión el servidor manda a /login).
//
// Cambiar VERSION al publicar cambios en este archivo o en la lista CASCARA.
const VERSION = 'met-2026-11-26-2';
const CACHE = `koide-metricas-${VERSION}`;
const ESPERA_RED_MS = 6000;

const CASCARA = [
  '/login.html', '/login.js', '/acceso.css', '/styles.css', '/pwa.js', '/manifest.webmanifest',
  '/assets/koide-logo-cropped.png', '/assets/koide-logo.png',
  '/assets/pwa/icono.svg', '/assets/pwa/icono-192.png', '/assets/pwa/icono-512.png',
  '/assets/pwa/icono-maskable-512.png', '/assets/pwa/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(CASCARA.map(async (url) => {
      try {
        const r = await fetch(url, { cache: 'reload' });
        if (r.ok && !r.redirected) await c.put(url, r);
      } catch (err) { /* sin red al instalar: se completa al usarse */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const nombres = await caches.keys();
    await Promise.all(nombres.filter((n) => n.startsWith('koide-metricas-') && n !== CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

function conLimite(promesa, ms) {
  return new Promise((resolver, rechazar) => {
    const t = setTimeout(() => rechazar(new Error('tiempo')), ms);
    promesa.then((r) => { clearTimeout(t); resolver(r); }, (err) => { clearTimeout(t); rechazar(err); });
  });
}

function sinConexionHtml() {
  return new Response(
    '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Sin conexión — Métricas</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0F172A;' +
    'font:16px system-ui,Segoe UI,sans-serif;color:#fff;text-align:center;padding:24px}h1{font-size:22px;margin:0 0 10px}' +
    'p{color:#94A3B8;max-width:440px;line-height:1.5}button{margin-top:18px;min-height:52px;padding:0 26px;border:0;border-radius:12px;' +
    'background:#0E7490;color:#fff;font:600 16px inherit}</style></head><body><div><h1>Sin conexión con el servidor</h1>' +
    '<p>Métricas de Mantenimiento necesita conexión para mostrar datos. Revise la red y vuelva a intentar.</p>' +
    '<button onclick="location.reload()">Reintentar</button></div></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function navegacion(req) {
  const url = new URL(req.url);
  try {
    const r = await conLimite(fetch(req), ESPERA_RED_MS);
    if (r.ok && !r.redirected && r.type === 'basic') {
      const c = await caches.open(CACHE);
      await c.put(url.pathname, r.clone());
    }
    return r;
  } catch (err) {
    const c = await caches.open(CACHE);
    return (await c.match(url.pathname)) || sinConexionHtml();
  }
}

async function estatico(req) {
  const c = await caches.open(CACHE);
  try {
    const r = await conLimite(fetch(req), ESPERA_RED_MS);
    if (r.ok && !r.redirected && r.type === 'basic') await c.put(req, r.clone());
    return r;
  } catch (err) {
    const guardada = await c.match(req, { ignoreSearch: true });
    if (guardada) return guardada;
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // datos y sesión: siempre al servidor
  if (req.mode === 'navigate') { e.respondWith(navegacion(req)); return; }
  e.respondWith(estatico(req));
});
