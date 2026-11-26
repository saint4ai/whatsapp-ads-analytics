// Тест логики ДАШБОРДА (Apps Script), а не микросервиса. Живёт здесь, потому что vitest и CI уже
// настроены только тут, а у Apps Script своего раннера нет — и именно поэтому баг ниже дожил до прода.
//
// Проверяем crm-rows.js: сверку строк таблицы с amoCRM. Ключевой инвариант —
//   Σ crm_leads по строкам === crm.total,  и  Σ строк источника X === bySource[X].leads
// Он был нарушен: TikTok-лиды без сматченного объявления не попадали ни на одну строку и молча
// уезжали в «Без метки» → TikTok показывал 111 заявок вместо 125, цена TikTok-заявки завышалась
// на 12,6%, а одна метка давала два разных числа на одном экране.

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

type Row = Record<string, any>;

// crm-rows.js — CJS-файл Apps Script (типов у него нет и быть не может: его же читает GAS).
// Тянем через createRequire и типизируем вручную — так tsc не требует .d.ts, а класть .d.ts
// рядом нельзя: clasp пушит содержимое папки в GAS.
const requireJs = createRequire(import.meta.url);
const { addCrmReconcileRows_ } = requireJs('../../apps_script_dashboard/crm-rows.js') as {
  addCrmReconcileRows_: (rows: Row[], crm: any, blankAd: (id: string) => Row) => Row[];
};
const blankAd = (id: string): Row => ({
  ad_id: id, ad_name: '', campaign: '', campaign_id: '', adset_id: '', adset: '',
  cluster: 'other', platform: 'fb', spend_kzt: 0, impressions: 0, clicks: 0,
  fb_leads: 0, crm_leads: 0, qualified: 0, sales: 0, revenue: 0,
});
/** Строка объявления, какой её отдаёт дашборд после наложения crm.byAd. */
const adRow = (id: string, leads: number, qual: number): Row =>
  Object.assign(blankAd(id), { crm_leads: leads, qualified: qual });

/** То же + продажи/выручка (как их кладёт Код.js из crm.byAd[id].won/revenue). */
const adRowFull = (id: string, leads: number, qual: number, sales: number, revenue: number): Row =>
  Object.assign(blankAd(id), { crm_leads: leads, qualified: qual, sales, revenue });

const agg = (rows: Row[], k: string) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);

/** Сумма заявок по источникам, как её увидит клиент в таблице (включая строки-остатки). */
function tableBySource(rows: Row[], crm: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    let src = crm.byAd[r.ad_id]?.source;
    if (!src && String(r.campaign_id).indexOf('noad_') === 0) src = String(r.campaign_id).slice(5);
    if (!src) continue; // строка «Без метки» — у неё источника нет по определению
    out[src] = (out[src] || 0) + (Number(r.crm_leads) || 0);
  }
  return out;
}

describe('crm-rows: сверка строк таблицы с amoCRM', () => {
  // РЕГРЕССИЯ (баг 13.07.2026). Реальные цифры с прода: TikTok 125 заявок, но лишь 111 легли на
  // объявления — у 14 не сматчено объявление (utm_content не числовой ad_id).
  it('лиды с источником, но без объявления, попадают в СВОЙ источник, а не в «Без метки»', () => {
    const crm = {
      total: 1793, qualified: 331,
      bySource: {
        whatsapp: { leads: 407, qualified: 63 },
        facebook: { leads: 342, qualified: 80 },
        tiktok:   { leads: 125, qualified: 21 },  // ← 125
        untagged: { leads: 919, qualified: 167 },
      },
      byAd: {
        wa1: { source: 'whatsapp', leads: 407, qualified: 63 },
        fb1: { source: 'facebook', leads: 342, qualified: 80 },
        tt1: { source: 'tiktok',   leads: 111, qualified: 21 },  // ← на объявления легло 111
      },
    };
    const rows = [adRow('wa1', 407, 63), adRow('fb1', 342, 80), adRow('tt1', 111, 21)];

    addCrmReconcileRows_(rows, crm, blankAd);

    // TikTok в таблице = TikTok в разбивке. Раньше было 111 против 125 — два числа под одной меткой.
    expect(tableBySource(rows, crm).tiktok).toBe(125);

    // Остаток вынесен отдельной строкой в свой source-фильтр (cluster=tiktok), а не в «Без метки».
    const noad = rows.find((r) => r.ad_name === 'TT_NOAD');
    expect(noad).toBeDefined();
    expect(noad!.crm_leads).toBe(14);
    expect(noad!.cluster).toBe('tiktok');

    // «Без метки» = ровно untagged, без чужих лидов.
    const noattr = rows.find((r) => r.ad_name === 'CRM_NOATTR');
    expect(noattr!.crm_leads).toBe(919);
    expect(noattr!.qualified).toBe(167);
  });

  it('ИНВАРИАНТ: Σ строк === amoCRM (и по заявкам, и по квалам)', () => {
    const crm = {
      total: 1793, qualified: 331,
      bySource: {
        whatsapp: { leads: 407, qualified: 63 },
        facebook: { leads: 342, qualified: 80 },
        tiktok:   { leads: 125, qualified: 21 },
        untagged: { leads: 919, qualified: 167 },
      },
      byAd: {
        wa1: { source: 'whatsapp', leads: 400, qualified: 60 }, // часть лидов без объявления
        fb1: { source: 'facebook', leads: 342, qualified: 80 },
        tt1: { source: 'tiktok',   leads: 111, qualified: 21 },
      },
    };
    const rows = [adRow('wa1', 400, 60), adRow('fb1', 342, 80), adRow('tt1', 111, 21)];

    addCrmReconcileRows_(rows, crm, blankAd);

    expect(agg(rows, 'crm_leads')).toBe(crm.total);      // 1793, ровно
    expect(agg(rows, 'qualified')).toBe(crm.qualified);  // 331, ровно

    // И каждый источник в таблице сходится со своей разбивкой.
    const t = tableBySource(rows, crm);
    expect(t.whatsapp).toBe(407);
    expect(t.facebook).toBe(342);
    expect(t.tiktok).toBe(125);
  });

  it('ИНВАРИАНТ продаж/выручки: Σ строк.sales === crm.won ПОЛНОСТЬЮ (orphan на NOAD, untagged на CRM_NOATTR)', () => {
    // Кейс жалобы клиента: часть продаж с sourceAdId=null (переименовали объявление, нечисловой
    // utm_content, сделка закрылась позже) — в bySource.won есть, в byAd нет; часть — вообще untagged.
    const crm = {
      total: 300, qualified: 60, won: 27, revenue: 2700000, // top-level итоги amoCRM (как countCrmLeads)
      bySource: {
        whatsapp: { leads: 100, qualified: 20, won: 10, revenue: 1000000 },
        facebook: { leads: 100, qualified: 20, won: 8,  revenue: 800000 },
        tiktok:   { leads: 100, qualified: 20, won: 6,  revenue: 600000 },
        untagged: { leads: 0,   qualified: 0,  won: 3,  revenue: 300000 }, // untagged-продажи → CRM_NOATTR
      },
      byAd: {
        // на объявления легли НЕ все продажи (leads сматчены полностью, а часть won — orphan):
        wa1: { source: 'whatsapp', leads: 100, qualified: 20, won: 7, revenue: 700000 },
        fb1: { source: 'facebook', leads: 100, qualified: 20, won: 5, revenue: 500000 },
        tt1: { source: 'tiktok',   leads: 100, qualified: 20, won: 4, revenue: 400000 },
      },
    };
    const rows = [adRowFull('wa1', 100, 20, 7, 700000), adRowFull('fb1', 100, 20, 5, 500000), adRowFull('tt1', 100, 20, 4, 400000)];

    addCrmReconcileRows_(rows, crm, blankAd);

    // KPI «Продажи»/«Выручка» (Σ строк) === amoCRM ПОЛНОСТЬЮ → совпадает с CRM.
    expect(agg(rows, 'sales')).toBe(27);        // crm.won
    expect(agg(rows, 'revenue')).toBe(2700000); // crm.revenue
    // Orphan fb/tt/wa-продажи — на NOAD-строки источника (noAdLeads=0, продажи всё равно добираются).
    expect(rows.find((r) => r.ad_name === 'WA_NOAD')!.sales).toBe(3);
    expect(rows.find((r) => r.ad_name === 'FB_NOAD')!.sales).toBe(3);
    expect(rows.find((r) => r.ad_name === 'TT_NOAD')!.sales).toBe(2);
    // untagged-продажи (3) — на нейтральную строку CRM_NOATTR.
    expect(rows.find((r) => r.ad_name === 'CRM_NOATTR')!.sales).toBe(3);
    expect(rows.find((r) => r.ad_name === 'CRM_NOATTR')!.revenue).toBe(300000);
  });

  it('всё сматчено → лишних строк не добавляем', () => {
    const crm = {
      total: 100, qualified: 20,
      bySource: { whatsapp: { leads: 100, qualified: 20 }, facebook: { leads: 0, qualified: 0 },
                  tiktok: { leads: 0, qualified: 0 }, untagged: { leads: 0, qualified: 0 } },
      byAd: { wa1: { source: 'whatsapp', leads: 100, qualified: 20 } },
    };
    const rows = [adRow('wa1', 100, 20)];

    addCrmReconcileRows_(rows, crm, blankAd);

    expect(rows).toHaveLength(1);                    // ни остатков, ни «Без метки»
    expect(agg(rows, 'crm_leads')).toBe(crm.total);
    expect((rows as any).reconcileDivergence).toBeNull(); // нормальный кейс → расхождения нет
  });

  it('все лиды без источника → одна строка «Без метки», сумма сходится', () => {
    const crm = {
      total: 50, qualified: 5,
      bySource: { whatsapp: { leads: 0, qualified: 0 }, facebook: { leads: 0, qualified: 0 },
                  tiktok: { leads: 0, qualified: 0 }, untagged: { leads: 50, qualified: 5 } },
      byAd: {},
    };
    const rows: Row[] = [];

    addCrmReconcileRows_(rows, crm, blankAd);

    expect(rows).toHaveLength(1);
    expect(rows[0].ad_name).toBe('CRM_NOATTR');
    expect(rows[0].platform).toBe('');               // без ложного FB-бейджа
    expect(agg(rows, 'crm_leads')).toBe(50);
  });

  it('F2: над-атрибуция (коллизия sourceAdId между каналами) — фиксируется как reconcileDivergence, не молчит', () => {
    // Один физический sourceAdId ведёт лиды ДВУХ источников: byAd[X].source=whatsapp несёт 2 лида,
    // но в bySource это 1 facebook + 1 whatsapp. onRows.whatsapp(2) > bySource.whatsapp(1) → остаток
    // уходит в минус. Раньше Math.max(0,…) молча заметал → Σ строк(3) > amoCRM(2) без сигнала.
    const crm = {
      total: 2, qualified: 0, won: 0, revenue: 0,
      bySource: {
        whatsapp: { leads: 1, qualified: 0 },
        facebook: { leads: 1, qualified: 0 },
        tiktok:   { leads: 0, qualified: 0 },
        untagged: { leads: 0, qualified: 0 },
      },
      byAd: { X: { source: 'whatsapp', leads: 2, qualified: 0 } },
    };
    const rows = [adRow('X', 2, 0)];

    addCrmReconcileRows_(rows, crm, blankAd);

    // Расхождение зафиксировано (а не заметено): whatsapp-остаток ушёл в минус.
    const div = (rows as any).reconcileDivergence as Array<any> | null;
    expect(div).not.toBeNull();
    expect(div!.some((d) => d.source === 'whatsapp' && d.leads < 0)).toBe(true);
  });

  it('пустой период не роняет и не плодит строк', () => {
    const crm = {
      total: 0, qualified: 0,
      bySource: { whatsapp: { leads: 0, qualified: 0 }, facebook: { leads: 0, qualified: 0 },
                  tiktok: { leads: 0, qualified: 0 }, untagged: { leads: 0, qualified: 0 } },
      byAd: {},
    };
    const rows: Row[] = [];
    addCrmReconcileRows_(rows, crm, blankAd);
    expect(rows).toHaveLength(0);
  });
});

// Строки-остатки («Без метки», «объявление не определено») обязаны нести разбивку «оценён / в
// работе». Без неё not_qual_src остаётся нулём из blankAd, notQualOf принимает его за факт
// (0 !== null) и «% квала» строки показывает 100% там, где реально 8 квалов из 106 заявок.
describe('строки-остатки несут разбивку квала', () => {
  it('«Без метки» не показывает 100% квала при массе необработанных', () => {
    const rows: any[] = [];
    const crm = {
      total: 106, qualified: 8, notReachedQual: 20, won: 0, revenue: 0,
      bySource: { untagged: { leads: 106, qualified: 8, won: 0, revenue: 0 } },
      byAd: {},
    };
    addCrmReconcileRows_(rows, crm, blankAd);
    const rest = rows.find((r) => r.cluster === 'crm_noattr');
    expect(rest, 'строка-остаток не создана').toBeTruthy();
    expect(rest.crm_leads).toBe(106);
    expect(rest.qualified).toBe(8);
    // 20/106 ≈ 19% оценены как не-квал → примерно 20 штук, остальные в работе.
    expect(rest.not_qual_src).toBeGreaterThan(0);
    expect(rest.in_work).toBeGreaterThan(0);
    // Главное: знаменатель «% квала» это НЕ только квалы, иначе получится 100%.
    expect(rest.qualified + rest.not_qual_src).toBeGreaterThan(rest.qualified);
    // И разбивка не выдумывает лишних заявок.
    expect(rest.qualified + rest.not_qual_src + rest.in_work).toBe(106);
  });

  // Раньше «не квал» остатка раскладывался ГЛОБАЛЬНОЙ пропорцией периода. На живом Радаре это
  // давало «без метки» 65 при факте 84 и Facebook 26 при факте 7 — под одной подписью на одном
  // экране жили три разных числа, причём в блоке, который называется «сверка с CRM».
  it('разрез берётся с сервера, а не раскладывается пропорцией', () => {
    const rows: any[] = [];
    // ФИКСТУРА НАРОЧНО РАСХОДИТСЯ С ПРОПОРЦИЕЙ: доля «не квал» по периоду = 91/150 ≈ 61%, что дало
    // бы у facebook round(43 × 0.61) = 26. Факт с сервера — 7. Совпади они, тест ничего не докажет.
    const crm = {
      total: 150, qualified: 14, notReachedQual: 91, inWork: 45, won: 0, revenue: 0,
      bySource: {
        facebook: { leads: 43, qualified: 6, notQual: 7, inWork: 30, won: 0, revenue: 0 },
        untagged: { leads: 107, qualified: 8, notQual: 84, inWork: 15, won: 0, revenue: 0 },
      },
      byAd: {},
    };
    addCrmReconcileRows_(rows, crm, blankAd);

    const fb = rows.find((r) => r.campaign_id === 'noad_facebook');
    expect(fb, 'строка остатка facebook не создана').toBeTruthy();
    expect(fb.not_qual_src).toBe(7);   // факт с сервера
    expect(fb.not_qual_src).not.toBe(26); // НЕ пропорция — ровно то число, что видел клиент
    expect(fb.in_work).toBe(43 - 6 - 7);

    const rest = rows.find((r) => r.cluster === 'crm_noattr');
    expect(rest.not_qual_src).toBe(91 - 7); // глобальный «не квал» минус ушедший на строки
    expect(rest.not_qual_src).not.toBe(65); // НЕ пропорция

    // Инвариант, ради которого «в работе» считается остатком: суммы обязаны закрываться.
    const sum = (k: string) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    expect(sum('crm_leads')).toBe(150);
    expect(sum('qualified') + sum('not_qual_src') + sum('in_work')).toBe(150);
    expect(sum('not_qual_src')).toBe(91);
  });

  // Клиент на старом контракте (сервер шлёт notReachedQual, но не разрез по источникам) обязан
  // и дальше видеть разбивку — пусть приблизительную. Иначе фикс одного клиента ломает другого.
  it('источник без разреза — фолбэк на пропорцию, цифра не пропадает', () => {
    const rows: any[] = [];
    const crm = {
      total: 100, qualified: 10, notReachedQual: 40, won: 0, revenue: 0,
      bySource: { facebook: { leads: 50, qualified: 5, won: 0, revenue: 0 } }, // notQual нет
      byAd: {},
    };
    addCrmReconcileRows_(rows, crm, blankAd);
    const fb = rows.find((r) => r.campaign_id === 'noad_facebook');
    expect(fb.not_qual_src).toBe(20); // round(50 × 40/100)
    expect(fb.in_work).toBe(50 - 5 - 20);
  });
});
