// Матч сделки Bitrix на объявление, когда UTM несёт сам ad_id, а не имя.
// Реальный случай Радара: шаблон метки — utm_term={{ad.id}}, а utm_content — своё название
// («Алм_инт_Рус_Юра»), которое с названием объявления в кабинете («Рус_Юра») не совпадает. Матчер
// умел только имена → сделка с ad_id прямо в метке не привязывалась ни к чему.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { adIdFromUtm, sourceBucket, keepOwnAccountDeals } from './bitrix-funnel.ts';

// Наш кабинет: act_1260331777992256, объявление «Рус_Юра».
const maps = { ids: new Set(['120250876734530130', '23858265467380129']) };

describe('adIdFromUtm — матч по ad_id из UTM', () => {
  it('ad_id в utm_term — матчим (кейс Радара)', () => {
    expect(adIdFromUtm(maps, {
      utm_source: 'fb', utm_campaign: 'Сайт', utm_content: 'Алм_инт_Рус_Юра', utm_term: '120250876734530130',
    })).toBe('120250876734530130');
  });

  it('ad_id в utm_content — тоже матчим', () => {
    expect(adIdFromUtm(maps, { utm_content: '23858265467380129' })).toBe('23858265467380129');
  });

  it('чужой ad_id (кабинет не подключён) не притягиваем', () => {
    // Реальные utm_term Радара из кампании «Лиды1» — объявления из нерасшаренного кабинета.
    expect(adIdFromUtm(maps, { utm_term: '52544788255115' })).toBeNull();
    expect(adIdFromUtm(maps, { utm_term: '6991595445511' })).toBeNull();
  });

  it('мусор в метке не ломает матч', () => {
    expect(adIdFromUtm(maps, { utm_term: 'undefined', utm_content: 'link_in_bio' })).toBeNull();
    expect(adIdFromUtm(maps, {})).toBeNull();
    expect(adIdFromUtm(maps, { utm_term: '123' })).toBeNull(); // слишком коротко для ad_id
  });

  it('имя объявления в метке не принимаем за id', () => {
    expect(adIdFromUtm(maps, { utm_content: 'рус_юра' })).toBeNull(); // это ветка матча по именам
  });
});

// Источник считаем по метке, а не по тому, нашлось ли объявление. Иначе 277 нормально размеченных
// сделок Радара показывались бы как «без метки» — и это отправило бы чинить UTM вместо того,
// чтобы получить доступ к кабинету.
describe('sourceBucket — источник по метке, а не по успеху привязки', () => {
  it('utm_source=fb без найденного объявления — всё равно facebook, а не «без метки»', () => {
    expect(sourceBucket('fb')).toBe('facebook');
  });

  it('instagram — тоже facebook', () => {
    expect(sourceBucket('ig')).toBe('facebook');
  });

  it('tiktok — отдельный источник', () => {
    expect(sourceBucket('tiktok')).toBe('tiktok');
    expect(sourceBucket('TikTok_Ads')).toBe('tiktok');
  });

  it('«без метки» — только когда utm_source реально пуст', () => {
    expect(sourceBucket('')).toBe('untagged');
    expect(sourceBucket(null)).toBe('untagged');
    expect(sourceBucket(undefined)).toBe('untagged');
  });
});

// Фильтр «только свой рекламный кабинет». Главный риск — тихое обнуление: карта объявлений бывает
// пустой ШТАТНО (у тенанта ещё не задан ad-кабинет), и наивный фильтр выкинул бы ВСЕ заявки с
// метками, показав клиенту ноль заявок с рекламы без единой ошибки в логах.
describe('keepOwnAccountDeals — свои объявления против чужих', () => {
  const maps = {
    ids: new Set(['120250876734530130']),
    triple: {}, pair: {}, single: { 'рус_юра': '120250876734530130' },
  };
  const deal = (utm: Record<string, string>) => ({ id: 'x', utm });

  const свой = deal({ utm_source: 'fb', utm_term: '120250876734530130' });
  const чужой = deal({ utm_source: 'fb', utm_term: '52544788255115', utm_campaign: 'Лиды1' });
  const безМетки = deal({});
  const тикток = deal({ utm_source: 'tiktok', utm_campaign: 'кампания' });
  const поИмени = deal({ utm_source: 'fb', utm_content: 'Рус_Юра' });

  it('свои объявления остаются, чужие уходят', () => {
    const out = keepOwnAccountDeals([свой, чужой], maps);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(свой);
  });

  it('заявки без метки не трогаем — это органика, а не чужой кабинет', () => {
    expect(keepOwnAccountDeals([безМетки], maps)).toHaveLength(1);
  });

  it('tiktok не трогаем — другой канал, своя воронка', () => {
    expect(keepOwnAccountDeals([тикток], maps)).toHaveLength(1);
  });

  it('матч по имени объявления тоже считается своим', () => {
    expect(keepOwnAccountDeals([поИмени], maps)).toHaveLength(1);
  });

  it('ПУСТАЯ карта — не фильтруем вообще (иначе тихо обнулим дашборд)', () => {
    const пустая = { ids: new Set<string>(), triple: {}, pair: {}, single: {} };
    const out = keepOwnAccountDeals([свой, чужой, безМетки], пустая);
    expect(out).toHaveLength(3); // клиент без ad-кабинета видит ВСЕ свои заявки
  });

  it('карта недоступна (FB упал) — не фильтруем', () => {
    expect(keepOwnAccountDeals([свой, чужой], null)).toHaveLength(2);
  });
});

// Данные графика «по дням»: countBitrixLeads на фикстуре сделок. Адаптер Bitrix и карта объявлений
// замоканы; вердикт квала — настоящий classifyDeal (одна функция вердикта, AGENTS §4).
import { prisma } from '../lib/prisma.ts';
import { createBitrixAdapter } from '../connectors/bitrix-adapter.ts';
import { fetchAdNameMap } from './tenant-fb.ts';
import { countBitrixLeads } from './bitrix-funnel.ts';

// vi.mock-фабрики поднимаются наверх файла — их данные через vi.hoisted, чтобы не попасть в TDZ.
const h = vi.hoisted(() => {
  const AD = '120250876734530130';
  // Воронка с квал-этапом: сделка на 'C3:QUAL' — квал по sort (классификация classifyDeal).
  const PIPE = {
    id: 'C3', name: 'Продажи',
    statuses: [
      { id: 'C3:NEW', name: 'Новая', kind: 'process', sort: 10 },
      { id: 'C3:QUAL', name: 'Квал', kind: 'process', sort: 50 },
    ],
  };
  const deal = (id: string, utmSource: string, createdAtIso: string, statusId = 'C3:NEW') => ({
    id, pipelineId: 'C3', statusId, phone: null, price: 0,
    createdAt: Math.floor(new Date(createdAtIso).getTime() / 1000),
    utm: { utm_source: utmSource, utm_campaign: 'камп', utm_content: 'c', utm_term: AD },
  });
  const DEALS = [
    deal('d1', 'fb', '2026-07-08T23:30:00Z', 'C3:QUAL'),        // 04:30 Алматы 09.07, квал
    deal('d2', 'fb', '2026-07-09T05:00:00+05:00'),              // ещё в работе
    deal('d3', 'tiktok', '2026-07-09T10:00:00+05:00'),          // tiktok: источник есть, объявления нет
  ];
  return {
    AD,
    maps: { ids: new Set([AD]), triple: {}, pair: {}, single: {}, byId: {} },
    adapter: { fetchPipelines: async () => [PIPE], fetchDeals: async () => DEALS, fetchSourceNames: async () => new Map<string, string>() }, // без fetchStageHistory → everQual пуст
  };
});

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  tenant: { findUnique: vi.fn(async () => ({ bitrixLossReasonField: null })) },
  amoPipelineConfig: { findMany: vi.fn(async () => [{ pipelineId: 'C3', qualifiedStatusIds: ['C3:QUAL'], wonStatusId: null, lossStatusId: null, saleStatusId: null, trackedStageIds: [] }]) },
  conversation: { findMany: vi.fn(async () => []) },
} }));
vi.mock('../connectors/bitrix-adapter.ts', () => ({ createBitrixAdapter: vi.fn(async () => h.adapter) }));
vi.mock('./tenant-fb.ts', () => ({ fetchAdNameMap: vi.fn(async () => h.maps) }));

const AD = h.AD;

describe('countBitrixLeads: byAdDay/bySourceDay — разбивка по дням когорты', () => {
  const sumDays = (m: Record<string, { leads: number; qualified: number }>) =>
    Object.values(m).reduce((s, d) => ({ leads: s.leads + d.leads, qualified: s.qualified + d.qualified }), { leads: 0, qualified: 0 });

  it('Σ по дням == byAd и bySource; сделка в 23:30 UTC попадает в следующий день Алматы', async () => {
    const r = await countBitrixLeads('bx-days', '2026-07-08', '2026-07-10');

    // 2026-07-08T23:30Z = 09.07 04:30 по Алматы → обе fb-сделки в дне 09.07, не 08.07
    expect(r.byAdDay[AD]).toEqual({ '2026-07-09': { leads: 2, qualified: 1 } });
    expect(r.bySourceDay.facebook).toEqual({ '2026-07-09': { leads: 2, qualified: 1 } });
    expect(r.bySourceDay.tiktok).toEqual({ '2026-07-09': { leads: 1, qualified: 0 } });

    // инвариант: Σ по дням каждого объявления и источника == его итогу за период
    for (const [ad, days] of Object.entries(r.byAdDay)) {
      expect(sumDays(days)).toEqual({ leads: r.byAd[ad].leads, qualified: r.byAd[ad].qualified });
    }
    for (const [src, days] of Object.entries(r.bySourceDay)) {
      const b = (r.bySource as any)[src];
      if (b.leads || b.qualified) expect(sumDays(days as any)).toEqual({ leads: b.leads, qualified: b.qualified });
    }
  });
});

// «Сверка с CRM»: рекламные сделки из WhatsApp не должны уезжать в «Сайт», когда фоновый
// writeback уже поставил им utm_source=facebook. Контакт сделки привязан к рекламной переписке
// (siteSource IS NULL) → корзина whatsapp, если сделка не старше самой переписки.
describe('countBitrixLeads: crmSummary — реклама из WhatsApp против сайта', () => {
  const findMany = () => prisma.conversation.findMany as unknown as Mock;
  const deal = (id: string, contactId: string | null, createdAtIso: string) => ({
    id, pipelineId: 'C3', statusId: 'C3:NEW', phone: null, price: 0, contactId,
    createdAt: Math.floor(new Date(createdAtIso).getTime() / 1000),
    utm: { utm_source: 'fb', utm_campaign: 'камп', utm_content: 'c', utm_term: AD },
  });
  const conv = (bitrixContactId: string) => ({ bitrixContactId, firstMessageAt: new Date('2026-07-09T05:00:00Z') });
  const useDeals = (...ds: ReturnType<typeof deal>[]) => { h.adapter.fetchDeals = async () => ds; };

  it('facebook-сделка контакта рекламной переписки (создана через 10 сек) — whatsapp', async () => {
    useDeals(deal('w1', 'c1', '2026-07-09T05:00:10Z'));
    findMany().mockResolvedValueOnce([conv('c1')]);
    const r = await countBitrixLeads('bx-wa-1', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.whatsapp.deals).toBe(1);
    expect(r.crmSummary.sources.site.deals).toBe(0);
    expect(r.crmSummary.total.deals).toBe(r.total);
  });

  it('переписка с меткой сайта (siteSource задан) — сделка остаётся в site', async () => {
    useDeals(deal('w2', 'c1', '2026-07-09T05:00:10Z'));
    // where содержит siteSource: null — такую переписку запрос не вернёт, имитируем пустым ответом
    findMany().mockResolvedValueOnce([]);
    const r = await countBitrixLeads('bx-wa-2', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(1);
    expect(r.crmSummary.sources.whatsapp.deals).toBe(0);
    expect(r.crmSummary.total.deals).toBe(r.total);
  });

  it('сделка создана за 2 дня до переписки — к этой рекламе не относится, site', async () => {
    useDeals(deal('w3', 'c1', '2026-07-07T05:00:00Z'));
    findMany().mockResolvedValueOnce([conv('c1')]);
    const r = await countBitrixLeads('bx-wa-3', '2026-07-01', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(1);
    expect(r.crmSummary.sources.whatsapp.deals).toBe(0);
    expect(r.crmSummary.total.deals).toBe(r.total);
  });

  it('facebook-сделка без привязанного контакта — site, как раньше', async () => {
    useDeals(deal('w4', null, '2026-07-09T05:00:10Z'));
    findMany().mockResolvedValueOnce([conv('c1')]);
    const r = await countBitrixLeads('bx-wa-4', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(1);
    expect(r.crmSummary.sources.whatsapp.deals).toBe(0);
    expect(r.crmSummary.total.deals).toBe(r.total);
  });

  it('сбой запроса переписок — корзины как при старом условии, функция не падает', async () => {
    useDeals(deal('w5', 'c1', '2026-07-09T05:00:10Z'));
    findMany().mockRejectedValueOnce(new Error('db down'));
    const r = await countBitrixLeads('bx-wa-5', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(1);
    expect(r.crmSummary.sources.whatsapp.deals).toBe(0);
    expect(r.crmSummary.total.deals).toBe(r.total);
  });
});

// «Сверка с CRM»: сделка с источником «Форма на сайте…» — корзина site по НАЗВАНИЮ источника
// (решение владельца 23.10: по названию, не по коду SOURCE_ID — у Финконсалта код WEB зовётся
// «Электронная почта»). Сайтовый источник главнее рекламной переписки WhatsApp, как у меток.
describe('countBitrixLeads: crmSummary — источник сайта по названию', () => {
  const findMany = () => prisma.conversation.findMany as unknown as Mock;
  // Σ корзин == total держится по построению (finishSummary), проверяем инвариант в каждом кейсе.
  const sumBuckets = (r: Awaited<ReturnType<typeof countBitrixLeads>>) =>
    Object.values(r.crmSummary.sources).reduce((s, b) => s + b.deals, 0);
  const deal = (id: string, sourceId: string | undefined, utmSource: string, createdAtIso: string, contactId: string | null = null) => ({
    id, pipelineId: 'C3', statusId: 'C3:NEW', phone: null, price: 0, contactId, sourceId,
    createdAt: Math.floor(new Date(createdAtIso).getTime() / 1000),
    utm: utmSource ? { utm_source: utmSource, utm_campaign: 'камп', utm_content: 'c', utm_term: AD } : {},
  });
  const conv = (bitrixContactId: string) => ({ bitrixContactId, firstMessageAt: new Date('2026-07-09T05:00:00Z') });
  const useDeals = (...ds: any[]) => { h.adapter.fetchDeals = async () => ds; };
  const useSourceNames = (map: Map<string, string> | Error) => {
    h.adapter.fetchSourceNames = map instanceof Error
      ? async () => { throw map; }
      : async () => map;
  };

  it('заявка с формы сайта без UTM — site, а не «без метки»', async () => {
    useDeals(deal('s1', 'WEB', '', '2026-07-09T06:00:00Z'));
    useSourceNames(new Map([['WEB', 'Форма на сайте (курс X)']]));
    const r = await countBitrixLeads('bx-site-1', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(1);
    expect(r.crmSummary.sources.untagged.deals).toBe(0);
    expect(sumBuckets(r)).toBe(r.crmSummary.total.deals);
  });

  it('сайтовая сделка контакта рекламной переписки — site, сайтовый источник главнее', async () => {
    useDeals(deal('s2', 'WEB', '', '2026-07-09T05:00:10Z', 'c1'));
    useSourceNames(new Map([['WEB', 'Форма на сайте (курс X)']]));
    findMany().mockResolvedValueOnce([]);            // привязка по телефону: переписок с ad нет
    findMany().mockResolvedValueOnce([conv('c1')]);  // рекламная переписка контакта
    const r = await countBitrixLeads('bx-site-2', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(1);
    expect(r.crmSummary.sources.whatsapp.deals).toBe(0);
    expect(sumBuckets(r)).toBe(r.crmSummary.total.deals);
  });

  it('коннектор WhatsApp с UTM facebook и рекламной перепиской — whatsapp, как раньше', async () => {
    useDeals(deal('s3', 'IM', 'fb', '2026-07-09T05:00:10Z', 'c1'));
    useSourceNames(new Map([['IM', 'Whatsapp Основной номер']]));
    findMany().mockResolvedValueOnce([conv('c1')]);
    const r = await countBitrixLeads('bx-site-3', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.whatsapp.deals).toBe(1);
    expect(r.crmSummary.sources.site.deals).toBe(0);
    expect(sumBuckets(r)).toBe(r.crmSummary.total.deals);
  });

  it('источник «Электронная почта» (код WEB у Финконсалта) — не site', async () => {
    useDeals(deal('s4', 'WEB', '', '2026-07-09T06:00:00Z'));
    useSourceNames(new Map([['WEB', 'Электронная почта']]));
    const r = await countBitrixLeads('bx-site-4', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(0);
    expect(r.crmSummary.sources.untagged.deals).toBe(1);
    expect(sumBuckets(r)).toBe(r.crmSummary.total.deals);
  });

  it('сбой чтения названий источников — корзины как без правки, функция не падает', async () => {
    useDeals(deal('s5', 'WEB', '', '2026-07-09T06:00:00Z'), deal('s6', 'IM', 'fb', '2026-07-09T05:00:10Z', 'c1'));
    useSourceNames(new Error('crm.status.list down'));
    findMany().mockResolvedValueOnce([conv('c1')]);
    const r = await countBitrixLeads('bx-site-5', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.untagged.deals).toBe(1);
    expect(r.crmSummary.sources.whatsapp.deals).toBe(1);
    expect(r.crmSummary.sources.site.deals).toBe(0);
    expect(sumBuckets(r)).toBe(r.crmSummary.total.deals);
  });

  // Плитка «Доля рекламы»: рекламная сделка = рекламная привязка ИЛИ непустой utm_source.
  // Корзина «site» сверки — не реклама: заявка с формы сайта без UTM в плитку не входит.
  it('плитка: форма сайта без UTM — корзина site, но НЕ в adDeals; whatsapp и facebook — в adDeals', async () => {
    useDeals(
      deal('f1', 'WEB', '', '2026-07-09T06:00:00Z'),            // форма сайта без UTM
      deal('f2', undefined, 'fb', '2026-07-09T06:00:00Z'),      // UTM facebook
      deal('f3', 'IM', 'fb', '2026-07-09T05:00:10Z', 'c1'),     // рекламная переписка WhatsApp
    );
    useSourceNames(new Map([['WEB', 'Форма на сайте (курс X)']]));
    findMany().mockResolvedValueOnce([conv('c1')]);
    const r = await countBitrixLeads('bx-site-6', '2026-07-08', '2026-07-10');
    expect(r.crmSummary.sources.site.deals).toBe(2);   // форма сайта и facebook — в корзине «Сайт» сверки
    expect(r.crmSummary.sources.untagged.deals).toBe(0);
    expect(r.tiles.adDeals).toBe(2);                   // но в рекламу входит только fb + whatsapp
    expect(r.tiles.allDeals).toBe(3);
    expect(r.tiles.adShare).toBeCloseTo(2 / 3);
  });
});
