/* Service worker оболочки клиентского дашборда (ТЗ §7.3).
   Кэширует ТОЛЬКО оболочку: страницу дашборда (network-first, кэш — запасной),
   иконки /brand/* и шрифты Google Fonts (cache-first).
   /api/* и любые не-GET — никогда не перехватываются и не кэшируются: там данные клиента.
   Версия кэша: __BUILD_SHA__ сервер подставляет при отдаче /sw.js (make deploy передаёт
   BUILD_SHA) — новый деплой сам активирует новый воркер и чистит старые кэши. */
var CACHE = 'dash-shell-__BUILD_SHA__';
var PRECACHE = [
  '/brand/app/client/icon-192.png',
  '/brand/app/client/icon-512.png',
  '/brand/app/client/icon-512-maskable.png',
  '/brand/app/client/apple-touch-180.png',
  '/brand/app/client/favicon-32.png',
  '/brand/app/client/favicon-16.png',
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

function isShellAsset(url) {
  return url.pathname.indexOf('/brand/') === 0
    || url.hostname === 'fonts.googleapis.com'
    || url.hostname === 'fonts.gstatic.com';
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;                 // не-GET — не перехватываем
  var url = new URL(req.url);
  if (url.pathname.indexOf('/api/') === 0) return;  // ответы API — никогда не кэшируем
  if (url.pathname === '/sw.js') return;            // сам воркер — всегда по сети (обновление)
  if (req.mode === 'navigate') { e.respondWith(pageNetFirst(req)); return; }
  if (isShellAsset(url)) { e.respondWith(cacheFirst(req)); return; }
});

// Страница: сеть, при неудаче — кэш, при пустом кэше — офлайн-экран
// Ключ кэша — адрес без ?from&to: иначе каждый выбранный период копит свою копию страницы.
// Кэшируем только успешный ответ: страница ошибки не должна стать «офлайн-версией».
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
