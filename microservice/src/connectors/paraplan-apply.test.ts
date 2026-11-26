// Применение фактов Параплана к переписке: first-time only, идемпотентность, зеркало записей.
// БД подменена (prisma мок), в Параплан никто не ходит.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  conversation: { findMany: vi.fn(), updateMany: vi.fn(() => Promise.resolve({ count: 1 })) },
  paraplanRecord: { upsert: vi.fn(() => Promise.resolve({})), findFirst: vi.fn(() => Promise.resolve(null)) },
} }));
vi.mock('../services/webhook-dispatcher.ts', () => ({ dispatchWebhook: vi.fn(() => Promise.resolve()) }));

import { applyParaplanPhone as applyWithWindow } from './paraplan-apply.ts';
import type { ParaplanStudentFact, ParaplanPhoneHistory } from './paraplan-adapter.ts';
import { prisma } from '../lib/prisma.ts';
import { dispatchWebhook } from '../services/webhook-dispatcher.ts';

const COMPANY = '00000000-0000-4000-8000-00000000c0a1';
const WINDOW_START = new Date('2026-09-18T00:00:00+05:00');
const NO_HISTORY: ParaplanPhoneHistory = { complete: true, students: [] }; // у номера в сети филиалов других учеников нет
const applyParaplanPhone = (tenantId: string, companyId: string, phone: string, students: ParaplanStudentFact[], windowStart: Date = WINDOW_START, history: ParaplanPhoneHistory | undefined = NO_HISTORY) =>
  applyWithWindow(tenantId, companyId, phone, students, windowStart, history);
const PHONE = '+77000000101';
const firstMessageAt = new Date('2026-10-19T04:00:00Z');
const conv = (over: Record<string, unknown> = {}) => ({
  id: 'c1', sourceAdId: '120250000000000001', firstMessageAt, qualifiedAt: null, saleCompleted: false, ...over,
});
const student = (over: Partial<ParaplanStudentFact> = {}): ParaplanStudentFact => ({
  studentId: 'st1', createdAt: new Date('2026-10-19T11:40:00Z'), bitrixDealId: '217',
  purchases: [{ saleId: 'sale1', purchasedAt: new Date('2026-10-20T10:00:00Z'), amount: 15000 }],
  payments: [
    { id: 'pay1', paidAt: new Date('2026-10-20T10:00:00Z'), amount: 15000, category: 'Оплата за абонемент' },
    { id: 'pay0', paidAt: new Date('2026-10-10T10:00:00Z'), amount: 2000, category: 'Оплата за пробный урок' }, // до сообщения
  ],
  ...over,
});
const upserts = () => vi.mocked(prisma.paraplanRecord.upsert).mock.calls.map((c) => (c[0] as any).create);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.paraplanRecord.findFirst).mockResolvedValue(null as any);
  vi.mocked(prisma.conversation.updateMany).mockResolvedValue({ count: 1 } as any);
});

describe('applyParaplanPhone', () => {
  it('ученик и первая покупка после сообщения: квал и продажа ставятся, записи зеркалятся без ФИО', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv()] as any);
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [student()]);
    expect(r).toEqual({ matched: true, action: 'sale' });

    const updates = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any);
    expect(updates[0]).toMatchObject({ where: { id: 'c1', qualifiedAt: null }, data: { qualifiedAt: new Date('2026-10-19T11:40:00Z'), qualifiedBy: 'paraplan' } });
    expect(updates[1]).toMatchObject({
      where: { id: 'c1', saleCompleted: false },
      data: { saleCompleted: true, saleAmount: 15000, saleCurrency: 'KZT', saleRecordedAt: new Date('2026-10-20T10:00:00Z') },
    });

    const rows = upserts();
    expect(rows.map((x: any) => `${x.recordKind}:${x.recordId}`)).toEqual(['student:st1', 'payment:pay1', 'subscription:sale1']); // оплата до сообщения не зеркалится
    expect(rows[0]).toMatchObject({ tenantId: 't1', companyId: COMPANY, conversationId: 'c1', bitrixDealId: '217' });
    expect(rows[2]).toMatchObject({ amount: 15000, bitrixDealId: '217' });
    expect(JSON.stringify(rows)).not.toMatch(/Ученик|Мама|комментар/i);
    expect(dispatchWebhook).toHaveBeenCalledTimes(2);
  });

  it('повторная обработка тех же фактов ничего не меняет: квал и продажа уже стоят', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv({ qualifiedAt: new Date('2026-10-19T11:40:00Z'), saleCompleted: true })] as any);
    vi.mocked(prisma.paraplanRecord.findFirst).mockResolvedValueOnce({ recordId: 'sale1' } as any);
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [student()]);
    expect(r).toEqual({ matched: true, action: 'unchanged' });
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    expect(dispatchWebhook).not.toHaveBeenCalled();
  });

  it('параллельный проход успел раньше (updateMany вернул 0): вебхуки не дублируются', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv()] as any);
    vi.mocked(prisma.conversation.updateMany).mockResolvedValue({ count: 0 } as any);
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [student()]);
    expect(r.action).toBe('unchanged');
    expect(dispatchWebhook).not.toHaveBeenCalled();
  });

  it('продление после того, как окно синка уехало: вторая запись о продаже не создаётся', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv({ qualifiedAt: new Date('2026-10-19T11:40:00Z'), saleCompleted: true })] as any);
    vi.mocked(prisma.paraplanRecord.findFirst).mockResolvedValueOnce({ recordId: 'sale1' } as any); // первая продажа уже записана
    const renewal = student({ purchases: [{ saleId: 'sale2', purchasedAt: new Date('2026-11-25T10:00:00Z'), amount: 15000 }] });
    await applyParaplanPhone('t1', COMPANY, PHONE, [renewal]);
    expect(upserts().some((x: any) => x.recordKind === 'subscription')).toBe(false);
  });

  it('ученик заведён до первого сообщения (постоянный клиент): ничего не пишем', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv()] as any);
    const regular = student({ createdAt: new Date('2026-09-01T05:00:00Z') });
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [regular]);
    expect(r).toEqual({ matched: true, action: 'returning_client' });
    expect(prisma.paraplanRecord.upsert).not.toHaveBeenCalled();
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
  });

  it('у номера был ученик раньше (другой ребёнок, возможно в другом филиале): returning_client, ничего не пишем', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv()] as any);
    const history = { complete: true, students: [{ studentId: 'older-kid', createdAt: new Date('2024-03-05T18:59:59.999Z') }] };
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [student()], WINDOW_START, history);
    expect(r).toEqual({ matched: true, action: 'returning_client' });
    expect(prisma.paraplanRecord.upsert).not.toHaveBeenCalled();
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    expect(dispatchWebhook).not.toHaveBeenCalled();
  });

  it('история номера неполная (филиал недоступен): pending, ничего не пишем, решится на следующих тиках', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv()] as any);
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [student()], WINDOW_START, { complete: false, students: [] });
    expect(r).toEqual({ matched: true, action: 'pending' });
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    expect(prisma.paraplanRecord.upsert).not.toHaveBeenCalled();
  });

  it('нет переписки с этим телефоном', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any);
    expect(await applyParaplanPhone('t1', COMPANY, PHONE, [student()])).toEqual({ matched: false, action: 'no_match' });
  });

  it('несколько переписок: рекламная в приоритете, берётся та, где ученик заведён после первого сообщения', async () => {
    const organicOld = conv({ id: 'org', sourceAdId: null, firstMessageAt: new Date('2026-08-01T05:00:00Z') });
    const adNew = conv({ id: 'ad', firstMessageAt: new Date('2026-10-19T04:00:00Z') });
    const adTooLate = conv({ id: 'late', firstMessageAt: new Date('2026-12-01T04:00:00Z') });
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([adTooLate, adNew, organicOld] as any);
    await applyParaplanPhone('t1', COMPANY, PHONE, [student()]);
    const first = vi.mocked(prisma.conversation.updateMany).mock.calls[0][0] as any;
    expect(first.where.id).toBe('ad');
  });

  it('квал уже стоит от другой CRM: продажа Параплана всё равно запишется в зеркало и на переписку', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv({ qualifiedAt: new Date('2026-10-19T06:00:00Z') })] as any);
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [student()]);
    expect(r.action).toBe('sale');
    const updates = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any);
    expect(updates).toHaveLength(1); // только продажа
    expect(updates[0].data.saleCompleted).toBe(true);
  });

  // I2 (решение по умолчанию): продажу Параплан ставит один раз; если Битрикс потом снял saleCompleted, не возвращаем.
  it('Битрикс снял saleCompleted: Параплан его не возвращает и lead.sale повторно не шлёт', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv({ qualifiedAt: new Date('2026-10-19T11:40:00Z'), saleCompleted: false })] as any);
    vi.mocked(prisma.paraplanRecord.findFirst).mockResolvedValueOnce({ recordId: 'sale1' } as any); // своя запись о продаже уже есть
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [student()]);
    expect(r).toEqual({ matched: true, action: 'unchanged' });
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    expect(dispatchWebhook).not.toHaveBeenCalled();
    expect(upserts().some((x: any) => x.recordKind === 'subscription')).toBe(true); // зеркало на месте
  });

  it('первая продажа без своей записи ставится, и запись о ней пишется ПОСЛЕ обновления переписки', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv()] as any);
    const order: string[] = [];
    vi.mocked(prisma.conversation.updateMany).mockImplementation((async (a: any) => { order.push(a.data.saleCompleted ? 'sale' : 'qual'); return { count: 1 }; }) as any);
    vi.mocked(prisma.paraplanRecord.upsert).mockImplementation((async (a: any) => { order.push('rec:' + a.create.recordKind); return {}; }) as any);
    await applyParaplanPhone('t1', COMPANY, PHONE, [student()]);
    expect(order).toEqual(['qual', 'sale', 'rec:student', 'rec:payment', 'rec:subscription']);
  });

  // B2: ученик заведён до начала окна синка, видимая в окне покупка может быть продлением.
  it('ученик заведён до начала окна синка: квал ставится, продажа нет', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv({ firstMessageAt: new Date('2026-08-20T04:00:00Z') })] as any);
    const old = student({ createdAt: new Date('2026-09-01T05:00:00Z') });
    const r = await applyParaplanPhone('t1', COMPANY, PHONE, [old]);
    expect(r.action).toBe('qualified');
    const updates = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any);
    expect(updates).toHaveLength(1);
    expect(updates[0].data.qualifiedBy).toBe('paraplan');
    expect(upserts().some((x: any) => x.recordKind === 'subscription')).toBe(false);
  });

  it('дата без времени из будущего (конец сегодняшнего дня) на переписку не уезжает вперёд', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-20T06:00:00Z'));
    try {
      vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv()] as any);
      const endOfDay = new Date('2026-10-20T18:59:59.999Z');
      await applyParaplanPhone('t1', COMPANY, PHONE, [student({ purchases: [{ saleId: 'sale1', purchasedAt: endOfDay, amount: 15000 }] })]);
      const sale = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any).find((c) => c.data.saleCompleted);
      expect(sale.data.saleRecordedAt.getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });
});
