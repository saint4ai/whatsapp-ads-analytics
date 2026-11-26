// Раскладка FB-иерархии по стандартным UTM-полям Bitrix. Это то, по чему клиент фильтрует сделки
// в CRM и сверяет с дашбордом — мэппинг обязан быть зафиксирован. Ошибка здесь = «кампания» уедет
// в поле «условие», и сверка развалится молча.
// Плюс правило даты: сделка раньше рекламной переписки — органика, метку facebook не получает.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { utmFieldsForAd, runBitrixUtmWriteback, dealEligibleForAd } from './bitrix-utm-writeback.ts';

describe('utmFieldsForAd — FB-иерархия → стандартные UTM-поля Bitrix', () => {
  it('кампания→UTM_CAMPAIGN, группа→UTM_TERM, объявление→UTM_CONTENT', () => {
    const f = utmFieldsForAd({ campaign: 'Кадровый Expert / Продажи', adset: 'Группа 6', ad: 'Крео 4' });
    expect(f).toEqual({
      UTM_SOURCE: 'facebook',
      UTM_MEDIUM: 'cpc',
      UTM_CAMPAIGN: 'Кадровый Expert / Продажи',
      UTM_TERM: 'Группа 6',
      UTM_CONTENT: 'Крео 4',
    });
  });

  it('source/medium — фиксированные (facebook/cpc), не зависят от имён', () => {
    const f = utmFieldsForAd({ campaign: 'X', adset: 'Y', ad: 'Z' });
    expect(f.UTM_SOURCE).toBe('facebook');
    expect(f.UTM_MEDIUM).toBe('cpc');
  });

  it('пустые имена не роняют — кладём пустые строки, ключи на месте', () => {
    const f = utmFieldsForAd({ campaign: '', adset: '', ad: '' });
    expect(Object.keys(f).sort()).toEqual(['UTM_CAMPAIGN', 'UTM_CONTENT', 'UTM_MEDIUM', 'UTM_SOURCE', 'UTM_TERM']);
    expect(f.UTM_CAMPAIGN).toBe('');
  });
});

// ---- dealEligibleForAd: чистая проверка даты (−10 мин на расхождение часов Bitrix и наши) ----
const T0 = new Date('2026-10-27T10:00:00Z');

describe('dealEligibleForAd — сделка не раньше переписки', () => {
  it('на 5 минут раньше переписки — да (в допуске 10 минут)', () => {
    expect(dealEligibleForAd(new Date(T0.getTime() - 5 * 60_000), T0)).toBe(true);
  });
  it('на 2 часа раньше переписки — нет (органика до рекламы)', () => {
    expect(dealEligibleForAd(new Date(T0.getTime() - 2 * 3_600_000), T0)).toBe(false);
  });
  it('позже переписки — да', () => {
    expect(dealEligibleForAd(new Date(T0.getTime() + 10_000), T0)).toBe(true);
  });
  it('без даты создания — нет (не отличить органику от рекламы)', () => {
    expect(dealEligibleForAd(null, T0)).toBe(false);
  });
});

// ---- runBitrixUtmWriteback: только подходящие по дате сделки получают UTM и метят переписку ----

const DAY = 86_400_000;
let tenants: { id: string; slug: string }[] = [];
let convs: Record<string, any>[] = [];
let deals: Record<string, any>[] = [];
const updateDeal = vi.fn(async (_id: string, _fields: Record<string, string>) => {});

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findMany: async () => tenants },
    conversation: {
      findMany: async () => convs.filter((c) => !c.bitrixUtmWrittenAt),
      updateMany: async ({ where, data }: any) => {
        for (const c of convs) if (where.id.in.includes(c.id)) c.bitrixUtmWrittenAt = data.bitrixUtmWrittenAt;
      },
    },
  },
}));
vi.mock('../connectors/bitrix-adapter.ts', () => ({
  createBitrixAdapter: async () => ({
    findDealsByContact: async () => deals,
    updateDeal: (id: string, fields: Record<string, string>) => updateDeal(id, fields),
  }),
}));
vi.mock('../services/tenant-fb.ts', () => ({
  fetchAdNameMap: async () => ({ byId: { AD1: { campaign: 'Кампания', adset: 'Группа', ad: 'Крео' } } }),
}));
vi.mock('../integrations/status.ts', () => ({ reportIntegration: vi.fn(async () => {}) }));

beforeEach(() => {
  vi.clearAllMocks();
  tenants = [{ id: 't1', slug: 't1' }];
  convs = [];
  deals = [];
});

const conv = (firstMessageAt: Date, id = 'cv1') => ({
  id, bitrixContactId: 'C1', sourceAdId: 'AD1', createdAt: firstMessageAt, firstMessageAt, bitrixUtmWrittenAt: null,
});
const deal = (id: string, createdAt: Date | null) => ({ id, contactId: 'C1', utmSource: '', createdAt });

describe('runBitrixUtmWriteback — фильтр по дате сделки', () => {
  it('старая (органическая) сделка пропускается, новая получает UTM; переписка помечена', async () => {
    const t0 = new Date(Date.now() - 60_000);
    convs.push(conv(t0));
    deals.push(deal('D-old', new Date(t0.getTime() - 3 * DAY)), deal('D-new', new Date(t0.getTime() + 10_000)));
    const r = await runBitrixUtmWriteback();
    expect(r.written).toBe(1);
    expect(r.skippedBeforeAd).toBe(1);
    expect(updateDeal).toHaveBeenCalledTimes(1);
    expect(updateDeal).toHaveBeenCalledWith('D-new', utmFieldsForAd({ campaign: 'Кампания', adset: 'Группа', ad: 'Крео' }));
    expect(convs[0].bitrixUtmWrittenAt).toBeInstanceOf(Date);
  });

  it('только старая сделка, переписке 1 час → updateDeal нет, переписка НЕ помечена (ждём сделку)', async () => {
    const t0 = new Date(Date.now() - 3_600_000);
    convs.push(conv(t0));
    deals.push(deal('D-old', new Date(t0.getTime() - 3 * DAY)));
    const r = await runBitrixUtmWriteback();
    expect(r.written).toBe(0);
    expect(r.skippedBeforeAd).toBe(1);
    expect(updateDeal).not.toHaveBeenCalled();
    expect(convs[0].bitrixUtmWrittenAt).toBeNull();
  });

  it('только старая сделка, переписке 2 суток → updateDeal нет, переписка НЕ помечена (крон повторит)', async () => {
    const t0 = new Date(Date.now() - 2 * DAY);
    convs.push(conv(t0));
    deals.push(deal('D-old', new Date(t0.getTime() - 3 * DAY)));
    const r = await runBitrixUtmWriteback();
    expect(r.written).toBe(0);
    expect(updateDeal).not.toHaveBeenCalled();
    expect(convs[0].bitrixUtmWrittenAt).toBeNull();
  });
});
