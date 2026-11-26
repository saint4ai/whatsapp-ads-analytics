/* Service worker оболочки админки (ТЗ §4a).
   Кэширует ТОЛЬКО оболочку: страницу админки (network-first, кэш — запасной),
   иконки /brand/* и шрифты Google Fonts (cache-first).
   Запросы /admin/*, /api/* и /webhook* НЕ перехватываются и НЕ кэшируются никогда:
   там данные клиентов и сессия админа. Отдаётся с Cache-Control: no-cache
   (см. static-cache.ts), обновление воркера доезжает при следующем заходе. */
var CACHE = 'admin-shell-v1';
var PRECACHE = [
  '/brand/app/admin/icon-192.png',
  '/brand/app/admin/icon-512.png',
  '/brand/app/admin/icon-512-maskable.png',
  '/brand/app/admin/apple-touch-180.png',
  '/brand/app/admin/favicon-32.png',
  '/brand/app/admin/favicon-16.png',
];
var OFFLINE_HTML = '<!doctype html><html lang="ru"><head><meta charset="utf-8">'
  + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Нет связи</title></head>'
  + '<body><p style="font-family:sans-serif;padding:24px;line-height:1.5">Нет связи. Данные обновятся, когда интернет вернётся.</p></body></html>';

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE)
      .then(function (c) { return c.addAll(PRECACHE); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) { return k === CACHE ? null : caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isNeverCache(url) {
  return url.pathname.indexOf('/admin/') === 0
    || url.pathname.indexOf('/api/') === 0
    || url.pathname.indexOf('/webhook') === 0;
}

function isShellAsset(url) {
  return url.pathname.indexOf('/brand/') === 0
    || url.hostname === 'fonts.googleapis.com'
    || url.hostname === 'fonts.gstatic.com';
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;                  // не-GET — не перехватываем
  var url = new URL(req.url);
  if (isNeverCache(url)) return;                     // данные админки и API — никогда не кэшируем
  if (url.pathname === '/admin-sw.js') return;       // сам воркер — всегда по сети (обновление)
  if (url.pathname === '/sw.js') return;             // воркер клиентского дашборда — не наш
  if (req.mode === 'navigate') { e.respondWith(pageNetFirst(req)); return; }
  if (isShellAsset(url)) { e.respondWith(cacheFirst(req)); return; }
});

// Страница: сеть, при неудаче — кэш, при пустом кэше — офлайн-экран.
// Ключ кэша — адрес без строки запроса; кэшируем только успешный ответ.
function pageKey(req) { var u = new URL(req.url); u.search = ''; return u.toString(); }
function pageNetFirst(req) {
  return fetch(req).then(function (res) {
    if (res && res.ok) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(pageKey(req), copy); });
    }
    return res;
  }).catch(function () {
    return caches.match(pageKey(req)).then(function (hit) {
      if (hit) return hit;
      return new Response(OFFLINE_HTML, {
        status: 503,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    });
  });
}

// Иконки и шрифты: кэш, при промахе — сеть и пополнение кэша
function cacheFirst(req) {
  return caches.match(req).then(function (hit) {
    if (hit) return hit;
    return fetch(req).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); });
      }
      return res;
    });
  });
}
