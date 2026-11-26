// fetchAdPreviewSrc: превью объявления для окна креатива. Токен FB общий на всех клиентов, поэтому
// главное здесь — объявление чужого кабинета превью не отдаёт.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: vi.fn(async () => ({ id: 't1', fbAccessTokenEnc: 'enc', fbAdAccounts: ['act_111'] })) },
    platformSettings: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('../lib/crypto.ts', () => ({ decrypt: () => 'TOKEN' }));

import { fetchAdPreviewSrc } from './tenant-fb.ts';

const SRC = 'https://business.facebook.com/ads/api/preview_iframe.php?d=AQxyz&t=AQabc';
const previewBody = (src = SRC) => ({ data: [{ body: `<iframe src="${src.replace(/&/g, '&amp;')}" width="400" height="600"></iframe>` }] });
const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

let calls: string[];
function stubGraph(opts: { account?: string; preview?: unknown; previewStatus?: number; accountStatus?: number }) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    if (url.includes('/previews')) return json(opts.preview ?? previewBody(), opts.previewStatus ?? 200);
    return json({ account_id: opts.account ?? '111' }, opts.accountStatus ?? 200);
  }));
}

beforeEach(() => vi.unstubAllGlobals());

describe('fetchAdPreviewSrc', () => {
  it('объявление из кабинета тенанта → src превью; формат MOBILE_FEED_STANDARD', async () => {
    stubGraph({});
    expect(await fetchAdPreviewSrc('t1', '1001')).toBe(SRC);
    expect(calls.find(u => u.includes('/previews'))).toContain('ad_format=MOBILE_FEED_STANDARD');
  });

  it('повтор по тому же объявлению — из кеша, FB не дёргаем', async () => {
    stubGraph({});
    await fetchAdPreviewSrc('t1', '1002');
    const n = calls.length;
    expect(await fetchAdPreviewSrc('t1', '1002')).toBe(SRC);
    expect(calls.length).toBe(n);
  });

  it('объявление ЧУЖОГО кабинета → null, превью даже не запрашиваем', async () => {
    stubGraph({ account: '999' });
    expect(await fetchAdPreviewSrc('t1', '1003')).toBeNull();
    expect(calls.some(u => u.includes('/previews'))).toBe(false);
  });

  it('FB вернул iframe с чужим src → null', async () => {
    stubGraph({ preview: previewBody('https://evil.example/ads/api/preview_iframe.php?d=1') });
    expect(await fetchAdPreviewSrc('t1', '1004')).toBeNull();
  });

  it('у объявления нет превью → null', async () => {
    stubGraph({ preview: { data: [] } });
    expect(await fetchAdPreviewSrc('t1', '1005')).toBeNull();
  });

  it('ошибка FB → исключение (хендлер ответит 502), в кеш не пишем', async () => {
    stubGraph({ previewStatus: 400 });
    await expect(fetchAdPreviewSrc('t1', '1006')).rejects.toThrow(/FB HTTP 400/);
    stubGraph({});
    expect(await fetchAdPreviewSrc('t1', '1006')).toBe(SRC);
  });
});
