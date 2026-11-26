// Сводка Параплана: при остановке синка, сбое или непокрытом периоде числа null, а не нули.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  tenant: { findUnique: vi.fn() },
  paraplanDaily: { findMany: vi.fn(), aggregate: vi.fn() },
  paraplanRecord: { findMany: vi.fn() },
} }));

import { paraplanSummary } from './paraplan-summary.ts';
import { encrypt } from '../lib/crypto.ts';
import { setParaplanStatus, resetParaplanAccount } from './paraplan-client.ts';
import { prisma } from '../lib/prisma.ts';

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const C1 = '00000000-0000-4000-8000-00000000c0a1';
const C2 = '00000000-0000-4000-8000-00000000c0a2';
const accounts = [
  { companyId: C1, branch: 'Филиал 1', username: 'viewer-1', password: 'pw-not-real-1' },
  { companyId: C2, branch: 'Филиал 2', username: 'viewer-2', password: 'pw-not-real-2' },
];
const day = (d: string, over: Record<string, unknown> = {}) => ({
  day: new Date(`${d}T00:00:00.000Z`), leads: 0, newStudents: 0, subscriptionSales: 0, subscriptionSalesSum: 0,
  payments: 0, paymentsSum: 0, paymentsByCategory: {}, ...over,
});
const okStatus = { ok: true, reason: null, lastSyncAt: '2026-10-23T08:00:00.000Z', throttledUntil: null, lastTick: null };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-23T08:00:00Z')); // 13:00 в Алматы
  vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ paraplanAccountsEnc: encrypt(JSON.stringify(accounts)) } as any);
  vi.mocked(prisma.paraplanRecord.findMany).mockResolvedValue([] as any);
  vi.mocked(prisma.paraplanDaily.aggregate).mockResolvedValue({ _max: { updatedAt: null } } as any);
  for (const c of [C1, C2]) resetParaplanAccount('t1', c);
});
afterEach(() => { vi.useRealTimers(); });

describe('paraplanSummary', () => {
  it('остановленный филиал (капча): все числа null, не нули, причина видна; второй филиал считается', async () => {
    setParaplanStatus('t1', C1, { ok: false, reason: 'captcha', lastSyncAt: '2026-10-22T10:00:00.000Z', throttledUntil: null, lastTick: null });
    setParaplanStatus('t1', C2, okStatus);
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([day('2026-10-22', { leads: 2 }), day('2026-10-23', { leads: 1 })] as any);

    const r = await paraplanSummary('t1', '2026-10-22', '2026-10-23');
    expect(r[0]).toEqual({
      companyId: C1, branch: 'Филиал 1',
      status: { ok: false, reason: 'captcha', lastSyncAt: '2026-10-22T10:00:00.000Z', throttledUntil: null, lastTick: null },
      leads: null, newStudents: null, subscriptionSales: null, subscriptionSalesSum: null,
      payments: null, paymentsSum: null, paymentsByCategory: null, fromAds: null,
    });
    expect(r[1]).toMatchObject({ companyId: C2, status: okStatus, leads: 3 });
    expect(prisma.paraplanDaily.findMany).toHaveBeenCalledTimes(1); // для остановленного филиала итоги не читались
  });

  it('суммы за период, разбивка по категориям, срез «с рекламы»', async () => {
    setParaplanStatus('t1', C1, okStatus);
    setParaplanStatus('t1', C2, okStatus);
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([
      day('2026-10-21', { leads: 1, newStudents: 1, subscriptionSales: 1, subscriptionSalesSum: '15000', payments: 2, paymentsSum: '16500',
        paymentsByCategory: { 'Оплата за абонемент': { count: 1, sum: 15000 }, 'Оплата за подгузник': { count: 1, sum: 1500 } } }),
      day('2026-10-22', { leads: 2, subscriptionSales: 1, subscriptionSalesSum: '15000', payments: 1, paymentsSum: '15000',
        paymentsByCategory: { 'Оплата за абонемент': { count: 1, sum: 15000 } } }),
      day('2026-10-23'),
    ] as any);
    vi.mocked(prisma.paraplanRecord.findMany).mockResolvedValue([
      { recordKind: 'student', amount: null }, { recordKind: 'student', amount: null }, { recordKind: 'subscription', amount: '15000' },
    ] as any);

    const [b1] = await paraplanSummary('t1', '2026-10-21', '2026-10-23');
    expect(b1).toMatchObject({
      companyId: C1, branch: 'Филиал 1', status: okStatus,
      leads: 3, newStudents: 1, subscriptionSales: 2, subscriptionSalesSum: 30000, payments: 3, paymentsSum: 31500,
      paymentsByCategory: { 'Оплата за абонемент': { count: 2, sum: 30000 }, 'Оплата за подгузник': { count: 1, sum: 1500 } },
      fromAds: { students: 2, sales: 1, salesSum: 15000 },
    });
    // срез «с рекламы» берётся только по записям с рекламной меткой на переписке, в Алматы-границах периода
    const where = (vi.mocked(prisma.paraplanRecord.findMany).mock.calls[0][0] as any).where;
    expect(where).toMatchObject({ tenantId: 't1', companyId: C1, conversation: { sourceAdId: { not: null } } });
    expect(where.occurredAt.gte).toEqual(new Date('2026-10-20T19:00:00.000Z'));
  });

  it('ok=true, но дней в итогах меньше, чем в периоде: нули не подставляем, причина period_not_covered', async () => {
    setParaplanStatus('t1', C1, okStatus);
    setParaplanStatus('t1', C2, okStatus);
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([day('2026-10-23')] as any);
    const [b1] = await paraplanSummary('t1', '2026-09-01', '2026-10-23');
    expect(b1.status).toEqual({ ...okStatus, ok: false, reason: 'period_not_covered' });
    expect(b1.leads).toBeNull();
    expect(b1.fromAds).toBeNull();
  });

  it('период целиком в будущем: данных нет, null', async () => {
    setParaplanStatus('t1', C1, okStatus);
    setParaplanStatus('t1', C2, okStatus);
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([] as any);
    const [b1] = await paraplanSummary('t1', '2026-11-01', '2026-11-30');
    expect(b1.leads).toBeNull();
    expect(b1.status.reason).toBe('period_not_covered');
  });

  it('после перезапуска реестр пуст: свежие итоги в БД дают ok, давних или пустых нет, это not_synced', async () => {
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([day('2026-10-23', { leads: 4 })] as any);
    vi.mocked(prisma.paraplanDaily.aggregate)
      .mockResolvedValueOnce({ _max: { updatedAt: new Date('2026-10-23T07:40:00Z') } } as any) // 20 минут назад
      .mockResolvedValueOnce({ _max: { updatedAt: null } } as any);
    const r = await paraplanSummary('t1', '2026-10-23', '2026-10-23');
    expect(r[0]).toMatchObject({ status: { ok: true, reason: null, lastSyncAt: '2026-10-23T07:40:00.000Z' }, leads: 4 });
    expect(r[1]).toMatchObject({ status: { ok: false, reason: 'not_synced', lastSyncAt: null }, leads: null });

    vi.mocked(prisma.paraplanDaily.aggregate).mockResolvedValueOnce({ _max: { updatedAt: new Date('2026-10-22T07:00:00Z') } } as any);
    const stale = await paraplanSummary('t1', '2026-10-23', '2026-10-23');
    expect(stale[0].status).toEqual({ ok: false, reason: 'not_synced', lastSyncAt: '2026-10-22T07:00:00.000Z', throttledUntil: null, lastTick: null });
  });

  it('статус отдаёт паузу после 429/503 и итоги последнего тика как есть; числа при этом null', async () => {
    const lastTick = { requests: 14, http429: 1, http503: 0, companySwitches: 0, durationMs: 15200, at: '2026-10-23T07:59:00.000Z' };
    const paused = { ok: false, reason: 'throttled', lastSyncAt: '2026-10-23T07:00:00.000Z', throttledUntil: '2026-10-23T08:02:00.000Z', lastTick };
    setParaplanStatus('t1', C1, paused);
    setParaplanStatus('t1', C2, { ...okStatus, lastTick });
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([day('2026-10-23', { leads: 1 })] as any);
    const r = await paraplanSummary('t1', '2026-10-23', '2026-10-23');
    expect(r[0].status).toEqual(paused);
    expect(r[0].leads).toBeNull();
    expect(r[1].status.lastTick).toEqual(lastTick);
    expect(r[1].leads).toBe(1);
  });

  // N2
  it('живой ok, но последняя полная синхронизация старше 90 минут: stale, числа null', async () => {
    const old = { ...okStatus, lastSyncAt: '2026-10-23T05:00:00.000Z' }; // три часа назад
    setParaplanStatus('t1', C1, old);
    setParaplanStatus('t1', C2, { ...okStatus, lastSyncAt: '2026-10-23T06:45:00.000Z' }); // 75 минут: ещё свежо
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([day('2026-10-23', { leads: 3 })] as any);
    const [b1, b2] = await paraplanSummary('t1', '2026-10-23', '2026-10-23');
    expect(b1.status).toEqual({ ...old, ok: false, reason: 'stale' });
    expect(b1.leads).toBeNull();
    expect(b2.status.ok).toBe(true);
    expect(b2.leads).toBe(3);
  });

  it('первый тик был неполным (partial): свежесть берётся по итогам в БД, как при пустом реестре', async () => {
    const lastTick = { requests: 60, http429: 0, http503: 0, companySwitches: 0, durationMs: 61000, at: '2026-10-23T07:59:00.000Z' };
    const partial = { ok: false, reason: 'partial', lastSyncAt: null, throttledUntil: null, lastTick };
    setParaplanStatus('t1', C1, partial);
    setParaplanStatus('t1', C2, partial);
    vi.mocked(prisma.paraplanDaily.aggregate)
      .mockResolvedValueOnce({ _max: { updatedAt: new Date('2026-10-23T07:30:00Z') } } as any) // итоги свежие
      .mockResolvedValueOnce({ _max: { updatedAt: null } } as any); // итогов нет вовсе
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([day('2026-10-23', { leads: 4 })] as any);
    const [b1, b2] = await paraplanSummary('t1', '2026-10-23', '2026-10-23');
    expect(b1.status).toEqual({ ok: true, reason: null, lastSyncAt: '2026-10-23T07:30:00.000Z', throttledUntil: null, lastTick });
    expect(b1.leads).toBe(4);
    expect(b2.status).toEqual(partial); // данных нет совсем: остаётся partial
    expect(b2.leads).toBeNull();
  });

  it('ни логина, ни пароля в ответе нет; тенант без Параплана даёт пустой список', async () => {
    setParaplanStatus('t1', C1, okStatus);
    setParaplanStatus('t1', C2, okStatus);
    vi.mocked(prisma.paraplanDaily.findMany).mockResolvedValue([day('2026-10-23')] as any);
    const text = JSON.stringify(await paraplanSummary('t1', '2026-10-23', '2026-10-23'));
    expect(text).not.toMatch(/viewer-|pw-not-real|password|username/);

    vi.mocked(prisma.tenant.findUnique).mockResolvedValue({ paraplanAccountsEnc: null } as any);
    expect(await paraplanSummary('t1', '2026-10-23', '2026-10-23')).toEqual([]);
  });
});
