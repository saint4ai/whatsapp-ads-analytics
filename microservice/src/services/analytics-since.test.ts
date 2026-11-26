// «Начало аналитики» клиента (решение владельца 18.10.2026).
import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({ prisma: { instance: { findFirst: vi.fn() }, conversation: { findFirst: vi.fn() }, tenant: { findUnique: vi.fn() } } }));

import { analyticsSinceOf, dataSinceOf } from './analytics-since.ts';
import { prisma } from '../lib/prisma.ts';

describe('analyticsSinceOf', () => {
  it('явная дата из админки побеждает', async () => {
    expect(await analyticsSinceOf({ id: 't', crmType: 'altegio', analyticsSince: new Date('2026-10-20T00:00:00Z') })).toBe('2026-10-20');
  });

  it('Altegio без явной даты — день первого подключения WhatsApp по Алматы', async () => {
    // Luma: номер заведён 15.10 в 12:35 UTC = 17:35 Алматы
    vi.mocked(prisma.instance.findFirst).mockResolvedValueOnce({ createdAt: new Date('2026-10-15T12:35:30Z') } as any);
    expect(await analyticsSinceOf({ id: 't', crmType: 'altegio', analyticsSince: null })).toBe('2026-10-15');
    // заведённый, но ни разу не подключённый номер не считается
    expect(vi.mocked(prisma.instance.findFirst).mock.calls[0][0]!.where).toMatchObject({ lastConnectedAt: { not: null } });
  });

  it('вечер 23:30 Алматы — это ещё тот же день, а не следующий по UTC', async () => {
    vi.mocked(prisma.instance.findFirst).mockResolvedValueOnce({ createdAt: new Date('2026-10-15T18:30:00Z') } as any);
    expect(await analyticsSinceOf({ id: 't', crmType: 'altegio', analyticsSince: null })).toBe('2026-10-15');
  });

  it('amo/Bitrix без явной даты — даты нет (их связка по UTM от WhatsApp не зависит)', async () => {
    expect(await analyticsSinceOf({ id: 't', crmType: 'bitrix24', analyticsSince: null })).toBeNull();
  });
});

// С какого дня в календаре можно выбирать даты (решение владельца 28.10.2026).
describe('dataSinceOf', () => {
  it('есть «Аналитика с» — это она', async () => {
    expect(await dataSinceOf({ id: 't', crmType: 'bitrix24', analyticsSince: new Date('2026-10-24T00:00:00Z') })).toBe('2026-10-24');
  });

  it('нет «Аналитики с» — день первой переписки по Алматы', async () => {
    vi.mocked(prisma.conversation.findFirst).mockResolvedValueOnce({ firstMessageAt: new Date('2026-08-07T19:30:00Z') } as any);
    expect(await dataSinceOf({ id: 't', crmType: 'bitrix24', analyticsSince: null })).toBe('2026-08-08');
  });

  it('переписок нет — день подключения проекта', async () => {
    vi.mocked(prisma.conversation.findFirst).mockResolvedValueOnce(null);
    vi.mocked(prisma.tenant.findUnique).mockResolvedValueOnce({ createdAt: new Date('2026-07-15T17:51:59Z') } as any);
    expect(await dataSinceOf({ id: 't', crmType: 'bitrix24', analyticsSince: null })).toBe('2026-07-15');
  });
});
