// Orb Academy — дашборд сквозной аналитики.
// Тонкий клиент: данные тянем СЕРВЕРНО из микросервиса (X-API-Key не уходит в браузер),
// мерджим FB-spend + видео-метрики + WhatsApp-воронку → ROMI. Без Google Sheets.
//
// Источники (микросервис, per-tenant):
//   GET /api/tenant/funnel       — WA-разговоры/квал/продажи по объявлению
//   GET /api/tenant/fb/insights  — spend/показы/клики/видео по объявлению (из FB Graph)
//   GET /api/tenant/me           — кто tenant

// Ключ клиента НЕ захардкожен — из Script Properties (Настройки проекта → Свойства скрипта → TENANT_API_KEY).
// Так read-only ключ тенанта не лежит в git. При ротации ключа — обновить только это свойство, код не трогать.
const _P = PropertiesService.getScriptProperties();
const CONFIG = {
  MICROSERVICE_URL: _P.getProperty('MICROSERVICE_URL') || 'https://dash.example.kz',
  TENANT_API_KEY: _P.getProperty('TENANT_API_KEY') || '',
  USD_TO_KZT_FALLBACK: Number(_P.getProperty('USD_TO_KZT_FALLBACK')) || 525, // запасной курс, если live-источники недоступны
};

/** Разовая проверка ключа: Запустить → setup → Логи. Ключ: Настройки проекта → Свойства скрипта → TENANT_API_KEY. */
function setup() {
  if (!CONFIG.TENANT_API_KEY) throw new Error('TENANT_API_KEY не задан. Настройки проекта → Свойства скрипта → добавьте TENANT_API_KEY.');
  const me = getTenantInfo();
  if (!me.ok) throw new Error('Ключ не подошёл: ' + me.error);
  Logger.log('✅ Подключено: ' + me.name + ' (' + me.slug + ')');
  return me;
}

// Live курс USD→KZT: тянем из открытых FX-API, кэш 1ч (CacheService), фолбэк по цепочке.
// FB-аккаунт в USD → траты конвертим в ₸ по текущему курсу, а не по статичным 470.
function getUsdToKzt_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('usdkzt');
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  const sources = [
    function () { const j = JSON.parse(UrlFetchApp.fetch('https://open.er-api.com/v6/latest/USD', { muteHttpExceptions: true }).getContentText()); return { rate: Number(j.rates && j.rates.KZT), src: 'er-api', at: (j.time_last_update_utc || '').slice(0, 16) }; },
    function () { const j = JSON.parse(UrlFetchApp.fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', { muteHttpExceptions: true }).getContentText()); return { rate: Number(j.usd && j.usd.kzt), src: 'currency-api', at: j.date || '' }; },
    function () { const j = JSON.parse(UrlFetchApp.fetch('https://api.exchangerate.host/latest?base=USD&symbols=KZT', { muteHttpExceptions: true }).getContentText()); return { rate: Number(j.rates && j.rates.KZT), src: 'exchangerate.host', at: j.date || '' }; },
  ];
  for (let i = 0; i < sources.length; i++) {
    try {
      const r = sources[i]();
      if (r.rate && r.rate > 200 && r.rate < 1000) {
        const out = { rate: Math.round(r.rate * 100) / 100, src: r.src, at: r.at, live: true };
        cache.put('usdkzt', JSON.stringify(out), 3600);
        return out;
      }
    } catch (e) { /* следующий источник */ }
  }
  return { rate: CONFIG.USD_TO_KZT_FALLBACK, src: 'fallback', at: '', live: false };
}

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Orb Academy — Аналитика')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function apiGet_(path) {
  const url = CONFIG.MICROSERVICE_URL.replace(/\/$/, '') + path;
  const resp = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { 'X-API-Key': CONFIG.TENANT_API_KEY },
    muteHttpExceptions: true,
  });
  const code = resp.getResponseCode();
  const body = resp.getContentText();
  if (code !== 200) throw new Error('HTTP ' + code + ': ' + body.slice(0, 200));
  return JSON.parse(body);
}

// Для параллельных вызовов (UrlFetchApp.fetchAll): строим request-объект и мягко парсим ответ.
function req_(path) {
  return { url: CONFIG.MICROSERVICE_URL.replace(/\/$/, '') + path, method: 'get', headers: { 'X-API-Key': CONFIG.TENANT_API_KEY }, muteHttpExceptions: true };
}

/** Список сделок «без метки» за период (клик по флагу в разбивке) — чтобы дозаполнить UTM в CRM. */
function getUntaggedDeals(from, to) {
  try {
    const resp = UrlFetchApp.fetch(CONFIG.MICROSERVICE_URL.replace(/\/$/, '') + '/api/tenant/crm-leads/untagged?from=' + from + '&to=' + to,
      { method: 'get', headers: { 'X-API-Key': CONFIG.TENANT_API_KEY }, muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) return { deals: [], amoBase: '' };
    return JSON.parse(resp.getContentText());
  } catch (e) {
    return { deals: [], amoBase: '', error: String(e && e.message || e) };
  }
}
function parseResp_(resp) {
  try { if (resp.getResponseCode() !== 200) return null; return JSON.parse(resp.getContentText()); } catch (e) { return null; }
}

/** Форс-синк кеша микросервиса за период (кнопка «Обновить»). После — фронт перезагружает данные. */
function refreshCache(from, to) {
  try {
    const url = CONFIG.MICROSERVICE_URL.replace(/\/$/, '') + '/api/tenant/cache/refresh?from=' + from + '&to=' + to;
    const resp = UrlFetchApp.fetch(url, { method: 'post', headers: { 'X-API-Key': CONFIG.TENANT_API_KEY }, muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) return { ok: false, error: 'HTTP ' + resp.getResponseCode() };
    return JSON.parse(resp.getContentText());
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

function getTenantInfo() {
  try {
    const r = apiGet_('/api/tenant/me');
    return { ok: true, name: r.tenant.name, slug: r.tenant.slug };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/** FB-креативы (картинка/видео/тексты) по ad_id — для миниатюр и модалки. Lazy. */
function getCreatives(adIds) {
  try {
    const ids = (adIds || []).filter(String).join(',');
    if (!ids) return { ok: true, data: {} };
    const r = apiGet_('/api/tenant/fb/creatives?ad_ids=' + encodeURIComponent(ids));
    return { ok: true, data: r.data || {} };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/** TikTok-видеокреативы (постер + play url) по РЕАЛЬНОМУ ad_id (без tt_-префикса). Lazy. */
function getTiktokCreatives(adIds) {
  try {
    const ids = (adIds || []).filter(String).join(',');
    if (!ids) return { ok: true, data: {} };
    const r = apiGet_('/api/tenant/tiktok/creatives?ad_ids=' + encodeURIComponent(ids));
    return { ok: true, data: r.data || {} };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// FB видео-поля → ключи строки. Приходят как массивы [{action_type, value}] — суммируем value.
const VIDEO_FIELDS = {
  video_play_actions: 'v_plays',
  video_thruplay_watched_actions: 'v_thru',
  video_p25_watched_actions: 'v_p25',
  video_p50_watched_actions: 'v_p50',
  video_p75_watched_actions: 'v_p75',
  video_p100_watched_actions: 'v_p100',
};

// FB-«Лиды»: lead-формы + старт WhatsApp/Messenger-диалога + групповой лид.
const FB_LEAD_ACTIONS = ['lead', 'onsite_conversion.messaging_conversation_started_7d', 'onsite_conversion.lead_grouped'];
// Разделение экшенов по кластерам: WhatsApp-разговоры (CTWA) vs лиды на сайт/квиз.
const WA_ACTIONS = ['onsite_conversion.messaging_conversation_started_7d'];
const SITE_LEAD_ACTIONS = ['lead', 'onsite_conversion.lead_grouped'];

function sumActionArray_(arr) {
  let s = 0;
  (arr || []).forEach(function (x) { s += Number(x.value) || 0; });
  return s;
}

// id стадии → безопасный ключ метрики (зеркало dashboard-shim.js stageKey_): у Bitrix id вида
// 'C3:EXECUTING', двоеточие сломало бы CSS-селектор панели «Колонки».
function stageKey_(id) { return String(id).replace(/[^A-Za-z0-9_]+/g, '_'); }

function blankAd_(id) {
  return {
    ad_id: id, ad_name: '', campaign: '', campaign_id: '', adset_id: '', adset: '', account_id: '', account_name: '', cluster: 'other', platform: 'fb',
    spend_usd: 0, spend_kzt: 0, spend_kzt_src: 0, has_kzt: false, impressions: 0, clicks: 0, fb_leads: 0, tt_leads: 0, site_leads: 0, wa_conv: 0,
    v_plays: 0, v_thru: 0, v_p25: 0, v_p50: 0, v_p75: 0, v_p100: 0,
    conversations: 0, qualified: 0, sales: 0, revenue: 0, crm_leads: 0,
  };
}

// Производные метрики считаем из суммированной базы (НЕ усредняем по дням/строкам).
function computeDerived_(a) {
  a.ctr = a.impressions ? (a.clicks / a.impressions) * 100 : 0;       // кликабельность
  a.cpc = a.clicks ? a.spend_kzt / a.clicks : 0;                      // цена клика
  a.cpm = a.impressions ? (a.spend_kzt / a.impressions) * 1000 : 0;   // цена 1000 показов
  a.cpl = a.fb_leads ? a.spend_kzt / a.fb_leads : 0;                  // цена FB-лида
  a.hook = a.impressions ? (a.v_plays / a.impressions) * 100 : 0;     // % запустивших видео
  a.hold = a.v_p25 ? (a.v_p100 / a.v_p25) * 100 : 0;                 // досматриваемость: 100% ÷ начавших (25%)
  a.cpl_crm = a.crm_leads ? a.spend_kzt / a.crm_leads : 0;           // цена заявки CRM
  a.cpl_qual = a.qualified ? a.spend_kzt / a.qualified : 0;          // цена квал-лида
  a.cpl_conv = a.wa_conv ? a.spend_kzt / a.wa_conv : 0;             // цена WhatsApp-разговора
  a.cpl_sale = a.sales ? a.spend_kzt / a.sales : 0;                  // цена продажи
  a.romi = a.spend_kzt ? ((a.revenue - a.spend_kzt) / a.spend_kzt) * 100 : 0;
  return a;
}

/** Главный вызов из фронта. Возвращает строки per-ad + тоталы + список кампаний. */
function getDashboardData(from, to) {
  try {
    const fbFields = 'ad_id,ad_name,campaign_id,campaign_name,adset_id,adset_name,spend,impressions,clicks,actions,'
      + 'video_play_actions,video_thruplay_watched_actions,'
      + 'video_p25_watched_actions,video_p50_watched_actions,video_p75_watched_actions,video_p100_watched_actions';
    // 6 вызовов микросервиса ПАРАЛЛЕЛЬНО (fetchAll): загрузка = max(вызов), а не сумма ~12-18с
    const resps = UrlFetchApp.fetchAll([
      req_('/api/tenant/fb/insights?level=ad&from=' + from + '&to=' + to + '&fields=' + fbFields),
      req_('/api/tenant/funnel?from=' + from + '&to=' + to + '&group_by=ad_id'),
      req_('/api/tenant/quiz-funnel?from=' + from + '&to=' + to),
      req_('/api/tenant/tiktok/insights?from=' + from + '&to=' + to),
      req_('/api/tenant/fb/campaign-classes'),
      req_('/api/tenant/tiktok-funnel?from=' + from + '&to=' + to),
      req_('/api/tenant/crm-leads?from=' + from + '&to=' + to),
      req_('/api/tenant/fb/statuses'), // 8-й: live-статус кампаний/адсетов/объявлений (некритичный)
      req_('/api/tenant/accounts/health') // 9-й: биллинг/состояние кабинетов FB+TikTok (некритичный)
    ]);
    // Парсим один раз + КЛАССИФИЦИРУЕМ сбой по HTTP-коду — чтобы фронт показал ПОНЯТНОЕ
    // сообщение (сервер недоступен / нет доступа / источник лёг), а не сырой код или пустоту.
    const SRC = ['fb', 'funnel', 'quiz', 'tiktok', 'classes', 'ttfunnel', 'crmleads'];
    const P = [];
    const sourcesDown = [];
    let authFail = false, rateLimited = false, anyOk = false;
    resps.forEach(function (resp, i) {
      const code = resp.getResponseCode();
      const data = parseResp_(resp);
      P[i] = data;
      if (!SRC[i]) return; // statuses (индекс 7) — некритичный, не влияет на errorClass/баннер
      if (data === null) {
        sourcesDown.push(SRC[i]);
        if (code === 401 || code === 403) authFail = true;
        else if (code === 429) rateLimited = true;
      } else { anyOk = true; }
    });
    // Класс ошибки по приоритету: auth (ключ) > server (всё легло) > ratelimit > partial (часть каналов).
    let errorClass = null;
    if (authFail) errorClass = 'auth';
    else if (!anyOk) errorClass = 'server';
    else if (rateLimited) errorClass = 'ratelimit';
    else if (sourcesDown.length) errorClass = 'partial';
    const insights = P[0] || { data: [] };
    const funnel = P[1] || { data: [] };
    const quizData = (P[2] || {}).data || {};
    const ttData = P[3] || { data: [] };
    const classes = (P[4] || {}).classes || {};
    const ttFunnel = (P[5] || {}).data || {};      // по кампаниям — ПОЛНЫЕ итоги
    const ttFunnelAds = (P[5] || {}).byAd || {};   // разбивка по объявлениям (utm_content=TikTok ad_id)
    // Live delivery-статус FB: {campaigns/adsets/ads: {id → effective_status}}. Отдаём клиенту как есть.
    const statuses = P[7] || { campaigns: {}, adsets: {}, ads: {} };
    // Биллинг/состояние кабинетов: {fb: [{account,status,ok,...}], tiktok: {status,ok}|null}.
    const accounts = P[8] || { fb: [], tiktok: null };

    // CRM-заявки: сделки по факту попадания в amoCRM (crm_leads) — общий счёт + разбивка.
    // ВАЖНО: объявляем ДО сборки строк (rows), т.к. в цикле строк используем crm.byAd.
    const crmResp = P[6] || {};
    const emptyAgg = { leads: 0, qualified: 0, won: 0, revenue: 0 };
    const crm = {
      total: Number(crmResp.total) || 0,
      qualified: Number(crmResp.qualified) || 0,
      won: Number(crmResp.won) || 0,
      revenue: Number(crmResp.revenue) || 0,
      bySource: crmResp.bySource || { facebook: emptyAgg, tiktok: emptyAgg, whatsapp: emptyAgg, untagged: emptyAgg },
      byAccount: crmResp.byAccount || {}, // F7: разрез CRM по рекламному кабинету ('' = без кабинета)
      byAd: crmResp.byAd || {},
      // Держать синхронно с dashboard-shim.js: объект собирается ПОЛЕ ЗА ПОЛЕМ, забытое поле
      // теряется молча. notReachedQual/inWork нужны строкам-остаткам (crm-rows.js judgedRatio) —
      // без них «% квала» остатка показывает 100%. stages — колонки этапов воронки.
      notReachedQual: Number(crmResp.notReachedQual) || 0,
      inWork: Number(crmResp.inWork) || 0,
      stages: crmResp.stages || [],
    };

    const byAd = {};

    // FB Insights — per-day строки, агрегируем по ad_id
    (insights.data || []).forEach(function (r) {
      const id = String(r.ad_id || '');
      if (!id) return;
      if (!byAd[id]) byAd[id] = blankAd_(id);
      const a = byAd[id];
      if (!a.ad_name && r.ad_name) a.ad_name = r.ad_name;
      if (!a.campaign && r.campaign_name) a.campaign = r.campaign_name;
      if (!a.campaign_id && r.campaign_id) a.campaign_id = String(r.campaign_id);
      if (!a.adset_id && r.adset_id) a.adset_id = String(r.adset_id);
      if (!a.adset && r.adset_name) a.adset = r.adset_name;
      if (!a.account_id && r.account_id) { a.account_id = String(r.account_id); a.account_name = r.account_name || String(r.account_id); } // мульти-каб
      a.spend_usd += Number(r.spend) || 0;
      if (r.spend_kzt != null) { a.spend_kzt_src += Number(r.spend_kzt) || 0; a.has_kzt = true; } // ₸ по курсу ДНЯ (сервер)
      a.impressions += Number(r.impressions) || 0;
      a.clicks += Number(r.clicks) || 0;
      (r.actions || []).forEach(function (act) {
        const val = Number(act.value) || 0;
        if (FB_LEAD_ACTIONS.indexOf(act.action_type) >= 0) a.fb_leads += val;
        if (WA_ACTIONS.indexOf(act.action_type) >= 0) a.wa_conv += val;
        if (SITE_LEAD_ACTIONS.indexOf(act.action_type) >= 0) a.site_leads += val;
      });
      Object.keys(VIDEO_FIELDS).forEach(function (fk) { a[VIDEO_FIELDS[fk]] += sumActionArray_(r[fk]); });
    });

    // Воронка — уже агрегирована per-ad (WhatsApp/Amo). Пока WA не подключён — будет пусто.
    (funnel.data || []).forEach(function (r) {
      const id = String(r.ad_id || '');
      if (!id) return;
      if (!byAd[id]) byAd[id] = blankAd_(id);
      const a = byAd[id];
      if (!a.ad_name && r.ad_name) a.ad_name = r.ad_name;
      if (!a.campaign && r.campaign) a.campaign = r.campaign;
      a.conversations += Number(r.conversations) || 0;
      a.qualified += Number(r.qualified) || 0;
      a.sales += Number(r.sales_count) || 0;
      a.revenue += Number(r.sales_kzt) || 0;
    });

    // Квиз-attribution: квал/продажи/выручка с сайта по UTM сделок Amo → на креатив (кластер «Сайт»)
    Object.keys(quizData).forEach(function (adId) {
      let a = byAd[adId];
      if (!a) {
        // объявление без FB-показов в периоде (остановлено), но сделка по нему закрылась позже —
        // не теряем квал/продажу: синтетическая строка кластера «Сайт» (как TikTok-путь ниже)
        a = byAd[adId] = blankAd_(adId);
        a.cluster = 'site';
        a.ad_name = 'QUIZ_NOIMP'; // сентинел → клиент локализует (L(UI.quiz_noimp))
      }
      a.qualified += Number(quizData[adId].qualified) || 0;
      a.sales += Number(quizData[adId].sales) || 0;
      a.revenue += Number(quizData[adId].revenue) || 0;
    });

    // TikTok insights → отдельный кластер (ad-level: кампания→группа→объявление)
    (ttData.data || []).forEach(function (r) {
      const id = 'tt_' + String(r.ad_id || '');
      if (!byAd[id]) byAd[id] = blankAd_(id);
      const a = byAd[id];
      a.platform = 'tiktok';
      a.ad_name = r.ad_name || String(r.ad_id || '');
      a.campaign = r.campaign_name || '';
      a.campaign_id = 'tt_' + String(r.campaign_id || '');
      a.adset = r.adset_name || '';
      a.adset_id = 'tt_' + String(r.adset_id || '');
      if (!a.account_id && r.account_id) { a.account_id = 'tt_' + String(r.account_id); a.account_name = r.account_name || String(r.account_id); } // мульти-каб TikTok
      a.spend_usd += Number(r.spend) || 0;
      if (r.spend_kzt != null) { a.spend_kzt_src += Number(r.spend_kzt) || 0; a.has_kzt = true; } // ₸ по курсу ДНЯ (сервер)
      a.impressions += Number(r.impressions) || 0;
      a.clicks += Number(r.clicks) || 0;
    });

    // TikTok CRM-атрибуция (utm_source=tiktok). Лиды кладём в fb_leads («Лиды»).
    // 1) ad-level (byAd, utm_content=TikTok ad_id) — на КОНКРЕТНОЕ объявление;
    // 2) остаток кампании (полный итог − сумма её ad-level) — на первую строку кампании
    //    или синтетическую, как раньше. Так тоталы сходятся и ничего не задваивается.
    // Каскад сопоставления TikTok: 1) utm_content = ad_id (сервер, byAd) → объявление;
    // 2) utm_campaign = имя кампании → строка кампании; 3) utm_campaign = ID кампании → тоже
    // строка кампании (метки бывают и именем, и цифровым id — матчим оба).
    const ttNorm = function (s) { return String(s == null ? '' : s).trim().toLowerCase(); };
    const ttFirstRowByCamp = {};
    Object.keys(byAd).forEach(function (id) {
      const a = byAd[id];
      if (a.platform !== 'tiktok') return;
      const ck = ttNorm(a.campaign);
      if (ck && !ttFirstRowByCamp[ck]) ttFirstRowByCamp[ck] = id;
      const cid = String(a.campaign_id || '').replace(/^tt_/, ''); // цифровой ID кампании TikTok
      if (cid && !ttFirstRowByCamp[cid]) ttFirstRowByCamp[cid] = id;
    });
    const ttAdSub = {}; // camp → суммы, уже разнесённые на объявления
    Object.keys(ttFunnelAds).forEach(function (adId) {
      const agg = ttFunnelAds[adId];
      const camp = ttNorm(agg.campaign);
      const id = 'tt_' + adId;
      if (!byAd[id]) {
        // объявление без показов за период → синтетическая строка под реальной кампанией (если есть)
        const anchor = ttFirstRowByCamp[camp] ? byAd[ttFirstRowByCamp[camp]] : null;
        byAd[id] = blankAd_(id);
        byAd[id].platform = 'tiktok';
        byAd[id].campaign = anchor ? anchor.campaign : (agg.campaign || camp);
        byAd[id].campaign_id = anchor ? anchor.campaign_id : ('tt_crm_' + camp);
        byAd[id].adset = 'CRM';
        byAd[id].adset_id = 'tt_crm_' + camp;
        byAd[id].ad_name = 'TT ' + adId;
      }
      const a = byAd[id];
      // TikTok-лиды из CRM → СВОЯ колонка tt_leads, не в fb_leads: «FB-лиды» — счётчик Facebook
      // (лид-формы/старт диалога), у TikTok такой метрики нет вообще. Смешивание давало тотал
      // «FB-лиды» из двух разных баз (FB-платформа + сделки Amo).
      a.tt_leads += Number(agg.leads) || 0;
      a.qualified += Number(agg.qualified) || 0;
      a.sales += Number(agg.sales) || 0;
      a.revenue += Number(agg.revenue) || 0;
      const s = (ttAdSub[camp] = ttAdSub[camp] || { leads: 0, qualified: 0, sales: 0, revenue: 0 });
      s.leads += Number(agg.leads) || 0;
      s.qualified += Number(agg.qualified) || 0;
      s.sales += Number(agg.sales) || 0;
      s.revenue += Number(agg.revenue) || 0;
    });
    Object.keys(ttFunnel).forEach(function (camp) {
      const agg = ttFunnel[camp];
      const sub = ttAdSub[camp] || { leads: 0, qualified: 0, sales: 0, revenue: 0 };
      const rem = {
        leads: Math.max(0, (Number(agg.leads) || 0) - sub.leads),
        qualified: Math.max(0, (Number(agg.qualified) || 0) - sub.qualified),
        sales: Math.max(0, (Number(agg.sales) || 0) - sub.sales),
        revenue: Math.max(0, (Number(agg.revenue) || 0) - sub.revenue),
      };
      if (!rem.leads && !rem.qualified && !rem.sales && !rem.revenue) return;
      let id = ttFirstRowByCamp[camp];
      if (!id) {
        // кампания есть в CRM, но нет TikTok-показов за период → синтетическая строка, чтобы не терять лиды
        id = 'tt_crm_' + camp;
        if (!byAd[id]) {
          byAd[id] = blankAd_(id);
          byAd[id].platform = 'tiktok';
          byAd[id].campaign = camp;
          byAd[id].campaign_id = 'tt_crm_' + camp;
          byAd[id].ad_name = 'TT_CRM_NOIMP'; // сентинел → клиент локализует (L(UI.tt_crm_noimp))
        }
      }
      const a = byAd[id];
      a.tt_leads += rem.leads; // остаток кампании — тоже TikTok-лиды CRM, не FB (см. выше)
      a.qualified += rem.qualified;
      a.sales += rem.sales;
      a.revenue += rem.revenue;
    });

    // WhatsApp-CTWA заявки на объявление, у которого нет FB-показов за период (реклама остановлена,
    // а лид пришёл/дозрел позже) — синтетическая строка, чтобы заявка/квал/не-квал не потерялись
    // и попали в WhatsApp-срез. Зеркалит логику QUIZ_NOIMP/TT_CRM_NOIMP выше.
    Object.keys(crm.byAd).forEach(function (adId) {
      const cb = crm.byAd[adId];
      if (!cb || cb.source !== 'whatsapp' || byAd[adId]) return;
      const a = byAd[adId] = blankAd_(adId);
      a.cluster = 'whatsapp';
      a.ad_name = 'WA_NOIMP'; // сентинел → клиент локализует (L(UI.wa_noimp))
    });

    const rateInfo = getUsdToKzt_();
    let rows = Object.keys(byAd).map(function (id) {
      const a = byAd[id];
      // Заявки/квал/продажи/выручка amoCRM, привязанные к этому объявлению (единый источник — crm_leads,
      // перекрываем funnel-значения). Продажа с рекламы попадает на строку своего объявления → видно откуда.
      const cb = crm.byAd[id] || {};
      a.crm_leads = Number(cb.leads) || 0;
      // Зеркало dashboard-shim.js: «не квал» = лид ОЦЕНЁН и не дошёл до квала, «в работе» = ещё
      // не оценён. Без этих полей строки-остатки считают весь остаток провалом и «% квала» врёт.
      a.not_qual_src = Number(cb.notQual) || 0;
      a.in_work = Number(cb.inWork) || 0;
      if (cb.stages) for (var sid in cb.stages) a['stage_' + stageKey_(sid)] = Number(cb.stages[sid]) || 0;
      a.qualified = Number(cb.qualified) || 0;
      a.sales     = Number(cb.won) || 0;
      a.revenue   = Number(cb.revenue) || 0;
      a.spend_kzt = a.has_kzt ? a.spend_kzt_src : a.spend_usd * rateInfo.rate; // ₸ по курсу ДНЯ (сервер), иначе фолбэк на единый live-курс
      a.cluster = (a.platform === 'tiktok') ? 'tiktok' : (classes[a.campaign_id] || 'other');
      // Объявление с WhatsApp-CTWA-заявками (source из crm_leads) — всегда в WhatsApp-срез,
      // не полагаемся на FB-классификацию кампании (CTWA-кампания может быть не размечена как whatsapp).
      if (cb.source === 'whatsapp') a.cluster = 'whatsapp';
      computeDerived_(a);
      if (!a.ad_name) a.ad_name = a.ad_id;
      return a;
    }).filter(function (a) { return a.spend_kzt > 0 || a.impressions > 0 || a.conversations > 0 || a.fb_leads > 0 || a.crm_leads > 0 || a.qualified > 0 || a.sales > 0 || a.revenue > 0; });

    // Добиваем строки «остатками», чтобы сумма таблицы сошлась с amoCRM ровно: по каждому источнику
    // — лиды без сматченного объявления, плюс «Без метки» — лиды без источника вообще.
    // Логика вынесена в crm-rows.js и покрыта тестом (инвариант Σ строк === amoCRM): именно здесь
    // жил баг, из-за которого TikTok показывал 111 заявок вместо 125.
    addCrmReconcileRows_(rows, crm, blankAd_);

    rows.sort(function (x, y) { return (y.spend_kzt - x.spend_kzt); });

    // Тоталы (база суммируется, производные — пересчёт из суммы)
    const t = blankAd_('__total__');
    const SUM_KEYS = ['spend_usd', 'spend_kzt', 'impressions', 'clicks', 'fb_leads', 'tt_leads', 'site_leads', 'wa_conv',
      'v_plays', 'v_thru', 'v_p25', 'v_p50', 'v_p75', 'v_p100',
      'conversations', 'qualified', 'sales', 'revenue'];
    rows.forEach(function (a) { SUM_KEYS.forEach(function (k) { t[k] += a[k]; }); });
    computeDerived_(t);

    // Список кампаний для фильтра
    const camps = {};
    rows.forEach(function (a) { if (a.campaign && a.campaign_id !== 'crm_noattr') camps[a.campaign] = 1; });

    // Курс: если сервер посчитал траты по курсу ДНЯ (НБК) — отдаём blended (₸÷$ за период) для
    // $-конверсии производных метрик; иначе — единый live-курс (фолбэк, период старше окна кеша).
    const perDayFx = rows.some(function (a) { return a.has_kzt; });
    const effRate = (perDayFx && t.spend_usd > 0) ? (t.spend_kzt / t.spend_usd) : rateInfo.rate;

    return {
      ok: true, from: from, to: to, rows: rows, totals: t, crm: crm,
      campaigns: Object.keys(camps).sort(), usdToKzt: effRate, rateInfo: rateInfo, perDayFx: perDayFx,
      sourcesDown: sourcesDown, errorClass: errorClass, statuses: statuses, accounts: accounts,
      // Этапы-колонки: дашборд рисует по ним заголовки, числа берёт из строк (stage_<key>).
      stageCols: (crm.stages || []).map(function (st) {
        return { key: 'stage_' + stageKey_(st.id), name: st.name, pipeline: st.pipeline, total: st.total };
      }),
    };
  } catch (e) {
    // Исключение fetchAll = сервер недоступен (connection refused/DNS) → класс 'server'.
    return { ok: false, error: String(e.message || e), errorClass: 'server' };
  }
}
