// PWA de Métricas de Mantenimiento: service worker, aviso sin conexión,
// botón «Instalar app» y aviso de versión nueva. Lo cargan login, dashboard y
// la pantalla del operador. No cambia nada de la app: solo agrega avisos.
//
// Sin conexión NO se guarda nada en cola: la atención de paros, fotos y datos
// necesitan al servidor. El aviso lo dice y desaparece al volver la conexión.
(function () {
  var PING_MS = 20000;
  var enLinea = navigator.onLine !== false;
  var banda = null;

  function estilos() {
    if (document.getElementById('pwa-estilos')) return;
    var s = document.createElement('style');
    s.id = 'pwa-estilos';
    s.textContent =
      '.pwa-banda{position:fixed;left:0;right:0;bottom:0;z-index:9999;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:#FEF3C7;color:#78350F;' +
      'border-top:1px solid #FCD34D;font:500 14px/1.4 system-ui,"Segoe UI",sans-serif;text-align:center}' +
      '.pwa-banda[hidden]{display:none}' +
      '.pwa-flotante{position:fixed;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:9998;display:flex;gap:10px;' +
      'align-items:center;max-width:calc(100vw - 32px);padding:8px 8px 8px 16px;border-radius:14px;background:#0B1222;color:#fff;' +
      'box-shadow:0 10px 30px rgba(0,0,0,.25);font:500 14px system-ui,"Segoe UI",sans-serif}' +
      '.pwa-flotante button{min-height:44px;padding:0 16px;border:0;border-radius:10px;background:#0E7490;color:#fff;' +
      'font:600 14px system-ui,"Segoe UI",sans-serif;cursor:pointer}' +
      '.pwa-flotante .pwa-cerrar{background:transparent;color:#94A3B8;padding:0 10px}' +
      'body.pwa-sin-red .pwa-flotante{bottom:calc(72px + env(safe-area-inset-bottom))}';
    document.head.appendChild(s);
  }

  function pintarBanda() {
    estilos();
    if (!banda) {
      banda = document.createElement('div');
      banda.className = 'pwa-banda';
      banda.setAttribute('role', 'status');
      banda.textContent = 'Sin conexión con el servidor de Métricas. Los datos no se actualizan y no se puede registrar nada hasta que vuelva la conexión.';
      document.body.appendChild(banda);
    }
    banda.hidden = enLinea;
    document.body.classList.toggle('pwa-sin-red', !enLinea);
  }

  async function ping() {
    if (navigator.onLine === false) { fijar(false); return; }
    var ctl = window.AbortController ? new AbortController() : null;
    var t = setTimeout(function () { if (ctl) ctl.abort(); }, 5000);
    try {
      var r = await fetch('/api/health', { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
      fijar(r.status < 500);
    } catch (e) { fijar(false); } finally { clearTimeout(t); }
  }
  function fijar(v) { if (v === enLinea) return; enLinea = v; pintarBanda(); }

  window.addEventListener('online', ping);
  window.addEventListener('offline', function () { fijar(false); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) ping(); });
  setInterval(ping, PING_MS);

  // ---------- Aviso flotante (instalar / versión nueva) ----------
  var flotante = null;
  function mostrarFlotante(texto, boton, alTocar) {
    estilos();
    if (flotante) flotante.remove();
    flotante = document.createElement('div');
    flotante.className = 'pwa-flotante';
    flotante.innerHTML = '<span></span><button type="button" class="pwa-si"></button><button type="button" class="pwa-cerrar" aria-label="Cerrar">✕</button>';
    flotante.querySelector('span').textContent = texto;
    flotante.querySelector('.pwa-si').textContent = boton;
    flotante.querySelector('.pwa-si').addEventListener('click', alTocar);
    flotante.querySelector('.pwa-cerrar').addEventListener('click', function () { flotante.remove(); flotante = null; });
    document.body.appendChild(flotante);
  }

  var aviso = null;
  var instalada = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    aviso = e;
    if (instalada) return;
    mostrarFlotante('Instalar Métricas en este equipo', 'Instalar app', async function () {
      if (!aviso) return;
      aviso.prompt();
      try { await aviso.userChoice; } catch (err) { /* */ }
      aviso = null;
      if (flotante) { flotante.remove(); flotante = null; }
    });
  });
  window.addEventListener('appinstalled', function () { if (flotante) { flotante.remove(); flotante = null; } });

  function registrar() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return; // requiere https (ver PWA en README)
    var teniaControl = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!teniaControl) { teniaControl = true; return; }
      // No se recarga sola: podría haber un formulario a medias (atención de un paro).
      mostrarFlotante('Hay una versión nueva de Métricas.', 'Actualizar', function () { window.location.reload(); });
    });
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function (reg) {
      setInterval(function () { reg.update().catch(function () {}); }, 30 * 60000);
    }).catch(function () { /* sin service worker: la app funciona igual en línea */ });
  }

  function iniciar() { pintarBanda(); registrar(); ping(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
  else iniciar();
})();
