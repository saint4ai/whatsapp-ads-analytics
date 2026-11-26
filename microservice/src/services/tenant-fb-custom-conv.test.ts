// fetchCustomConversions: список кастомных конверсий кабинетов для колонок «… (Meta)» дашборда —
// архивные пропускаем, кабинет с ошибкой не роняет остальные, кеш на час.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findUnique: vi.fn(async ({ where }: any) => ({ id: where.id, fbAccessTokenEnc: 'enc', fbAdAccounts: ['act_1', 'act_2'] })) },
    platformSettings: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('../lib/crypto.ts', () => ({ decrypt: () => 'TOKEN' }));

import { fetchCustomConversions } from './tenant-fb.ts';

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
let calls: string[];
beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    if (url.includes('act_2')) return json({ error: { message: 'no access' } }, 403);
    return json({ data: [
      { id: '991', name: 'Записался (CAPI)', custom_event_type: 'SCHEDULE' },
      { id: '167', name: 'Пришёл (CAPI)', custom_event_type: 'PURCHASE' },
      { id: '115', name: 'Записался (CAPI)', custom_event_type: 'OTHER', is_archived: true },
    ] });
  }));
});

describe('fetchCustomConversions', () => {
  it('категории из custom_event_type, архивные пропущены, кабинет с ошибкой не роняет список', async () => {
    const r = await fetchCustomConversions('t-a');
    expect(r).toEqual([
      { id: '991', name: 'Записался (CAPI)', category: 'SCHEDULE' },
      { id: '167', name: 'Пришёл (CAPI)', category: 'PURCHASE' },
    ]);
    expect(calls.filter((u) => u.includes('/customconversions'))).toHaveLength(2);
  });

  it('повторный запрос в течение часа — из кеша, Meta не дёргаем', async () => {
    await fetchCustomConversions('t-b');
    const n = calls.length;
    await fetchCustomConversions('t-b');
    expect(calls.length).toBe(n);
  });
});
