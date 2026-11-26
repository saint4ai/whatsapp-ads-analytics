// readAdBalance: журнал activities листается от новых к старым и останавливается на странице, где
// нашлось обнуление депозита (иначе вкладка «Баланс кабинета» у Luma грузилась ~20 с — 10+ страниц
// «реклама доставлена»). Расчёт от этого не меняется: старее обнуления события в остаток не идут.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./tenant-fb.ts', () => ({ getFbAccessToken: vi.fn(async () => 'TOKEN') }));

import { readAdBalance } from './ad-balance-fb.ts';

const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
const ev = (event_type: string, event_time: string, x: object) => ({ event_type, event_time, extra_data: JSON.stringify(x) });

let pagesRequested: string[];
beforeEach(() => {
  pagesRequested = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/activities')) {
      const page = new URL(url).searchParams.get('after') ?? '1';
      pagesRequested.push(page);
      const next = (p: string) => `https://graph.facebook.com/v21.0/act_1/activities?fields=x&after=${p}&access_token=TOKEN`;
      if (page === '1') return json({ data: [
        ev('ad_account_billing_charge', '2026-11-01T06:28:22+0000', { new_value: 36043 }),
        ev('funding_event_successful', '2026-11-01T06:28:18+0000', { amount: 65000 }),
        ev('first_delivery_event', '2026-11-01T01:00:00+0000', {}),
      ], paging: { next: next('2') } });
      if (page === '2') return json({ data: [
        ev('first_delivery_event', '2026-10-31T21:00:00+0000', {}),
        ev('ad_account_update_status', '2026-10-31T19:48:10+0000', { new_value: 'Требуется оплата' }),
        ev('ad_account_billing_charge', '2026-10-30T04:20:00+0000', { new_value: 1711 }),
      ], paging: { next: next('3') } });
      return json({ data: [ev('funding_event_successful', '2026-10-27T09:29:00+0000', { amount: 65000 })] });
    }
    if (url.includes('/insights')) return json({ data: [{ spend: '898.24' }] });
    return json({ account_status: 1, balance: '75', currency: 'USD' });
  }));
});

describe('readAdBalance', () => {
  it('листает до страницы с обнулением и останавливается; остаток как в Ads Manager', async () => {
    const s = await readAdBalance('t1', 'act_1');
    expect(pagesRequested).toEqual(['1', '2']);          // страницу 3 не трогаем
    expect(s.remaining.remainingCents).toBe(28882);      // 650 − 360,43 − 0,75
    expect(s.remaining.anchorAt).toBe('2026-10-31T19:48:10+0000');
    expect(s.perDayCents).toBe(12832);
    expect(s.status).toBe(1);
  });

  it('токен не уходит в запрос дважды: из paging.next он вырезается, подставляется свой', async () => {
    await readAdBalance('t1', 'act_1');
    const calls = (fetch as any).mock.calls.map((c: any[]) => String(c[0])).filter((u: string) => u.includes('after=2'));
    expect(calls).toHaveLength(1);
    expect(calls[0].match(/access_token=/g)).toHaveLength(1);
  });
});
