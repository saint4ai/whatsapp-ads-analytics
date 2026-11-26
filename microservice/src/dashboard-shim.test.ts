// Тест браузерного ШИМА серверного дашборда (scripts/dashboard-shim.js) — порта getDashboardData
// из Код.js на fetch. Живёт здесь (как dashboard-crm-rows.test.ts), потому что vitest/CI настроены
// только в микросервисе, а у Apps Script/шима своего раннера нет.
//
// Гоняем шим в vm-песочнице со стабами window/document/location/fetch, кормим фикстуры 9 эндпоинтов
// и проверяем ГЛАВНЫЙ инвариант мерджа: Σ crm_leads по строкам === crm.total (и qualified). Именно
// здесь ловится расхождение шима с Код.js: пропущенная строка мерджа, кривой транспорт, потеря остатка.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const CRM_ROWS = readFileSync(resolve(here, '../../apps_script_dashboard/crm-rows.js'), 'utf8');
const SHIM = readFileSync(resolve(here, '../scripts/dashboard-shim.js'), 'utf8');

// ── Фикстуры ответов эндпоинтов ──────────────────────────────────────────────
// Два FB-объявления (has_kzt), CRM: total=100 при Σ byAd=70 → остаток 30 уходит в CRM_NOATTR-строку.
const AD1 = '120210000000000001';
const AD2 = '120210000000000002';
const PREVIEW_SRC = 'https://business.facebook.com/ads/api/preview_iframe.php?d=AQxyz&t=AQabc';
const BASE_FIXTURES: Record<string, any> = {
  'fb/insights': {
    data: [
      { ad_id: AD1, ad_name: 'Стат 1', campaign_id: 'c1', campaign_name: 'Камп 1', adset_id: 's1', adset_name: 'Группа 1',
        account_id: 'act_111', account_name: 'Каб A',
        spend: 100, spend_kzt: 50000, impressions: 10000, clicks: 200, date_start: '2026-07-02',
        actions: [{ action_type: 'lead', value: '5' }, { action_type: 'onsite_conversion.messaging_conversation_started_7d', value: '3' }],
        video_play_actions: [{ value: '800' }], video_p25_watched_actions: [{ value: '400' }], video_p100_watched_actions: [{ value: '100' }] },
      { ad_id: AD2, ad_name: 'Стат 2', campaign_id: 'c1', campaign_name: 'Камп 1', adset_id: 's1', adset_name: 'Группа 1',
        account_id: 'act_111', account_name: 'Каб A',
        spend: 40, spend_kzt: 20000, impressions: 5000, clicks: 90, date_start: '2026-07-03', actions: [] },
    ],
  },
  // WhatsApp-воронка: даёт по AD1 свои квалы и продажи НЕЗАВИСИМО от /crm-leads. Нужны, чтобы
  // проверить изоляцию отказов — при падении crm-leads эти цифры обязаны уцелеть.
  'funnel': { data: [{ ad_id: AD1, ad_name: 'Стат 1', conversations: 9, replied: 7, qualified: 4, sales_count: 2, sales_kzt: 500000 }] },
  'quiz-funnel': { data: { [AD2]: { leads: 3, qualified: 2, sales: 1, revenue: 250000 } } },
  'tiktok/insights': { data: [] },
  'campaign-classes': { classes: {} },
  'tiktok-funnel': { data: {}, byAd: {} },
  'crm-leads': {
    total: 100, qualified: 30, won: 6, revenue: 3000000,
    bySource: {
      facebook: { leads: 70, qualified: 25, won: 6, revenue: 3000000 },
      tiktok: { leads: 0, qualified: 0, won: 0, revenue: 0 },
      whatsapp: { leads: 0, qualified: 0, won: 0, revenue: 0 },
      untagged: { leads: 30, qualified: 5, won: 0, revenue: 0 },
    },
    byAd: {
      [AD1]: { leads: 50, qualified: 20, notQual: 18, inWork: 12, won: 6, revenue: 3000000, source: 'facebook',
               stages: { 'C3:EXECUTING': 7, 'C3:LOSE': 18 } },
      [AD2]: { leads: 20, qualified: 5, notQual: 9, inWork: 6, won: 0, revenue: 0, source: 'facebook',
               stages: { 'C3:EXECUTING': 2 } },
    },
    // Дневные разрезы CRM: Σ по дням byAdDay[ad] == byAd[ad], bySourceDay[src] == bySource[src]
    // (те же инварианты, что серверные тесты проверяют на живых функциях).
    byAdDay: {
      [AD1]: { '2026-07-02': { leads: 50, qualified: 20 } },
      [AD2]: { '2026-07-03': { leads: 20, qualified: 5 } },
    },
    bySourceDay: {
      facebook: { '2026-07-02': { leads: 50, qualified: 20 }, '2026-07-03': { leads: 20, qualified: 5 } },
      tiktok: {},
      whatsapp: {},
      // «Без метки» 30/5 в двух днях — уходит на строку CRM_NOATTR
      untagged: { '2026-07-02': { leads: 12, qualified: 5 }, '2026-07-05': { leads: 18, qualified: 0 } },
    },
    recordsSummary: { total: 4, adNew: 1, adRepeat: 1, organic: 1, unmatched: 1 },
    recordsSummaryByBranch: { '700001': { total: 3, adNew: 1, adRepeat: 0, organic: 1, unmatched: 1 }, '700002': { total: 1, adNew: 0, adRepeat: 1, organic: 0, unmatched: 0 } },
    notReachedQual: 40,
    inWork: 30,
    stages: [
      { id: 'C3:EXECUTING', name: 'Отправлено КП', pipeline: 'Теплые продажи', total: 9, revenue: 0 },
      { id: 'C3:LOSE', name: 'Сделка провалена', pipeline: 'Теплые продажи', total: 18, revenue: 0 },
    ],
    lostReasons: [{ name: 'не отвечает', count: 24 }, { name: 'СПАМ', count: 16 }],
  },
  'statuses': { campaigns: { c1: 'ACTIVE' }, adsets: {}, ads: {} },
  'accounts/health': { fb: [{ status: 1 }], tiktok: null },
  'fb/ad-preview': { src: PREVIEW_SRC },
  'capi/status': { connected: true, pixel: '12345678904821', sent: { total: 7, byEvent: { Lead: 5, Purchase: 2 } }, lastSentAt: '2026-10-22T09:12:00Z' },
};

function matchFixture(url: string, fixtures: Record<string, any>): any {
  if (url.includes('/api/tenant/me')) return fixtures.me ?? { tenant: { name: 'Test Tenant' } };
  if (url.includes('open.er-api.com')) return { rates: { KZT: 512.34 }, time_last_update_utc: '2026-07-15' };
  for (const key of Object.keys(fixtures)) if (url.includes('/api/tenant/' + key) || url.includes(key)) return fixtures[key];
  return null;
}

/** opts.fail — имена эндпоинтов, которые должны ответить 500 (проверка частичного отказа).
 *  opts.fixtures — переопределения фикстур для конкретного теста (мердж поверх базовых). */
function runShim(opts: { fail?: string[]; fixtures?: Record<string, any> } = {}) {
  const fail = opts.fail ?? [];
  const fixtures = { ...BASE_FIXTURES, ...(opts.fixtures || {}) };
  const fakeEl = () => ({ textContent: '', innerHTML: '', style: { cssText: '' }, appendChild() {}, focus() {} });
  const sandbox: any = {
    console,
    Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, encodeURIComponent, isFinite,
    location: { pathname: '/d/test', reload() {} },
    document: { getElementById: () => null, querySelector: () => null, createElement: fakeEl, body: fakeEl() },
    async fetch(url: string) {
      if (fail.some((f) => url.includes('/api/tenant/' + f))) {
        return { status: 500, async json() { return null; }, async text() { return ''; } };
      }
      const body = matchFixture(url, fixtures);
      const status = body === null ? 404 : 200;
      return { status, async json() { return body; }, async text() { return JSON.stringify(body); } };
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(CRM_ROWS, ctx, { filename: 'crm-rows.js' }); // → глобальный addCrmReconcileRows_
  vm.runInContext(SHIM, ctx, { filename: 'dashboard-shim.js' }); // → window.google.script.run
  return sandbox;
}

function callGetDashboard(sandbox: any, from: string, to: string): Promise<any> {
  return new Promise((resolveP, reject) => {
    sandbox.window.google.script.run
      .withSuccessHandler(resolveP)
      .withFailureHandler((e: any) => reject(e))
      .getDashboardData(from, to);
  });
}

describe('dashboard-shim getDashboardData — порт Код.js', () => {
  it('мердж собирается, инвариант Σ строк === amoCRM держится', async () => {
    const sandbox = runShim();
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');

    expect(res.ok).toBe(true);
    // Инвариант crm-rows: сумма заявок/квалов по ВСЕМ строкам == amoCRM (остаток ушёл в CRM_NOATTR).
    const sum = (k: string) => res.rows.reduce((s: number, r: any) => s + (Number(r[k]) || 0), 0);
    expect(sum('crm_leads')).toBe(100);
    expect(sum('qualified')).toBe(30);
    // crm-блок проброшен как есть
    expect(res.crm.total).toBe(100);
    expect(res.crm.qualified).toBe(30);
    // остаток 30 заявок (100 − 70 на объявлениях) = строка «Без метки»
    const noattr = res.rows.find((r: any) => r.campaign_id === 'crm_noattr');
    expect(noattr).toBeTruthy();
    expect(noattr.crm_leads).toBe(30);
  });

  it('объявление без расхода за период встаёт в свою кампанию, а не второй строкой с тем же именем', async () => {
    const AD3 = '120210000000000003', AD4 = '120210000000000004';
    const sandbox = runShim({ fixtures: {
      'funnel': { data: [
        { ad_id: AD3, ad_name: '2', campaign: 'Камп 1', adset: 'Группа выкл', conversations: 1, qualified: 1, sales_count: 0, sales_kzt: 0 },
        { ad_id: AD4, ad_name: '9', campaign: 'Нет в insights', adset: 'Г', conversations: 1, qualified: 0, sales_count: 0, sales_kzt: 0 },
      ] },
    } });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    const r3 = res.rows.find((r: any) => r.ad_id === AD3);
    expect(r3.campaign_id, 'id взят у объявления той же кампании').toBe('c1');
    expect(r3.adset, 'группа из /funnel').toBe('Группа выкл');
    const r4 = res.rows.find((r: any) => r.ad_id === AD4);
    expect(r4.campaign_id, 'кампании нет в insights — id не выдумываем').toBe('');
  });

  it('у двух кампаний с одним именем id не подставляем', async () => {
    const AD3 = '120210000000000003';
    const ins = BASE_FIXTURES['fb/insights'].data;
    const sandbox = runShim({ fixtures: {
      'fb/insights': { data: [ins[0], { ...ins[1], campaign_id: 'c2' }] },
      'funnel': { data: [{ ad_id: AD3, ad_name: '2', campaign: 'Камп 1', conversations: 1, qualified: 1, sales_count: 0, sales_kzt: 0 }] },
    } });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.rows.find((r: any) => r.ad_id === AD3).campaign_id).toBe('');
  });

  it('спенд суммируется, производные считаются из суммы (не усредняются)', async () => {
    const sandbox = runShim();
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    // has_kzt → спенд из spend_kzt сервера (курс дня), не usd*rate
    expect(res.totals.spend_kzt).toBe(70000);
    expect(res.perDayFx).toBe(true);
    // effRate = Σ₸ / Σ$ = 70000 / 140 = 500
    expect(res.usdToKzt).toBeCloseTo(500, 5);
    // per-ad заявки/квал перекрыты из crm.byAd (единый источник)
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1.crm_leads).toBe(50);
    expect(ad1.qualified).toBe(20);
    expect(ad1.sales).toBe(6); // won из byAd
    // мульти-каб (фаза 2): строка несёт кабинет из insights
    expect(ad1.account_id).toBe('act_111');
    expect(ad1.account_name).toBe('Каб A');
  });

  // Цена заявки на строке объявления не считалась вовсе, а цена продажи лежала под именем `cac`,
  // которого нет в реестре метрик — обе колонки вышли бы пустыми. Считаем их здесь, рядом с
  // остальными производными, чтобы объявление можно было сравнивать по цене прямо в таблице.
  it('строка объявления несёт цену заявки и цену продажи', async () => {
    const sandbox = runShim();
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1.cpl_crm).toBe(1000);              // 50 000 ₸ ÷ 50 заявок
    expect(ad1.cpl_qual).toBe(2500);             // 50 000 ₸ ÷ 20 квалов
    expect(Math.round(ad1.cpl_sale)).toBe(8333); // 50 000 ₸ ÷ 6 продаж
    expect(ad1.cac).toBeUndefined();             // старое имя ушло — иначе колонка снова разъедется
  });

  // Подписки Insta (instagram_profile_follow): Meta отдаёт число-строкой по дням; форму массива actions
  // тоже принимаем. Сумма по дням → строка объявления → итог; цена подписки — из суммы, не из среднего.
  it('подписки Insta суммируются по дням в строку и итог, цена подписки считается из суммы', async () => {
    const ins = BASE_FIXTURES['fb/insights'].data;
    const sandbox = runShim({ fixtures: { 'fb/insights': { data: [
      { ...ins[0], instagram_profile_follow: '4' },
      { ad_id: AD1, campaign_id: 'c1', campaign_name: 'Камп 1', adset_id: 's1', adset_name: 'Группа 1',
        spend: 0, spend_kzt: 0, impressions: 0, clicks: 0, date_start: '2026-07-03', actions: [], instagram_profile_follow: '6' },
      { ...ins[1], instagram_profile_follow: [{ action_type: 'instagram_profile_follow', value: '2' }] },
    ] } } });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    const ad2 = res.rows.find((r: any) => r.ad_id === AD2);
    expect(ad1.ig_follows).toBe(10);
    expect(ad1.cpl_follow).toBe(5000);          // 50 000 ₸ ÷ 10 подписок
    expect(ad2.ig_follows).toBe(2);             // форма массива actions
    expect(res.totals.ig_follows).toBe(12);
  });

  // Колонки «Лиды / Записи / Продажи (Meta)»: конверсии, приписанные Meta по нашим CAPI-событиям, приходят
  // в actions как offsite_conversion.custom.<id>; категорию даёт /api/tenant/fb/custom-conversions.
  it('кастомные конверсии раскладываются по категориям: лид, запись, продажа; прочие мимо', async () => {
    const ins = BASE_FIXTURES['fb/insights'].data;
    const sandbox = runShim({ fixtures: {
      'fb/custom-conversions': { conversions: [
        { id: '11', name: 'Новая заявка (CAPI)', category: 'LEAD' },
        { id: '22', name: 'Записался (CAPI)', category: 'SCHEDULE' },
        { id: '33', name: 'Пришёл (CAPI)', category: 'PURCHASE' },
        { id: '44', name: 'Прочее', category: 'OTHER' },
      ] },
      'fb/insights': { data: [
        { ...ins[0], actions: [...ins[0].actions,
          { action_type: 'offsite_conversion.custom.11', value: '2' },
          { action_type: 'offsite_conversion.custom.22', value: '5' },
          { action_type: 'offsite_conversion.custom.33', value: '3' },
          { action_type: 'offsite_conversion.custom.44', value: '9' },
          { action_type: 'offsite_conversion.fb_pixel_custom', value: '10' }] },
        { ...ins[1], actions: [{ action_type: 'offsite_conversion.custom.22', value: '1' }] },
      ] },
    } });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1).toMatchObject({ meta_lead: 2, meta_booked: 5, meta_sale: 3 });
    expect(ad1.cpl_meta_booked).toBe(10000);                   // 50 000 ₸ ÷ 5 записей
    expect(res.totals).toMatchObject({ meta_lead: 2, meta_booked: 6, meta_sale: 3 });
  });

  it('старый сервер без списка конверсий — колонки Meta нули, дашборд работает', async () => {
    const ins = BASE_FIXTURES['fb/insights'].data;
    const sandbox = runShim({ fixtures: { 'fb/insights': { data: [{ ...ins[0], actions: [{ action_type: 'offsite_conversion.custom.22', value: '5' }] }] } } });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    expect(res.rows.find((r: any) => r.ad_id === AD1)).toMatchObject({ meta_lead: 0, meta_booked: 0, meta_sale: 0 });
  });

  it('без поля подписок колонка — ноль, а не NaN (старый кеш, кампании без цели «профиль»)', async () => {
    const sandbox = runShim();
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.rows.find((r: any) => r.ad_id === AD1).ig_follows).toBe(0);
    expect(res.rows.find((r: any) => r.ad_id === AD1).cpl_follow).toBe(0);
    expect(res.totals.ig_follows).toBe(0);
  });

  it('на 401 отдаёт errorClass=auth (гейт кода покажет форму)', async () => {
    const fakeEl = () => ({ textContent: '', innerHTML: '', style: { cssText: '' }, appendChild() {}, focus() {} });
    const sandbox: any = {
      console, Date, Math, JSON, Promise, Object, Array, Number, String, Boolean, encodeURIComponent, isFinite,
      location: { pathname: '/d/test', reload() {} },
      document: { getElementById: () => null, querySelector: () => null, createElement: fakeEl, body: fakeEl() },
      async fetch() { return { status: 401, async json() { return null; }, async text() { return ''; } }; },
    };
    sandbox.window = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(CRM_ROWS, ctx, { filename: 'crm-rows.js' });
    vm.runInContext(SHIM, ctx, { filename: 'dashboard-shim.js' });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true); // мердж не падает, но
    expect(res.errorClass).toBe('auth'); // все источники вернули 401
  });
});

// ПОВЕДЕНЧЕСКАЯ проверка переноса полей вместо текстовой. Аудит показал: проверки вида
// expect(SHIM).toContain('...') остаются ЗЕЛЁНЫМИ, если код вырезать, а строку оставить в
// комментарии — три мутации из пяти так и выжили. Здесь шим реально исполняется в vm-песочнице,
// поэтому «сервер прислал, шим потерял» ловится по факту, а не по наличию текста.
describe('шим доносит до дашборда ВСЕ поля CRM (а не только те, что вспомнили)', () => {
  it('разбивка квала и этапы доезжают в строки и в crm', async () => {
    const sandbox = runShim();
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);

    // 1) объект crm несёт поля, нужные строкам-остаткам (без них «% квала» остатка = 100%)
    expect(res.crm.notReachedQual).toBe(40);
    expect(res.crm.inWork).toBe(30);
    expect(res.crm.stages).toHaveLength(2);

    // 2) метаданные колонок этапов — по ним дашборд рисует заголовки
    const cols = res.stageCols || [];
    expect(cols.map((c: any) => c.key)).toEqual(['stage_C3_EXECUTING', 'stage_C3_LOSE']);
    expect(cols[0].name).toBe('Отправлено КП'); // человекочитаемо, а не сырой id

    // 3) числа этапов и разбивка квала — в самих строках
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1.not_qual_src).toBe(18);
    expect(ad1.in_work).toBe(12);
    expect(ad1.stage_C3_EXECUTING).toBe(7);
    expect(ad1.stage_C3_LOSE).toBe(18);

    // 4) инвариант строки: заявки = квал + не квал + в работе
    expect(ad1.qualified + ad1.not_qual_src + ad1.in_work).toBe(ad1.crm_leads);

    // 5) разбивка провалов по причинам доезжает в crm (шим собирает crm ПОЛЕ ЗА ПОЛЕМ — забыть
    //    новое поле = молча потерять его; именно поэтому проверяем факт, а не наличие строки в коде)
    expect(res.crm.lostReasons).toEqual([{ name: 'не отвечает', count: 24 }, { name: 'СПАМ', count: 16 }]);
    // Σ причин === «Не квал» — инвариант, на котором держится смысл разбивки
    expect(res.crm.lostReasons.reduce((s: number, r: any) => s + r.count, 0)).toBe(res.crm.notReachedQual);
  });

  it('salonSummary и salonSummaryByBranch (весь салон по дате визита) доезжают в crm как есть', async () => {
    const ss = {
      visits: { total: 3, adNew: 1, adRepeat: 1, organic: 1, unmatched: 0 },
      revenue: { total: 65000, adNew: 30000, adRepeat: 10000, organic: 25000, unmatched: 0 },
    };
    const sandbox = runShim({ fixtures: { 'crm-leads': { ...BASE_FIXTURES['crm-leads'], salonSummary: ss, salonSummaryByBranch: { '700001': ss } } } });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    expect(res.crm.salonSummary).toEqual(ss);
    expect(res.crm.salonSummaryByBranch).toEqual({ '700001': ss });
  });

  it('bookedSum салона (vocab salon) доезжает в строки как booked_sum и суммируется в итог', async () => {
    const base = BASE_FIXTURES['crm-leads'];
    const crm = { ...base, vocab: 'salon',
      byAd: {
        ...base.byAd,
        [AD1]: { ...base.byAd[AD1], bookedSum: 120000 },
        [AD2]: { ...base.byAd[AD2], bookedSum: 30000 },
      } };
    const res = await callGetDashboard(runShim({ fixtures: { 'crm-leads': crm } }), '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    expect(res.rows.find((r: any) => r.ad_id === AD1).booked_sum).toBe(120000);
    expect(res.rows.find((r: any) => r.ad_id === AD2).booked_sum).toBe(30000);
    // итог = Σ строк: у строки «Без метки» записей из byAd нет — 0, а не NaN
    expect(res.totals.booked_sum).toBe(150000);
  });
});

// Один упавший источник из девяти не должен обнулять то, что успешно пришло от других.
// CRM-метрики в строках ПРИСВАИВАЮТСЯ (=), а не прибавляются, поэтому безусловная перезапись
// данными из /crm-leads стирала квалы и продажи, уже полученные от /funnel и /quiz-funnel:
// на экране ROMI −100% по всей таблице, а баннер говорил лишь «CRM-заявки недоступны».
describe('падение /crm-leads не обнуляет метрики других источников', () => {
  it('квалы и продажи от funnel/quiz-funnel переживают отказ crm-leads', async () => {
    const sandbox = runShim({ fail: ['crm-leads'] });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    expect(res.sourcesDown).toContain('crmleads');   // отказ честно виден

    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1, 'строка объявления пропала').toBeTruthy();
    // /funnel дал по AD1 квалы и продажи — они обязаны остаться, а не превратиться в нули.
    expect(ad1.qualified).toBeGreaterThan(0);
    expect(ad1.sales).toBeGreaterThan(0);
    expect(ad1.revenue).toBeGreaterThan(0);
  });
});

// Тенант с Парапланом: ученика и абонемент ставит Параплан (/funnel), сделки Bitrix не двигают.
// Регресс 27.10 «Мир детства»: герой показывал «Ученик заведён 0», потому что /crm-leads затирал квалы.
describe('тенант с Парапланом: квалы и продажи из /funnel, а не из CRM', () => {
  it('строка объявления берёт квалы, продажи и выручку Параплана; заявки остаются из CRM', async () => {
    const sandbox = runShim({ fixtures: { me: { tenant: { name: 'Мир детства', paraplan: true } } } });
    const res = await callGetDashboard(sandbox, '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1).toMatchObject({ crm_leads: 50, qualified: 4, sales: 2, revenue: 500000 });
    // остатки CRM (без объявления) несут только заявки: этапы Bitrix не ученики Параплана
    const rest = res.rows.filter((r: any) => r.campaign_id === 'crm_noattr' || String(r.campaign_id).startsWith('noad_'));
    expect(rest.length).toBeGreaterThan(0);
    for (const r of rest) expect(r).toMatchObject({ qualified: 0, sales: 0, revenue: 0 });
  });

  it('без Параплана квалы и продажи по-прежнему из CRM', async () => {
    const res = await callGetDashboard(runShim(), '2026-07-01', '2026-07-15');
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1).toMatchObject({ crm_leads: 50, qualified: 20, sales: 6, revenue: 3000000 });
  });
});

// Данные графика «по дням»: by_day у строк. Инвариант — Σ по дням ЛЮБОЙ строки сходится с её
// итогами за период: spend_kzt (±0,01), crm_leads, qualified. Остатки без объявления (__noad_*,
// CRM_NOATTR) считаются по дням из bySourceDay минус то, что легло на строки объявлений.
describe('by_day — данные для графика «по дням»', () => {
  const sumBy = (row: any, k: string) => Object.values<any>(row.by_day || {}).reduce((s, d) => s + (Number(d[k]) || 0), 0);

  it('Σ_day by_day.spend_kzt == spend_kzt; crm_leads/qualified сходятся по дням, включая остатки', async () => {
    const res = await callGetDashboard(runShim(), '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    for (const row of res.rows) {
      expect(Math.abs(sumBy(row, 'spend_kzt') - row.spend_kzt), `спенд по дням: ${row.ad_id}`).toBeLessThan(0.01);
      expect(sumBy(row, 'crm_leads'), `заявки по дням: ${row.ad_id}`).toBe(row.crm_leads);
      expect(sumBy(row, 'qualified'), `квалы по дням: ${row.ad_id}`).toBe(row.qualified);
    }
    // CRM_NOATTR существует и разложен по дням из bySourceDay.untagged (30/5 за период)
    const noattr = res.rows.find((r: any) => r.campaign_id === 'crm_noattr');
    expect(noattr).toBeTruthy();
    expect(noattr.by_day).toEqual({
      '2026-07-02': { spend_kzt: 0, crm_leads: 12, qualified: 5 },
      '2026-07-05': { spend_kzt: 0, crm_leads: 18, qualified: 0 },
    });
  });

  it('день берётся из date_start строки insights; crm-цифры дня — из crm.byAdDay', async () => {
    const res = await callGetDashboard(runShim(), '2026-07-01', '2026-07-15');
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1.by_day['2026-07-02']).toEqual({ spend_kzt: 50000, crm_leads: 50, qualified: 20 });
    expect(Object.keys(ad1.by_day)).toEqual(['2026-07-02']); // дни без данных не выдумываются
  });

  it('спенд нескольких дней складывается в строку и в by_day порознь (usd-строка — по курсу)', async () => {
    const ad3 = '120210000000000003';
    const res = await callGetDashboard(runShim({
      fixtures: {
        'fb/insights': { data: [
          { ad_id: AD1, ad_name: 'Стат 1', campaign_id: 'c1', campaign_name: 'Камп 1', adset_id: 's1', adset_name: 'Группа 1', account_id: 'act_111',
            spend: 60, spend_kzt: 30000, impressions: 6000, clicks: 120, date_start: '2026-07-02', actions: [] },
          { ad_id: AD1, ad_name: 'Стат 1', campaign_id: 'c1', campaign_name: 'Камп 1', adset_id: 's1', adset_name: 'Группа 1', account_id: 'act_111',
            spend: 40, spend_kzt: 20000, impressions: 4000, clicks: 80, date_start: '2026-07-05', actions: [] },
          { ad_id: ad3, ad_name: 'Usd 3', campaign_id: 'c2', campaign_name: 'Камп 2', adset_id: 's2', adset_name: 'Группа 2', account_id: 'act_222',
            spend: 2, impressions: 500, clicks: 10, date_start: '2026-07-03', actions: [] }, // без spend_kzt → курс
        ] },
      },
    }), '2026-07-01', '2026-07-15');
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1.spend_kzt).toBe(50000);                                   // Σ дней = итогу строки
    expect(ad1.by_day).toEqual({
      '2026-07-02': { spend_kzt: 30000, crm_leads: 50, qualified: 20 },  // crm-день AD1 из byAdDay
      '2026-07-05': { spend_kzt: 20000, crm_leads: 0, qualified: 0 },
    });
    const usd = res.rows.find((r: any) => r.ad_id === ad3);
    expect(usd.spend_kzt).toBeCloseTo(2 * 512.34, 2);                    // usd × rate, как итог строки
    expect(usd.by_day['2026-07-03'].spend_kzt).toBeCloseTo(2 * 512.34, 2);
  });

  it('crm.recordsSummary проброшен в crm (а byAdDay/bySourceDay туда не попадают)', async () => {
    const res = await callGetDashboard(runShim(), '2026-07-01', '2026-07-15');
    expect(res.crm.recordsSummary).toEqual({ total: 4, adNew: 1, adRepeat: 1, organic: 1, unmatched: 1 });
    // сверка по филиалам — тем же полем-в-поле
    expect(res.crm.recordsSummaryByBranch).toEqual({
      '700001': { total: 3, adNew: 1, adRepeat: 0, organic: 1, unmatched: 1 },
      '700002': { total: 1, adNew: 0, adRepeat: 1, organic: 0, unmatched: 0 },
    });
    expect(res.crm.byAdDay).toBeUndefined();
    expect(res.crm.bySourceDay).toBeUndefined();
  });

  // Паритет CRM с Altegio: сервер шлёт «Сверку с CRM», разрез по воронкам, числа плиток и причины
  // провала с долей. Шим собирает crm ПОЛЕ ЗА ПОЛЕМ — забытое поле дашборд не увидит, ошибки не будет.
  it('crm.crmSummary / byPipeline / tiles / lostReasons(share) проброшены как есть', async () => {
    const src = (deals: number, qualified: number, won: number, revenue: number) => ({ deals, qualified, won, revenue });
    const crmSummary = {
      total: src(100, 30, 6, 3000000),
      sources: { whatsapp: src(10, 4, 1, 500000), site: src(60, 20, 5, 2500000), tiktok: src(10, 2, 0, 0), untagged: src(20, 4, 0, 0) },
    };
    const byPipeline = [
      { id: 'C3', name: 'Продажи', leads: 80, qualified: 25, won: 6, revenue: 3000000 },
      { id: 'C5', name: 'Партнёры', leads: 20, qualified: 5, won: 0, revenue: 0 },
    ];
    const tiles = { avgCheck: 500000, qualRate: 0.3, inWork: 30, lost: 40, adDeals: 80, allDeals: 100, adShare: 0.8 };
    const lostReasons = [{ name: 'не отвечает', count: 24, share: 0.6 }, { name: 'СПАМ', count: 16, share: 0.4 }];
    const crm = { ...BASE_FIXTURES['crm-leads'], crmSummary, byPipeline, tiles, lostReasons };
    const res = await callGetDashboard(runShim({ fixtures: { 'crm-leads': crm } }), '2026-07-01', '2026-07-15');

    expect(res.crm.crmSummary).toEqual(crmSummary);
    expect(res.crm.byPipeline).toEqual(byPipeline);
    expect(res.crm.tiles).toEqual(tiles);
    expect(res.crm.lostReasons).toEqual(lostReasons);
    // Σ источников сверки не потерялась по дороге
    const sumSrc = Object.values(res.crm.crmSummary.sources).reduce((s: number, v: any) => s + v.deals, 0);
    expect(sumSrc).toBe(res.crm.crmSummary.total.deals);
  });

  it('старый сервер без паритетных полей: crmSummary/tiles = null, byPipeline = [], ничего не падает', async () => {
    const res = await callGetDashboard(runShim(), '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    expect(res.crm.crmSummary).toBeNull();
    expect(res.crm.tiles).toBeNull();
    expect(res.crm.byPipeline).toEqual([]);
  });

  it('старый сервер без дневных полей: по дням только спенд, ничего не падает', async () => {
    const crm = JSON.parse(JSON.stringify(BASE_FIXTURES['crm-leads']));
    delete crm.byAdDay; delete crm.bySourceDay; delete crm.recordsSummary;
    const res = await callGetDashboard(runShim({ fixtures: { 'crm-leads': crm } }), '2026-07-01', '2026-07-15');
    expect(res.ok).toBe(true);
    expect(res.crm.recordsSummary).toBeNull();
    const ad1 = res.rows.find((r: any) => r.ad_id === AD1);
    expect(ad1.by_day['2026-07-02'].spend_kzt).toBe(50000);              // спенд по дням есть
    expect(ad1.by_day['2026-07-02'].crm_leads).toBe(0);                  // CRM-дней сервер не прислал
  });
});

// Превью объявления для окна креатива: видеокреатив без файла (нет прав на Страницу) играет в iframe.
describe('шим getAdPreview — превью объявления', () => {
  const callPreview = (sandbox: any, adId: string): Promise<any> => new Promise((resolveP, reject) => {
    sandbox.window.google.script.run.withSuccessHandler(resolveP).withFailureHandler((e: any) => reject(e)).getAdPreview(adId);
  });

  it('метод есть в шиме и отдаёт src, пришедший с /api/tenant/fb/ad-preview', async () => {
    const res = await callPreview(runShim(), AD1);
    expect(res).toEqual({ ok: true, src: PREVIEW_SRC });
  });

  it('сервер ответил ошибкой (404 нет превью, 502 отказ FB) → ok:false, окно останется с картинкой', async () => {
    const res = await callPreview(runShim({ fail: ['fb/ad-preview'] }), AD1);
    expect(res.ok).toBe(false);
  });
});

// Пиксель Meta (ТЗ §5.7): статус CAPI. 404 старого сервера → null без исключения — дашборд скроет блок.
describe('шим getCapiStatus — статус пикселя', () => {
  const callCapi = (sandbox: any, from: string, to: string): Promise<any> => new Promise((resolveP, reject) => {
    sandbox.window.google.script.run.withSuccessHandler(resolveP).withFailureHandler((e: any) => reject(e)).getCapiStatus(from, to);
  });

  it('ходит на /api/tenant/capi/status с from/to и отдаёт данные', async () => {
    const fetchUrls: string[] = [];
    const sandbox = runShim();
    const realFetch = sandbox.fetch;
    sandbox.fetch = (url: string, init: any) => { fetchUrls.push(url); return realFetch(url, init); };
    const res = await callCapi(sandbox, '2026-10-01', '2026-10-07');
    expect(fetchUrls.some((u) => u.includes('/api/tenant/capi/status?from=2026-10-01&to=2026-10-07'))).toBe(true);
    expect(res.connected).toBe(true);
    expect(res.sent.total).toBe(7);
  });

  it('404 (старый сервер) → null, без исключения', async () => {
    const sandbox = runShim();
    sandbox.fetch = async () => ({ status: 404, async json() { return null; }, async text() { return ''; } });
    const res = await callCapi(sandbox, '2026-10-01', '2026-10-07');
    expect(res).toBe(null);
  });
});

// Параплан: сводка по филиалам для блока «Параплан: ученики и оплаты». Не 200 → null (блок скрыт),
// 401 → экран входа, как у остальных чтений через apiFetch.
describe('шим getParaplanSummary — сводка Параплана', () => {
  const callPp = (sandbox: any, from: string, to: string): Promise<any> => new Promise((resolveP, reject) => {
    sandbox.window.google.script.run.withSuccessHandler(resolveP).withFailureHandler((e: any) => reject(e)).getParaplanSummary(from, to);
  });
  const withFetch = (status: number, body: any) => {
    const urls: string[] = [];
    const sandbox = runShim();
    sandbox.fetch = async (url: string) => { urls.push(url); return { status, async json() { return body; }, async text() { return JSON.stringify(body); } }; };
    return { sandbox, urls };
  };

  it('ходит на /api/tenant/paraplan/summary с from/to и отдаёт ответ как есть', async () => {
    const body = { branches: [{ companyId: 'c1', branch: 'Алтын', status: { ok: true, reason: null, lastSyncAt: '2026-10-22T09:12:00.000Z' }, newStudents: 12, subscriptionSales: null }] };
    const { sandbox, urls } = withFetch(200, body);
    const res = await callPp(sandbox, '2026-10-01', '2026-10-07');
    expect(urls.some((u) => u.includes('/api/tenant/paraplan/summary?from=2026-10-01&to=2026-10-07'))).toBe(true);
    expect(res).toEqual(body);
  });

  it('не 200 (404 старый сервер, 502) → null, без исключения', async () => {
    for (const code of [404, 502]) {
      const { sandbox } = withFetch(code, null);
      expect(await callPp(sandbox, '2026-10-01', '2026-10-07')).toBe(null);
    }
  });

  it('401 → экран входа (handle401), результат null', async () => {
    const { sandbox } = withFetch(401, null);
    const appended: any[] = [];
    const el = () => ({ textContent: '', innerHTML: '', style: { cssText: '' }, appendChild() {}, focus() {} });
    sandbox.document.body = { appendChild: (o: any) => { appended.push(o); } };
    sandbox.document.getElementById = (id: string) => (id === 'dashLoginForm' || id === 'dashCode' || id === 'dashErr' ? el() : null);
    const res = await callPp(sandbox, '2026-10-01', '2026-10-07');
    expect(appended.some((o) => o.id === 'dashLogin')).toBe(true);
    expect(res).toBe(null);
  });
});

// Аватар (ТЗ §8): истёкшая сессия при «Удалить аватар» — экран входа, а не «HTTP 401» (ревью перед выкатом №6).
describe('шим deleteAvatar — истёкшая сессия', () => {
  it('401 → показывает экран входа (handle401), как apiPost/apiFetch', async () => {
    const sandbox = runShim();
    const appended: any[] = [];
    const el = () => ({ textContent: '', innerHTML: '', style: { cssText: '' }, appendChild() {}, focus() {} });
    sandbox.document.body = { appendChild: (o: any) => { appended.push(o); } };
    sandbox.document.getElementById = (id: string) => (id === 'dashLoginForm' || id === 'dashCode' || id === 'dashErr' ? el() : null);
    sandbox.fetch = async () => ({ status: 401, async json() { return null; }, async text() { return ''; } });
    const res: any = await new Promise((resolveP, reject) => {
      sandbox.window.google.script.run.withSuccessHandler(resolveP).withFailureHandler((e: any) => reject(e)).deleteAvatar();
    });
    expect(appended.some((o) => o.id === 'dashLogin')).toBe(true);
    expect(res.ok).toBe(false);
  });
});

// Раздел «Продажи»: четыре чтения. Ошибка/404 → null без исключения (раздел покажет «не удалось загрузить»),
// 401 → экран входа, как у остальных чтений через apiFetch.
describe('шим раздела «Продажи»', () => {
  const call = (sandbox: any, method: string, ...args: any[]): Promise<any> => new Promise((resolveP, reject) => {
    sandbox.window.google.script.run.withSuccessHandler(resolveP).withFailureHandler((e: any) => reject(e))[method](...args);
  });
  const withFetch = (status: number, body: any) => {
    const urls: string[] = [];
    const sandbox = runShim();
    sandbox.fetch = async (url: string) => { urls.push(url); return { status, async json() { return body; }, async text() { return ''; } }; };
    return { sandbox, urls };
  };

  it('getSalesSummary: /api/tenant/sales/summary с from, to и clock', async () => {
    const { sandbox, urls } = withFetch(200, { totals: { conversations: 3 } });
    const res = await call(sandbox, 'getSalesSummary', '2026-10-01', '2026-10-07', { clock: 'calendar' });
    expect(urls).toEqual(['/api/tenant/sales/summary?clock=calendar&from=2026-10-01&to=2026-10-07']);
    expect(res.totals.conversations).toBe(3);
  });
  it('getSalesAttention: /api/tenant/sales/attention', async () => {
    const { sandbox, urls } = withFetch(200, { total: 0, items: [] });
    await call(sandbox, 'getSalesAttention', '2026-10-01', '2026-10-07');
    expect(urls).toEqual(['/api/tenant/sales/attention?from=2026-10-01&to=2026-10-07']);
  });
  it('getSalesConversations: фильтры уходят в запрос, пустые пропускаются', async () => {
    const { sandbox, urls } = withFetch(200, { total: 0, items: [] });
    await call(sandbox, 'getSalesConversations', '2026-10-01', '2026-10-07', { speed: 'over60', outcome: 'closed', flag: '', cursor: undefined, qualified: true });
    expect(urls).toEqual(['/api/tenant/sales/conversations?speed=over60&outcome=closed&qualified=true&from=2026-10-01&to=2026-10-07']);
  });
  it('getSalesQuality: /api/tenant/sales/quality с from и to; 404 и 500 дают null', async () => {
    const { sandbox, urls } = withFetch(200, { enabled: true, coverage: { scored: 5, eligible: 9, total: 12 } });
    const res = await call(sandbox, 'getSalesQuality', '2026-10-01', '2026-10-07');
    expect(urls).toEqual(['/api/tenant/sales/quality?from=2026-10-01&to=2026-10-07']);
    expect(res.coverage.scored).toBe(5);
    for (const status of [404, 500]) {
      const f = withFetch(status, null);
      expect(await call(f.sandbox, 'getSalesQuality', '2026-10-01', '2026-10-07'), String(status)).toBeNull();
    }
  });
  it('getSalesConversation: id экранируется, параметры страницы передаются', async () => {
    const { sandbox, urls } = withFetch(200, { messages: [] });
    await call(sandbox, 'getSalesConversation', 'c/1 x', { cursor: 'm5', limit: 50 });
    await call(sandbox, 'getSalesConversation', 'c1');
    expect(urls).toEqual(['/api/tenant/sales/conversation/c%2F1%20x?cursor=m5&limit=50', '/api/tenant/sales/conversation/c1']);
  });
  it('404 и 500 → null, без исключения', async () => {
    for (const status of [404, 500]) {
      const { sandbox } = withFetch(status, null);
      for (const m of ['getSalesSummary', 'getSalesAttention', 'getSalesConversations']) expect(await call(sandbox, m, '2026-10-01', '2026-10-07'), `${m} ${status}`).toBeNull();
      expect(await call(sandbox, 'getSalesConversation', 'c1')).toBeNull();
    }
  });
  it('401 → экран входа (handle401) и null', async () => {
    const { sandbox } = withFetch(401, null);
    const appended: any[] = [];
    const el = () => ({ textContent: '', innerHTML: '', style: { cssText: '' }, appendChild() {}, focus() {} });
    sandbox.document.body = { appendChild: (o: any) => { appended.push(o); } };
    sandbox.document.getElementById = (id: string) => (id === 'dashLoginForm' || id === 'dashCode' || id === 'dashErr' ? el() : null);
    expect(await call(sandbox, 'getSalesSummary', '2026-10-01', '2026-10-07')).toBeNull();
    expect(appended.some((o) => o.id === 'dashLogin')).toBe(true);
  });
});
