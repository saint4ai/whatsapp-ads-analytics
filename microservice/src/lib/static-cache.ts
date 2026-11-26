// Кэш-политика статики и версионирование service worker (ревью DevOps В4).
//
// Зачем здесь: /sw.js без Cache-Control браузер держит в HTTP-кэше до 24ч — правка воркера
// доезжает до PWA-клиентов с опозданием; имя кэша в воркере было константой — офлайн-оболочка
// и пре-кэш иконок не обновлялись никогда. BUILD_SHA приходит из docker build-arg (make deploy)
// → env контейнера → подстановка при ОТДАЧЕ /sw.js: деплой сам выкатывает новую версию воркера.

import path from 'node:path';

/** Плейсхолдер в public/sw.js, который сервер заменяет на BUILD_SHA при отдаче. */
export const SW_CACHE_PLACEHOLDER = '__BUILD_SHA__';

/**
 * Подставляет версию сборки в исходник service worker.
 * SHA чистится до безопасных символов (попадает в имя Cache Storage и в URL-независимые ключи);
 * пустой/странный SHA → 'dev' (локальный запуск без make deploy).
 */
export function renderSwSource(src: string, sha: string): string {
  const safe = String(sha || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40);
  return src.split(SW_CACHE_PLACEHOLDER).join(safe || 'dev');
}

/**
 * Cache-Control для файлов статики. undefined = заголовок не ставим (кэширование по эвристике
 * браузера, как раньше). Правила:
 *   /sw.js            — no-cache: браузер проверяет воркер при каждом заходе, деплой доезжает сразу;
 *   /admin-sw.js      — no-cache по той же причине (воркер оболочки админки).
 *   /brand/*          — неделя: иконки PWA меняются редко, но НЕ immutable — смена иконки
 *                       доезжает без чистки кэша руками.
 */
export function staticCacheHeader(filePath: string): string | undefined {
  const p = String(filePath);
  const base = path.basename(p);
  if (base === 'sw.js' || base === 'admin-sw.js') return 'no-cache';
  if (p.split(/[\\/]/).includes('brand')) return 'public, max-age=604800';
  return undefined;
}
