// Правила связки «запись Altegio → переписка» для салона (решение владельца 16.10.2026).
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  conversation: { findMany: vi.fn(), updateMany: vi.fn(() => Promise.resolve({ count: 1 })) },
  altegioRecord: { upsert: vi.fn(() => Promise.resolve({})) },
} }));
vi.mock('../services/webhook-dispatcher.ts', () => ({ dispatchWebhook: vi.fn(() => Promise.resolve()) }));

import { decideAltegioApply, applyAltegioRecord } from './altegio-apply.ts';
import { ALTEGIO_DEFAULT_STAGE_CONFIG } from './altegio-adapter.ts';
import { prisma } from '../lib/prisma.ts';

const firstMsg = new Date('2026-10-16T10:00:00Z');
const conv = (over: Partial<{ qualifiedAt: Date | null; saleCompleted: boolean }> = {}) => ({
  firstMessageAt: firstMsg, qualifiedAt: null, saleCompleted: false, ...over,
});
const QUAL = { qualified: true, won: false, loss: false };
const CAME = { qualified: true, won: true, loss: false };
const LOSS = { qualified: false, won: false, loss: true };

describe('decideAltegioApply', () => {
  // РЕГРЕССИЯ (ревью 16.10.2026): все 21 «квал» в первый день — постоянные клиенты, чьи записи
  // созданы до того, как они написали в WhatsApp. Реклама их не приводила.
  it('запись создана ДО первого сообщения → ни квала, ни продажи', () => {
    const d = decideAltegioApply(conv(), new Date('2026-10-15T09:00:00Z'), CAME);
    expect(d).toEqual({ qualify: false, sell: false, reason: 'booked_before_conversation' });
  });

  it('записался после сообщения → квал; пришёл → продажа', () => {
    const booked = new Date('2026-10-16T10:30:00Z');
    expect(decideAltegioApply(conv(), booked, QUAL)).toMatchObject({ qualify: true, sell: false });
    expect(decideAltegioApply(conv(), booked, CAME)).toMatchObject({ qualify: true, sell: true });
  });

  it('повторная обработка той же записи ничего не меняет', () => {
    const booked = new Date('2026-10-16T10:30:00Z');
    const done = conv({ qualifiedAt: booked, saleCompleted: true });
    expect(decideAltegioApply(done, booked, CAME)).toMatchObject({ qualify: false, sell: false });
  });

  // РЕГРЕССИЯ: у клиента салона много записей — неявка/отмена следующей записи стирала продажу.
  it('провал другой записи не снимает продажу и квал', () => {
    const d = decideAltegioApply(conv({ qualifiedAt: firstMsg, saleCompleted: true }), new Date('2026-10-20T10:00:00Z'), LOSS);
    expect(d).toMatchObject({ qualify: false, sell: false });
  });

  it('без даты записи или переписки — не применяем', () => {
    expect(decideAltegioApply(conv(), null, CAME).qualify).toBe(false);
    expect(decideAltegioApply({ ...conv(), firstMessageAt: null }, new Date(), CAME).sell).toBe(false);
  });
});

describe('applyAltegioRecord — копия записи для воронки салона', () => {
  const conv = { id: 'c1', sourceAdId: '120250000000000001', firstMessageAt: new Date('2026-10-16T05:00:00Z'), qualifiedAt: null, saleCompleted: false };
  const record = (created: string, over: Record<string, unknown> = {}) => ({
    id: 677411021, company_id: 700001, attendance: 1, create_date: created, datetime: '2026-10-17T12:00:00+05:00',
    client: { id: 1, phone: '+77011112233' }, services: [{ cost: 20000 }], ...over,
  });
  beforeEach(() => { vi.mocked(prisma.altegioRecord.upsert).mockClear(); });

  it('запись после сообщения — сохраняется с исходом и суммой', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([conv] as any);
    await applyAltegioRecord('t1', record('2026-10-16T12:00:00+05:00') as any, ALTEGIO_DEFAULT_STAGE_CONFIG, null);
    const arg = vi.mocked(prisma.altegioRecord.upsert).mock.calls[0][0] as any;
    expect(arg.where).toEqual({ tenantId_recordId: { tenantId: 't1', recordId: '677411021' } });
    expect(arg.create).toMatchObject({ locationId: '700001', conversationId: 'c1', attendance: 1, deleted: false, won: true, price: 20000 });
  });

  it('запись постоянного клиента до сообщения — не сохраняется', async () => {
    vi.mocked(prisma.conversation.findMany).mockResolvedValueOnce([] as any); // нет переписок, начатых до записи
    const r = await applyAltegioRecord('t1', record('2026-10-10T12:00:00+05:00') as any, ALTEGIO_DEFAULT_STAGE_CONFIG, null);
    expect(r.action).toBe('no_match');
    expect(prisma.altegioRecord.upsert).not.toHaveBeenCalled();
  });
});
