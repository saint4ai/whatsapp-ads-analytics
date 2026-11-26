/* Серверная доставка дашборда клиенту (/d/:slug): браузерный ШИМ google.script.run.
 *
 * Рендер (Index.html) НЕ тронут — работает как в Apps Script, только данные тянет fetch'ем
 * по cookie-сессии (см. /d/:slug/login, tenant-context.ts ветка 2), а не google.script.run→Код.js.
 * X-API-Key в браузер не уходит: авторизация — подписанная httpOnly-cookie.
 *
 * Логика мерджа ниже — ВЕРНЫЙ ПОРТ getDashboardData из Код.js; единственная разница транспорт:
 * UrlFetchApp.fetchAll → Promise.all(fetch). Реюзает addCrmReconcileRows_/blankAd_ (crm-rows.js
 * инжектится билдом перед этим файлом). Держать синхронно с Код.js до выноса общего модуля.
 */
(function () {
  'use strict';
  // Slug из адреса. ДВА формата, оба живые:
  //   /d/<slug>            — прямой роут микросервиса (dashboard.onaiacademy.kz/d/radar);
  //   /<slug>              — красивый клиентский адрес (dash.example.kz/radar), его Caddy
  //                          переписывает в /d/<slug> НА СЕРВЕРЕ.
  // Caddy-правило несло комментарий «код не меняем — переписывает Caddy», и это оказалось ловушкой:
  // rewrite виден серверу, но НЕ браузеру — location.pathname навсегда остаётся /radar. Регулярка
  // ждала только /d/… → SLUG=''→ логин уходил на /d//login, сервер не находил тенанта и отвечал
  // «invalid code». В логе это видно как {slug:"", msg:"dashboard login failed"}. Выглядело как
  // «пароль не подходит», хотя пароль верный, а до сервера не доезжало имя клиента.
  // Второй шаблон — дословная копия @slug из Caddyfile, чтобы не разъезжались.
  var SLUG = (location.pathname.match(/^\/d\/([^\/?#]+)/) || [])[1]
          || (location.pathname.match(/^\/([a-z0-9][a-z0-9-]{1,63})\/?$/) || [])[1]
          || '';

  // ============== Гейт код-пароля (401 → форма входа) ==============
  // Экран входа в дизайн-системе дашборда (класс .dz даёт те же токены и тёмную тему): синее поле
  // с дугой, как у героя «Воронка рекламы», белая карточка, лаймовая кнопка. Язык — тот, что
  // человек выбрал в дашборде (localStorage 'lang'), по умолчанию русский. Классы — с префиксом dzl-.
  var LOGIN_T = {
    ru: { h: 'Вход в дашборд', p: 'Код доступа присылает ваш менеджер.', l: 'Код доступа', show: 'Показать', hide: 'Скрыть',
      btn: 'Войти', wait: 'Проверяем…', empty: 'Введите код.', bad: 'Код не подошёл. Проверьте его в сообщении от менеджера.',
      many: 'Слишком много попыток. Подождите {n} мин: код при этом мог быть верным.',
      srv: 'Сервер не ответил ({s}). Попробуйте через минуту.', net: 'Нет связи с сервером. Проверьте интернет и нажмите «Войти» ещё раз.' },
    kk: { h: 'Дашбордқа кіру', p: 'Кіру кодын менеджеріңіз жібереді.', l: 'Кіру коды', show: 'Көрсету', hide: 'Жасыру',
      btn: 'Кіру', wait: 'Тексеріп жатырмыз…', empty: 'Кодты енгізіңіз.', bad: 'Код сәйкес келмеді. Менеджердің хабарламасындағы кодты тексеріңіз.',
      many: 'Әрекет тым көп. {n} мин күтіңіз: код дұрыс болуы мүмкін.',
      srv: 'Сервер жауап бермеді ({s}). Бір минуттан кейін қайталаңыз.', net: 'Сервермен байланыс жоқ. Интернетті тексеріп, «Кіру» батырмасын қайта басыңыз.' },
  };
  var LOGIN_CSS = ''
    + '.dzl{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;overflow:auto;background:var(--blue);color:var(--on-blue);'
    + 'padding:max(24px,env(safe-area-inset-top,0px)) var(--gr) max(24px,env(safe-area-inset-bottom,0px)) var(--gl)}'
    + '.dzl::before{content:"";position:absolute;left:-35%;right:-35%;bottom:-50%;height:85%;border-radius:50%;background:var(--arc-fill);box-shadow:inset 0 1px 0 var(--arc-edge);pointer-events:none}'
    + '.dzl-box{position:relative;width:100%;max-width:380px;display:grid;gap:24px;justify-items:center}'
    + '.dzl .logo{--logo:#ffffff;height:32px;width:calc(32px * 273 / 96)}'
    + '.dzl-card{width:100%;box-sizing:border-box;background:var(--card-in);color:var(--fg);border-radius:var(--r-card);padding:28px 24px 24px;display:grid;gap:16px;box-shadow:0 24px 60px rgba(6,6,6,.28)}'
    + '.dzl-h{margin:0;font:800 var(--t-24)/1.2 var(--f-txt)}'
    + '.dzl-p{margin:-8px 0 0;color:var(--muted);font-size:var(--t-14)}'
    + '.dzl-f{position:relative;display:grid;gap:8px}'
    + '.dzl-lb{font-size:var(--t-12);font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}'
    + '.dzl-in{width:100%;box-sizing:border-box;height:52px;padding:0 96px 0 16px;border:1px solid var(--line);border-radius:var(--r-in);background:var(--card);color:var(--fg);font:700 var(--t-16) var(--f-txt);letter-spacing:.04em}'
    + '.dzl-in:focus{outline:2px solid var(--focus);outline-offset:1px}'
    + '.dzl-show{position:absolute;right:6px;bottom:6px;height:40px;padding:0 12px;border:0;border-radius:10px;background:transparent;color:var(--focus);font:700 var(--t-14) var(--f-txt);cursor:pointer}'
    + '.dzl-show:hover{background:var(--hl)}'
    + '.dzl-err{min-height:20px;margin:-6px 0 0;color:var(--bad);font-size:var(--t-14);font-weight:700}'
    + '.dzl-btn{height:52px;border:0;border-radius:var(--r-btn);background:var(--lime);color:var(--on-lime);font:800 var(--t-16) var(--f-txt);cursor:pointer;transition:transform .12s cubic-bezier(.23,1,.32,1)}'
    + '.dzl-btn:active{transform:scale(.98)}.dzl-btn:disabled{opacity:.6;cursor:default;transform:none}'
    + '.dzl-btn:focus-visible,.dzl-show:focus-visible{outline:2px solid var(--focus);outline-offset:2px}'
    + '@media (prefers-reduced-motion:reduce){.dzl-btn{transition:none}}';
  var loginShown = false;
  function loginLang() { try { return localStorage.getItem('lang') === 'kk' ? 'kk' : 'ru'; } catch (e) { return 'ru'; } }
  function showLogin(errMsg) {
    if (loginShown) { if (errMsg) setLoginErr(errMsg); return; }
    loginShown = true;
    var T = LOGIN_T[loginLang()];
    var o = document.createElement('div');
    o.id = 'dashLogin';
    o.className = 'dz dzl';
    o.setAttribute && o.setAttribute('role', 'dialog');
    o.setAttribute && o.setAttribute('aria-labelledby', 'dashLoginH');
    o.innerHTML = '<style>' + LOGIN_CSS + '</style>'
      + '<div class="dzl-box"><span class="logo" aria-hidden="true"></span>'
      + '<div class="dzl-card"><h1 class="dzl-h" id="dashLoginH">' + T.h + '</h1><p class="dzl-p">' + T.p + '</p>'
      + '<form id="dashLoginForm" class="dzl-f" novalidate>'
      + '<label class="dzl-lb" for="dashCode">' + T.l + '</label>'
      + '<input id="dashCode" class="dzl-in" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="dashErr">'
      + '<button type="button" class="dzl-show" id="dashShow" aria-controls="dashCode" aria-pressed="false">' + T.show + '</button>'
      + '</form>'
      + '<p class="dzl-err" id="dashErr" role="alert" aria-live="polite"></p>'
      + '<button type="submit" form="dashLoginForm" class="dzl-btn" id="dashBtn">' + T.btn + '</button>'
      + '</div></div>';
    document.body.appendChild(o);
    var form = document.getElementById('dashLoginForm');
    var input = document.getElementById('dashCode');
    var show = document.getElementById('dashShow');
    if (show) show.onclick = function () {
      var on = input.type === 'password';
      input.type = on ? 'text' : 'password';
      show.textContent = on ? T.hide : T.show;
      show.setAttribute('aria-pressed', on ? 'true' : 'false');
      input.focus();
    };
    input.focus();
    form.onsubmit = async function (e) {
      e.preventDefault();
      var code = input.value.trim();
      if (!code) { setLoginErr(T.empty); input.focus(); return; }
      var btn = document.getElementById('dashBtn');
      btn.disabled = true; btn.textContent = T.wait; setLoginErr('');
      try {
        var r = await fetch('/d/' + encodeURIComponent(SLUG) + '/login', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code }),
        });
        if (r.status === 200) { location.reload(); return; }
        // Раньше ЛЮБОЙ не-200 показывался как «Неверный код». Гейт лимитирует 8 попыток за 15 мин
        // (защита от перебора), и после лимита правильный код тоже рисовал «Неверный код» —
        // человек долбит «Войти», лимит продлевается, и никакой подсказки. Говорим правду.
        if (r.status === 429) {
          var sec = Number(r.headers.get('retry-after') || 0);
          var min = sec ? Math.ceil(sec / 60) : 15;
          setLoginErr(T.many.replace('{n}', String(min)));
        } else if (r.status === 401) {
          setLoginErr(T.bad);
        } else {
          setLoginErr(T.srv.replace('{s}', String(r.status)));
        }
      } catch (err) { setLoginErr(T.net); }
      btn.disabled = false; btn.textContent = T.btn;
    };
    if (errMsg) setLoginErr(errMsg);
  }
  function setLoginErr(m) { var e = document.getElementById('dashErr'); if (e) e.textContent = m || ''; }
  function handle401() { showLogin(); }

  // ============== fetch-транспорт (cookie, same-origin) ==============
  async function apiFetch(path) {
    try {
      var r = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (r.status === 401) handle401();
      var data = null;
      if (r.status === 200) { try { data = await r.json(); } catch (e) { data = null; } }
      return { code: r.status, data: data };
    } catch (e) { return { code: 0, data: null }; }
  }
  // /api/tenant/me — один запрос на страницу: брендинг и «начало аналитики» берут его из одного промиса.
  var mePromise = null;
  function fetchMe() { return mePromise || (mePromise = apiFetch('/api/tenant/me')); }
  async function apiPost(path, body) {
    try {
      var opts = { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } };
      if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
      var r = await fetch(path, opts);
      if (r.status === 401) handle401();
      var data = null;
      // JSON читаем при любом статусе: тело ошибки {error, reason} нужно вызывающему
      try { data = await r.json(); } catch (e) { data = null; }
      return { code: r.status, data: data };
    } catch (e) { return { code: 0, data: null }; }
  }

  // ============== Курс USD→KZT (порт getUsdToKzt_; кэш 1ч in-memory) ==============
  var FX_FALLBACK = 525;
  var _fx = null, _fxAt = 0;
  async function getUsdToKzt() {
    if (_fx && (Date.now() - _fxAt) < 3600000) return _fx;
    var sources = [
      async function () { var j = await (await fetch('https://open.er-api.com/v6/latest/USD')).json(); return { rate: Number(j.rates && j.rates.KZT), src: 'er-api', at: (j.time_last_update_utc || '').slice(0, 16) }; },
      async function () { var j = await (await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json')).json(); return { rate: Number(j.usd && j.usd.kzt), src: 'currency-api', at: j.date || '' }; },
      async function () { var j = await (await fetch('https://api.exchangerate.host/latest?base=USD&symbols=KZT')).json(); return { rate: Number(j.rates && j.rates.KZT), src: 'exchangerate.host', at: j.date || '' }; },
    ];
    for (var i = 0; i < sources.length; i++) {
      try {
        var r = await sources[i]();
        if (r.rate && r.rate > 200 && r.rate < 1000) {
          _fx = { rate: Math.round(r.rate * 100) / 100, src: r.src, at: r.at, live: true };
          _fxAt = Date.now();
          return _fx;
        }
      } catch (e) { /* следующий источник */ }
    }
    return { rate: FX_FALLBACK, src: 'fallback', at: '', live: false };
  }

  // ============== Хелперы (копия из Код.js) ==============
  var VIDEO_FIELDS = {
    video_play_actions: 'v_plays', video_thruplay_watched_actions: 'v_thru',
    video_p25_watched_actions: 'v_p25', video_p50_watched_actions: 'v_p50',
    video_p75_watched_actions: 'v_p75', video_p100_watched_actions: 'v_p100',
  };
  var FB_LEAD_ACTIONS = ['lead', 'onsite_conversion.messaging_conversation_started_7d', 'onsite_conversion.lead_grouped'];
  var WA_ACTIONS = ['onsite_conversion.messaging_conversation_started_7d'];
  var SITE_LEAD_ACTIONS = ['lead', 'onsite_conversion.lead_grouped'];

  function sumActionArray_(arr) { var s = 0; (arr || []).forEach(function (x) { s += Number(x.value) || 0; }); return s; }
  // instagram_profile_follow Meta отдаёт числом (строкой); форма массива actions — на всякий случай,
  // чтобы смена формата API дала верную сумму, а не NaN во всей колонке.
  function numOrActions_(v) { return Array.isArray(v) ? sumActionArray_(v) : (Number(v) || 0); }
  // Кастомные конверсии (CAPI-события, приписанные Meta объявлению) приходят в actions как
  // offsite_conversion.custom.<id> без категории; категорию даёт /api/tenant/fb/custom-conversions.
  // LEAD → «Лиды (Meta)», SCHEDULE → «Записи (Meta)», PURCHASE → «Продажи/Визиты (Meta)». Прочие — мимо.
  var META_CC_KEY = { LEAD: 'meta_lead', SCHEDULE: 'meta_booked', PURCHASE: 'meta_sale' };
  function metaConvMap_(list) {
    var m = {};
    (list || []).forEach(function (c) { var k = META_CC_KEY[String(c.category || '').toUpperCase()]; if (k && c.id) m['offsite_conversion.custom.' + c.id] = k; });
    return m;
  }

  // id стадии → безопасный ключ метрики. У Bitrix id вида 'C3:EXECUTING', у amo — '142';
  // двоеточия/пробелы в ключе ломали бы CSS-селекторы и data-атрибуты панели «Колонки».
  function stageKey_(id) { return String(id).replace(/[^A-Za-z0-9_]+/g, '_'); }

  function blankAd_(id) {
    return {
      ad_id: id, ad_name: '', campaign: '', campaign_id: '', adset_id: '', adset: '', account_id: '', account_name: '', cluster: 'other', platform: 'fb',
      spend_usd: 0, spend_kzt: 0, spend_kzt_src: 0, has_kzt: false, impressions: 0, clicks: 0, fb_leads: 0, site_leads: 0, wa_conv: 0,
      ig_follows: 0, meta_lead: 0, meta_booked: 0, meta_sale: 0,
      v_plays: 0, v_thru: 0, v_p25: 0, v_p50: 0, v_p75: 0, v_p100: 0,
      conversations: 0, qualified: 0, sales: 0, revenue: 0, crm_leads: 0,
      booked_sum: 0, // salon-поле с SUM_KEYS: без нуля в blankAd_ строка без поля даёт NaN в итоге
      // Данные графика «по дням»: { [день]: { spend_kzt, crm_leads, qualified } }. Наполняется из
      // тех же строк insights (день = date_start) и crm.byAdDay; Σ по дням обязана сходиться
      // с итогами строки (инвариант, тест). Пустой объект — сервер без дневных полей.
      by_day: {},
    };
  }
  function computeDerived_(a) {
    a.ctr = a.impressions ? (a.clicks / a.impressions) * 100 : 0;
    a.cpc = a.clicks ? a.spend_kzt / a.clicks : 0;
    a.cpm = a.impressions ? (a.spend_kzt / a.impressions) * 1000 : 0;
    a.cpl = a.fb_leads ? a.spend_kzt / a.fb_leads : 0;
    a.hook = a.impressions ? (a.v_plays / a.impressions) * 100 : 0;
    a.hold = a.v_p25 ? (a.v_p100 / a.v_p25) * 100 : 0;
    a.cpl_crm = a.crm_leads ? a.spend_kzt / a.crm_leads : 0;
    a.cpl_qual = a.qualified ? a.spend_kzt / a.qualified : 0;
    a.cpl_conv = a.wa_conv ? a.spend_kzt / a.wa_conv : 0;
    a.cpl_follow = a.ig_follows ? a.spend_kzt / a.ig_follows : 0;
    a.cpl_meta_booked = a.meta_booked ? a.spend_kzt / a.meta_booked : 0;
    a.cpl_sale = a.sales ? a.spend_kzt / a.sales : 0;
    a.romi = a.spend_kzt ? ((a.revenue - a.spend_kzt) / a.spend_kzt) * 100 : 0;
    return a;
  }

  // ============== Главный мердж (порт getDashboardData) ==============
  async function getDashboardData(from, to) {
    try {
      var fbFields = 'ad_id,ad_name,campaign_id,campaign_name,adset_id,adset_name,spend,impressions,clicks,actions,'
        + 'video_play_actions,video_thruplay_watched_actions,'
        + 'video_p25_watched_actions,video_p50_watched_actions,video_p75_watched_actions,video_p100_watched_actions,'
        + 'instagram_profile_follow';
      var paths = [
        '/api/tenant/fb/insights?level=ad&from=' + from + '&to=' + to + '&fields=' + fbFields,
        '/api/tenant/funnel?from=' + from + '&to=' + to + '&group_by=ad_id',
        '/api/tenant/quiz-funnel?from=' + from + '&to=' + to,
        '/api/tenant/tiktok/insights?from=' + from + '&to=' + to,
        '/api/tenant/fb/campaign-classes',
        '/api/tenant/tiktok-funnel?from=' + from + '&to=' + to,
        '/api/tenant/crm-leads?from=' + from + '&to=' + to,
        '/api/tenant/fb/statuses',
        '/api/tenant/accounts/health',
        '/api/tenant/fb/custom-conversions', // старый сервер → 404 → колонки Meta пустые, остальное как было
      ];
      var resps = await Promise.all(paths.map(apiFetch));

      var SRC = ['fb', 'funnel', 'quiz', 'tiktok', 'classes', 'ttfunnel', 'crmleads'];
      var P = [];
      var sourcesDown = [];
      var authFail = false, rateLimited = false, anyOk = false;
      resps.forEach(function (resp, i) {
        var code = resp.code;
        var data = resp.data;
        P[i] = data;
        if (!SRC[i]) return;
        if (data === null) {
          sourcesDown.push(SRC[i]);
          if (code === 401 || code === 403) authFail = true;
          else if (code === 429) rateLimited = true;
        } else { anyOk = true; }
      });
      var errorClass = null;
      if (authFail) errorClass = 'auth';
      else if (!anyOk) errorClass = 'server';
      else if (rateLimited) errorClass = 'ratelimit';
      else if (sourcesDown.length) errorClass = 'partial';

      var insights = P[0] || { data: [] };
      var funnel = P[1] || { data: [] };
      var quizData = (P[2] || {}).data || {};
      var ttData = P[3] || { data: [] };
      var classes = (P[4] || {}).classes || {};
      var ttFunnel = (P[5] || {}).data || {};
      var ttFunnelAds = (P[5] || {}).byAd || {};
      var statuses = P[7] || { campaigns: {}, adsets: {}, ads: {} };
      var accounts = P[8] || { fb: [], tiktok: null };
      var metaConv = metaConvMap_((P[9] || {}).conversions);

      var crmResp = P[6] || {};
      var emptyAgg = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 };
      var crm = {
        total: Number(crmResp.total) || 0,
        qualified: Number(crmResp.qualified) || 0,
        won: Number(crmResp.won) || 0,
        revenue: Number(crmResp.revenue) || 0,
        bySource: crmResp.bySource || { facebook: emptyAgg, tiktok: emptyAgg, whatsapp: emptyAgg, untagged: emptyAgg },
        byAccount: crmResp.byAccount || {}, // F7: разрез CRM по рекламному кабинету ('' = без кабинета)
        byAd: crmResp.byAd || {},
        // notReachedQual/inWork нужны строкам-остаткам (crm-rows.js judgedRatio): без них остаток
        // не раскладывается на «не квал»/«в работе» и «% квала» строки показывает 100%.
        notReachedQual: Number(crmResp.notReachedQual) || 0,
        inWork: Number(crmResp.inWork) || 0,
        stages: crmResp.stages || [],
        lostReasons: crmResp.lostReasons || [], // разбивка провалов по причинам отказа (Σ === notReachedQual)
        // Словарь воронки: 'salon' (Altegio) — дашборд говорит «записались / пришли» вместо «квал / продажи».
        vocab: crmResp.vocab || null,
        // Филиалы салона (Altegio): список для выпадающего «Филиал» и разрез записей/визитов/выручки по ним.
        branches: crmResp.branches || [],
        byBranch: crmResp.byBranch || {},
        // Сверка с Altegio (записи периода: реклама новые/повторные, органика, без чата). null —
        // не салон или старый сервер. Дневные разрезы (byAdDay/bySourceDay) сюда НЕ кладём:
        // они разобраны по строкам ниже.
        recordsSummary: crmResp.recordsSummary || null,
        // Сверка по филиалам записи (company_id): Σ по филиалам = recordsSummary. Выбранный филиал
        // читает свою сводку; поля нет (старый сервер) — пусто, блок прячется по отсутствию цифр филиала.
        recordsSummaryByBranch: crmResp.recordsSummaryByBranch || {},
        // Весь салон за период ПО ДАТЕ ВИЗИТА (не только клиенты с рекламы): визиты и выручка по
        // источникам записи. null — не салон или старый сервер; по филиалам — salonSummaryByBranch.
        salonSummary: crmResp.salonSummary || null,
        salonSummaryByBranch: crmResp.salonSummaryByBranch || {},
        // Новые клиенты салона за период (впервые появились в Altegio в нём): люди и записи,
        // по источникам первой записи. null — не салон или старый сервер; по филиалам —
        // newClientsSummaryByBranch.
        newClientsSummary: crmResp.newClientsSummary || null,
        newClientsSummaryByBranch: crmResp.newClientsSummaryByBranch || {},
        // Когортная воронка Taplink (кнопки WhatsApp и онлайн-записи на странице Taplink): null —
        // старый сервер или у тенанта не настроен taplinkPrefixes.
        taplinkFunnel: crmResp.taplinkFunnel || null,
        // Паритет CRM (Bitrix/amo) с Altegio: «Сверка с CRM» (все сделки периода по источникам), разрез по
        // воронкам (пусто при одной воронке) и числа плиток. null/[] — старый сервер или салон.
        crmSummary: crmResp.crmSummary || null,
        byPipeline: crmResp.byPipeline || [],
        tiles: crmResp.tiles || null,
        // Этапы-колонки. Объект собирается ПОЛЕ ЗА ПОЛЕМ, а не спредом — забыть новое поле здесь
        // означает молча его потерять: сервер шлёт, дашборд не видит, ошибки нет. Ровно это и
        // случилось с stages: в админке этапы отмечены, API их отдаёт, а в «⚙ Колонки» пусто.
      };

      var byAd = {};

      (insights.data || []).forEach(function (r) {
        var id = String(r.ad_id || '');
        if (!id) return;
        if (!byAd[id]) byAd[id] = blankAd_(id);
        var a = byAd[id];
        if (!a.ad_name && r.ad_name) a.ad_name = r.ad_name;
        if (!a.campaign && r.campaign_name) a.campaign = r.campaign_name;
        if (!a.campaign_id && r.campaign_id) a.campaign_id = String(r.campaign_id);
        if (!a.adset_id && r.adset_id) a.adset_id = String(r.adset_id);
        if (!a.adset && r.adset_name) a.adset = r.adset_name;
        if (!a.account_id && r.account_id) { a.account_id = String(r.account_id); a.account_name = r.account_name || String(r.account_id); } // мульти-каб
        a.spend_usd += Number(r.spend) || 0;
        if (r.spend_kzt != null) { a.spend_kzt_src += Number(r.spend_kzt) || 0; a.has_kzt = true; }
        a.impressions += Number(r.impressions) || 0;
        a.clicks += Number(r.clicks) || 0;
        // Дневной спенд: строки insights приходят ПО ДНЯМ (time_increment=1, date_start в каждой).
        // Копим сырьё — пересчёт в тенге сделаем ниже, когда придёт курс (как для a.spend_kzt).
        var day = r.date_start ? String(r.date_start).slice(0, 10) : null;
        if (day) {
          var bd = a.by_day[day] || (a.by_day[day] = { spend_usd: 0, spend_kzt_src: 0, has_kzt: false, crm_leads: 0, qualified: 0 });
          bd.spend_usd += Number(r.spend) || 0;
          if (r.spend_kzt != null) { bd.spend_kzt_src += Number(r.spend_kzt) || 0; bd.has_kzt = true; }
        }
        (r.actions || []).forEach(function (act) {
          var val = Number(act.value) || 0;
          if (FB_LEAD_ACTIONS.indexOf(act.action_type) >= 0) a.fb_leads += val;
          if (WA_ACTIONS.indexOf(act.action_type) >= 0) a.wa_conv += val;
          if (SITE_LEAD_ACTIONS.indexOf(act.action_type) >= 0) a.site_leads += val;
          var mk = metaConv[act.action_type]; if (mk) a[mk] += val;
        });
        Object.keys(VIDEO_FIELDS).forEach(function (fk) { a[VIDEO_FIELDS[fk]] += sumActionArray_(r[fk]); });
        a.ig_follows += numOrActions_(r.instagram_profile_follow);
      });

      (funnel.data || []).forEach(function (r) {
        var id = String(r.ad_id || '');
        if (!id) return;
        if (!byAd[id]) byAd[id] = blankAd_(id);
        var a = byAd[id];
        if (!a.ad_name && r.ad_name) a.ad_name = r.ad_name;
        if (!a.campaign && r.campaign) a.campaign = r.campaign;
        if (!a.adset && r.adset) a.adset = r.adset;
        a.conversations += Number(r.conversations) || 0;
        a.qualified += Number(r.qualified) || 0;
        a.sales += Number(r.sales_count) || 0;
        a.revenue += Number(r.sales_kzt) || 0;
      });
      // Объявление без расхода за период: строки insights нет, /funnel даёт только имена кампании и группы.
      // Без campaign_id «Кампании» рисовали ту же кампанию второй строкой (у «Мамы и малыша» 29.10 WPP
      // дважды). Берём id у объявления той же кампании, если имя однозначно (у копий с одним именем — нет).
      var campIdByName = {};
      Object.keys(byAd).forEach(function (id) {
        var x = byAd[id];
        if (!x.campaign || !x.campaign_id) return;
        var known = campIdByName[x.campaign];
        campIdByName[x.campaign] = (known === undefined || known === x.campaign_id) ? x.campaign_id : null;
      });
      Object.keys(byAd).forEach(function (id) {
        var x = byAd[id];
        if (!x.campaign_id && x.campaign && campIdByName[x.campaign]) x.campaign_id = campIdByName[x.campaign];
      });

      Object.keys(quizData).forEach(function (adId) {
        var a = byAd[adId];
        if (!a) {
          a = byAd[adId] = blankAd_(adId);
          a.cluster = 'site';
          a.ad_name = 'QUIZ_NOIMP';
        }
        a.qualified += Number(quizData[adId].qualified) || 0;
        a.sales += Number(quizData[adId].sales) || 0;
        a.revenue += Number(quizData[adId].revenue) || 0;
      });

      (ttData.data || []).forEach(function (r) {
        var id = 'tt_' + String(r.ad_id || '');
        if (!byAd[id]) byAd[id] = blankAd_(id);
        var a = byAd[id];
        a.platform = 'tiktok';
        a.ad_name = r.ad_name || String(r.ad_id || '');
        a.campaign = r.campaign_name || '';
        a.campaign_id = 'tt_' + String(r.campaign_id || '');
        a.adset = r.adset_name || '';
        a.adset_id = 'tt_' + String(r.adset_id || '');
        if (!a.account_id && r.account_id) { a.account_id = 'tt_' + String(r.account_id); a.account_name = r.account_name || String(r.account_id); } // мульти-каб TikTok
        a.spend_usd += Number(r.spend) || 0;
        if (r.spend_kzt != null) { a.spend_kzt_src += Number(r.spend_kzt) || 0; a.has_kzt = true; }
        a.impressions += Number(r.impressions) || 0;
        a.clicks += Number(r.clicks) || 0;
        // Дневной спенд TikTok: из кеша строки идут по дням (date_start), живой отчёт — агрегатом
        // за период без дня → такую строку по дням не разложить, в by_day она не попадает.
        var ttDay = r.date_start ? String(r.date_start).slice(0, 10) : null;
        if (ttDay) {
          var tbd = a.by_day[ttDay] || (a.by_day[ttDay] = { spend_usd: 0, spend_kzt_src: 0, has_kzt: false, crm_leads: 0, qualified: 0 });
          tbd.spend_usd += Number(r.spend) || 0;
          if (r.spend_kzt != null) { tbd.spend_kzt_src += Number(r.spend_kzt) || 0; tbd.has_kzt = true; }
        }
      });

      var ttNorm = function (s) { return String(s == null ? '' : s).trim().toLowerCase(); };
      var ttFirstRowByCamp = {};
      Object.keys(byAd).forEach(function (id) {
        var a = byAd[id];
        if (a.platform !== 'tiktok') return;
        var ck = ttNorm(a.campaign);
        if (ck && !ttFirstRowByCamp[ck]) ttFirstRowByCamp[ck] = id;
        var cid = String(a.campaign_id || '').replace(/^tt_/, '');
        if (cid && !ttFirstRowByCamp[cid]) ttFirstRowByCamp[cid] = id;
      });
      var ttAdSub = {};
      Object.keys(ttFunnelAds).forEach(function (adId) {
        var agg = ttFunnelAds[adId];
        var camp = ttNorm(agg.campaign);
        var id = 'tt_' + adId;
        if (!byAd[id]) {
          var anchor = ttFirstRowByCamp[camp] ? byAd[ttFirstRowByCamp[camp]] : null;
          byAd[id] = blankAd_(id);
          byAd[id].platform = 'tiktok';
          byAd[id].campaign = anchor ? anchor.campaign : (agg.campaign || camp);
          byAd[id].campaign_id = anchor ? anchor.campaign_id : ('tt_crm_' + camp);
          byAd[id].adset = 'CRM';
          byAd[id].adset_id = 'tt_crm_' + camp;
          byAd[id].ad_name = 'TT ' + adId;
        }
        var a = byAd[id];
        a.fb_leads += Number(agg.leads) || 0;
        a.qualified += Number(agg.qualified) || 0;
        a.sales += Number(agg.sales) || 0;
        a.revenue += Number(agg.revenue) || 0;
        var s = (ttAdSub[camp] = ttAdSub[camp] || { leads: 0, qualified: 0, sales: 0, revenue: 0 });
        s.leads += Number(agg.leads) || 0;
        s.qualified += Number(agg.qualified) || 0;
        s.sales += Number(agg.sales) || 0;
        s.revenue += Number(agg.revenue) || 0;
      });
      Object.keys(ttFunnel).forEach(function (camp) {
        var agg = ttFunnel[camp];
        var sub = ttAdSub[camp] || { leads: 0, qualified: 0, sales: 0, revenue: 0 };
        var rem = {
          leads: Math.max(0, (Number(agg.leads) || 0) - sub.leads),
          qualified: Math.max(0, (Number(agg.qualified) || 0) - sub.qualified),
          sales: Math.max(0, (Number(agg.sales) || 0) - sub.sales),
          revenue: Math.max(0, (Number(agg.revenue) || 0) - sub.revenue),
        };
        if (!rem.leads && !rem.qualified && !rem.sales && !rem.revenue) return;
        var id = ttFirstRowByCamp[camp];
        if (!id) {
          id = 'tt_crm_' + camp;
          if (!byAd[id]) {
            byAd[id] = blankAd_(id);
            byAd[id].platform = 'tiktok';
            byAd[id].campaign = camp;
            byAd[id].campaign_id = 'tt_crm_' + camp;
            byAd[id].ad_name = 'TT_CRM_NOIMP';
          }
        }
        var a = byAd[id];
        a.fb_leads += rem.leads;
        a.qualified += rem.qualified;
        a.sales += rem.sales;
        a.revenue += rem.revenue;
      });

      Object.keys(crm.byAd).forEach(function (adId) {
        var cb = crm.byAd[adId];
        if (!cb || cb.source !== 'whatsapp' || byAd[adId]) return;
        var a = byAd[adId] = blankAd_(adId);
        a.cluster = 'whatsapp';
        a.ad_name = 'WA_NOIMP';
      });

      var rateInfo = await getUsdToKzt();
      // Отвечал ли /crm-leads вообще. Если НЕТ — CRM-метрики трогать нельзя: ниже они
      // присваиваются (=), а не прибавляются, и безусловная перезапись обнулила бы квалы и продажи,
      // которые УЖЕ пришли от /funnel (WhatsApp) и /quiz-funnel (сайт). Один упавший источник из
      // девяти делал бы ROAS 0,00× по всей таблице, а баннер говорил лишь «CRM-заявки недоступны».
      var crmOk = P[6] !== null && P[6] !== undefined;
      // Тенант с Парапланом: ученика и абонемент на переписку ставит Параплан (/funnel), а сделки
      // Bitrix там почти не двигают. Квалы, продажи и выручку из /crm-leads не берём, иначе они
      // затирают Параплан нулями (решение владельца 23.10 «Параплан главнее»). Заявки — из CRM, как было.
      var meResp = await fetchMe();
      var ppTenant = !!(meResp && meResp.data && meResp.data.tenant && meResp.data.tenant.paraplan === true);
      var rows = Object.keys(byAd).map(function (id) {
        var a = byAd[id];
        var cb = crm.byAd[id] || {};
        if (crmOk) {
          a.crm_leads = Number(cb.leads) || 0;
          if (!ppTenant) a.qualified = Number(cb.qualified) || 0;
          // «Не квал» = лид ОЦЕНЁН и не дошёл до квала. «В работе» = ещё не оценён.
          // Требование заказчика: свежий необработанный лид не провал и % квала ронять не должен.
          a.not_qual_src = Number(cb.notQual) || 0;
          a.in_work = Number(cb.inWork) || 0;
          if (!ppTenant) {
            a.sales = Number(cb.won) || 0;
            a.revenue = Number(cb.revenue) || 0;
          }
          // Этапы-колонки: клиент выбрал их в админке, сервер прислал числа «дошло до этапа».
          // Кладём как stage_<id> — дашборд подхватит их как обычные метрики (ключ безопасный:
          // id стадий Bitrix вида 'C3:EXECUTING' экранируем, чтобы не ломать селекторы/атрибуты).
          if (cb.stages) for (var sid in cb.stages) a['stage_' + stageKey_(sid)] = Number(cb.stages[sid]) || 0;
          // Причины отказа ПО ОБЪЯВЛЕНИЮ {причина: кол-во} — дашборд агрегирует их по видимым строкам
          // (фильтр по кампании/источнику → причины именно этого среза креативов).
          a.lost_reasons = cb.lostReasons || {};
          // Воронка салона (Altegio): чем кончились записи заявки + оплаченные визиты.
          if (crm.vocab === 'salon') {
            a.awaiting = Number(cb.awaiting) || 0;
            a.no_show = Number(cb.noShow) || 0;
            a.cancelled = Number(cb.cancelled) || 0;
            a.visits = Number(cb.visits) || 0;
            a.booked_sum = Number(cb.bookedSum) || 0; // сумма записей когорты (решение владельца 28.10)
            a.by_branch = cb.byBranch || {}; // разрез по филиалам: дашборд подменяет им поля салона
          }
        }
        a.spend_kzt = a.has_kzt ? a.spend_kzt_src : a.spend_usd * rateInfo.rate;
        // by_day → финальный вид: спенд в тенге тем же пересчётом, что a.spend_kzt; заявки/квалы
        // дня — из crm.byAdDay, только когда /crm-leads ответил (как и все CRM-поля строки).
        // День с CRM-заявками, но без спенда, тоже обязан попасть в by_day — иначе Σ по дням
        // не сойдётся с итогом строки.
        var adDay = (crmOk && crmResp.byAdDay && crmResp.byAdDay[id]) || {};
        Object.keys(adDay).forEach(function (day) {
          if (!a.by_day[day]) a.by_day[day] = { spend_kzt: 0, crm_leads: 0, qualified: 0 };
        });
        Object.keys(a.by_day).forEach(function (day) {
          var bd = a.by_day[day];
          bd.spend_kzt = bd.has_kzt ? bd.spend_kzt_src : bd.spend_usd * rateInfo.rate;
          var cd = adDay[day] || {};
          bd.crm_leads = Number(cd.leads) || 0;
          bd.qualified = Number(cd.qualified) || 0;
          delete bd.spend_usd; delete bd.spend_kzt_src; delete bd.has_kzt;
        });
        a.cluster = (a.platform === 'tiktok') ? 'tiktok' : (classes[a.campaign_id] || 'other');
        if (cb.source === 'whatsapp') a.cluster = 'whatsapp';
        computeDerived_(a);
        if (!a.ad_name) a.ad_name = a.ad_id;
        return a;
      }).filter(function (a) { return a.spend_kzt > 0 || a.impressions > 0 || a.conversations > 0 || a.fb_leads > 0 || a.crm_leads > 0 || a.qualified > 0 || a.sales > 0 || a.revenue > 0; });

      // Инвариант Σ строк === amoCRM (тот же общий модуль, что и в Код.js).
      addCrmReconcileRows_(rows, crm, blankAd_);
      // У тенанта с Парапланом строки-остатки CRM несут только заявки: их квалы и продажи — этапы
      // Bitrix, а не ученики и абонементы Параплана (иначе сделка «успешна» в Bitrix легла бы в герой).
      if (ppTenant) {
        rows.forEach(function (a) {
          if (a.campaign_id === 'crm_noattr' || String(a.campaign_id || '').indexOf('noad_') === 0) {
            a.qualified = 0; a.sales = 0; a.revenue = 0;
          }
        });
        rows.reconcileDivergence = null;
      }

      // Остатки БЕЗ объявления — по дням: bySourceDay[src] минус то, что уже легло на строки
      // объявлений этого источника (источник строки = crm.byAd[ad_id].source). Тот же остаток,
      // что addCrmReconcileRows_ считает за период, только в разрезе дня; не ниже 0. Нейтральной
      // строке «Без метки» — источник untagged (её остаток), иначе её заявки выпадали бы из графика.
      var bySourceDay = crmOk ? crmResp.bySourceDay : null;
      if (bySourceDay) {
        var dayOnRows = {};
        rows.forEach(function (a) {
          var src = crm.byAd[a.ad_id] && crm.byAd[a.ad_id].source;
          if (!src) return;
          var m = dayOnRows[src] || (dayOnRows[src] = {});
          Object.keys(a.by_day || {}).forEach(function (day) {
            var d = m[day] || (m[day] = { leads: 0, qualified: 0 });
            d.leads += Number(a.by_day[day].crm_leads) || 0;
            d.qualified += Number(a.by_day[day].qualified) || 0;
          });
        });
        rows.forEach(function (a) {
          var mm = /^__noad_([a-z]+)__$/.exec(a.ad_id);
          var src = mm ? mm[1] : (a.campaign_id === 'crm_noattr' ? 'untagged' : null);
          if (!src) return;
          var pool = bySourceDay[src] || {}, used = dayOnRows[src] || {};
          var bd = a.by_day || (a.by_day = {});
          Object.keys(pool).forEach(function (day) {
            var u = used[day] || {};
            bd[day] = {
              spend_kzt: 0,
              crm_leads: Math.max(0, (Number(pool[day].leads) || 0) - (Number(u.leads) || 0)),
              qualified: Math.max(0, (Number(pool[day].qualified) || 0) - (Number(u.qualified) || 0)),
            };
          });
        });
      }

      rows.sort(function (x, y) { return (y.spend_kzt - x.spend_kzt); });

      var t = blankAd_('__total__');
      var SUM_KEYS = ['spend_usd', 'spend_kzt', 'impressions', 'clicks', 'fb_leads', 'site_leads', 'wa_conv', 'ig_follows', 'meta_lead', 'meta_booked', 'meta_sale',
        'v_plays', 'v_thru', 'v_p25', 'v_p50', 'v_p75', 'v_p100',
        'conversations', 'qualified', 'sales', 'revenue', 'booked_sum'];
      rows.forEach(function (a) { SUM_KEYS.forEach(function (k) { t[k] += a[k]; }); });
      computeDerived_(t);

      var camps = {};
      rows.forEach(function (a) { if (a.campaign && a.campaign_id !== 'crm_noattr') camps[a.campaign] = 1; });

      var perDayFx = rows.some(function (a) { return a.has_kzt; });
      var effRate = (perDayFx && t.spend_usd > 0) ? (t.spend_kzt / t.spend_usd) : rateInfo.rate;

      var me = await fetchMe();
      return {
        ok: true, from: from, to: to, rows: rows, totals: t, crm: crm,
        // «Начало аналитики» клиента (YYYY-MM-DD | null): дашборд показывает её и помечает период раньше.
        analyticsSince: (me && me.data && me.data.tenant && me.data.tenant.analyticsSince) || null,
        campaigns: Object.keys(camps).sort(), usdToKzt: effRate, rateInfo: rateInfo, perDayFx: perDayFx,
        sourcesDown: sourcesDown, errorClass: errorClass, statuses: statuses, accounts: accounts,
        // Этапы-колонки: клиент выбрал их в админке. Дашборд по этому списку рисует заголовки в
        // «⚙ Колонки», а числа берёт из строк (stage_<key>, положены выше). Пусто → ничего не меняется.
        stageCols: (crm.stages || []).map(function (s) {
          return { key: 'stage_' + stageKey_(s.id), name: s.name, pipeline: s.pipeline, total: s.total };
        }),
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), errorClass: 'server' };
    }
  }

  // ============== Ленивые креативы / refresh / без-метки ==============
  async function getCreatives(adIds) {
    var ids = (adIds || []).filter(String).join(',');
    if (!ids) return { ok: true, data: {} };
    var r = await apiFetch('/api/tenant/fb/creatives?ad_ids=' + encodeURIComponent(ids));
    if (r.code !== 200) return { ok: false, error: 'HTTP ' + r.code };
    return { ok: true, data: (r.data && r.data.data) || {} };
  }
  async function getTiktokCreatives(adIds) {
    var ids = (adIds || []).filter(String).join(',');
    if (!ids) return { ok: true, data: {} };
    var r = await apiFetch('/api/tenant/tiktok/creatives?ad_ids=' + encodeURIComponent(ids));
    if (r.code !== 200) return { ok: false, error: 'HTTP ' + r.code };
    return { ok: true, data: (r.data && r.data.data) || {} };
  }
  // Превью объявления FB (iframe-src) для видеокреатива, у которого нет файла видео. Только серверная
  // версия; в Apps Script метода нет — окно креатива ловит это в failure-handler и остаётся с картинкой.
  async function getAdPreview(adId) {
    var r = await apiFetch('/api/tenant/fb/ad-preview?ad_id=' + encodeURIComponent(adId));
    if (r.code !== 200 || !r.data || !r.data.src) return { ok: false, error: 'HTTP ' + r.code };
    return { ok: true, src: r.data.src };
  }
  // Статус пикселя Meta (ТЗ §5.7): подключённость, отправленные события, последняя отправка.
  // Ошибка/404 (старый сервер без эндпоинта) → null, без исключения — дашборд скроет блок.
  async function getCapiStatus(from, to) {
    var r = await apiFetch('/api/tenant/capi/status?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
    if (r.code !== 200) return null;
    return r.data || null;
  }
  // Сводка Параплана по филиалам (ученики, абонементы, оплаты). Ошибка/не 200 → null (блок скрыт);
  // 401 → экран входа (apiFetch). Тенант без Параплана получает { branches: [] }.
  async function getParaplanSummary(from, to) {
    var r = await apiFetch('/api/tenant/paraplan/summary?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
    if (r.code !== 200) return null;
    return r.data || null;
  }
  // Рекомендации ИИ на «Обзоре» и в «Продажах» (формат ответа — в Index.html у loadAiRec). Ошибка/не 200
  // (старый сервер без эндпоинта — 404) → null: блоки скрыты, остальное не меняется; 401 → экран входа (apiFetch).
  async function getAiRecommendations(from, to) {
    var r = await apiFetch('/api/tenant/ai-recommendations?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
    if (r.code !== 200) return null;
    return r.data || null;
  }
  // Раздел «Продажи» (только чтение). Ошибка/404 (старый сервер без эндпоинта) → null, без исключения:
  // раздел покажет «не удалось загрузить», страница не упадёт. 401 → экран входа (apiFetch).
  // opts — необязательные параметры запроса объектом: clock, а для списка ещё source, speed, outcome,
  // qualified, flag, campaignId, cursor, limit (каждое число сводки открывает список с таким фильтром).
  function queryString_(params) {
    return Object.keys(params).filter(function (k) { return params[k] !== undefined && params[k] !== null && params[k] !== ''; })
      .map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
  }
  async function salesGet_(path, params) {
    var q = queryString_(params);
    var r = await apiFetch('/api/tenant/sales/' + path + (q ? '?' + q : ''));
    return r.code === 200 ? (r.data || null) : null;
  }
  async function getSalesSummary(from, to, opts) {
    return salesGet_('summary', Object.assign({}, opts, { from: from, to: to }));
  }
  async function getSalesAttention(from, to, opts) {
    return salesGet_('attention', Object.assign({}, opts, { from: from, to: to }));
  }
  async function getSalesConversations(from, to, opts) {
    return salesGet_('conversations', Object.assign({}, opts, { from: from, to: to }));
  }
  // Качество переписок по оценке нейросети: средние по критериям, причины потерь, худшие, сводка.
  async function getSalesQuality(from, to) {
    return salesGet_('quality', { from: from, to: to });
  }
  async function getSalesConversation(id, opts) {
    return salesGet_('conversation/' + encodeURIComponent(id), opts || {});
  }
  // Раздел «ИИ-РОП»: очередь подсказок продавцу, итоги и действия. 404 (раздел выключен у проекта или старый
  // сервер) и сбой → null: пункт меню скрыт, остальное не меняется. 401 → экран входа (apiFetch/apiPost).
  async function getRopQueue() {
    var r = await apiFetch('/api/tenant/rop/queue');
    return r.code === 200 ? (r.data || null) : null;
  }
  async function getRopStats(from, to) {
    var r = await apiFetch('/api/tenant/rop/stats?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to));
    return r.code === 200 ? (r.data || null) : null;
  }
  // Действие продавца по подсказке (copied | opened | done | dismissed | snooze + hours). Клиенту ничего не уходит.
  async function ropAction(id, action, hours) {
    var body = { action: action };
    if (hours) body.hours = hours;
    var r = await apiPost('/api/tenant/rop/' + encodeURIComponent(id) + '/action', body);
    return { ok: r.code === 200 };
  }
  // «Ночной ассистент 🌙»: 404 (не настроен) → null, вкладка скрыта.
  async function getRopNight() {
    var r = await apiFetch('/api/tenant/rop/night');
    return r.code === 200 ? (r.data || null) : null;
  }
  // Оценка ответа ассистента 👍/👎 + комментарий (пишется только в нашу таблицу).
  async function ropNightFeedback(body) {
    var r = await apiPost('/api/tenant/rop/night/feedback', body);
    return { ok: r.code === 200 };
  }
  // ЯВНОЕ действие салона: отправить ответ ассистента клиенту (с правкой). 409 — салон уже ответил / уже отправлено.
  async function ropNightSend(body) {
    var r = await apiPost('/api/tenant/rop/night/send', body);
    return { ok: r.code === 200, error: r.code === 200 ? null : ((r.data && r.data.error) || ('HTTP ' + r.code)), at: (r.data && r.data.at) || null };
  }
  async function ropNightMode(mode) {
    var r = await apiPost('/api/tenant/rop/night/settings', { mode: mode });
    return { ok: r.code === 200 };
  }
  async function refreshCache(from, to) {
    var r = await apiPost('/api/tenant/cache/refresh?from=' + from + '&to=' + to);
    if (r.code !== 200) return { ok: false, error: 'HTTP ' + r.code };
    return r.data || { ok: true };
  }
  async function getUntaggedDeals(from, to) {
    var r = await apiFetch('/api/tenant/crm-leads/untagged?from=' + from + '&to=' + to);
    if (r.code !== 200) return { deals: [], amoBase: '' };
    return r.data || { deals: [], amoBase: '' };
  }
  // Телеметрия клиентских ошибок (ревью DevOps В6): POST /api/client-log, тело ≤4КБ и без данных
  // клиента — блок, короткий текст, UA. Любая ошибка отправки ГЛОТАЕТСЯ: телеметрия не должна
  // ломать страницу и не должна устраивать цикл «ошибка → лог → ошибка лога».
  async function sendClientLog(payload) {
    try {
      var body = {
        block: String((payload && payload.block) || '').slice(0, 80),
        message: String((payload && payload.message) || '').slice(0, 500),
      };
      if (typeof navigator !== 'undefined' && navigator.userAgent) body.ua = String(navigator.userAgent).slice(0, 200);
      await apiPost('/api/client-log', body);
    } catch (e) { /* глотаем */ }
    return { ok: true };
  }

  // ============== Шим google.script.run (chainable) ==============
  // Аватар компании (ТЗ §8): PNG уже перекодированы браузером (canvas), сервер валидирует сам.
  async function uploadAvatar(png512B64, png256B64) {
    var r = await apiPost('/api/tenant/avatar', { png512: png512B64, png256: png256B64 });
    if (r.code !== 200) return { ok: false, error: (r.data && r.data.reason) || (r.data && r.data.error) || ('HTTP ' + r.code) };
    return r.data || { ok: true };
  }
  async function deleteAvatar() {
    var r = await fetch('/api/tenant/avatar', { method: 'DELETE', credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (r.status === 401) handle401();   // сессия истекла — переброс на логин, как у apiPost/apiFetch
    if (r.status !== 200) return { ok: false, error: 'HTTP ' + r.status };
    return { ok: true };
  }

  var METHODS = {
    getDashboardData: getDashboardData, getCreatives: getCreatives,
    getTiktokCreatives: getTiktokCreatives, getAdPreview: getAdPreview,
    refreshCache: refreshCache, getUntaggedDeals: getUntaggedDeals,
    getCapiStatus: getCapiStatus, getParaplanSummary: getParaplanSummary, getAiRecommendations: getAiRecommendations, uploadAvatar: uploadAvatar, deleteAvatar: deleteAvatar,
    getSalesSummary: getSalesSummary, getSalesAttention: getSalesAttention,
    getSalesConversations: getSalesConversations, getSalesConversation: getSalesConversation,
    getSalesQuality: getSalesQuality,
    getRopQueue: getRopQueue, getRopStats: getRopStats, ropAction: ropAction,
    getRopNight: getRopNight, ropNightFeedback: ropNightFeedback, ropNightSend: ropNightSend, ropNightMode: ropNightMode,
    sendClientLog: sendClientLog,
  };
  function Runner(ok, fail) { this._ok = ok; this._fail = fail; }
  Runner.prototype.withSuccessHandler = function (f) { return new Runner(f, this._fail); };
  Runner.prototype.withFailureHandler = function (f) { return new Runner(this._ok, f); };
  Object.keys(METHODS).forEach(function (name) {
    Runner.prototype[name] = function () {
      var args = arguments, ok = this._ok, fail = this._fail;
      Promise.resolve().then(function () { return METHODS[name].apply(null, args); })
        .then(function (res) { if (ok) ok(res); })
        .catch(function (e) {
          var err = (e && e.message) ? e : new Error(String(e));
          if (fail) fail(err); else console.error(err);
        });
      return this;
    };
  });
  window.google = window.google || {};
  window.google.script = window.google.script || {};
  window.google.script.run = new Runner(null, null);

  // ============== Брендинг тенанта + первичная проверка авторизации ==============
  (async function () {
    var r = await fetchMe(); // 401 → showLogin (внутри apiFetch)
    if (r.code === 200 && r.data && r.data.tenant) {
      var nm = r.data.tenant.name || '';
      if (nm) {
        var t = document.getElementById('title'); if (t) t.textContent = nm + ' — Аналитика';
        document.title = nm + ' — Аналитика';
        var logo = document.querySelector('.logo'); if (logo) logo.textContent = nm.slice(0, 2).toUpperCase();
      }
    }
  })();
})();
