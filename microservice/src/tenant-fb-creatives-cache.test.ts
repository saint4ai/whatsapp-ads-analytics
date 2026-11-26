// Кэш fetchAdCreatives (ТЗ 23.10 п.4): «креативы не прогружаются, слишком долго».
// Проверяем: второй вызов с тем же ad_id НЕ ходит в Meta (мок fetch); ключ кэша включает
// tenantId — тенант B не получает кэш тенанта A; батч, упавший целиком, не кэшируется
// (повторяется при следующем вызове).

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('./lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: vi.fn(async () => ({ id: 't', fbAccessTokenEnc: 'enc', fbAdAccounts: ['act_1'] })) },
    platformSettings: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('./lib/crypto.ts', () => ({ decrypt: vi.fn(() => 'TEST_TOKEN') }));
// resolveFbAdsImage ходит в сеть за редиректом — в тесте отдаём адрес как есть
vi.mock('./lib/fb-creative-media.ts', () => ({
  extractAdPreviewSrc: vi.fn(),
  resolveFbAdsImage: vi.fn(async (u: string) => u),
}));

const jsonRes = (body: any) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });

function creativeAnswer(adIds: string[]) {
  const out: Record<string, any> = {};
  for (const id of adIds) {
    out[id] = { creative: { id: 'cr_' + id, thumbnail_url: 'https://cdn.fb/thumb_' + id + '.jpg', image_url: 'https://cdn.fb/img_' + id + '.jpg', body: 'Primary ' + id } };
  }
  return out;
}

describe('fetchAdCreatives: кэш по (tenantId, adId)', () => {
  beforeEach(() => {
    vi.resetModules();
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('graph.facebook.com')) {
        const ids = String(url).match(/ids=([^&]+)/);
        const list = ids ? decodeURIComponent(ids[1]).split(',') : [];
        return jsonRes(creativeAnswer(list));
      }
      return { ok: false, status: 404, json: async () => null, text: async () => '' };
    });
    (globalThis as any).fetch = fetchMock;
  });

  it('второй вызов с тем же ad_id не ходит в Meta', async () => {
    const { fetchAdCreatives } = await import('./services/tenant-fb.ts');
    const first = await fetchAdCreatives('tenant_A', ['111', '222']);
    expect(first['111'].thumb).toBe('https://cdn.fb/thumb_111.jpg');
    expect((globalThis.fetch as any).mock.calls.length).toBe(1);
    // повтор — из кэша: Meta не дёргается, данные те же
    const second = await fetchAdCreatives('tenant_A', ['111', '222']);
    expect((globalThis.fetch as any).mock.calls.length).toBe(1);
    expect(second['222'].body).toBe('Primary 222');
    // новый ad_id → ровно один новый батч-запрос
    await fetchAdCreatives('tenant_A', ['111', '333']);
    expect((globalThis.fetch as any).mock.calls.length).toBe(2);
    const url2 = (globalThis.fetch as any).mock.calls[1][0] as string;
    expect(url2).toContain('ids=333');
    expect(url2).not.toContain('111');
  });

  it('ключ кэша включает tenantId: тенант B не получает кэш тенанта A', async () => {
    const { fetchAdCreatives } = await import('./services/tenant-fb.ts');
    await fetchAdCreatives('tenant_A', ['111']);
    await fetchAdCreatives('tenant_B', ['111']);
    expect((globalThis.fetch as any).mock.calls.length).toBe(2);
    const urlB = (globalThis.fetch as any).mock.calls[1][0] as string;
    expect(urlB).toContain('ids=111'); // B сходил в Meta сам, кэш A ему не достался
    // повтор A по-прежнему из кэша — ключ не размыт
    await fetchAdCreatives('tenant_A', ['111']);
    expect((globalThis.fetch as any).mock.calls.length).toBe(2);
  });

  it('упавший батч не кэшируется: следующий вызов повторяет запрос', async () => {
    // 403 — фатальный 4xx, fbFetch не ретраит: батч падает сразу
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}), text: async () => 'err' }));
    const { fetchAdCreatives } = await import('./services/tenant-fb.ts');
    await fetchAdCreatives('tenant_A', ['111']);
    expect((globalThis.fetch as any).mock.calls.length).toBe(1);
    await fetchAdCreatives('tenant_A', ['111']);
    expect((globalThis.fetch as any).mock.calls.length).toBe(2);
  });
});
