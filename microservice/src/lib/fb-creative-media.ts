// Медиа креативов Facebook: две чистые проверки URL + развёртка редиректа картинки.
//
// 1) Превью объявления (iframe). Graph /{ad_id}/previews отдаёт HTML `<iframe src="…">` с подписанной
//    ссылкой. Браузеру её отдаём только если хост и путь ровно FB-шные: ответ Graph мы не контролируем,
//    а src ляжет в iframe на нашей странице с cookie-сессией дашборда.
// 2) Картинка `www.facebook.com/ads/image/?d=…`. Это 302 на fbcdn, но сама ссылка попадает под
//    правило EasyList `/ads/image/*$image`: uBlock/AdBlock/AdGuard режут её по умолчанию, и окно
//    креатива остаётся пустым. Адрес fbcdn после редиректа правилом не задет — берём его на сервере.

const PREVIEW_HOSTS = new Set(['business.facebook.com', 'www.facebook.com']);
const PREVIEW_PATH = '/ads/api/preview_iframe.php';

/** `body` из Graph previews (HTML с iframe) → безопасный src или null. */
export function extractAdPreviewSrc(body: unknown): string | null {
  if (typeof body !== 'string') return null;
  const m = body.match(/<iframe\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const raw = m && (m[1] ?? m[2]);
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw.replace(/&amp;/g, '&')); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (!PREVIEW_HOSTS.has(u.hostname) || u.pathname !== PREVIEW_PATH) return null;
  return u.href; // href того, что проверили, а не исходная строка: браузер прочтёт ровно этот адрес
}

/** Ссылка вида https://www.facebook.com/ads/image/?d=… (редирект на fbcdn). */
export function isFbAdsImageUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'www.facebook.com' && u.pathname.startsWith('/ads/image/')
      && !u.username && !u.password && !u.port;
  } catch { return false; }
}

function isFbcdnUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.endsWith('.fbcdn.net') && !u.username && !u.password && !u.port;
  } catch { return false; }
}

const resolved = new Map<string, { url: string; exp: number }>();
const RESOLVE_TTL_MS = 30 * 60_000;
const RESOLVE_MAX = 2000;

/**
 * `/ads/image/?d=…` → прямой адрес fbcdn (из Location). Редирект НЕ идём автоматически: берём заголовок и
 * принимаем его только если он ведёт на *.fbcdn.net (SSRF: сервер ходит лишь на www.facebook.com/ads/image,
 * дальше не уходит). Любая неудача → исходный URL, дашборд покажет его как раньше.
 */
export async function resolveFbAdsImage(url: string, doFetch: typeof fetch = fetch): Promise<string> {
  if (!isFbAdsImageUrl(url)) return url;
  const hit = resolved.get(url);
  if (hit && hit.exp > Date.now()) return hit.url;
  try {
    const res = await doFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
    const loc = res.headers.get('location');
    void res.body?.cancel().catch(() => {});
    if (res.status >= 300 && res.status < 400 && loc && isFbcdnUrl(loc)) {
      if (resolved.size >= RESOLVE_MAX) resolved.clear();
      resolved.set(url, { url: loc, exp: Date.now() + RESOLVE_TTL_MS });
      return loc;
    }
  } catch { /* сеть/таймаут → оставляем исходную ссылку */ }
  return url;
}
