// Крон алерта о депозите: пишет ОТ номера клиента в общий чат, поэтому проверяем границы поведения —
// выключенный конфиг ничего не трогает, ночью не шлём, упавшая отправка не «съедает» алерт,
// текст уходит ровно в настроенную группу (у номера клиента есть и внутренние группы салона).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const tenants: any[] = [];
const update = vi.fn(async (_args: any) => ({}));
vi.mock('../lib/prisma.ts', () => ({ prisma: { tenant: { findMany: vi.fn(async () => tenants), update: (args: any) => update(args) } } }));
vi.mock('../services/tenant-fb.ts', () => ({ getFbAccessToken: vi.fn(async () => 'TOKEN') }));
const sendText = vi.fn(async (_instance: string, _to: string, _text: string): Promise<unknown> => ({ key: { id: 'x' } }));
vi.mock('../services/evolution-client.ts', () => ({ evolution: { sendText: (i: string, to: string, t: string) => sendText(i, to, t) } }));

import { runAdBalanceCheck } from './ad-balance-alert.ts';

const GROUP = '120363428813379428@g.us';
const cfg = (over: any = {}) => ({ enabled: true, adAccount: 'act_1171218315159664', instance: 'luma_9b536a', groupJid: GROUP, thresholdUsd: 200, state: {}, ...over });
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });

/** Кабинет: обнуление 31.10, внесено fundedCents, списано 360,43 $, задолженность 0,75 $. */
function stubGraph(fundedCents: number, accountStatus = 1) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/activities')) return json({ data: [
      { event_type: 'ad_account_billing_charge', event_time: '2026-11-01T06:28:22+0000', extra_data: JSON.stringify({ new_value: 36043 }) },
      { event_type: 'funding_event_successful', event_time: '2026-11-01T06:28:18+0000', extra_data: JSON.stringify({ amount: fundedCents }) },
      { event_type: 'ad_account_update_status', event_time: '2026-10-31T19:48:10+0000', extra_data: JSON.stringify({ new_value: 'Требуется оплата' }) },
    ] });
    if (url.includes('/insights')) return json({ data: [{ spend: '840.00' }] }); // 120 $/день
    return json({ account_status: accountStatus, balance: '75', currency: 'USD' });
  }));
}

const DAY = new Date('2026-11-02T06:00:00Z');    // 11:00 Алматы
const NIGHT = new Date('2026-11-01T23:30:00Z');  // 04:30 Алматы

beforeEach(() => { tenants.length = 0; update.mockClear(); sendText.mockReset(); sendText.mockResolvedValue({ key: { id: 'x' } }); vi.unstubAllGlobals(); });

describe('runAdBalanceCheck', () => {
  it('нет конфига / выключен → Meta не дёргаем, ничего не шлём', async () => {
    tenants.push({ id: 't0', name: 'A', slug: 'a', balanceAlert: null }, { id: 't1', name: 'B', slug: 'b', balanceAlert: cfg({ enabled: false }) });
    const f = vi.fn(); vi.stubGlobal('fetch', f);
    await runAdBalanceCheck(DAY);
    expect(f).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('остаток < 200 $ днём → текст уходит в настроенную группу от инстанса клиента, состояние сохранено', async () => {
    tenants.push({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: cfg() });
    stubGraph(55000); // 550 − 360,43 − 0,75 = 188,82 $
    await runAdBalanceCheck(DAY);
    expect(sendText).toHaveBeenCalledTimes(1);
    const [instance, to, text] = sendText.mock.calls[0];
    expect(instance).toBe('luma_9b536a');
    expect(to).toBe(GROUP);
    expect(text).toContain('осталось ~189 $');
    expect(text).toContain('— ИИ-помощник Радара');
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0][0] as any).data.balanceAlert.state.lowAt).toBe(DAY.toISOString());
  });

  it('ночью алерт откладывается: не шлём и состояние НЕ двигаем', async () => {
    tenants.push({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: cfg() });
    stubGraph(55000);
    await runAdBalanceCheck(NIGHT);
    expect(sendText).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('отправка упала → состояние не сохраняем (повтор через час), ошибка наружу для сторожа крона', async () => {
    tenants.push({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: cfg() });
    stubGraph(55000);
    sendText.mockRejectedValueOnce(new Error('Evolution POST → HTTP 500'));
    await expect(runAdBalanceCheck(DAY)).rejects.toThrow('1 tenant');
    expect(update).not.toHaveBeenCalled();
  });

  it('порог −200 $ (Luma): долг 210 $ → текст про задолженность; долг 150 $ → молчим', async () => {
    tenants.push({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: cfg({ thresholdUsd: -200 }) });
    stubGraph(36043 + 75 - 21000); // остаток −210,00 $
    await runAdBalanceCheck(DAY);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0][2]).toContain('крутится в долг: задолженность ~210 $');

    sendText.mockClear(); tenants.length = 0;
    tenants.push({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: cfg({ thresholdUsd: -200 }) });
    stubGraph(36043 + 75 - 15000); // −150 $
    await runAdBalanceCheck(DAY);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('остаток выше порога → молчим', async () => {
    tenants.push({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: cfg() });
    stubGraph(65000); // 288,82 $
    await runAdBalanceCheck(DAY);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('кривой конфиг (не группа) → пропуск без отправки', async () => {
    tenants.push({ id: 't1', name: 'Luma', slug: 'luma', balanceAlert: cfg({ groupJid: '77070000000@s.whatsapp.net' }) });
    const f = vi.fn(); vi.stubGlobal('fetch', f);
    await runAdBalanceCheck(DAY);
    expect(f).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });
});
