// Превью объявления (iframe) и картинка креатива из Graph: что отдаём в браузер, а что нет.
import { describe, it, expect, vi } from 'vitest';
import { extractAdPreviewSrc, isFbAdsImageUrl, resolveFbAdsImage } from './fb-creative-media.ts';

const GOOD = 'https://business.facebook.com/ads/api/preview_iframe.php?d=AQxyz&t=AQabc';
const iframe = (src: string, extra = '') => `<iframe src="${src}" width="400" height="600" scrolling="yes" style="border: none;"${extra}></iframe>`;

describe('extractAdPreviewSrc — какой src можно положить в iframe на странице дашборда', () => {
  it('берёт src из iframe и снимает &amp;', () => {
    const src = extractAdPreviewSrc(iframe('https://business.facebook.com/ads/api/preview_iframe.php?d=AQxyz&amp;t=AQabc'));
    expect(src).toBe(GOOD);
  });

  it('www.facebook.com по тому же пути тоже подходит; одинарные кавычки — тоже', () => {
    expect(extractAdPreviewSrc(`<iframe width="1" src='https://www.facebook.com/ads/api/preview_iframe.php?d=1'></iframe>`))
      .toBe('https://www.facebook.com/ads/api/preview_iframe.php?d=1');
  });

  it.each([
    ['чужой хост', 'https://evil.example/ads/api/preview_iframe.php?d=1'],
    ['хост-двойник (суффикс)', 'https://business.facebook.com.evil.example/ads/api/preview_iframe.php?d=1'],
    ['хост-двойник (префикс)', 'https://evilbusiness.facebook.com/ads/api/preview_iframe.php?d=1'],
    ['соседний поддомен FB', 'https://m.facebook.com/ads/api/preview_iframe.php?d=1'],
    ['другой путь FB', 'https://business.facebook.com/login.php?d=1'],
    ['путь-префикс', 'https://business.facebook.com/ads/api/preview_iframe.php.evil/x'],
    ['http вместо https', 'http://business.facebook.com/ads/api/preview_iframe.php?d=1'],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['логин в адресе', 'https://business.facebook.com@evil.example/ads/api/preview_iframe.php?d=1'],
    ['пароль в адресе', 'https://u:p@business.facebook.com/ads/api/preview_iframe.php?d=1'],
    ['порт', 'https://business.facebook.com:8443/ads/api/preview_iframe.php?d=1'],
    ['обратный слэш', 'https://business.facebook.com\\@evil.example/ads/api/preview_iframe.php?d=1'],
    ['относительная ссылка', '/ads/api/preview_iframe.php?d=1'],
  ])('отвергает: %s', (_name, src) => {
    expect(extractAdPreviewSrc(iframe(src))).toBeNull();
  });

  it('нет iframe / пусто / не строка → null', () => {
    expect(extractAdPreviewSrc('<div>нет превью</div>')).toBeNull();
    expect(extractAdPreviewSrc('<iframe></iframe>')).toBeNull();
    expect(extractAdPreviewSrc('')).toBeNull();
    expect(extractAdPreviewSrc(undefined)).toBeNull();
    expect(extractAdPreviewSrc({ body: GOOD })).toBeNull();
  });

  it('берёт src именно iframe, а не посторонний тег с таким атрибутом', () => {
    expect(extractAdPreviewSrc(`<img src="${GOOD}">`)).toBeNull();
  });
});

describe('isFbAdsImageUrl — ссылки, которые режет EasyList (/ads/image/)', () => {
  it('да: www.facebook.com/ads/image/?d=…', () => {
    expect(isFbAdsImageUrl('https://www.facebook.com/ads/image/?d=AQabc')).toBe(true);
  });
  it.each([
    'https://scontent.xx.fbcdn.net/v/t45.1600-4/1.jpg',
    'https://evil.example/ads/image/?d=1',
    'https://www.facebook.com.evil.example/ads/image/?d=1',
    'https://www.facebook.com/ads/other/?d=1',
    'http://www.facebook.com/ads/image/?d=1',
    '', null, undefined, 42,
  ])('нет: %s', (u) => {
    expect(isFbAdsImageUrl(u as any)).toBe(false);
  });
});

describe('resolveFbAdsImage — адрес fbcdn вместо ссылки с /ads/image/', () => {
  const redirect = (status: number, location?: string) => vi.fn(async () =>
    new Response(null, { status, headers: location ? { location } : {} }));
  const CDN = 'https://scontent.fala4-1.fna.fbcdn.net/v/t45.1600-4/1_n.jpg?oh=00_x&oe=1';

  it('302 на fbcdn → отдаёт адрес fbcdn; редирект сам не идёт', async () => {
    const f = redirect(302, CDN);
    expect(await resolveFbAdsImage('https://www.facebook.com/ads/image/?d=A1', f as any)).toBe(CDN);
    expect(f).toHaveBeenCalledTimes(1);
    expect((f.mock.calls[0] as any[])[1]).toMatchObject({ redirect: 'manual' });
  });

  it('повторный вызов — из кеша, без запроса к FB', async () => {
    const f = redirect(302, CDN);
    const u = 'https://www.facebook.com/ads/image/?d=A2';
    await resolveFbAdsImage(u, f as any);
    await resolveFbAdsImage(u, f as any);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('Location ведёт не на fbcdn → остаётся исходная ссылка', async () => {
    const u = 'https://www.facebook.com/ads/image/?d=A3';
    expect(await resolveFbAdsImage(u, redirect(302, 'https://evil.example/x.jpg') as any)).toBe(u);
    expect(await resolveFbAdsImage(u + '4', redirect(302, 'http://scontent.xx.fbcdn.net/x.jpg') as any)).toBe(u + '4');
    expect(await resolveFbAdsImage(u + '5', redirect(302, 'https://fbcdn.net.evil.example/x.jpg') as any)).toBe(u + '5');
  });

  it('не редирект (200, 403) или сеть упала → исходная ссылка', async () => {
    const u = 'https://www.facebook.com/ads/image/?d=A6';
    expect(await resolveFbAdsImage(u, redirect(200) as any)).toBe(u);
    expect(await resolveFbAdsImage(u + '7', redirect(403) as any)).toBe(u + '7');
    expect(await resolveFbAdsImage(u + '8', (async () => { throw new Error('boom'); }) as any)).toBe(u + '8');
  });

  it('чужие ссылки не трогает и за ними в сеть не ходит', async () => {
    const f = redirect(302, CDN);
    expect(await resolveFbAdsImage('https://evil.example/ads/image/?d=1', f as any)).toBe('https://evil.example/ads/image/?d=1');
    expect(await resolveFbAdsImage('https://scontent.xx.fbcdn.net/v/1.jpg', f as any)).toBe('https://scontent.xx.fbcdn.net/v/1.jpg');
    expect(f).not.toHaveBeenCalled();
  });
});
