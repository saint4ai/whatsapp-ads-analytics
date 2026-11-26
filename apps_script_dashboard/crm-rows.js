// Сверка строк таблицы с amoCRM. Вынесено из Код.js отдельным модулем РАДИ ТЕСТА:
// именно здесь жил баг, из-за которого TikTok показывал 111 заявок вместо 125, цена TikTok-заявки
// была завышена на 12,6%, а «Без метки» пухла — одна метка давала два разных числа на одном экране.
//
// ИНВАРИАНТЫ, которые обязаны держаться после вызова (их и проверяет тест):
//   Σ crm_leads по всем строкам === crm.total          (и то же для qualified)
//   Σ crm_leads строк источника X === crm.bySource[X].leads
//   Σ sales по всем строкам === crm.won  (ВСЕ продажи, включая без метки на строке CRM_NOATTR) →
//     KPI «Продажи»/«Выручка» совпадают с amoCRM. То же для revenue.
//
// Файл читают оба: Apps Script (функция уходит в глобальную область при concat всех .js проекта)
// и vitest (через module.exports внизу — в GAS `module` не существует, ветка не выполняется).

// Источник → как показать его «остаток»: лиды есть, а объявления нет.
// cluster важен: по нему строка попадает в свой source-фильтр на дашборде.
var NOAD_META = {
  tiktok:   { name: 'TT_NOAD', platform: 'tiktok', cluster: 'tiktok' },
  facebook: { name: 'FB_NOAD', platform: 'fb',     cluster: 'site' },
  whatsapp: { name: 'WA_NOAD', platform: 'fb',     cluster: 'whatsapp' },
};

/**
 * Добивает строки таблицы «остатками», чтобы сумма сошлась с amoCRM ровно:
 *  1) по каждому источнику — лиды, не легшие ни на одно объявление (объявление не сматчено,
 *     напр. utm_content ≠ ad_id → sourceAdId=null; либо у объявления нет строки за период).
 *     Без этой строки источник занижается, а «Без метки» завышается;
 *  2) «Без метки» — лиды, у которых источника нет вообще.
 *
 * @param {Array}    rows     строки объявлений (crm_leads/qualified уже наложены из crm.byAd)
 * @param {Object}   crm      ответ /api/tenant/crm-leads: {total, qualified, bySource, byAd}
 * @param {Function} blankAd  фабрика пустой строки (blankAd_ из Код.js)
 * @return {Array} те же rows + строки-остатки
 */
/** Доля «оценён, но не квал» среди всех заявок CRM — чтобы разложить строку-остаток на
 *  «не квал» и «в работе». Точной привязки у остатка нет по определению, поэтому берём общую
 *  пропорцию периода: это честнее, чем считать весь остаток провалом (было) или нулём (стало бы). */
function judgedRatio(crm) {
  var total = Number((crm && crm.total) || 0);
  var nq = Number((crm && crm.notReachedQual) || 0);
  return { notQualShare: total > 0 ? nq / total : 0 };
}

function addCrmReconcileRows_(rows, crm, blankAd) {
  var byAd = (crm && crm.byAd) || {};
  var bySource = (crm && crm.bySource) || {};
  // F2: over-attribution. Остаток источника = bySource[src] − onRows[src]. Если он УХОДИТ В МИНУС —
  // на строки объявлений легло больше, чем числится в bySource (один sourceAdId у двух каналов —
  // сценарий, который код «предполагает невозможным»). Math.max(0,…) не даёт уйти в минус, но тогда
  // Σ строк > amoCRM без компенсирующей строки → инвариант «Σ === amoCRM» молча ломается. Раньше это
  // заметалось кламппом. Теперь ФИКСИРУЕМ расхождение (reconcileDivergence + console.warn) — «сверка
  // разошлась» видима для диагностики, а не тихо врёт. (Полная двунаправленная сверка требует
  // source на уровне лида в byAd — отдельная задача; здесь честно сигналим о редком крае.)
  var diverged = [];

  // Сколько лидов/квалов/продаж/выручки каждого источника РЕАЛЬНО попало на строки объявлений.
  var onRows = {};
  rows.forEach(function (a) {
    var cb = byAd[a.ad_id];
    var src = cb && cb.source;
    if (!src) return;
    var o = onRows[src] || (onRows[src] = { leads: 0, qual: 0, nq: 0, won: 0, rev: 0 });
    o.leads += Number(a.crm_leads) || 0;
    o.qual += Number(a.qualified) || 0;
    o.nq += Number(a.not_qual_src) || 0;
    o.won += Number(a.sales) || 0;
    o.rev += Number(a.revenue) || 0;
  });

  Object.keys(NOAD_META).forEach(function (src) {
    var bs = bySource[src] || {};
    var on = onRows[src] || { leads: 0, qual: 0, nq: 0, won: 0, rev: 0 };
    var noAdLeads = (Number(bs.leads) || 0) - on.leads;
    var noAdQual = (Number(bs.qualified) || 0) - on.qual;
    // Продажи/выручка сверяем ТЕМ ЖЕ механизмом: продажа с sourceAdId=null (переименовали объявление →
    // промах карты имён; нечисловой utm_content; сделка закрылась позже — реклама уже не крутится, строки
    // нет) есть в bySource[src].won, но нет в byAd → без этого остатка Σ строк.sales < разбивки → на одном
    // экране KPI и «Разбивка» дают разные продажи. noAdWon может быть >0 при noAdLeads=0 (продажа закрыта
    // в периоде, а лид создан раньше) — поэтому продажи/выручка входят в guard создания строки.
    var noAdWon = (Number(bs.won) || 0) - on.won;
    var noAdRev = (Number(bs.revenue) || 0) - on.rev;
    if (noAdLeads < 0 || noAdQual < 0 || noAdWon < 0 || noAdRev < 0) {
      diverged.push({ source: src, leads: noAdLeads, qual: noAdQual, won: noAdWon, rev: noAdRev });
    }
    if (noAdLeads <= 0 && noAdQual <= 0 && noAdWon <= 0 && noAdRev <= 0) return;
    var m = NOAD_META[src];
    var a = blankAd('__noad_' + src + '__');
    a.crm_leads = Math.max(0, noAdLeads);
    a.qualified = Math.max(0, noAdQual);
    // Разбивка «оценён / ещё в работе» для остатка. Без неё not_qual_src остаётся нулём из blankAd,
    // notQualOf принимает его за факт (0 !== null) и «% квала» строки показывает 100% при 8 из 106.
    // Сервер отдаёт разрез по источнику — вычитаем ТОЧНО, тем же способом, что заявки и квалы выше.
    // Пропорция осталась фолбэком для источника, чей разрез сервер ещё не шлёт.
    if (bs.notQual != null) {
      a.not_qual_src = Math.max(0, (Number(bs.notQual) || 0) - on.nq);
    } else {
      var jr = judgedRatio(crm);
      a.not_qual_src = Math.max(0, Math.round(Math.max(0, noAdLeads) * jr.notQualShare));
    }
    // «В работе» — ВСЕГДА остаток, а не отдельное вычитание: только так держится инвариант
    // «заявки = квал + не квал + в работе», на котором стоит знаменатель «% квала». Считать его
    // независимо значит позволить сумме разъехаться, и процент начнёт врать молча.
    a.in_work = Math.max(0, Math.max(0, noAdLeads) - a.qualified - a.not_qual_src);
    a.sales = Math.max(0, noAdWon);
    a.revenue = Math.max(0, noAdRev);
    a.ad_name = m.name; a.campaign = m.name; a.campaign_id = 'noad_' + src;
    a.platform = m.platform; a.cluster = m.cluster;
    rows.push(a);
  });

  // «Без метки» — всё, что осталось: заявки/квал/продажи/выручка без источника. Добираем ВСЕ 4
  // метрики (не только заявки/квал), чтобы Σ строк === amoCRM ПОЛНОСТЬЮ и KPI «Продажи»/«Выручка»
  // совпадали с CRM (клиент сверяет с amoCRM). Untagged-продажи не привязаны к рекламе → на
  // нейтральную строку CRM_NOATTR (без бейджа, вне source-фильтров, без spend → CPS/ROMI не считаются).
  var leadsOnRows = rows.reduce(function (s, a) { return s + (Number(a.crm_leads) || 0); }, 0);
  var qualOnRows  = rows.reduce(function (s, a) { return s + (Number(a.qualified) || 0); }, 0);
  var salesOnRows = rows.reduce(function (s, a) { return s + (Number(a.sales) || 0); }, 0);
  var revOnRows   = rows.reduce(function (s, a) { return s + (Number(a.revenue) || 0); }, 0);
  var nqOnRows    = rows.reduce(function (s, a) { return s + (Number(a.not_qual_src) || 0); }, 0);
  var noAttrLeads = (Number(crm.total) || 0) - leadsOnRows;
  var noAttrQual  = (Number(crm.qualified) || 0) - qualOnRows;
  var noAttrWon   = (Number(crm.won) || 0) - salesOnRows;
  var noAttrRev   = (Number(crm.revenue) || 0) - revOnRows;
  // Отрицательный noAttr = Σ строк уже > amoCRM (над-атрибуция выше). Тоже фиксируем как расхождение.
  if (noAttrLeads < 0 || noAttrQual < 0 || noAttrWon < 0 || noAttrRev < 0) {
    diverged.push({ source: '__noattr__', leads: noAttrLeads, qual: noAttrQual, won: noAttrWon, rev: noAttrRev });
  }
  if (noAttrLeads > 0 || noAttrQual > 0 || noAttrWon > 0 || noAttrRev > 0) {
    var u = blankAd('__crm_noattr__');
    u.crm_leads = Math.max(0, noAttrLeads);
    u.qualified = Math.max(0, noAttrQual);
    // Тем же вычитанием, что заявки/квалы/продажи выше: сервер знает «не квал» целиком по периоду,
    // поэтому остаток без метки считается ТОЧНО. Пропорция давала «без метки» 65 не квал при факте
    // 84 — и это была самая большая строка на экране. «В работе» — остаток, см. коммент выше.
    u.not_qual_src = Math.max(0, (Number(crm.notReachedQual) || 0) - nqOnRows);
    u.in_work = Math.max(0, Math.max(0, noAttrLeads) - u.qualified - u.not_qual_src);
    u.sales     = Math.max(0, noAttrWon);
    u.revenue   = Math.max(0, noAttrRev);
    u.ad_name = 'CRM_NOATTR'; u.campaign = 'CRM_NOATTR'; u.campaign_id = 'crm_noattr';
    u.platform = ''; u.cluster = 'crm_noattr'; // нейтральная: без бейджа, вне source-фильтров
    rows.push(u);
  }
  // Диагностика расхождения (F2): непусто → инвариант «Σ строк === amoCRM» нарушен над-атрибуцией.
  // Читаемо программно (тест) + громко в консоль (devtools / GAS-лог), но НЕ роняем рендер.
  rows.reconcileDivergence = diverged.length ? diverged : null;
  if (diverged.length && typeof console !== 'undefined' && console.warn) {
    console.warn('[crm-reconcile] сверка разошлась (Σ строк ≠ amoCRM) — коллизия sourceAdId между каналами: ' + JSON.stringify(diverged));
  }
  return rows;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { addCrmReconcileRows_: addCrmReconcileRows_, NOAD_META: NOAD_META };
}
