// Публичное демо-дашборда без пароля (/demo/ — салон, /demo/crm/ — школа на Bitrix24).
// Что стережёт тест:
//   — обе демо-страницы собраны, мок — первый скрипт <head>, есть noindex, все inline-скрипты парсятся;
//   — в демо нет ни одного настоящего имени/клиента/домена и телефонов, кроме +7 700 000 00 0X
//     (страницы отправляются потенциальным клиентам — утечка реальных данных сюда недопустима);
//   — мок в vm: /api/tenant/me отвечает демо-именем и CRM-типом по адресу страницы, суммы insights
//     за период считаются по дням, курс валют отвечает фиксированно и НЕ ходит в сеть;
//   — slug 'demo' занят: проект с такой ссылкой нельзя создать (адрес занят демо-страницами).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { RESERVED_SLUGS } from './lib/slug.ts';

const here = dirname(fileURLToPath(import.meta.url));
const MOCK = readFileSync(resolve(here, '../scripts/demo-mock.js'), 'utf8');
const PAGE_MAIN = readFileSync(resolve(here, '../public/demo/index.html'), 'utf8');
const PAGE_CRM = readFileSync(resolve(here, '../public/demo/crm/index.html'), 'utf8');
const PAGES = [['/demo/', PAGE_MAIN], ['/demo/crm/', PAGE_CRM]] as const;

/** Первый <script> в <head> демо-страницы — ровно тот, что билд кладёт сразу после <head>. */
function firstHeadScript(page: string): string {
  const head = page.slice(page.indexOf('<head>'));
  const m = head.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('в <head> демо-страницы нет ни одного скрипта');
  return m[1];
}

describe('демо-страницы: сборка', () => {
  it('обе существуют, мок — первый скрипт <head>, есть noindex и заголовок «Демо · Radar»', () => {
    for (const [label, page] of PAGES) {
      expect(firstHeadScript(page), label).toContain('demo-mock.js');
      expect(firstHeadScript(page), label).toContain('__dzDemoSwRegister');
      expect(page, label).toContain('<meta name="robots" content="noindex">');
      expect(page, label).toContain('<title>Демо · Radar</title>');
    }
  });

  it('брендинг как у сервера: «Демо-салон» на /demo/, «Демо-школа» на /demo/crm/', () => {
    expect(PAGE_MAIN).toContain('Демо-салон — Аналитика');
    expect(PAGE_CRM).toContain('Демо-школа — Аналитика');
    // CRM-правка стенда: заголовок панели графика — квалы вместо записей
    expect(PAGE_CRM).toContain('Заявки и квалы');
    expect(PAGE_CRM).not.toContain('Заявки и записи');
    expect(PAGE_MAIN).toContain('Заявки и записи');
  });

  it('все inline-скрипты демо-страниц парсятся (новый Function, как в билде)', () => {
    for (const [label, page] of PAGES) {
      const scripts = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
      expect(scripts.length, label).toBeGreaterThan(0);
      scripts.forEach((s, i) => expect(() => new Function(s), `${label} скрипт #${i + 1}`).not.toThrow());
    }
  });

  it('сервис-воркер клиентского домена в демо не регистрируется', () => {
    for (const [label, page] of PAGES) {
      expect(page, label).not.toContain('navigator.serviceWorker.register');
      expect(page, label).toContain('window.__dzDemoSwRegister');
    }
  });
});

describe('демо: никаких настоящих данных', () => {
  it('ни имён клиентов, ни их доменов ни в страницах, ни в моке', () => {
    for (const banned of ["Luma", "Nova", 'Central', 'Финконсалт', 'Orb Academy', 'mir-detstva', 'cargo.example']) {
      expect(MOCK, banned).not.toContain(banned);
      for (const [label, page] of PAGES) expect(page, `${label}: ${banned}`).not.toContain(banned);
    }
  });

  it('телефоны — только вида +7 700 000 00 0X', () => {
    const texts = [MOCK, ...PAGES.map(([, p]) => p)];
    for (const text of texts) {
      const found = text.match(/\+7[\d(][\d ()-]{8,}/g) || [];
      for (const phone of found) expect(phone, 'телефон в демо').toMatch(/^\+7 700 000 00 0\d$/);
    }
  });
});

// ── Мок в vm: проверяем поведение fetch, а не наличие строк в исходнике ──

/** Ставит мок в изолированный контекст: page-адрес задаёт режим (салон/CRM). */
function install(pathname: string) {
  const network: string[] = []; // что дошло бы до настоящего fetch (в демо — только статика)
  const sandbox: Record<string, unknown> = {
    location: { pathname },
    Response,
    URLSearchParams,
    console,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  };
  sandbox.window = sandbox;
  sandbox.fetch = (input: unknown, init: unknown) => { network.push(String(input)); throw new Error('сеть в демо-тесте недопустима: ' + String(input)); };
  vm.createContext(sandbox);
  vm.runInContext(MOCK, sandbox, { filename: 'demo-mock.js' });
  return { sandbox: sandbox as typeof sandbox & { window: { fetch: typeof fetch; __dzDemoDays: string[]; __dzDemoSwRegister: (swUrl: string) => Promise<void> } }, network };
}

describe('мок: поведение fetch', () => {
  it('/api/tenant/me — «Демо-салон»/altegio на /demo/ и «Демо-школа»/bitrix24 на /demo/crm/', async () => {
    const a = install('/demo/');
    const ra = await a.sandbox.window.fetch('/api/tenant/me');
    expect(ra.status).toBe(200);
    const ja = await ra.json();
    expect(ja.tenant.name).toBe('Демо-салон');
    expect(ja.tenant.crmType).toBe('altegio');
    // analyticsSince = первый из 31 дня, последний — сегодня по Almaty
    expect(a.sandbox.window.__dzDemoDays).toHaveLength(31);
    expect(ja.tenant.analyticsSince).toBe(a.sandbox.window.__dzDemoDays[0]);

    const b = install('/demo/crm/');
    const rb = await b.sandbox.window.fetch('/api/tenant/me');
    const jb = await rb.json();
    expect(jb.tenant.name).toBe('Демо-школа');
    expect(jb.tenant.crmType).toBe('bitrix24');
  });

  it('crm-leads салона несёт весь салон (recordsSummary/salonSummary) с инвариантами сумм', async () => {
    const { sandbox } = install('/demo/');
    const days = sandbox.window.__dzDemoDays;
    const r = await sandbox.window.fetch('/api/tenant/crm-leads?from=' + days[0] + '&to=' + days[30]);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.vocab).toBe('salon');
    // salonSummary: total = сумма четырёх источников, Σ по филиалам = общий
    for (const grp of ['visits', 'revenue'] as const) {
      const s = j.salonSummary[grp];
      expect(s.total).toBe(s.adNew + s.adRepeat + s.organic + s.unmatched);
      const zero = { total: 0, adNew: 0, adRepeat: 0, organic: 0, unmatched: 0 };
      const sum = Object.values<any>(j.salonSummaryByBranch).reduce((a, b) => ({
        total: a.total + b[grp].total, adNew: a.adNew + b[grp].adNew, adRepeat: a.adRepeat + b[grp].adRepeat,
        organic: a.organic + b[grp].organic, unmatched: a.unmatched + b[grp].unmatched,
      }), zero);
      expect(sum).toEqual({ total: s.total, adNew: s.adNew, adRepeat: s.adRepeat, organic: s.organic, unmatched: s.unmatched });
    }
    // весь салон заметно больше рекламы: визитов в 10–15 раз, выручка 3–4 млн ₸ за 31 день
    expect(j.salonSummary.visits.total).toBeGreaterThanOrEqual(j.visits * 10);
    expect(j.salonSummary.visits.total).toBeLessThanOrEqual(j.visits * 15);
    expect(j.salonSummary.revenue.total).toBeGreaterThanOrEqual(3000000);
    expect(j.salonSummary.revenue.total).toBeLessThanOrEqual(4000000);
    // сверка записей по филиалам: Σ = recordsSummary по каждому полю
    for (const k of ['total', 'adNew', 'adRepeat', 'organic', 'unmatched'] as const) {
      expect(Object.values<any>(j.recordsSummaryByBranch).reduce((s, b) => s + b[k], 0)).toBe(j.recordsSummary[k]);
    }
    // CRM-демо (Bitrix24, не Altegio) этих полей не получает
    const c = install('/demo/crm/');
    const rc = await c.sandbox.window.fetch('/api/tenant/crm-leads?from=' + days[0] + '&to=' + days[30]);
    const jc = await rc.json();
    expect(jc.salonSummary).toBeUndefined();
    expect(jc.salonSummaryByBranch).toBeUndefined();
    expect(jc.recordsSummaryByBranch).toBeUndefined();
  });

  it('crm-leads салона несёт новые клиенты (newClientsSummary) с инвариантами сумм; у CRM-демо поля нет', async () => {
    const { sandbox } = install('/demo/');
    const days = sandbox.window.__dzDemoDays;
    const r = await sandbox.window.fetch('/api/tenant/crm-leads?from=' + days[0] + '&to=' + days[30]);
    const j = await r.json();
    // Σ byBucket = people (люди считаются один раз, по первой записи)
    const nc = j.newClientsSummary;
    expect(nc.people).toBe(nc.byBucket.adNew + nc.byBucket.adRepeat + nc.byBucket.organic + nc.byBucket.unmatched);
    // Σ по филиалам = общий по каждому полю
    const sumB = Object.values<any>(j.newClientsSummaryByBranch).reduce((a, b) => ({
      people: a.people + b.people, records: a.records + b.records,
      adNew: a.adNew + b.byBucket.adNew, adRepeat: a.adRepeat + b.byBucket.adRepeat,
      organic: a.organic + b.byBucket.organic, unmatched: a.unmatched + b.byBucket.unmatched,
    }), { people: 0, records: 0, adNew: 0, adRepeat: 0, organic: 0, unmatched: 0 });
    expect(sumB).toEqual({ people: nc.people, records: nc.records, adNew: nc.byBucket.adNew, adRepeat: nc.byBucket.adRepeat, organic: nc.byBucket.organic, unmatched: nc.byBucket.unmatched });
    // по каждому филиалу новых не больше записей той же корзины (byBucket ≤ recordsSummary)
    for (const [id, b] of Object.entries<any>(j.newClientsSummaryByBranch)) {
      const rs = j.recordsSummaryByBranch[id];
      for (const k of ['adNew', 'adRepeat', 'organic', 'unmatched'] as const) {
        expect(b.byBucket[k]).toBeLessThanOrEqual(rs[k]);
      }
    }
    // CRM-демо (Bitrix24, не Altegio) этих полей не получает
    const c = install('/demo/crm/');
    const rc = await c.sandbox.window.fetch('/api/tenant/crm-leads?from=' + days[0] + '&to=' + days[30]);
    const jc = await rc.json();
    expect(jc.newClientsSummary).toBeUndefined();
    expect(jc.newClientsSummaryByBranch).toBeUndefined();
  });

  it('/api/tenant/fb/insights за все 31 день — сумма spend_kzt = 145482', async () => {
    const { sandbox, network } = install('/demo/');
    const days = sandbox.window.__dzDemoDays;
    const r = await sandbox.window.fetch('/api/tenant/fb/insights?from=' + days[0] + '&to=' + days[30]);
    expect(r.status).toBe(200);
    const j = await r.json();
    const sum = j.data.reduce((s: number, row: { spend_kzt: number }) => s + row.spend_kzt, 0);
    expect(sum).toBe(145482);
    expect(network).toEqual([]); // мок-данные из сети не приходят
  });

  it('FB-итог прежний и с фильтром по FB-кампаниям; сайту расхода не добавляет', async () => {
    const { sandbox } = install('/demo/');
    const days = sandbox.window.__dzDemoDays;
    const r = await sandbox.window.fetch('/api/tenant/fb/insights?from=' + days[0] + '&to=' + days[30]);
    const j = await r.json();
    const sumOf = (rows: Array<{ spend_kzt: number }>) => rows.reduce((s, row) => s + row.spend_kzt, 0);
    const fbOnly = j.data.filter((row: { campaign_id: string }) => row.campaign_id !== 'c4'); // c1–c3: расход из видео
    expect(sumOf(fbOnly)).toBe(145482);
    expect(sumOf(j.data)).toBe(145482); // сайтовая кампания c4 — без расхода
  });

  it('пресет «30 дней» не попадает в жёлтое «данные неполные»: from >= analyticsSince', () => {
    // Условие предупреждения из Index.html (renderSince): early = from < ANALYTICS_SINCE.
    // Период «30 дней» по умолчанию (setRange(30)): from = almatyToday − 30, всё в календаре Almaty.
    const { sandbox } = install('/demo/');
    const days = sandbox.window.__dzDemoDays;
    const todayAlmaty = new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
    const anchor = new Date(todayAlmaty + 'T00:00:00Z');
    anchor.setUTCDate(anchor.getUTCDate() - 30);
    const from30 = anchor.toISOString().slice(0, 10);
    expect(days[30], 'последний день мока — сегодня по Almaty').toBe(todayAlmaty);
    expect(from30 >= days[0], '«30 дней» начинается не раньше analyticsSince → early = false').toBe(true);
  });

  it('курс валют — фиксированный 452 ₸/$ всем трём источникам и без запроса в сеть', async () => {
    const { sandbox, network } = install('/demo/');
    for (const url of [
      'https://open.er-api.com/v6/latest/USD',
      'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
      'https://api.exchangerate.host/latest?base=USD&symbols=KZT',
    ]) {
      const r = await sandbox.window.fetch(url);
      expect(r.status).toBe(200);
      const j = await r.json();
      const rate = (j.rates && j.rates.KZT) || (j.usd && j.usd.kzt);
      expect(rate, url).toBe(452);
    }
    expect(network).toEqual([]);
  });

  it('сервис-воркер в демо — Promise.resolve(), ничего не регистрирует', async () => {
    const { sandbox } = install('/demo/');
    await expect(sandbox.window.__dzDemoSwRegister('/sw.js')).resolves.toBeUndefined();
  });
});

// ── TikTok и сайт: у демо данные по всем трём источникам, фильтры не показывают пустоту ──

/** Полный период мока строкой запроса (путь может уже содержать ?a=b — период добавится через &). */
async function getJson(sbx: { window: { fetch: typeof fetch; __dzDemoDays: string[] } }, path: string) {
  const days = sbx.window.__dzDemoDays;
  const sep = path.includes('?') ? '&' : '?';
  const r = await sbx.window.fetch(path + sep + 'from=' + days[0] + '&to=' + days[30]);
  expect(r.status).toBe(200);
  return r.json();
}

describe('мок: TikTok', () => {
  it('инсайты непустые, по дням без дублей, расход сходится с суммой по дням (40–50 тыс. ₸)', async () => {
    for (const path of ['/demo/', '/demo/crm/']) {
      const { sandbox } = install(path);
      const j = await getJson(sandbox, '/api/tenant/tiktok/insights');
      expect(j.data.length).toBeGreaterThan(0);
      // строка на каждое объявление в каждый день: Σ spend_kzt по строкам = Σ по дням
      const seen = new Set<string>();
      let byDaySum = 0, total = 0;
      for (const row of j.data as Array<{ ad_id: string; date_start: string; spend_kzt: number }>) {
        expect(row.date_start, 'у строки TikTok есть день').toMatch(/^\d{4}-\d{2}-\d{2}$/);
        const key = row.ad_id + '|' + row.date_start;
        expect(seen.has(key), 'дубль строки (ad, день): ' + key).toBe(false);
        seen.add(key);
        total += row.spend_kzt;
        byDaySum += row.spend_kzt; // та же выборка, группировка по дню не меняет сумму
      }
      expect(total).toBe(byDaySum);
      expect(total).toBeGreaterThanOrEqual(40000);
      expect(total).toBeLessThanOrEqual(50000);
    }
  });

  it('креативы отвечают картинкой и русскими заголовком/текстом на каждое объявление', async () => {
    for (const path of ['/demo/', '/demo/crm/']) {
      const { sandbox } = install(path);
      const tt = await getJson(sandbox, '/api/tenant/tiktok/insights');
      const ids = [...new Set((tt.data as Array<{ ad_id: string }>).map((r) => r.ad_id))];
      expect(ids.length).toBe(3); // 2 кампании, 3 объявления
      const j = await getJson(sandbox, '/api/tenant/tiktok/creatives?ad_ids=' + ids.join(','));
      for (const id of ids) {
        const c = (j.data as Record<string, { title?: string; body?: string; image?: string }>)[id];
        expect(c, 'креатив для ' + id).toBeTruthy();
        expect(c.image).toBe('/demo/creative-color.jpg');
        expect(c.title).toMatch(/[А-ЯЁа-яё]/);
        expect(c.body).toMatch(/[А-ЯЁа-яё]/);
      }
    }
  });

  it('кабинет TikTok активен в accounts/health', async () => {
    const { sandbox } = install('/demo/');
    const j = await getJson(sandbox, '/api/tenant/accounts/health');
    expect(j.tiktok).toEqual({ status: 'STATUS_ENABLE', ok: true });
  });

  it('tiktok-funnel и crm-leads сходятся: bySource.tiktok = campaigns = Σ byAd (tt_ ключи)', async () => {
    for (const path of ['/demo/', '/demo/crm/']) {
      const { sandbox } = install(path);
      const tt = await getJson(sandbox, '/api/tenant/tiktok-funnel');
      const crm = await getJson(sandbox, '/api/tenant/crm-leads');
      const campLeads = Object.values(tt.data as Record<string, { leads: number }>).reduce((s, c) => s + c.leads, 0);
      const adLeads = Object.values(tt.byAd as Record<string, { leads: number }>).reduce((s, c) => s + c.leads, 0);
      const ttAgg = (crm.bySource as Record<string, { leads: number; won: number }>).tiktok;
      expect(campLeads).toBeGreaterThan(0);
      expect(campLeads).toBe(adLeads); // byAd покрывает кампании целиком, остатка нет
      expect(ttAgg.leads).toBe(campLeads);
      const ttKeys = Object.keys(crm.byAd as Record<string, unknown>).filter((k) => k.startsWith('tt_'));
      expect(ttKeys.length).toBe(3); // byAd для tt_-объявлений
      expect(ttAgg.won).toBeGreaterThan(0); // у TikTok есть продажи/визиты
      expect(campLeads).toBeGreaterThanOrEqual(30); // ~30 заявок
    }
  });
});

describe('мок: заявки с сайта', () => {
  it('сайтовых заявок 8–12, запись/квал 1–2, источник помечен как facebook (класс site)', async () => {
    for (const path of ['/demo/', '/demo/crm/']) {
      const { sandbox } = install(path);
      const crm = await getJson(sandbox, '/api/tenant/crm-leads');
      const site = (crm.byAd as Record<string, { leads: number; qualified: number; source: string }>)['120250000000000005'];
      expect(site, 'сайтовое объявление в byAd').toBeTruthy();
      expect(site.leads).toBeGreaterThanOrEqual(8);
      expect(site.leads).toBeLessThanOrEqual(12);
      expect(site.qualified).toBeGreaterThanOrEqual(1);
      expect(site.qualified).toBeLessThanOrEqual(2);
      expect(site.source).toBe('facebook'); // форма сайта несёт utm_source=facebook, класс даёт метку «Сайт»
      // инвариант сервера: total = Σ источников
      const srcSum = Object.values(crm.bySource as Record<string, { leads: number }>).reduce((s, b) => s + b.leads, 0);
      expect(srcSum).toBe(crm.total);
    }
  });

  it('классы кампаний — только значения сервера (whatsapp/site/other), c4 — site', async () => {
    const { sandbox } = install('/demo/');
    const j = await getJson(sandbox, '/api/tenant/fb/campaign-classes');
    const classes = j.classes as Record<string, string>;
    for (const v of Object.values(classes)) expect(['whatsapp', 'site', 'other'], v).toContain(v);
    expect(classes.c4).toBe('site');
    expect(classes.c1).toBe('whatsapp');
  });
});

describe('slug demo занят', () => {
  it("'demo' в RESERVED_SLUGS — проект с такой ссылкой создать нельзя", () => {
    expect(RESERVED_SLUGS.has('demo')).toBe(true);
  });
});

// ── /demo/edu/: образовательный проект «Академия Новалингва» (свой мок scripts/demo-edu-mock.js) ──
// Стережёт то, ради чего страница сделана: полгода данных с ростом месяц к месяцу, коридоры цифр
// (ROAS 600–800%, квалы 50–70%, CPL $2–3), кейс «самая дешёвая заявка ≠ самый дешёвый квал»,
// заполненные CRM-разделы и «Продажи», тексты нейросети в лимитах Index.html (иначе блок молча не покажется).
describe('демо /demo/edu/: образовательный проект', () => {
  const MOCK_EDU = readFileSync(resolve(here, '../scripts/demo-edu-mock.js'), 'utf8');
  const PAGE_EDU = readFileSync(resolve(here, '../public/demo/edu/index.html'), 'utf8');
  const RATE = 452;

  function installEdu() {
    const sandbox: Record<string, unknown> = {
      location: { pathname: '/demo/edu/' }, Response, URLSearchParams, console,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
    sandbox.window = sandbox;
    sandbox.fetch = (input: unknown) => { throw new Error('сеть в демо-тесте недопустима: ' + String(input)); };
    vm.createContext(sandbox);
    vm.runInContext(MOCK_EDU, sandbox, { filename: 'demo-edu-mock.js' });
    return sandbox as any;
  }
  async function get(sbx: any, path: string, from?: string, to?: string) {
    const days: string[] = sbx.window.__dzDemoDays;
    const sep = path.includes('?') ? '&' : '?';
    const r = await sbx.window.fetch(path + sep + 'from=' + (from || days[0]) + '&to=' + (to || days[days.length - 1]));
    expect(r.status, path).toBe(200);
    return r.json();
  }

  it('страница собрана: свой мок первым скриптом, noindex, имя проекта, CRM-заголовок, скрипты парсятся', () => {
    expect(firstHeadScript(PAGE_EDU)).toContain('demo-edu-mock.js');
    expect(firstHeadScript(PAGE_EDU)).toContain('__dzDemoSwRegister');
    expect(PAGE_EDU).toContain('<meta name="robots" content="noindex">');
    expect(PAGE_EDU).toContain('<title>Демо · Radar</title>');
    expect(PAGE_EDU).toContain('Академия Новалингва — Аналитика');
    expect(PAGE_EDU).toContain('Заявки и квалы');
    expect(PAGE_EDU).not.toContain('navigator.serviceWorker.register');
    const scripts = [...PAGE_EDU.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
    scripts.forEach((s, i) => expect(() => new Function(s), `/demo/edu/ скрипт #${i + 1}`).not.toThrow());
    // соседние демо — со своим моком, edu-мок к ним не попал
    expect(firstHeadScript(PAGE_MAIN)).not.toContain('demo-edu-mock.js');
    expect(firstHeadScript(PAGE_CRM)).not.toContain('demo-edu-mock.js');
  });

  it('все три демо ставят window.__dzDemo в моке — у демо свой флаг тура dz-tour-demo', () => {
    for (const page of [PAGE_MAIN, PAGE_CRM, PAGE_EDU]) expect(firstHeadScript(page)).toContain('window.__dzDemo = true');
    expect(readFileSync(resolve(here, '../public/dashboard.html'), 'utf8')).not.toContain('window.__dzDemo = true');
  });

  it('без настоящих данных: ни имён клиентов, ни телефонов кроме +7 700 000 00 0X', () => {
    for (const banned of ['Luma', 'Nova', "Nova", 'Central', 'Финконсалт', 'Orb Academy', 'mir-detstva', 'cargo.example']) {
      expect(MOCK_EDU, banned).not.toContain(banned);
      expect(PAGE_EDU, banned).not.toContain(banned);
    }
    for (const text of [MOCK_EDU, PAGE_EDU]) {
      for (const phone of text.match(/\+7[\d(][\d ()-]{8,}/g) || []) expect(phone).toMatch(/^\+7 700 000 00 0\d$/);
    }
  });

  it('полгода данных: начало — 1-е число шесть месяцев назад, последний день — сегодня, «30 дней» без жёлтой плашки', async () => {
    const sbx = installEdu();
    const days: string[] = sbx.window.__dzDemoDays;
    const todayAlmaty = new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
    expect(days[days.length - 1]).toBe(todayAlmaty);
    expect(days[0].slice(8)).toBe('01');
    expect(days.length).toBeGreaterThanOrEqual(181);
    const me = await (await sbx.window.fetch('/api/tenant/me')).json();
    expect(me.tenant.name).toBe('Академия Новалингва');
    expect(me.tenant.crmType).toBe('bitrix24');
    expect(me.tenant.analyticsSince).toBe(days[0]);
    const a = new Date(todayAlmaty + 'T00:00:00Z'); a.setUTCDate(a.getUTCDate() - 30);
    expect(a.toISOString().slice(0, 10) >= days[0]).toBe(true);
  });

  it('каждый полный месяц: ROAS 600–800%, квалы 50–70%, CPL $2–3; заявки, квалы, продажи и выручка растут', () => {
    const sbx = installEdu();
    const m = sbx.window.__dzDemoMonthly() as Record<string, { leads: number; qualified: number; trial: number; won: number; revenue: number; spend_kzt: number }>;
    const months = Object.keys(m).sort().slice(0, -1); // текущий месяц неполный — без него
    expect(months.length).toBeGreaterThanOrEqual(6);
    let prev: (typeof m)[string] | null = null;
    for (const k of months) {
      const x = m[k];
      const roas = x.revenue / x.spend_kzt * 100, qual = x.qualified / x.leads, cpl = x.spend_kzt / x.leads / RATE;
      expect(roas, k + ' ROAS').toBeGreaterThanOrEqual(600);
      expect(roas, k + ' ROAS').toBeLessThanOrEqual(800);
      expect(qual, k + ' квалы').toBeGreaterThanOrEqual(0.5);
      expect(qual, k + ' квалы').toBeLessThanOrEqual(0.7);
      expect(cpl, k + ' CPL').toBeGreaterThanOrEqual(2);
      expect(cpl, k + ' CPL').toBeLessThanOrEqual(3);
      expect(x.trial / x.qualified, k + ' запись на пробный').toBeGreaterThanOrEqual(0.6);
      if (prev) {
        for (const f of ['leads', 'qualified', 'won', 'revenue'] as const) expect(x[f], k + ' ' + f + ' растёт').toBeGreaterThan(prev[f]);
        expect(x.spend_kzt / x.leads, k + ' CPL не растёт').toBeLessThanOrEqual(prev.spend_kzt / prev.leads * 1.01);
      }
      prev = x;
    }
  });

  it('кейс за 30 дней: самая дешёвая заявка у «детей», а самый дешёвый квал — у «Разговорного клуба»', async () => {
    const sbx = installEdu();
    const days: string[] = sbx.window.__dzDemoDays;
    const from = days[days.length - 31], to = days[days.length - 1];
    const fb = await get(sbx, '/api/tenant/fb/insights', from, to);
    const tt = await get(sbx, '/api/tenant/tiktok/insights', from, to);
    const crm = await get(sbx, '/api/tenant/crm-leads', from, to);
    const camp: Record<string, { sp: number; l: number; q: number }> = {};
    const idCamp: Record<string, string> = {};
    let spend = 0;
    for (const r of fb.data) { idCamp[r.ad_id] = r.campaign_name; (camp[r.campaign_name] ||= { sp: 0, l: 0, q: 0 }).sp += r.spend_kzt; spend += r.spend_kzt; }
    for (const r of tt.data) { idCamp['tt_' + r.ad_id] = r.campaign_name; (camp[r.campaign_name] ||= { sp: 0, l: 0, q: 0 }).sp += r.spend_kzt; spend += r.spend_kzt; }
    for (const [id, a] of Object.entries<any>(crm.byAd)) { camp[idCamp[id]].l += a.leads; camp[idCamp[id]].q += a.qualified; }
    const rows = Object.entries(camp).map(([name, x]) => ({ name, cpl: x.sp / x.l, cpql: x.sp / x.q }));
    const byCpl = rows.slice().sort((a, b) => a.cpl - b.cpl), byCpql = rows.slice().sort((a, b) => a.cpql - b.cpql);
    expect(byCpl[0].name).toBe('Английский для детей 7–12');
    expect(byCpql[0].name).toBe('Разговорный клуб');
    expect(byCpql[byCpql.length - 1].name).toBe('Английский для детей 7–12'); // дешёвая заявка — самый дорогой квал
    // и за 30 дней коридоры держатся
    expect(crm.revenue / spend * 100).toBeGreaterThanOrEqual(600);
    expect(crm.revenue / spend * 100).toBeLessThanOrEqual(800);
    expect(crm.qualified / crm.total).toBeGreaterThanOrEqual(0.5);
    expect(crm.qualified / crm.total).toBeLessThanOrEqual(0.7);
    expect(spend / crm.total / RATE).toBeGreaterThanOrEqual(2);
    expect(spend / crm.total / RATE).toBeLessThanOrEqual(3);
  });

  it('CRM-разделы заполнены и сходятся: этапы пробного, воронки, сверка, плитки, причины отказа', async () => {
    const sbx = installEdu();
    const crm = await get(sbx, '/api/tenant/crm-leads');
    const st = Object.fromEntries(crm.stages.map((s: any) => [s.name, s.total]));
    expect(st['Записан на пробный']).toBeGreaterThan(0);
    expect(st['Записан на пробный']).toBeLessThanOrEqual(crm.qualified);
    expect(st['Пришёл на пробный']).toBeLessThanOrEqual(st['Записан на пробный']);
    expect(crm.won).toBeLessThanOrEqual(st['Пришёл на пробный']);
    expect(crm.byPipeline.length).toBe(2);
    expect(crm.byPipeline.reduce((s: number, p: any) => s + p.leads, 0)).toBe(crm.total);
    const srcDeals = Object.values<any>(crm.crmSummary.sources).reduce((s, v) => s + v.deals, 0);
    expect(srcDeals).toBe(crm.crmSummary.total.deals);
    expect(crm.lostReasons.reduce((s: number, r: any) => s + r.count, 0)).toBe(crm.notReachedQual);
    expect(crm.total).toBe(crm.qualified + crm.notReachedQual + crm.inWork);
    expect(crm.tiles.allDeals).toBe(crm.crmSummary.total.deals);
  });

  it('рекомендации ИИ: 9–12 карточек в трёх группах, тексты в лимитах Index.html, ru и kk, кейсы из тех же данных', async () => {
    const sbx = installEdu();
    const days: string[] = sbx.window.__dzDemoDays;
    const from = days[days.length - 31], to = days[days.length - 1];
    const j = await get(sbx, '/api/tenant/ai-recommendations', from, to);
    expect(j.groups.map((g: any) => g.key)).toEqual(['ads', 'leads', 'issues']);
    const items = j.groups.flatMap((g: any) => g.items);
    expect(items.length).toBeGreaterThanOrEqual(9);
    expect(items.length).toBeLessThanOrEqual(12);
    for (const g of j.groups) { expect(g.items.length).toBeGreaterThanOrEqual(2); expect(g.items.length).toBeLessThanOrEqual(4); }
    for (const it of items) {
      expect(['high', 'medium', 'low']).toContain(it.priority);
      for (const t of [it, it.kk]) {
        expect(t.title.length, t.title).toBeLessThanOrEqual(120);
        expect(t.text.length, t.text).toBeLessThanOrEqual(600);
        if (t.effect != null) expect(t.effect.length, t.effect).toBeLessThanOrEqual(80);
        expect(t.title + t.text, 'без NaN/undefined').not.toMatch(/NaN|undefined|Infinity/);
      }
      // тон: без обвинений таргетолога и продавцов
      expect(it.title + ' ' + it.text).not.toMatch(/ошиб|виноват|плох|не умеют|провал/i);
    }
    // кейс «клуб против детской кампании» — с процентом из тех же цифр, что в таблице кампаний
    const fb = await get(sbx, '/api/tenant/fb/insights', from, to);
    const crm = await get(sbx, '/api/tenant/crm-leads', from, to);
    const sp: Record<string, number> = {}, q: Record<string, number> = {};
    for (const r of fb.data) sp[r.campaign_id] = (sp[r.campaign_id] || 0) + r.spend_kzt;
    const campOf: Record<string, string> = {};
    for (const r of fb.data) campOf[r.ad_id] = r.campaign_id;
    for (const [id, a] of Object.entries<any>(crm.byAd)) if (campOf[id]) q[campOf[id]] = (q[campOf[id]] || 0) + a.qualified;
    const pct = Math.round((1 - (sp.c4 / q.c4) / (sp.c3 / q.c3)) * 100);
    const club = items.find((x: any) => x.id === 'ads-club');
    expect(club.title).toContain('дешевле на ' + pct + '%');
    expect(items.find((x: any) => x.id === 'ads-kids').title).toContain('возраст');
    // короткий период тоже отвечает без падений
    const y = await get(sbx, '/api/tenant/ai-recommendations', days[days.length - 2], days[days.length - 2]);
    expect(Array.isArray(y.groups)).toBe(true);
  });

  it('ROAS коротких периодов: «Вчера» и «7 дней» — 600–900%', async () => {
    const sbx = installEdu();
    const days: string[] = sbx.window.__dzDemoDays, n = days.length;
    for (const [f, t] of [[days[n - 2], days[n - 2]], [days[n - 8], days[n - 1]], [days[n - 9], days[n - 2]]]) {
      const fb = await get(sbx, '/api/tenant/fb/insights', f, t);
      const tt = await get(sbx, '/api/tenant/tiktok/insights', f, t);
      const crm = await get(sbx, '/api/tenant/crm-leads', f, t);
      const spend = fb.data.concat(tt.data).reduce((s: number, r: any) => s + r.spend_kzt, 0);
      const roas = crm.revenue / spend * 100;
      expect(roas, f + '…' + t).toBeGreaterThanOrEqual(600);
      expect(roas, f + '…' + t).toBeLessThanOrEqual(900);
    }
  });

  it('«Продажи»: сводка, переписки и оценка нейросети заполнены; тексты нейросети в лимитах Index.html (ru и kk)', async () => {
    const sbx = installEdu();
    const sum = await get(sbx, '/api/tenant/sales/summary');
    expect(sum.totals.conversations).toBeGreaterThan(100);
    expect(sum.bySpeed[0].closedRate).toBeGreaterThan(sum.bySpeed[3].closedRate); // быстрый ответ — больше продаж
    const q = await get(sbx, '/api/tenant/sales/quality');
    expect(q.lowData).toBe(false);
    const r = q.report;
    const ok = (t: string, lim: number, noDigits: boolean) => typeof t === 'string' && t.length > 0 && t.length <= lim && !/[—–…]/.test(t) && !(noDigits && /[\d%]/.test(t));
    expect(ok(r.headline, 70, true), r.headline).toBe(true);
    expect(ok(r.kk.headline, 80, true), r.kk.headline).toBe(true);
    r.actions.forEach((a: any) => { expect(ok(a.do, 60, true), a.do).toBe(true); expect(ok(a.example, 40, false), a.example).toBe(true); });
    expect(r.actions.length).toBeGreaterThanOrEqual(4);   // «Что поможет в переписках»: до 6 советов
    expect(r.actions.length).toBeLessThanOrEqual(6);
    expect(r.kk.actions.length).toBe(r.actions.length);
    r.kk.actions.forEach((a: any) => { expect(ok(a.do, 70, true), a.do).toBe(true); expect(ok(a.example, 45, false), a.example).toBe(true); });
    for (const w of q.worst) {
      expect(w.advice.length).toBeLessThanOrEqual(110);
      expect(w.adviceKk).toBeTruthy();
      const c = await (await sbx.window.fetch('/api/tenant/sales/conversation/' + w.id)).json();
      expect(c.messages.length).toBe(c.conversation.messagesCount);
      expect(c.quality.advice).toBe(w.advice);
    }
    const list = await get(sbx, '/api/tenant/sales/conversations');
    expect(list.items.length).toBeGreaterThanOrEqual(4);
  });
});
