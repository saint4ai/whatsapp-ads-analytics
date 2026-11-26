// CAPI для amoCRM и Altegio через настоящий runCapiDispatch: сделки из crm_leads (amo) и записи
// (Altegio), события с именами из карты, value в тенге, дедуп между прогонами, dryRun, окно истории
// (30 дней у amo и Altegio, 180 у Bitrix).
// Замоканы prisma, воронки amo, курсы и fetch (граф API) — в Meta и в CRM ничего не уходит.
// Фикстуры без персональных данных: телефоны 7700000xxxx.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

const h = vi.hoisted(() => ({
  tenants: [] as any[],
  leads: [] as any[],
  convs: [] as any[],
  cfgs: [] as any[],
  sent: [] as any[],
  runs: [] as any[],
  altegioRecords: [] as any[],
  firstSeen: [] as { phoneKey: string; firstAt: Date }[],
  btxPipelines: [] as any[],
  findDeals: null as null | ((ids: string[]) => Promise<any[]>),
}));

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findMany: async ({ where }: any) => h.tenants.filter((t) =>
        where.crmType.in.includes(t.crmType) && (!where.slug || t.slug === where.slug) && (where.capiEnabled === undefined || t.capiEnabled)),
    },
    conversation: { findMany: async () => h.convs },
    altegioClientFirstSeen: { findMany: async ({ where }: any) => h.firstSeen.filter((r) => where.phoneKey.in.includes(r.phoneKey)) },
    amoPipelineConfig: { findMany: async () => h.cfgs },
    // окно как в запросе диспетчера: создана ИЛИ закрыта не раньше gte
    crmLead: {
      findMany: async ({ where }: any) => {
        const since: Date = where.AND[0].OR[0].createdAtAmo.gte;
        return h.leads.filter((l) => (l.createdAtAmo && l.createdAtAmo >= since) || (l.closedAtAmo && l.closedAtAmo >= since));
      },
      count: async ({ where }: any) => {
        const since: Date = where.createdAtAmo.lt;
        return h.leads.filter((l) => l.sourceAdId && l.source !== 'tiktok' && l.createdAtAmo < since && (!l.closedAtAmo || l.closedAtAmo < since)).length;
      },
    },
    capiSentEvent: {
      findMany: async () => h.sent,
      createMany: async ({ data }: any) => { h.sent.push(...data); return { count: data.length }; },
    },
    capiBackfillRun: { create: async ({ data }: any) => { h.runs.push(data); return data; } },
  },
}));

vi.mock('../integrations/status.ts', () => ({ reportIntegration: vi.fn(async () => {}) }));
vi.mock('../services/tenant-fb.ts', async (orig) => ({ ...(await orig<object>()), getFbAccessToken: async () => 'test-token' }));

// Воронки amo: две воронки, у обеих «успешно» = 142, «закрыто» = 143 (так устроен amo).
vi.mock('../connectors/amo-adapter.ts', () => ({
  createAmoAdapter: async () => ({
    fetchPipelines: async () => [
      { id: '10', name: 'Продажи', statuses: [
        { id: '1', name: 'Новая', sort: 10, kind: 'open' }, { id: '2', name: 'Квал', sort: 20, kind: 'open' },
        { id: '142', name: 'Успешно', sort: 10000, kind: 'won' }, { id: '143', name: 'Закрыто', sort: 11000, kind: 'loss' },
      ] },
      { id: '11', name: 'Повторные', statuses: [
        { id: '5', name: 'Новая', sort: 10, kind: 'open' },
        { id: '142', name: 'Успешно', sort: 10000, kind: 'won' }, { id: '143', name: 'Закрыто', sort: 11000, kind: 'loss' },
      ] },
    ],
  }),
}));

// Курс: USD = 480 ₸ на каждый день окна; EUR курса нет.
vi.mock('./fx-rate.ts', () => ({
  getFxRates: async (from: string, to: string) => {
    const out = new Map<string, Map<string, number>>();
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
      out.set(d.toISOString().slice(0, 10), new Map([['KZT', 1], ['USD', 480]]));
    }
    return out;
  },
}));

// Bitrix: сам прогон нужен только ради окна истории — сделок нет, адаптер пустой.
const adSourcedBitrixDeals = vi.fn(async (..._a: unknown[]) => [] as any[]);
vi.mock('../connectors/bitrix-adapter.ts', () => ({
  createBitrixAdapter: async () => ({
    fetchPipelines: async () => h.btxPipelines,
    fetchContactPhones: async () => new Map(),
    findDealsByContact: async (ids: string[]) => (h.findDeals ? h.findDeals(ids) : []),
  }),
}));
vi.mock('../services/bitrix-funnel.ts', () => ({ adSourcedBitrixDeals: (...a: unknown[]) => adSourcedBitrixDeals(...a) }));

const fetchAltegioRecords = vi.fn(async (..._a: unknown[]) => h.altegioRecords);
vi.mock('../services/altegio-funnel.ts', async () => {
  const { ALTEGIO_DEFAULT_STAGE_CONFIG } = await import('../connectors/altegio-adapter.ts');
  return { loadAltegioConfig: async () => ({ stage: ALTEGIO_DEFAULT_STAGE_CONFIG, extra: null }), fetchAltegioRecords: (...a: unknown[]) => fetchAltegioRecords(...a) };
});

import { runCapiDispatch, kztToUsd, SKIPPED_OLD_KEY, CAPI_CONTACT_CHUNK, CAPI_MAX_ITEMS } from './capi-dispatch.ts';
import { reportIntegration } from '../integrations/status.ts';
import { phoneKey } from '../services/altegio-client-history.ts';

const fetchMock = vi.fn();
const sentEvents = (): any[] => fetchMock.mock.calls.flatMap(([, init]) => JSON.parse((init.body as URLSearchParams).get('data')!));
const byId = (id: string) => sentEvents().find((e) => e.event_id === id);

const lead = (over: Record<string, unknown>) => ({
  pipelineId: 10, statusId: 1, price: 0, priceCurrency: 'KZT', contactPhone: null, source: 'untagged', sourceAdId: null,
  isQualified: false, createdAtAmo: ago(5), closedAtAmo: null, ...over,
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: string, init: any) => ({
    ok: true, status: 200, json: async () => ({ events_received: JSON.parse((init.body as URLSearchParams).get('data')!).length }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(reportIntegration).mockClear();
  fetchAltegioRecords.mockClear();
  adSourcedBitrixDeals.mockClear();
  h.sent.length = 0; h.runs.length = 0;
  h.convs = []; h.altegioRecords = []; h.btxPipelines = []; h.findDeals = null;
  h.cfgs = [
    { tenantId: 'amo1', pipelineId: 10, qualifiedStatusIds: [2], wonStatusId: 142, lossStatusId: 143, saleStatusId: null },
    { tenantId: 'amo1', pipelineId: 11, qualifiedStatusIds: [], wonStatusId: 142, lossStatusId: 143, saleStatusId: null },
  ];
  h.tenants = [
    { id: 'amo1', slug: 'amo-shop', crmType: 'amocrm', capiPixelId: '900', capiEnabled: true, capiEventMap: { '2': 'QualifiedLead', '142': 'Purchase' } },
  ];
  h.leads = [
    // 1001: продана, в USD, переписка привязана к сделке (conversations.amo_lead_id)
    lead({ amoLeadId: '1001', statusId: 142, price: 100, priceCurrency: 'USD', source: 'whatsapp', sourceAdId: 'ad1', isQualified: true, closedAtAmo: ago(1) }),
    // 1002: на этапе «Квал», рекламная только по телефону (переписка начата раньше сделки)
    lead({ amoLeadId: '1002', statusId: 2, price: 5000, contactPhone: '87000000002', isQualified: true, createdAtAmo: ago(2) }),
    // 1003: органика (ни метки, ни переписки) — не уходит
    lead({ amoLeadId: '1003', statusId: 2, contactPhone: '+77000000003', isQualified: true }),
    // 1004: TikTok — не в пиксель Meta
    lead({ amoLeadId: '1004', statusId: 142, source: 'tiktok', sourceAdId: 'tt_9', contactPhone: '+77000000004', closedAtAmo: ago(1) }),
    // 1005: переписка с этим телефоном началась ПОСЛЕ создания сделки — не рекламная
    lead({ amoLeadId: '1005', statusId: 2, contactPhone: '+77000000005', isQualified: true }),
    // 1006: был квал, потом отказ (143): событие квала всё равно уходит, отказ не размечен
    lead({ amoLeadId: '1006', statusId: 143, sourceAdId: 'ad2', contactPhone: '+77000000006', isQualified: true, createdAtAmo: ago(10) }),
    // 1007: другая воронка, свой «успешно» (тот же id 142), создана давно, закрыта вчера
    lead({ amoLeadId: '1007', pipelineId: 11, statusId: 142, price: 20000, sourceAdId: 'ad3', contactPhone: '+77000000007', createdAtAmo: ago(20), closedAtAmo: ago(1) }),
    // 1008: сумма в EUR, курса нет — событие продажи уйдёт без суммы
    lead({ amoLeadId: '1008', statusId: 142, price: 50, priceCurrency: 'EUR', sourceAdId: 'ad4', contactPhone: '+77000000008', isQualified: true, createdAtAmo: ago(4), closedAtAmo: ago(1) }),
    // 1009: создана 200 дней назад, не закрыта — старше окна
    lead({ amoLeadId: '1009', statusId: 2, sourceAdId: 'ad5', contactPhone: '+77000000009', isQualified: true, createdAtAmo: ago(200) }),
  ];
  h.convs = [
    { amoLeadId: '1001', contactPhone: '+77000000001', firstMessageAt: ago(6), ctwaClid: 'clid-1' },
    { amoLeadId: null, contactPhone: '+77000000002', firstMessageAt: ago(3), ctwaClid: 'clid-2' },
    { amoLeadId: null, contactPhone: '+77000000005', firstMessageAt: ago(1), ctwaClid: 'clid-5' },
  ];
});

describe('amoCRM: события из crm_leads', () => {
  it('квал и продажа уходят с именами из карты; value в USD по курсу дня (48 000 ₸ / 480 = 100 $); нерекламные сделки не уходят', async () => {
    const r = await runCapiDispatch({ tenantSlug: 'amo-shop' });
    expect(r).toMatchObject({ tenants: 1, deals: 5, sent: 7, alreadySent: 0, skippedOld: 1, dryRun: false });
    expect(r.byEvent).toEqual({ QualifiedLead: 4, Purchase: 3 });

    // 1001: квал + продажа, 100 USD × 480 = 48 000 ₸, матч по ctwa_clid привязанной переписки
    expect(byId('1001_2')).toMatchObject({ event_name: 'QualifiedLead', action_source: 'website', user_data: { ctwa_clid: 'clid-1' } });
    expect(byId('1001_2').custom_data).toBeUndefined();
    expect(byId('1001_142')).toMatchObject({ event_name: 'Purchase', custom_data: { value: 100, currency: 'USD' }, user_data: { ctwa_clid: 'clid-1' } });
    // 1002: по телефону с перепиской, начатой раньше сделки
    expect(byId('1002_2').user_data).toMatchObject({ ctwa_clid: 'clid-2' });
    expect(byId('1002_2').user_data.ph[0]).toMatch(/^[0-9a-f]{64}$/);
    // 1006: квал-навсегда → событие квала при нынешнем отказе; метки объявления хватает, ctwa нет
    expect(byId('1006_2')).toMatchObject({ event_name: 'QualifiedLead' });
    expect(byId('1006_2').user_data.ctwa_clid).toBeUndefined();
    // 1007: в другой воронке «успешно» тоже 142 — продажа в тенге без пересчёта
    expect(byId('1007_142')).toMatchObject({ event_name: 'Purchase', custom_data: { value: 41.67, currency: 'USD' } }); // 20 000 ₸ / 480
    // 1008: курса EUR нет — продажа без суммы, а не 50 «тенге»
    expect(byId('1008_142').event_name).toBe('Purchase');
    expect(byId('1008_142').custom_data).toBeUndefined();
    // отсеяны: органика, TikTok, переписка позже сделки, старше окна
    for (const id of ['1003', '1004', '1005', '1009']) expect(sentEvents().some((e) => e.event_id?.startsWith(`${id}_`))).toBe(false);
  });

  it('прогон пишет журнал: окно, разбивка и «пропущено: старше окна»', async () => {
    await runCapiDispatch({ tenantSlug: 'amo-shop' });
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ tenantId: 'amo1', pixelId: '900', mode: 'ctwa', sent: 7, windowDays: 30 });
    expect(h.runs[0].byEvent).toEqual({ QualifiedLead: 4, Purchase: 3, [SKIPPED_OLD_KEY]: 1 });
  });

  it('второй прогон не шлёт повторно (дедуп по сделка+этап+пиксель)', async () => {
    await runCapiDispatch({ tenantSlug: 'amo-shop' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(7);

    const again = await runCapiDispatch({ tenantSlug: 'amo-shop' });
    expect(again).toMatchObject({ sent: 0, alreadySent: 7 });
    expect(fetchMock).toHaveBeenCalledTimes(1); // новых запросов в Meta нет
    expect(h.runs).toHaveLength(1);             // пустой прогон журнал не засоряет
  });

  it('dryRun считает события, но ничего не шлёт, не помечает и не пишет журнал', async () => {
    const r = await runCapiDispatch({ tenantSlug: 'amo-shop', dryRun: true, ignoreEnabled: true });
    expect(r).toMatchObject({ sent: 7, dryRun: true, skippedOld: 1 });
    expect(r.byEvent).toEqual({ QualifiedLead: 4, Purchase: 3 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    expect(h.runs).toHaveLength(0);
    expect(reportIntegration).not.toHaveBeenCalled();
  });

  it('сделки старше окна пропускаются и считаются; свежая продажа по старой сделке уходит', async () => {
    const r = await runCapiDispatch({ tenantSlug: 'amo-shop', dryRun: true, sinceDays: 3 });
    // в окне 3 дня: 1001 (закрыта вчера), 1002 (создана 2 дня назад), 1007 и 1008 (закрыты вчера)
    expect(r.deals).toBe(4);
    expect(r.byEvent).toEqual({ QualifiedLead: 3, Purchase: 3 });
    // старше окна и не закрыты в нём: 1006 (10 дней) и 1009 (200 дней); 1003/1005 без метки, 1004 TikTok
    expect(r.skippedOld).toBe(2);
  });

  it('окно по умолчанию 30 дней: сделка 31 день назад в skippedOld, 29 дней назад уходит', async () => {
    h.leads = [
      lead({ amoLeadId: '2031', statusId: 2, sourceAdId: 'ad1', contactPhone: '+77000000031', isQualified: true, createdAtAmo: ago(31) }),
      lead({ amoLeadId: '2029', statusId: 2, sourceAdId: 'ad1', contactPhone: '+77000000029', isQualified: true, createdAtAmo: ago(29) }),
    ];
    const r = await runCapiDispatch({ tenantSlug: 'amo-shop' });
    expect(r).toMatchObject({ deals: 1, sent: 1, skippedOld: 1 });
    expect(byId('2029_2').event_name).toBe('QualifiedLead');
    expect(byId('2031_2')).toBeUndefined();
    expect(h.runs[0]).toMatchObject({ windowDays: 30, sent: 1 });
    expect(h.runs[0].byEvent).toEqual({ QualifiedLead: 1, [SKIPPED_OLD_KEY]: 1 });
  });

  it('окно шире: сделка 200-дневной давности уходит, пропусков нет', async () => {
    const r = await runCapiDispatch({ tenantSlug: 'amo-shop', dryRun: true, sinceDays: 365 });
    expect(r.skippedOld).toBe(0);
    expect(r.byEvent.QualifiedLead).toBe(5);
  });

  it('без опт-ин-флага диспетчер amo-проект не трогает', async () => {
    h.tenants[0].capiEnabled = false;
    const r = await runCapiDispatch({ tenantSlug: 'amo-shop' });
    expect(r).toMatchObject({ tenants: 0, sent: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Altegio: тот же диспетчер, окно и dryRun', () => {
  const rec = (id: number, phone: string, created: Date, over: Record<string, unknown> = {}) => ({
    id, company_id: 1, attendance: 1, create_date: created.toISOString(), client: { id, phone }, services: [{ cost: 20000 }], ...over,
  });

  beforeEach(() => {
    h.tenants = [
      { id: 'alt1', slug: 'salon', crmType: 'altegio', capiPixelId: '901', capiEnabled: true, capiEventMap: { '0': 'QualifiedLead', '1': 'Purchase' } },
    ];
    h.convs = [{ contactPhone: '+77000000011', firstMessageAt: ago(5), ctwaClid: 'clid-a' }];
    h.altegioRecords = [
      rec(1, '87000000011', ago(2)),                         // пришла, рекламная переписка раньше записи
      rec(2, '87000000012', ago(2)),                         // постоянная клиентка без рекламной переписки
      rec(3, '87000000011', ago(2), { attendance: 0 }),      // записалась, ещё не пришла
    ];
    // постоянная: впервые в Altegio 200 дней назад → не новая, не уходит
    h.firstSeen = [{ phoneKey: phoneKey('87000000012')!, firstAt: ago(200) }];
  });

  // Решение владельца 02.11.2026: записи НОВЫХ клиентов салона уходят и без рекламной переписки (люди из
  // рекламы на профиль Instagram пишут в Direct/звонят), но только свежие — событие уходит «сейчас».
  it('новый клиент без рекламной переписки: свежая запись уходит без ctwa_clid, старая и постоянная — нет', async () => {
    h.altegioRecords.push(
      rec(4, '87000000013', ago(2)),                                           // новая, свежая → уходит
      rec(5, '87000000014', ago(20), { datetime: ago(19).toISOString() }),     // новая, но запись 20 дней назад → нет
    );
    await runCapiDispatch({ tenantSlug: 'salon' });
    expect(byId('4_0')).toMatchObject({ event_name: 'QualifiedLead' });
    expect(byId('4_0').user_data.ctwa_clid).toBeUndefined();
    expect(byId('4_0').user_data.ph).toHaveLength(1);                       // матч по телефону
    expect(byId('4_1')).toMatchObject({ event_name: 'Purchase', custom_data: { value: 41.67, currency: 'USD' } });
    expect(byId('5_0')).toBeUndefined();
    expect(byId('2_0')).toBeUndefined();                                     // постоянная
    expect(byId('1_1').user_data.ctwa_clid).toBe('clid-a');             // рекламные — как раньше
  });

  it('dryRun для Altegio считает события и ничего не шлёт', async () => {
    const r = await runCapiDispatch({ tenantSlug: 'salon', dryRun: true, ignoreEnabled: true });
    // запись 1: квал + продажа (20 000 ₸), запись 3: только квал; запись 2 не рекламная
    expect(r).toMatchObject({ tenants: 1, deals: 2, sent: 3, dryRun: true });
    expect(r.byEvent).toEqual({ QualifiedLead: 2, Purchase: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
  });

  it('живой прогон: продажа с суммой в USD по курсу дня, повтор ничего не шлёт', async () => {
    await runCapiDispatch({ tenantSlug: 'salon' });
    expect(byId('1_1')).toMatchObject({ event_name: 'Purchase', custom_data: { value: 41.67, currency: 'USD' }, user_data: { ctwa_clid: 'clid-a' } });
    const again = await runCapiDispatch({ tenantSlug: 'salon' });
    expect(again).toMatchObject({ sent: 0, alreadySent: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('окно по умолчанию 30 дней: записи запрашиваются только за него', async () => {
    await runCapiDispatch({ tenantSlug: 'salon', dryRun: true });
    const [, from, to] = fetchAltegioRecords.mock.calls[0] as [string, string, string];
    expect(from).toBe(ago(30).toISOString().slice(0, 10));
    expect(to).toBe(new Date().toISOString().slice(0, 10));
  });

  it('явный sinceDays перекрывает умолчание', async () => {
    await runCapiDispatch({ tenantSlug: 'salon', dryRun: true, sinceDays: 7 });
    expect((fetchAltegioRecords.mock.calls[0] as [string, string, string])[1]).toBe(ago(7).toISOString().slice(0, 10));
  });
});

describe('Bitrix24: окно прежнее, 180 дней', () => {
  beforeEach(() => {
    h.tenants = [
      { id: 'btx1', slug: 'btx-shop', crmType: 'bitrix24', capiPixelId: '902', capiEnabled: true, capiEventMap: { st1: 'QualifiedLead' } },
    ];
    h.convs = []; // переписок нет → phone-путь Bitrix, у него и есть окно в днях
    adSourcedBitrixDeals.mockResolvedValue([{ id: 'd1', contactId: 'c1', statusId: 'st1', pipelineId: 'p1', price: 100 }]);
  });

  it('рекламные сделки запрашиваются за 180 дней, а не за 30', async () => {
    await runCapiDispatch({ tenantSlug: 'btx-shop', dryRun: true });
    const [tenantId, from, to] = adSourcedBitrixDeals.mock.calls[0] as [string, string, string];
    expect(tenantId).toBe('btx1');
    expect(from).toBe(ago(180).toISOString().slice(0, 10));
    expect(to).toBe(new Date().toISOString().slice(0, 10));
  });
});

// Имя события длиннее 50 символов Meta принимает (events_received), но молча не показывает
// в пикселе — инцидент Luma 27.10.2026: 422 события «ушли», в пикселе ноль.
describe('имя события длиннее 50 — не шлём, не помечаем, статус false', () => {
  const LONG = 'StageUpdate_zapisi_vizity_altegio_prishel_usluga_okazana_prodazha'; // 65, кейс Luma

  it('длинное имя не уходит и не попадает в дедуп; короткое событие тенанта уходит; статус false с именем', async () => {
    h.tenants = [{ id: 'amo-long', slug: 'long', crmType: 'amocrm', capiPixelId: '910', capiEnabled: true, capiEventMap: { '2': 'QualifiedLead', '142': LONG } }];
    h.convs = [{ amoLeadId: '3001', contactPhone: '+77000000041', firstMessageAt: ago(6), ctwaClid: 'clid-l' }];
    h.leads = [lead({ amoLeadId: '3001', statusId: 142, price: 100, source: 'whatsapp', sourceAdId: 'ad1', isQualified: true, closedAtAmo: ago(1) })];
    const r = await runCapiDispatch({ tenantSlug: 'long' });
    expect(r.sent).toBe(1); // только короткий квал
    expect(byId('3001_2')).toMatchObject({ event_name: 'QualifiedLead' });
    expect(byId('3001_142')).toBeUndefined();
    expect(h.sent.map((x) => x.stageId)).toEqual(['2']); // длинного в дедупе нет
    expect(vi.mocked(reportIntegration)).toHaveBeenCalledTimes(1);
    const st = (vi.mocked(reportIntegration).mock.calls[0] as any)[2];
    expect(st.ok).toBe(false);
    expect(st.error).toContain('50 символов');
    expect(st.error).toContain(LONG);
  });

  it('все события тенанта длинные → ничего не шлётся и не помечается, статус false с текстом', async () => {
    h.tenants = [{ id: 'amo-long2', slug: 'long2', crmType: 'amocrm', capiPixelId: '911', capiEnabled: true, capiEventMap: { '2': LONG } }];
    h.convs = [{ contactPhone: '+77000000042', firstMessageAt: ago(6), ctwaClid: 'clid-m' }];
    h.leads = [lead({ amoLeadId: '3002', statusId: 2, contactPhone: '+77000000042', isQualified: true, createdAtAmo: ago(2) })];
    const r = await runCapiDispatch({ tenantSlug: 'long2' });
    expect(r.sent).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
    const st = (vi.mocked(reportIntegration).mock.calls[0] as any)[2];
    expect(st.ok).toBe(false);
    expect(st.error).toContain('50 символов');
  });
});

// Инцидент 27–28.10: у pec 4 020 контактов с рекламной перепиской уходили в Bitrix ОДНИМ запросом,
// прогон съедал >400 МБ, прод-контейнер (512 МБ) 13 часов падал по OOM. Теперь пачки и окно.
describe('Bitrix ctwa: сделки по контактам пачками и только за окно', () => {
  const contacts = (n: number) => Array.from({ length: n }, (_, i) => `c${i + 1}`);
  beforeEach(() => {
    h.tenants = [{ id: 'btx2', slug: 'btx-ctwa', crmType: 'bitrix24', capiPixelId: '920', capiEnabled: true, capiEventMap: { S1: 'QualifiedLead' } }];
    h.btxPipelines = [{ id: 'P', name: 'Продажи', statuses: [{ id: 'S1', name: 'Квал', sort: 10, kind: 'open' }] }];
    h.convs = contacts(250).map((c) => ({ bitrixContactId: c, contactPhone: '+77000000050', ctwaClid: `clid-${c}` }));
  });

  it('250 контактов → три запроса 100/100/50; сделка старше окна не уходит', async () => {
    const calls: number[] = [];
    h.findDeals = async (ids) => { calls.push(ids.length); return ids.map((c) => ({ id: `d-${c}`, contactId: c, statusId: 'S1', pipelineId: 'P', price: 0, createdAt: c === 'c1' ? ago(400) : ago(5) })); };
    const r = await runCapiDispatch({ tenantSlug: 'btx-ctwa', dryRun: true });
    expect(CAPI_CONTACT_CHUNK).toBe(100);
    expect(calls).toEqual([100, 100, 50]);
    expect(r.sent).toBe(249);
  });

  it('ошибка второй пачки → ничего не шлём, статус false', async () => {
    let n = 0;
    h.findDeals = async (ids) => { if (++n === 2) throw new Error('bitrix 503'); return ids.map((c) => ({ id: `d-${c}`, contactId: c, statusId: 'S1', pipelineId: 'P', price: 0, createdAt: ago(5) })); };
    const r = await runCapiDispatch({ tenantSlug: 'btx-ctwa' });
    expect(r.sent).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const st = (vi.mocked(reportIntegration).mock.calls[0] as any)[2];
    expect(st).toMatchObject({ ok: false, error: 'bitrix 503' });
  });

  it('сделок больше потолка → прогон тенанта остановлен, ничего не ушло', async () => {
    h.findDeals = async (ids) => Array.from({ length: 8000 }, (_, i) => ({ id: `d-${ids[0]}-${i}`, contactId: ids[i % ids.length], statusId: 'S1', pipelineId: 'P', price: 0, createdAt: ago(5) }));
    const r = await runCapiDispatch({ tenantSlug: 'btx-ctwa' });
    expect(r.sent).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const st = (vi.mocked(reportIntegration).mock.calls[0] as any)[2];
    expect(st.ok).toBe(false);
    expect(st.error).toContain(String(CAPI_MAX_ITEMS));
  });
});

// Суммы в CAPI — в долларах (решение владельца 02.11.2026): кабинеты в USD, ценность/ROAS в той же валюте.
describe('kztToUsd', () => {
  it('тенге → доллары по курсу, до центов', () => {
    expect(kztToUsd(48000, 480)).toBe(100);
    expect(kztToUsd(20000, 480)).toBe(41.67);
  });
  it('курс 0 или нет суммы → null (на практике usdRateToday курс 0 не отдаёт — см. capi-usd-rate.test)', () => {
    expect(kztToUsd(48000, 0)).toBeNull();
    expect(kztToUsd(null, 480)).toBeNull();
    expect(kztToUsd(0, 480)).toBeNull();
  });
});
