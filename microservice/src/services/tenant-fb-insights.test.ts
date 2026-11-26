// fetchInsights и необязательные поля (instagram_profile_follow): новая метрика не имеет права уронить
// всю FB-статистику. Meta отклонила поле (HTTP 400) → повторяем без него и отдаём остальные метрики;
// чужие ошибки (401, 400 без необязательных полей) не маскируем.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: vi.fn(async () => ({ id: 't1', fbAccessTokenEnc: 'enc', fbAdAccounts: ['act_111'] })) },
    platformSettings: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('../lib/crypto.ts', () => ({ decrypt: () => 'TOKEN' }));

import { fetchInsights } from './tenant-fb.ts';

const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const ROW = { ad_id: '1', spend: '10', date_start: '2026-10-20' };

let insightCalls: string[];
function stubGraph(onInsights: (url: string) => Response) {
  insightCalls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (!url.includes('/insights')) return json({ name: 'Каб A' }); // имя кабинета
    insightCalls.push(decodeURIComponent(url));
    return onInsights(url);
  }));
}

const BASE = ['ad_id', 'spend'];
const params = (fields: string[]) => ({ level: 'ad' as const, dateFrom: '2026-10-20', dateTo: '2026-10-29', fields });

beforeEach(() => vi.unstubAllGlobals());

describe('fetchInsights: необязательные поля', () => {
  it('поле принято → один запрос, поле в нём есть', async () => {
    stubGraph(() => json({ data: [{ ...ROW, instagram_profile_follow: '7' }] }));
    const rows = await fetchInsights('t1', params([...BASE, 'instagram_profile_follow']));
    expect(rows).toHaveLength(1);
    expect(rows[0].instagram_profile_follow).toBe('7');
    expect(insightCalls).toHaveLength(1);
    expect(insightCalls[0]).toContain('instagram_profile_follow');
  });

  it('Meta отклонила поле (400) → повтор без него, остальные метрики на месте', async () => {
    stubGraph((url) => url.includes('instagram_profile_follow')
      ? json({ error: { message: '(#100) instagram_profile_follow is not valid for fields param', code: 100 } }, 400)
      : json({ data: [ROW] }));
    const rows = await fetchInsights('t1', params([...BASE, 'instagram_profile_follow']));
    expect(rows).toHaveLength(1);
    expect(rows[0].spend).toBe('10');
    expect(insightCalls).toHaveLength(2);
    expect(insightCalls[1]).not.toContain('instagram_profile_follow');
    expect(insightCalls[1]).toContain('fields=ad_id,spend');
  });

  it('400 без необязательных полей — ошибка наружу, без повтора', async () => {
    stubGraph(() => json({ error: { message: 'bad', code: 100 } }, 400));
    await expect(fetchInsights('t1', params(BASE))).rejects.toThrow('HTTP 400');
    expect(insightCalls).toHaveLength(1);
  });

  it('не 400 (протухший токен 401) — ошибка наружу, не маскируем повтором', async () => {
    stubGraph(() => json({ error: { message: 'token expired', code: 190 } }, 401));
    await expect(fetchInsights('t1', params([...BASE, 'instagram_profile_follow']))).rejects.toThrow('HTTP 401');
    expect(insightCalls).toHaveLength(1);
  });
});
