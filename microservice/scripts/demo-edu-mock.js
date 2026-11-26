/* Демо-дашборд образовательного проекта /demo/edu/ — «Академия Новалингва» (название выдуманное),
 * языковая школа на Bitrix24: заявки → квалы → запись на пробный урок → пришёл на пробный → продажа.
 *
 * Билд build-demo.mjs инжектит этот файл ПЕРВЫМ скриптом <head> страницы /demo/edu/ — до темы, шима
 * и рендера (как demo-mock.js у /demo/ и /demo/crm/, тот файл не трогаем). Все /api/tenant/… отвечают
 * отсюда, курс валют фиксированный 452 ₸/$ без сети; картинки креативов — статикой /demo/edu/*.svg.
 *
 * Данные: полгода с 1-го числа месяца шесть месяцев назад по сегодня (Almaty), уверенный рост
 * месяц к месяцу. Каждая строка — объявление × день; ВСЕ ответы (insights, crm-leads, tiktok-funnel,
 * продажи) считаются из ОДНИХ И ТЕХ ЖЕ дневных строк, поэтому период, неделя, график, прогноз и
 * сравнение периодов сходятся между собой. Генератор детерминированный (сид = номер дня от
 * начала данных): одна и та же дата всегда даёт те же числа.
 *
 * Кейс для показа: «Английский для детей» — самая дешёвая заявка (CPL ≈ $1,8), но квалов мало
 * (≈ 38%), и цена квала у неё худшая; «Разговорный клуб» чуть дороже по заявке, зато квалов ≈ 68%
 * и лучшая цена квала (CPQL).
 *
 * Имена людей в переписках выдуманные, телефоны только +7 700 000 00 0X.
 */
(function () {
  'use strict';

  window.__dzDemoSwRegister = function () { return Promise.resolve(); };
  window.__dzDemo = true; // демо-страница: тур по дашборду стартует сам при первом открытии

  // ── Даты (календарь Almaty, как almatyYmd в Index.html) ──
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function almatyYmd(d) { return new Date(d.getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10); }
  var TODAY = almatyYmd(new Date());
  // Начало данных: 1-е число месяца шесть месяцев назад — полные шесть месяцев плюс текущий.
  var d0 = new Date(TODAY.slice(0, 8) + '01T00:00:00Z');
  d0.setUTCMonth(d0.getUTCMonth() - 6);
  var DAY0 = d0.toISOString().slice(0, 10);
  var DAYS = [];
  for (var c = new Date(DAY0 + 'T00:00:00Z'); c.toISOString().slice(0, 10) <= TODAY; c.setUTCDate(c.getUTCDate() + 1)) DAYS.push(c.toISOString().slice(0, 10));
  var ND = DAYS.length;
  window.__dzDemoDays = DAYS.slice();

  function todayIso(hm) { return TODAY + 'T' + hm + ':00+05:00'; }
  function dayIso(day, hm) { return day + 'T' + hm + ':00+05:00'; }
  function shiftDay(day, n) { var x = new Date(day + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }

  // Пояснение «Аналитика с…: в этот день подключили WhatsApp» в демо закрыто (подключения не было).
  try { localStorage.setItem('sinceNoteHidden', DAY0); } catch (e) {}
  // Колонки «Кампаний» по умолчанию для демо: цена заявки рядом с долей квалов и ценой квала — так
  // кейс «дешёвая заявка ≠ дешёвый квал» виден в таблице сразу. В localStorage НЕ пишем (тот же домен,
  // что у клиентских дашбордов): подставляем значение только при чтении, пока человек сам не выбрал колонки.
  var DEMO_COLS = JSON.stringify(['spend_kzt', 'crm_leads', 'cpl_crm', 'qual_rate', 'cpl_qual', 'stage_C1_PREPARATION', 'sales', 'revenue', 'romi']);
  try {
    var lsGet = Storage.prototype.getItem;
    Storage.prototype.getItem = function (k) {
      var v = lsGet.call(this, k);
      return (k === 'cmpCols' && v == null && this === window.localStorage) ? DEMO_COLS : v;
    };
  } catch (e) {}

  var RATE = 452;
  var NAME = 'Академия Новалингва';
  var CABINET = 'Новалингва · реклама';

  // Детерминированный шум: mulberry32 от (день, объявление, канал).
  function rnd(seed) {
    var t = (seed + 0x6D2B79F5) | 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function noise(d, ai, ch, amp) { return 1 + (rnd(d * 7919 + ai * 104729 + ch * 1299709) * 2 - 1) * amp; }

  // ── Кампании и объявления (выдуманные) ──
  // share — доля заявок объявления; cpl — цена заявки, ₸ (середина периода); qr — доля квалов;
  // tr — запись на пробный из квалов; ar — дошли до пробного; sr — купили после пробного; price — чек, ₸.
  var CAMPS = {
    c1: { name: 'Пробный урок бесплатно', cls: 'whatsapp' },
    c2: { name: 'IELTS 7.0 за 3 месяца', cls: 'whatsapp' },
    c3: { name: 'Английский для детей 7–12', cls: 'whatsapp' },
    c4: { name: 'Разговорный клуб', cls: 'whatsapp' },
    c5: { name: 'Сайт | Тест уровня и запись', cls: 'site' },
    t1: { name: 'Набор на курсы | TikTok', cls: 'tiktok', id: '180700000000000911' },
    t2: { name: 'IELTS | TikTok', cls: 'tiktok', id: '180700000000000912' },
  };
  var ADS = [
    { ad_id: '120260000000000011', camp: 'c1', ad_name: 'Пробный урок · видео преподавателя', adset: 'Взрослые 22–40', share: 0.18, cpl: 1120, qr: 0.63, tr: 0.80, ar: 0.84, sr: 0.47, price: 49900, video: true, img: 'trial' },
    { ad_id: '120260000000000012', camp: 'c1', ad_name: 'Пробный урок · отзывы студентов', adset: 'Взрослые 22–40', share: 0.12, cpl: 1180, qr: 0.60, tr: 0.78, ar: 0.82, sr: 0.45, price: 49900, img: 'trial' },
    { ad_id: '120260000000000021', camp: 'c2', ad_name: 'IELTS · разбор Speaking', adset: 'Студенты и выпускники', share: 0.10, cpl: 1330, qr: 0.71, tr: 0.70, ar: 0.86, sr: 0.42, price: 89900, video: true, img: 'ielts' },
    { ad_id: '120260000000000022', camp: 'c2', ad_name: 'IELTS · результаты выпускников', adset: 'Студенты и выпускники', share: 0.07, cpl: 1390, qr: 0.68, tr: 0.68, ar: 0.84, sr: 0.40, price: 89900, img: 'ielts' },
    { ad_id: '120260000000000031', camp: 'c3', ad_name: 'Дети · игровой урок', adset: 'Родители 28–45', share: 0.10, cpl: 790, qr: 0.36, tr: 0.74, ar: 0.82, sr: 0.46, price: 44900, video: true, img: 'kids' },
    { ad_id: '120260000000000032', camp: 'c3', ad_name: 'Дети · мама рассказывает', adset: 'Родители 28–45', share: 0.07, cpl: 860, qr: 0.41, tr: 0.72, ar: 0.82, sr: 0.44, price: 44900, img: 'kids' },
    { ad_id: '120260000000000041', camp: 'c4', ad_name: 'Клуб · живая встреча', adset: 'Взрослые 25–45', share: 0.09, cpl: 950, qr: 0.69, tr: 0.80, ar: 0.86, sr: 0.50, price: 39900, video: true, img: 'club' },
    { ad_id: '120260000000000042', camp: 'c4', ad_name: 'Клуб · «боюсь говорить»', adset: 'Взрослые 25–45', share: 0.05, cpl: 990, qr: 0.66, tr: 0.78, ar: 0.84, sr: 0.48, price: 39900, img: 'club' },
    { ad_id: '120260000000000051', camp: 'c5', ad_name: 'Тест уровня онлайн · форма', adset: 'Сайт · похожие на учеников', share: 0.08, cpl: 1240, qr: 0.60, tr: 0.74, ar: 0.82, sr: 0.46, price: 49900, img: 'site', src: 'site' },
    { ad_id: '180700000000000101', camp: 't1', ad_name: 'Пробный урок · TikTok', adset: 'Взрослые 20–35', share: 0.06, cpl: 1010, qr: 0.56, tr: 0.76, ar: 0.80, sr: 0.44, price: 49900, video: true, img: 'trial', src: 'tiktok' },
    { ad_id: '180700000000000102', camp: 't1', ad_name: 'Английский по 15 минут в день', adset: 'Широкая 18–35', share: 0.04, cpl: 1080, qr: 0.52, tr: 0.74, ar: 0.80, sr: 0.42, price: 49900, video: true, img: 'club', src: 'tiktok' },
    { ad_id: '180700000000000103', camp: 't2', ad_name: 'IELTS · 3 ошибки в Speaking', adset: 'Студенты 18–25', share: 0.04, cpl: 1150, qr: 0.60, tr: 0.68, ar: 0.84, sr: 0.38, price: 89900, video: true, img: 'ielts', src: 'tiktok' },
  ];
  ADS.forEach(function (a, i) {
    var c = CAMPS[a.camp];
    a.i = i;
    a.campaign_name = c.name;
    a.campaign_id = c.id || a.camp;
    a.adset_id = (c.id || a.camp) + '_' + (a.adset.length % 7);
    a.src = a.src || 'wa';
  });
  // Тексты креативов (контент объявления — язык один)
  var CREA = {
    trial: { title: 'Пробный урок английского — бесплатно', body: 'Определим уровень за 20 минут и подберём группу. Напишите в WhatsApp — пришлём свободные слоты.' },
    ielts: { title: 'IELTS 7.0 за 3 месяца', body: 'Разбор Speaking и Writing с экзаменатором, пробный тест в формате экзамена. Старт группы каждый месяц.' },
    kids: { title: 'Английский для детей 7–12 лет', body: 'Игровые уроки в мини-группах до 6 детей. Первый урок — пробный, родители могут присутствовать.' },
    club: { title: 'Разговорный клуб: начните говорить', body: 'Живые встречи с преподавателем 2 раза в неделю. Без зубрёжки — только практика речи.' },
    site: { title: 'Пройдите тест уровня онлайн', body: '10 минут — и вы знаете свой уровень. После теста запишем на пробный урок в удобное время.' },
  };

  // ── Генерация дневных строк ──
  // Тренд: заявки растут ~ в 2,1 раза за полгода; цена заявки снижается ~ на 10%; квалов и записей
  // на пробный становится больше (отдел продаж отвечает быстрее). Будни выше выходных.
  var BASE_LEADS = 15.5; // всего заявок в день в начале периода (будний день)
  var SR_K = 0.72; // общий множитель «купил после пробного»: держит ROAS каждого месяца в коридоре 600–800%
  var PKG_K = 1.19; // средний чек выше цены месяца: часть учеников берёт пакет на 3 месяца
  function dayW(day) { var wd = new Date(day + 'T00:00:00Z').getUTCDay(); return wd === 0 ? 0.62 : wd === 6 ? 0.74 : wd === 1 ? 1.08 : 1.0; }

  var ROWS = []; // { day, d, ad, spend_kzt, impressions, clicks, leads, qualified, trial, attended, won, revenue, notQual, inWork, lost:{} }
  var LOSS = ['Не выходит на связь', 'Не подошло время занятий', 'Дорого', 'Нужен другой язык или формат', 'Ошибочная заявка'];
  var LOSS_W = [0.34, 0.22, 0.18, 0.14, 0.12];
  ADS.forEach(function (a) {
    var acc = { l: 0.5, q: 0.5, t: 0.5, at: 0.5, w: 0.5, pk: 0.5 }; // остатки с 0,5: без «разгона» в первые дни
    for (var d = 0; d < ND; d++) {
      var day = DAYS[d];
      var x = d / 186; // шкала тренда фиксирована (≈ полгода): прошлые дни не меняются от дня к дню
      var growth = Math.exp(Math.log(2.4) * x) * (1 + 0.22 * Math.max(0, (x - 0.8) / 0.2)); // последние ~5 недель — ускорение (масштабировали лучшие кампании)
      var partial = d === ND - 1 ? 0.45 : 1; // сегодня — неполный день
      var exp = BASE_LEADS * a.share * growth * dayW(day) * partial * noise(d, a.i, 1, 0.14);
      acc.l += exp;
      var leads = Math.floor(acc.l); acc.l -= leads;
      var cplK = (1.05 - 0.10 * x) * noise(d, a.i, 2, 0.08);
      var spend = Math.round(exp * a.cpl * cplK);
      var ctr = 0.017 + 0.004 * rnd(d * 31 + a.i);
      var clicks = Math.round(exp / (0.115 + 0.02 * rnd(d * 17 + a.i * 3)));
      var impressions = Math.round(clicks / ctr);
      var qLift = 0.95 + 0.09 * x; // доля квалов растёт к концу периода
      acc.q += leads * Math.min(0.95, a.qr * qLift) * noise(d, a.i, 3, 0.10);
      var qual = Math.min(leads, Math.floor(acc.q)); acc.q -= Math.floor(acc.q); if (acc.q < 0) acc.q = 0;
      acc.t += qual * Math.min(0.97, a.tr * (0.98 + 0.04 * x));
      var trial = Math.min(qual, Math.floor(acc.t)); acc.t -= Math.floor(acc.t);
      acc.at += trial * a.ar;
      var att = Math.min(trial, Math.floor(acc.at)); acc.at -= Math.floor(acc.at);
      acc.w += att * a.sr * SR_K * (1.03 - 0.07 * x);
      var won = Math.min(att, Math.floor(acc.w)); acc.w -= Math.floor(acc.w);
      // Ожидаемая выручка дня (без округления продаж до целых): по ней ниже выравнивается выручка дня,
      // чтобы ROAS коротких периодов («Вчера», «7 дней») не прыгал от того, на какой день пришлась продажа.
      var expWon = exp * Math.min(0.95, a.qr * qLift) * Math.min(0.97, a.tr * (0.98 + 0.04 * x)) * a.ar * a.sr * SR_K * (1.03 - 0.07 * x);
      var expRev = expWon * a.price * PKG_K;
      var revenue = won * a.price;
      // Не дошедшие до квала: свежие (последние 4 дня) в основном ещё «в работе», старые — отказ с причиной.
      var rest = leads - qual;
      var fresh = d >= ND - 4;
      var inWork = Math.round(rest * (fresh ? 0.65 : 0.05));
      var notQual = rest - inWork;
      // Причина отказа — у каждой не-квал заявки своя (взвешенный детерминированный выбор)
      var lost = {};
      var lw = LOSS_W.slice(); if (a.camp === 'c3') { lw[3] = 0.30; lw[0] = 0.24; } // у детской «не тот возраст/формат» чаще
      var sw = lw.reduce(function (s1, v) { return s1 + v; }, 0);
      for (var u = 0; u < notQual; u++) {
        var rr = rnd(d * 977 + a.i * 131 + u * 17), cum = 0, li = 0;
        for (li = 0; li < lw.length - 1; li++) { cum += lw[li] / sw; if (rr < cum) break; }
        lost[LOSS[li]] = (lost[LOSS[li]] || 0) + 1;
      }
      ROWS.push({ day: day, d: d, ad: a, spend_kzt: spend, impressions: impressions, clicks: clicks, leads: leads, qualified: qual, trial: trial, attended: att, won: won, revenue: revenue, expWon: expWon, expRev: expRev, notQual: notQual, inWork: inWork, lost: lost });
    }
  });
  // Продажи и выручка по дням. Число продаж дня = ожидаемому (общий остаток по всем объявлениям, а не по
  // каждому отдельно — иначе продажи дня «слипались» и ROAS «Вчера» прыгал от 200% до 1 300%); продажи
  // раздаются объявлениям с наибольшим накопленным остатком (не больше пришедших на пробный). Выручка дня =
  // ожидаемой (с переносом остатка), раскладка по продажам пропорционально цене курса: средний чек дня
  // плавает вокруг цены с учётом пакетов, продажи — целые.
  (function () {
    var byDay = {}, accW = {}, gAcc = 0.5;
    ROWS.forEach(function (r) { (byDay[r.d] || (byDay[r.d] = [])).push(r); accW[r.ad.ad_id] = 0.5; });
    for (var dw = 0; dw < ND; dw++) {
      var rw = byDay[dw] || [];
      rw.forEach(function (r) { r.won = 0; gAcc += r.expWon; accW[r.ad.ad_id] += r.expWon; });
      var W = Math.floor(gAcc); gAcc -= W;
      for (var w = 0; w < W; w++) {
        var best = null;
        rw.forEach(function (r) { if (r.won < r.attended && (!best || accW[r.ad.ad_id] > accW[best.ad.ad_id])) best = r; });
        if (!best) { gAcc += W - w; break; }
        best.won++; accW[best.ad.ad_id] -= 1;
      }
    }
    var carry = 0;
    for (var d = 0; d < ND; d++) {
      var rs = byDay[d] || [];
      var want = carry + rs.reduce(function (s1, r) { return s1 + r.expRev; }, 0);
      var base = rs.reduce(function (s1, r) { return s1 + r.won * r.ad.price; }, 0);
      if (!base) { rs.forEach(function (r) { r.revenue = 0; }); carry = want; continue; }
      var k = Math.max(0.5, Math.min(2, want / base));
      var got = 0;
      rs.forEach(function (r) { r.revenue = Math.round(r.won * r.ad.price * k / 100) * 100; got += r.revenue; });
      carry = want - got;
    }
  })();

  function inRange(q, filt) {
    var f = (q && q.get('from')) || DAY0, t = (q && q.get('to')) || TODAY;
    return ROWS.filter(function (r) { return r.day >= f && r.day <= t && (!filt || filt(r)); });
  }
  var isFb = function (r) { return r.ad.src !== 'tiktok'; };
  var isTt = function (r) { return r.ad.src === 'tiktok'; };

  // ── Meta insights: строка = объявление × день ──
  function vid(n) { return [{ action_type: 'video_view', value: String(n) }]; }
  function insights(q) {
    return inRange(q, isFb).filter(function (r) { return r.spend_kzt || r.impressions; }).map(function (r) {
      var a = r.ad;
      var row = {
        ad_id: a.ad_id, ad_name: a.ad_name, campaign_id: a.campaign_id, campaign_name: a.campaign_name,
        adset_id: a.adset_id, adset_name: a.adset, account_id: 'act_1', account_name: CABINET,
        date_start: r.day, date_stop: r.day, spend: +(r.spend_kzt / RATE).toFixed(2), spend_kzt: r.spend_kzt,
        impressions: r.impressions, clicks: r.clicks,
        actions: a.src === 'site'
          ? [{ action_type: 'lead', value: String(r.leads) }]
          : [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: String(r.leads) }],
      };
      if (a.video) {
        var pl = Math.round(r.impressions * 0.31);
        row.video_play_actions = vid(pl);
        row.video_p25_watched_actions = vid(Math.round(pl * 0.52));
        row.video_p50_watched_actions = vid(Math.round(pl * 0.33));
        row.video_p75_watched_actions = vid(Math.round(pl * 0.22));
        row.video_p100_watched_actions = vid(Math.round(pl * 0.14));
        row.video_thruplay_watched_actions = vid(Math.round(pl * 0.18));
      }
      return row;
    });
  }
  function ttInsights(q) {
    return inRange(q, isTt).filter(function (r) { return r.spend_kzt || r.impressions; }).map(function (r) {
      var a = r.ad;
      return {
        ad_id: a.ad_id, ad_name: a.ad_name, campaign_id: a.campaign_id, campaign_name: a.campaign_name,
        adset_id: a.adset_id, adset_name: a.adset, account_id: '730000000000000001', account_name: 'TikTok · Новалингва',
        date_start: r.day, date_stop: r.day, spend: +(r.spend_kzt / RATE).toFixed(2), spend_kzt: r.spend_kzt,
        impressions: r.impressions, clicks: r.clicks, currency: 'USD',
      };
    });
  }
  function ttFunnel(q) {
    var camps = {}, byAd = {};
    inRange(q, isTt).forEach(function (r) {
      var a = r.ad, camp = a.campaign_name.toLowerCase();
      var cc = camps[camp] || (camps[camp] = { leads: 0, qualified: 0, sales: 0, revenue: 0 });
      cc.leads += r.leads; cc.qualified += r.qualified; cc.sales += r.won; cc.revenue += r.revenue;
      var b = byAd[a.ad_id] || (byAd[a.ad_id] = { campaign: camp, leads: 0, qualified: 0, sales: 0, revenue: 0 });
      b.leads += r.leads; b.qualified += r.qualified; b.sales += r.won; b.revenue += r.revenue;
    });
    return { data: camps, byAd: byAd };
  }

  // ── Bitrix24: воронки и этапы ──
  // Две воронки: «Взрослые и IELTS» и «Дети 7–12». Этапы-колонки — «Записан на пробный» и «Пришёл на
  // пробный» (сколько сделок ДОШЛО до этапа: ≤ квалов, продажи ≤ пришедших).
  var ST_TRIAL = 'C1:PREPARATION', ST_ATT = 'C1:EXECUTING';
  var PIPE = { adult: { id: 'C1', name: 'Взрослые и IELTS' }, kids: { id: 'C3', name: 'Дети 7–12' } };
  function pipeOf(a) { return a.camp === 'c3' ? 'kids' : 'adult'; }
  // Сделки вне рекламы (сарафан, повторные, офлайн): ~22% к рекламным, считаются только в «Сверке с CRM».
  function zz() { return { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 }; }
  function crmLeads(q) {
    var rs = inRange(q);
    var byAd = {}, byAdDay = {}, bySource = { facebook: zz(), tiktok: zz(), whatsapp: zz(), untagged: zz() };
    var bySourceDay = { facebook: {}, tiktok: {} };
    var tot = zz(), trialT = 0, attT = 0, lostAgg = {}, pipes = {};
    var cs = { whatsapp: { deals: 0, qualified: 0, won: 0, revenue: 0 }, site: { deals: 0, qualified: 0, won: 0, revenue: 0 }, tiktok: { deals: 0, qualified: 0, won: 0, revenue: 0 }, untagged: { deals: 0, qualified: 0, won: 0, revenue: 0 } };
    rs.forEach(function (r) {
      var a = r.ad, tt = a.src === 'tiktok';
      var key = tt ? 'tt_' + a.ad_id : a.ad_id;
      var bucket = tt ? 'tiktok' : 'facebook';
      var x = byAd[key] || (byAd[key] = { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0, source: bucket, stages: {}, lostReasons: {} });
      x.leads += r.leads; x.qualified += r.qualified; x.notQual += r.notQual; x.inWork += r.inWork; x.won += r.won; x.revenue += r.revenue;
      x.stages[ST_TRIAL] = (x.stages[ST_TRIAL] || 0) + r.trial;
      x.stages[ST_ATT] = (x.stages[ST_ATT] || 0) + r.attended;
      Object.keys(r.lost).forEach(function (k) { x.lostReasons[k] = (x.lostReasons[k] || 0) + r.lost[k]; lostAgg[k] = (lostAgg[k] || 0) + r.lost[k]; });
      var b = bySource[bucket];
      b.leads += r.leads; b.qualified += r.qualified; b.notQual += r.notQual; b.inWork += r.inWork; b.won += r.won; b.revenue += r.revenue;
      tot.leads += r.leads; tot.qualified += r.qualified; tot.notQual += r.notQual; tot.inWork += r.inWork; tot.won += r.won; tot.revenue += r.revenue;
      trialT += r.trial; attT += r.attended;
      if (r.leads || r.qualified) {
        var dd = (byAdDay[key] || (byAdDay[key] = {}))[r.day] || (byAdDay[key][r.day] = { leads: 0, qualified: 0 });
        dd.leads += r.leads; dd.qualified += r.qualified;
        var sd = bySourceDay[bucket][r.day] || (bySourceDay[bucket][r.day] = { leads: 0, qualified: 0 });
        sd.leads += r.leads; sd.qualified += r.qualified;
      }
      var p = pipeOf(a), pp = pipes[p] || (pipes[p] = { leads: 0, qualified: 0, won: 0, revenue: 0 });
      pp.leads += r.leads; pp.qualified += r.qualified; pp.won += r.won; pp.revenue += r.revenue;
      var csk = tt ? 'tiktok' : (a.src === 'site' ? 'site' : 'whatsapp');
      cs[csk].deals += r.leads; cs[csk].qualified += r.qualified; cs[csk].won += r.won; cs[csk].revenue += r.revenue;
    });
    // вне рекламы: доля от рекламных, без шума (детерминированно)
    var unD = Math.round(tot.leads * 0.22), unW = Math.round(unD * 0.17);
    cs.untagged = { deals: unD, qualified: Math.round(unD * 0.66), won: unW, revenue: tot.won ? Math.round(unW * tot.revenue / tot.won / 100) * 100 : 0 };
    var csTot = { deals: 0, qualified: 0, won: 0, revenue: 0 };
    Object.keys(cs).forEach(function (k) { ['deals', 'qualified', 'won', 'revenue'].forEach(function (f) { csTot[f] += cs[k][f]; }); });
    var lostTotal = Object.keys(lostAgg).reduce(function (s, k) { return s + lostAgg[k]; }, 0);
    var lostReasons = Object.keys(lostAgg).sort(function (x, y) { return lostAgg[y] - lostAgg[x]; })
      .map(function (k) { return { name: k, count: lostAgg[k], share: lostTotal ? lostAgg[k] / lostTotal : 0 }; });
    var adDeals = csTot.deals - cs.untagged.deals;
    return {
      total: tot.leads, qualified: tot.qualified, won: tot.won, revenue: tot.revenue,
      bySource: bySource, byAccount: {}, byAd: byAd, byAdDay: byAdDay, bySourceDay: bySourceDay,
      inWork: tot.inWork, notReachedQual: tot.notQual,
      stages: [
        { id: ST_TRIAL, name: 'Записан на пробный', pipeline: 'Все курсы', total: trialT },
        { id: ST_ATT, name: 'Пришёл на пробный', pipeline: 'Все курсы', total: attT },
      ],
      lostReasons: lostReasons,
      crmSummary: { sources: cs, total: csTot },
      byPipeline: ['adult', 'kids'].filter(function (k) { return pipes[k]; }).map(function (k) { return Object.assign({ id: PIPE[k].id, name: PIPE[k].name }, pipes[k]); }),
      tiles: {
        avgCheck: tot.won ? Math.round(tot.revenue / tot.won) : null,
        qualRate: tot.leads ? tot.qualified / tot.leads : null,
        inWork: tot.inWork, lost: tot.notQual,
        adDeals: adDeals, allDeals: csTot.deals, adShare: csTot.deals ? adDeals / csTot.deals : null,
      },
    };
  }

  // ── Раздел «Продажи»: всё из тех же строк периода (WhatsApp-заявки + обращения вне рекламы) ──
  function periodOf(q) { return { from: (q && q.get('from')) || DAY0, to: (q && q.get('to')) || TODAY, timezone: 'Asia/Almaty (UTC+5)' }; }
  function waAgg(q) {
    var s = { leads: 0, qualified: 0, won: 0, revenue: 0, trial: 0 };
    inRange(q, function (r) { return r.ad.src === 'wa'; }).forEach(function (r) { s.leads += r.leads; s.qualified += r.qualified; s.won += r.won; s.revenue += r.revenue; s.trial += r.trial; });
    return s;
  }
  function sConv(n, qq, cl) { return { conversations: n, qualified: qq, closed: cl, qualifiedRate: n ? Math.round(qq / n * 1000) / 1000 : null, closedRate: n ? Math.round(cl / n * 1000) / 1000 : null, lowData: n < 10 }; }
  function sBlock(total, median, p90, o15, o60) {
    var un = Math.round(total * 0.012);
    return { total: total, answered: total - un, unanswered: un, unansweredShare: total ? un / total : 0, pending: 0, medianMin: median, p90Min: p90, over15MinShare: o15, over60MinShare: o60 };
  }
  function sPair(total, median, p90, o15, o60) { return { calendar: sBlock(total, median + 3, p90 + 40, o15 + 0.06, o60 + 0.04), workHours: sBlock(total, median, p90, o15, o60) }; }
  // Разбивка n на доли с остатком в последнюю
  function parts(n, w) { var out = [], left = n; w.forEach(function (x, i) { var v = i === w.length - 1 ? left : Math.round(n * x); v = Math.max(0, Math.min(left, v)); out.push(v); left -= v; }); return out; }
  function salesSummary(q) {
    var a = waAgg(q);
    var org = Math.round(a.leads * 0.24), orgQ = Math.round(org * 0.64), orgW = Math.round(org * 0.15);
    var conv = a.leads + org, qual = a.qualified + orgQ, closed = a.won + orgW;
    var lost = Math.round((conv - qual) * 0.8);
    var sp = parts(conv, [0.58, 0.24, 0.11, 0.05, 0.02]);
    // Быстрый ответ — больше квалов и продаж: доли квалов/продаж по скорости ответа
    var qw = [0.68, 0.55, 0.42, 0.28, 0], cw = [0.27, 0.19, 0.12, 0.06, 0];
    var bq = sp.map(function (n, i) { return Math.round(n * qw[i]); }), bc = sp.map(function (n, i) { return Math.round(n * cw[i]); });
    var labels = [['under5', 'До 5 мин'], ['min5to15', 'От 5 до 15 мин'], ['min15to60', 'От 15 до 60 мин'], ['over60', 'Позже часа'], ['no_reply', 'Без ответа']];
    var flagsN = { no_reply: sp[4], slow_15: sp[2] + sp[3], slow_60: sp[3], waiting: Math.max(1, Math.round(conv * 0.006)), no_followup: Math.round(conv * 0.07), no_result: Math.round(conv * 0.05) };
    var base = conv - Math.round(conv * 0.01);
    return {
      period: periodOf(q), clock: 'work', workHours: { start: '09:00', end: '21:00' },
      crmType: 'bitrix24', stageLabels: { qualified: 'Квалифицированы', closed: 'Продажи' }, truncated: false,
      totals: { conversations: conv, withIncoming: conv, qualified: qual, outcomes: { closed: closed, open: conv - closed - lost, lost: lost }, revenue: { KZT: a.revenue + Math.round(a.revenue * 0.33 / 100) * 100 }, pending: flagsN.waiting },
      sources: [
        Object.assign({ source: 'ad', share: conv ? a.leads / conv : 0 }, sConv(a.leads, a.qualified, a.won), { revenue: { KZT: a.revenue } }),
        Object.assign({ source: 'organic', share: conv ? Math.round(org * 0.8) / conv : 0 }, sConv(Math.round(org * 0.8), Math.round(orgQ * 0.8), Math.round(orgW * 0.8)), { revenue: { KZT: Math.round(a.revenue * 0.27 / 100) * 100 } }),
        Object.assign({ source: 'other', share: conv ? (org - Math.round(org * 0.8)) / conv : 0 }, sConv(org - Math.round(org * 0.8), orgQ - Math.round(orgQ * 0.8), orgW - Math.round(orgW * 0.8)), { revenue: { KZT: Math.round(a.revenue * 0.06 / 100) * 100 } }),
      ],
      speed: {
        period: {}, workHours: { start: '09:00', end: '21:00' }, truncated: false, excluded: { managerInitiated: Math.round(conv * 0.01), noIncoming: 0 },
        overall: sPair(base, 4, 38, 0.18, 0.07),
        bySource: { ad: sPair(a.leads, 3, 31, 0.15, 0.05), organic: sPair(Math.round(org * 0.8), 6, 52, 0.24, 0.10), other: sPair(org - Math.round(org * 0.8), 9, 70, 0.30, 0.14) },
        byDay: [],
      },
      bySpeed: labels.map(function (l, i) { return Object.assign({ bucket: l[0], label: l[1] }, sConv(sp[i], bq[i], bc[i])); }),
      flags: ['no_reply', 'slow_15', 'slow_60', 'waiting', 'no_followup', 'no_result'].map(function (f) { return { flag: f, label: f, conversations: flagsN[f], base: base, share: base ? flagsN[f] / base : 0 }; }),
    };
  }

  // ── Переписки (имена выдуманные, телефоны +7 700 000 00 0X) ──
  function sRow(id, o) {
    var n = Number(id.slice(-1));
    return Object.assign({
      id: id, phone: '+7 700 000 00 0' + n, firstMessageAt: todayIso('10:05'), lastMessageAt: todayIso('10:40'), messagesCount: 8,
      source: 'ad', attributionType: 'ctwa', campaign: { id: 'c1', name: CAMPS.c1.name }, ad: { id: ADS[0].ad_id, name: ADS[0].ad_name },
      crmUrl: null, status: 'new', qualified: true, outcome: 'open', speed: 'under5', firstResponseMin: 2, waitingMin: null, flags: [],
    }, o || {});
  }
  var Y = shiftDay(TODAY, -1), Y2 = shiftDay(TODAY, -2);
  var S_LIST = [
    sRow('e101', { firstMessageAt: dayIso(Y, '19:42'), lastMessageAt: dayIso(Y, '21:10'), campaign: { id: 'c3', name: CAMPS.c3.name }, ad: { id: ADS[4].ad_id, name: ADS[4].ad_name }, qualified: false, speed: 'min15to60', firstResponseMin: 34, flags: ['slow_15'] }),
    sRow('e102', { firstMessageAt: dayIso(Y, '12:15'), lastMessageAt: dayIso(Y, '12:50'), campaign: { id: 'c2', name: CAMPS.c2.name }, ad: { id: ADS[2].ad_id, name: ADS[2].ad_name }, outcome: 'open', speed: 'under5', firstResponseMin: 3, flags: ['no_followup'] }),
    sRow('e103', { firstMessageAt: dayIso(Y2, '16:20'), lastMessageAt: dayIso(Y2, '16:31'), campaign: { id: 'c1', name: CAMPS.c1.name }, ad: { id: ADS[1].ad_id, name: ADS[1].ad_name }, qualified: true, speed: 'over60', firstResponseMin: 74, flags: ['slow_15', 'slow_60', 'no_result'] }),
    sRow('e104', { firstMessageAt: todayIso('09:12'), lastMessageAt: todayIso('09:40'), campaign: { id: 'c4', name: CAMPS.c4.name }, ad: { id: ADS[6].ad_id, name: ADS[6].ad_name }, status: 'won', outcome: 'closed', speed: 'under5', firstResponseMin: 1 }),
    sRow('e105', { firstMessageAt: todayIso('11:02'), lastMessageAt: todayIso('11:02'), source: 'organic', attributionType: null, campaign: null, ad: null, qualified: false, speed: 'no_reply', firstResponseMin: null, waitingMin: 48, flags: ['waiting'] }),
  ];
  // Переписки — короткие и узнаваемые для школы
  var MSGS = {
    e101: [
      ['client', '19:42', 'Здравствуйте! Сыну 6 лет, можно к вам на английский?'],
      ['manager', '20:16', 'Добрый вечер! Группы для детей у нас с 7 лет. Для шестилеток есть летний интенсив.'],
      ['client', '20:20', 'А сколько стоит?'],
      ['manager', '20:24', '44 900 ₸ в месяц, 8 занятий.'],
      ['client', '21:10', 'Понятно, спасибо, подумаем.'],
    ],
    e102: [
      ['client', '12:15', 'Добрый день! Нужен IELTS 7.0 к марту, сейчас примерно 5.5. Успею?'],
      ['manager', '12:18', 'Здравствуйте! За 3 месяца с 5.5 до 7.0 реально при 3 занятиях в неделю. Предлагаю пробный тест в формате экзамена — бесплатно.'],
      ['client', '12:20', 'Да, давайте. Когда можно?'],
      ['manager', '12:22', 'Сейчас уточню у преподавателя свободное время и напишу.'],
      ['client', '12:50', 'Хорошо, жду.'],
    ],
    e103: [
      ['client', '16:20', 'Здравствуйте, хочу на бесплатный пробный урок.'],
      ['manager', '17:34', 'Здравствуйте! Конечно. Какой у вас уровень и когда удобно заниматься?'],
      ['client', '17:40', 'Средний, наверное. Вечером после 19.'],
      ['manager', '17:45', 'Отлично, вечерние группы есть. Расписание пришлю чуть позже.'],
    ],
    e104: [
      ['client', '09:12', 'Привет! Увидела про разговорный клуб. Я стесняюсь говорить, мне подойдёт?'],
      ['manager', '09:13', 'Здравствуйте, Айгерим! Как раз для этого клуб и создан: группы до 8 человек, преподаватель помогает начать. Ближайшая встреча в четверг в 19:00 — записать на пробную?'],
      ['client', '09:20', 'Давайте!'],
      ['manager', '09:21', 'Записала. Вот адрес и ссылка на карту. За день напомню.'],
      ['client', '09:40', 'Спасибо! Сразу оплачу абонемент, если понравится.'],
    ],
    e105: [
      ['client', '11:02', 'Добрый день! Есть ли у вас корпоративное обучение для команды из 10 человек?'],
    ],
  };
  S_LIST.forEach(function (r) { r.messagesCount = (MSGS[r.id] || []).length; });
  function msgs(id, day) {
    return (MSGS[id] || MSGS.e104).map(function (m, i) { return { id: id + '_m' + i, at: dayIso(day, m[1]), from: m[0], mediaType: 'text', text: m[2] }; });
  }
  // Оценка нейросетью: поддерживающий тон, совет — одно действие (до 110 знаков).
  var Q = {
    e101: { total: 5, scores: { answer: 2, discovery: 1, next_step: 0, objections: 1, follow_up: 0 }, lossReason: 'not_target',
      advice: 'Предложите ребёнку пробный в детской группе с 7 лет или запись в лист ожидания — так контакт не потеряется.',
      adviceKk: 'Балаға 7 жастан бастап топта сынақ сабақ немесе күту тізімін ұсыныңыз — байланыс жоғалмайды.',
      errors: [{ kind: 'other', quote: 'Понятно, спасибо, подумаем.', comment: 'Клиент ушёл думать без следующего шага: короткое «Напишу вам в понедельник?» вернёт диалог.', comment_kk: 'Клиент келесі қадамсыз ойлануға кетті: «Дүйсенбіде жазайын ба?» деген қысқа сұрақ диалогты қайтарады.' }] },
    e102: { total: 7, scores: { answer: 2, discovery: 2, next_step: 1, objections: null, follow_up: 0 }, lossReason: null,
      advice: 'Обещание «уточню и напишу» сработает сильнее со сроком: «напишу до 15:00» и две готовые даты пробного теста.',
      adviceKk: '«Нақтылап жазамын» уәдесі мерзіммен күштірек: «15:00-ге дейін жазамын» және сынақ тестінің екі дайын күні.',
      errors: [{ kind: 'broken_promise', quote: 'Сейчас уточню у преподавателя свободное время и напишу.', comment: 'Ответ с временем не пришёл: шаблон со ссылкой на расписание закроет такие паузы.', comment_kk: 'Уақыт туралы жауап келмеді: кесте сілтемесі бар үлгі мұндай үзілістерді жабады.' }] },
    e103: { total: 6, scores: { answer: 1, discovery: 2, next_step: 1, objections: null, follow_up: 1 }, lossReason: 'no_reply',
      advice: 'Ответ в первые 5 минут вдвое чаще ведёт к продаже. Ссылка на расписание в шаблоне ускорит ответ.',
      adviceKk: 'Алғашқы 5 минутта берілген жауап сатылымға екі есе жиі әкеледі. Үлгідегі кесте сілтемесі жауапты тездетеді.',
      errors: [{ kind: 'wrong_info', quote: 'Расписание пришлю чуть позже.', comment: 'Клиент не получил ссылку на расписание — помогает готовый шаблон с ней.', comment_kk: 'Клиент кесте сілтемесін алмады — сілтемесі бар дайын үлгі көмектеседі.' }] },
    e104: { total: 10, scores: { answer: 2, discovery: 2, next_step: 2, objections: 2, follow_up: 2 }, lossReason: 'converted',
      advice: 'Образцовый диалог: ответ за минуту, снят страх и сразу предложено время. Стоит добавить в шаблоны.',
      adviceKk: 'Үлгілі диалог: бір минутта жауап, қорқыныш сейілді, уақыт бірден ұсынылды. Үлгілерге қосқан жөн.',
      errors: [] },
  };
  var WORST = [
    { id: 'e101', total: 5, lossReason: 'not_target' },
    { id: 'e103', total: 6, lossReason: 'no_reply' },
    { id: 'e102', total: 7, lossReason: null },
  ];
  function qualityFor(q) {
    var a = waAgg(q);
    var conv = a.leads + Math.round(a.leads * 0.24);
    var elig = Math.round(conv * 0.93), scored = Math.round(elig * 0.9);
    var lr = parts(Math.round(scored * 0.62), [0.08, 0.14, 0.30, 0.04, 0.16, 0.06, 0.22]);
    var errN = Math.round(scored * 0.09);
    var ek = parts(errN, [0, 0.58, 0.30, 0.12]);
    return {
      period: periodOf(q), enabled: true,
      coverage: { scored: scored, eligible: elig, total: conv }, lowData: scored < 10,
      stats: {
        conversations: scored, avgTotal: 7.6,
        criteria: { answer: { avg: 1.74, n: scored }, discovery: { avg: 1.46, n: scored }, next_step: { avg: 1.38, n: scored }, objections: { avg: 1.21, n: Math.round(scored * 0.36) }, follow_up: { avg: 1.12, n: Math.round(scored * 0.28) } },
        lossReasons: { price: lr[0], time: lr[1], no_reply: lr[2], competitor: lr[3], not_target: lr[4], other: lr[5], converted: lr[6] },
        errors: { conversations: errN, share: scored ? errN / scored : 0, byKind: { rude: ek[0], wrong_info: ek[1], broken_promise: ek[2], other: ek[3] } },
      },
      worst: WORST.map(function (w) { return Object.assign({ flags: [], advice: Q[w.id].advice, adviceKk: Q[w.id].adviceKk }, w); }),
      // Сводка нейросети за день (format 2). Лимиты Index.html: headline ≤ 70 без цифр, do ≤ 60 без цифр, example ≤ 40.
      report: {
        format: 2, day: Y, model: 'claude-sonnet-4-5', createdAt: dayIso(Y, '21:05'), itemsShown: 64, worstIds: ['e103'],
        headline: 'Быстрый ответ и ссылка на расписание дают больше записей на пробный',
        problems: ['no_reply', 'price'],
        actions: [
          { do: 'Сразу дайте ссылку на расписание пробных уроков', example: '«Выберите удобный слот: ссылка»' },
          { do: 'На «дорого» предложите пакет на три месяца', example: '«Пакет на 3 месяца выгоднее на 13%»' },
          { do: 'Молчащему клиенту напишите на следующий день', example: '«Оставить вам место в четверг?»' },
          { do: 'Отвечайте на первое сообщение в первые минуты', example: 'До 5 минут: продаж 27% против 12%' },
          { do: 'Уточните возраст ребёнка в первом ответе', example: '«Сколько лет ребёнку? Группы с 7 лет»' },
        ],
        kk: {
          headline: 'Жылдам жауап пен кесте сілтемесі сынақ сабаққа жазылуды көбейтеді',
          actions: [
            { do: 'Сынақ сабақтарының кестесіне сілтемені бірден беріңіз', example: '«Ыңғайлы уақытты таңдаңыз: сілтеме»' },
            { do: '«Қымбат» дегенде үш айлық пакетті ұсыныңыз', example: '«3 айлық пакет 13% тиімдірек»' },
            { do: 'Үнсіз қалған клиентке келесі күні жазыңыз', example: '«Бейсенбіге орын қалдырайын ба?»' },
            { do: 'Бірінші хабарламаға алғашқы минуттарда жауап беріңіз', example: '5 минутқа дейін: сатылым 27%, 12% емес' },
            { do: 'Бірінші жауапта баланың жасын нақтылаңыз', example: '«Балаңыз неше жаста? Топтар 7 жастан»' },
          ],
        },
      },
    };
  }
  function conversationFor(id) {
    var row = S_LIST.filter(function (r) { return r.id === id; })[0] || S_LIST[3];
    var qd = Q[row.id];
    return {
      crmType: 'bitrix24', clock: 'work', conversation: row, flagLabels: {}, nextCursor: null, messages: msgs(row.id, row.firstMessageAt.slice(0, 10)),
      quality: qd ? Object.assign({ evidence: {}, scoredAt: dayIso(row.firstMessageAt.slice(0, 10), '21:00'), promptVersion: 'v1' }, qd) : null,
    };
  }
  function salesApi(p, q) {
    if (p === '/api/tenant/sales/quality') return qualityFor(q);
    if (p === '/api/tenant/sales/summary') return salesSummary(q);
    if (p === '/api/tenant/sales/attention') {
      var att = S_LIST.filter(function (r) { return r.flags.length; });
      return { crmType: 'bitrix24', total: att.length, items: att.map(function (r) { return Object.assign({}, r, { reasons: r.flags, waitMin: r.waitingMin || 40 }); }) };
    }
    if (p === '/api/tenant/sales/conversations') return { crmType: 'bitrix24', total: S_LIST.length, items: S_LIST, nextCursor: null };
    if (p.indexOf('/api/tenant/sales/conversation/') === 0) return conversationFor(decodeURIComponent(p.split('/').pop()));
    return null;
  }

  // ── Рекомендации ИИ на «Обзоре» (GET /api/tenant/ai-recommendations?from&to, формат — в Index.html у loadAiRec).
  // Все числа считаются из тех же строк выбранного периода, что и остальной дашборд; тон помогающий:
  // «есть резерв», «стоит протестировать», без обвинений таргетолога и продавцов. kk — тот же смысл.
  function nf(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); }
  function aggBy(q, keyOf) {
    var m = {};
    inRange(q).forEach(function (r) {
      var k = keyOf(r), x = m[k] || (m[k] = { sp: 0, l: 0, q: 0, t: 0, w: 0, rev: 0, nq: 0, iw: 0, lost: {} });
      x.sp += r.spend_kzt; x.l += r.leads; x.q += r.qualified; x.t += r.trial; x.w += r.won; x.rev += r.revenue; x.nq += r.notQual; x.iw += r.inWork;
      Object.keys(r.lost).forEach(function (n) { x.lost[n] = (x.lost[n] || 0) + r.lost[n]; });
    });
    return m;
  }
  function aiRecs(q) {
    var C = aggBy(q, function (r) { return r.ad.camp; }), A = aggBy(q, function (r) { return r.ad.ad_id; });
    var T = aggBy(q, function () { return 'all'; }).all;
    var out = { period: periodOf(q), generatedAt: dayIso(Y, '21:10'), model: 'claude-sonnet-4-5', groups: [] };
    if (!T || T.l < 20) return out; // мало данных за период — рекомендаций нет, блок скрыт
    var ads = [], leads = [], issues = [];
    var cpql = function (x) { return x && x.q ? x.sp / x.q : 0; }, cpl = function (x) { return x && x.l ? x.sp / x.l : 0; };
    var roas = function (x) { return x && x.sp ? Math.round(x.rev / x.sp * 100) : 0; }, qp = function (x) { return x && x.l ? Math.round(x.q / x.l * 100) : 0; };
    var club = C.c4, kids = C.c3, ielts = C.c2;
    // 1. Перераспределение: клуб против детской кампании
    if (club && kids && cpql(club) && cpql(kids) && cpql(club) < cpql(kids)) {
      var pct = Math.round((1 - cpql(club) / cpql(kids)) * 100), move = kids.sp * 0.2, plusQ = Math.max(1, Math.round(move / cpql(club) - move / cpql(kids)));
      ads.push({ id: 'ads-club', priority: 'high',
        title: 'Разговорный клуб: квал дешевле на ' + pct + '% — стоит перераспределить часть бюджета',
        text: 'Цена квала у клуба ' + nf(cpql(club)) + ' ₸ против ' + nf(cpql(kids)) + ' ₸ у детской кампании, ROAS клуба ' + nf(roas(club)) + '%. Если перенести 20% бюджета детской кампании (' + nf(move) + ' ₸) в клуб, при той же цене квала это около +' + plusQ + ' квалов за период.',
        effect: '+' + plusQ + ' квалов при том же бюджете',
        kk: { title: 'Сөйлесу клубы: квал ' + pct + '% арзан — бюджеттің бір бөлігін ауыстырған жөн',
          text: 'Клубтың квал бағасы ' + nf(cpql(club)) + ' ₸, балалар науқанында ' + nf(cpql(kids)) + ' ₸, клубтың ROAS ' + nf(roas(club)) + '%. Балалар науқанының бюджетінің 20%-ын (' + nf(move) + ' ₸) клубқа ауыстырсаңыз, сол квал бағасымен кезеңде шамамен +' + plusQ + ' квал болады.',
          effect: 'Сол бюджетпен +' + plusQ + ' квал' } });
    }
    // 2. Детская кампания: уточнить возраст
    if (kids && kids.l) {
      var fmt = kids.lost['Нужен другой язык или формат'] || 0;
      ads.push({ id: 'ads-kids', priority: 'medium',
        title: 'Детская кампания: укажите возраст 7–12 в креативе и форме, чтобы поднять долю квалов',
        text: 'Заявка здесь самая дешёвая — ' + nf(cpl(kids)) + ' ₸, но квалами становятся ' + qp(kids) + '% заявок против ' + qp(T) + '% в среднем. Частая причина отказа — «нужен другой язык или формат» (' + fmt + ' заявок). Возраст в первом кадре и вопрос «Сколько лет ребёнку?» в форме отсеют неподходящие заявки.',
        effect: 'доля квалов до 50–55%',
        kk: { title: 'Балалар науқаны: квал үлесін көтеру үшін креатив пен формада 7–12 жасты көрсетіңіз',
          text: 'Мұнда өтінім ең арзан — ' + nf(cpl(kids)) + ' ₸, бірақ өтінімдердің ' + qp(kids) + '%-ы ғана квал болады, орташа ' + qp(T) + '%. Жиі бас тарту себебі — «басқа тіл немесе формат керек» (' + fmt + ' өтінім). Бірінші кадрдағы жас пен формадағы «Балаңыз неше жаста?» сұрағы сәйкес емес өтінімдерді сүзеді.',
          effect: 'квал үлесі 50–55%-ға дейін' } });
    }
    // 3. IELTS: резерв для масштабирования
    if (ielts && ielts.sp && roas(ielts) > roas(T)) {
      ads.push({ id: 'ads-ielts', priority: 'medium',
        title: 'IELTS 7.0: ROAS ' + nf(roas(ielts)) + '% — есть резерв для масштабирования',
        text: 'Каждый тенге рекламы здесь приносит ' + (roas(ielts) / 100).toFixed(1).replace('.', ',') + ' ₸ выручки — выше среднего по проекту (' + nf(roas(T)) + '%). Стоит поднимать бюджет шагами по 15–20% раз в 3–4 дня и следить, чтобы цена квала оставалась ниже ' + nf(cpql(ielts) * 1.15) + ' ₸.',
        effect: '+15–20% выручки IELTS',
        kk: { title: 'IELTS 7.0: ROAS ' + nf(roas(ielts)) + '% — масштабтауға резерв бар',
          text: 'Мұнда жарнаманың әр теңгесі ' + (roas(ielts) / 100).toFixed(1).replace('.', ',') + ' ₸ түсім әкеледі — жоба бойынша орташадан жоғары (' + nf(roas(T)) + '%). Бюджетті 3–4 күн сайын 15–20%-дан көтеріп, квал бағасы ' + nf(cpql(ielts) * 1.15) + ' ₸-ден аспауын қадағалаған жөн.',
          effect: 'IELTS түсімі +15–20%' } });
    }
    // 4. Пробный урок: видео преподавателя против карусели отзывов
    var v = A['120260000000000011'], k2 = A['120260000000000012'];
    if (v && k2 && cpql(v) && cpql(k2) && cpql(v) < cpql(k2)) {
      ads.push({ id: 'ads-video', priority: 'low',
        title: 'Пробный урок: видео преподавателя даёт квал дешевле карусели отзывов',
        text: 'Цена квала у видео ' + nf(cpql(v)) + ' ₸, у карусели ' + nf(cpql(k2)) + ' ₸. Стоит протестировать ещё 2–3 коротких видео с другими преподавателями и постепенно перевести на них бюджет карусели.',
        effect: '−5–8% к цене квала кампании',
        kk: { title: 'Сынақ сабақ: мұғалім бейнесі пікірлер каруселіне қарағанда квалды арзанырақ береді',
          text: 'Бейненің квал бағасы ' + nf(cpql(v)) + ' ₸, каруселдікі ' + nf(cpql(k2)) + ' ₸. Басқа мұғалімдермен тағы 2–3 қысқа бейнені сынап, карусель бюджетін біртіндеп соларға ауыстырған жөн.',
          effect: 'науқанның квал бағасы −5–8%' } });
    }
    // Обработка заявок — из сводки «Продаж» и оценки переписок того же периода
    var S = salesSummary(q), Qy = qualityFor(q), sp = S.bySpeed;
    var c5 = Math.round((sp[0].closedRate || 0) * 100), c60 = Math.round((sp[2].closedRate || 0) * 100);
    var late = sp[2].conversations + sp[3].conversations + sp[4].conversations, conv = S.totals.conversations;
    if (conv && c60) {
      leads.push({ id: 'lead-speed', priority: 'high',
        title: 'Ответ в первые 5 минут — продаж в ' + (c5 / c60).toFixed(1).replace('.', ',') + ' раза больше',
        text: 'Из диалогов с ответом до 5 минут до продажи доходят ' + c5 + '%, при ответе за 15–60 минут — ' + c60 + '%. Позже 15 минут сейчас отвечают в ' + Math.round(late / conv * 100) + '% диалогов (' + nf(late) + '). Дежурный в чате в часы пик, 12:00–14:00 и 19:00–21:00, закроет этот разрыв.',
        effect: '+6–9% продаж из тех же заявок',
        kk: { title: 'Алғашқы 5 минуттағы жауап — сатылым ' + (c5 / c60).toFixed(1).replace('.', ',') + ' есе көп',
          text: '5 минутқа дейін жауап берілген диалогтардың ' + c5 + '%-ы сатылымға жетеді, 15–60 минутта жауап берілгенде — ' + c60 + '%. Қазір диалогтардың ' + Math.round(late / conv * 100) + '%-ында (' + nf(late) + ') жауап 15 минуттан кеш. Қызу сағаттарда, 12:00–14:00 және 19:00–21:00, чаттағы кезекші бұл айырманы жабады.',
          effect: 'сол өтінімдерден сатылым +6–9%' } });
    }
    var st = Qy.stats, sc = st.conversations, noLink = st.errors.byKind.wrong_info + st.errors.byKind.broken_promise;
    if (sc) {
      var lp = Math.max(1, Math.round(noLink / sc * 100));
      leads.push({ id: 'lead-link', priority: 'medium',
        title: 'Шаблон со ссылкой на расписание пробных уроков',
        text: 'В ' + lp + '% оценённых диалогов (' + nf(noLink) + ') клиент не получил расписание или ссылку на запись вовремя. Готовый шаблон «Вот свободные пробные на этой неделе: ссылка» убирает лишний круг вопросов.',
        effect: '+8–12% записей на пробный',
        kk: { title: 'Сынақ сабақтар кестесіне сілтемесі бар үлгі',
          text: 'Бағаланған диалогтардың ' + lp + '%-ында (' + nf(noLink) + ') клиент кестені немесе жазылу сілтемесін уақытында алмады. «Осы аптадағы бос сынақ сабақтар: сілтеме» дайын үлгісі артық сұрақтарды азайтады.',
          effect: 'сынақ сабаққа жазылу +8–12%' } });
    }
    var fu = (S.flags.filter(function (f) { return f.flag === 'no_followup'; })[0] || {}).conversations || 0;
    if (fu >= 5) {
      leads.push({ id: 'lead-follow', priority: 'medium',
        title: 'Касание на следующий день вернёт часть замолчавших клиентов',
        text: nf(fu) + ' клиентов (' + Math.round(fu / conv * 100) + '% диалогов) замолчали после ответа, и повторного сообщения не было. Короткое «Оставить вам место на пробном в четверг?» на следующий день обычно возвращает каждого пятого.',
        effect: '≈ +' + Math.max(1, Math.round(fu / 5)) + ' записей на пробный',
        kk: { title: 'Келесі күнгі хабарлама үнсіз қалған клиенттердің бір бөлігін қайтарады',
          text: nf(fu) + ' клиент (диалогтардың ' + Math.round(fu / conv * 100) + '%-ы) жауаптан кейін үнсіз қалды, қайта хабарлама болмады. Келесі күні «Бейсенбідегі сынақ сабаққа орын қалдырайын ба?» деген қысқа хабарлама әдетте әр бесіншісін қайтарады.',
          effect: '≈ +' + Math.max(1, Math.round(fu / 5)) + ' сынақ сабаққа жазылу' } });
    }
    var price = st.lossReasons.price, lossAll = ['price', 'time', 'no_reply', 'competitor', 'not_target', 'other'].reduce(function (s1, k) { return s1 + (st.lossReasons[k] || 0); }, 0);
    if (price && lossAll) {
      leads.push({ id: 'lead-price', priority: 'low',
        title: 'На «дорого» — пакет на 3 месяца выгоднее на 13%',
        text: 'Цена остановила ' + nf(price) + ' клиентов — ' + Math.round(price / lossAll * 100) + '% понятных причин отказа в переписках. Пакет на 3 месяца снимает вопрос цены одного месяца; сейчас его выбирает примерно каждый восьмой оплативший.',
        effect: '+3–5% продаж',
        kk: { title: '«Қымбат» дегенде — 3 айлық пакет 13% тиімдірек',
          text: 'Баға ' + nf(price) + ' клиентті тоқтатты — хат алмасудағы түсінікті бас тарту себептерінің ' + Math.round(price / lossAll * 100) + '%-ы. 3 айлық пакет бір айдың бағасы туралы сұрақты шешеді; қазір оны төлегендердің шамамен әр сегізіншісі таңдайды.',
          effect: 'сатылым +3–5%' } });
    }
    // Найденные проблемы — нейтрально, с цифрами периода
    if (sc) {
      var ns = Math.round(sc * 0.14);
      issues.push({ id: 'iss-next', priority: 'medium',
        title: 'В 14% диалогов не было следующего шага',
        text: 'В ' + nf(ns) + ' диалогах клиент получил ответ на вопрос, но не приглашение на пробный с датой. В таких диалогах запись на пробный примерно вдвое ниже. Помогает вопрос в конце ответа с двумя вариантами времени.',
        effect: '+5–7% записей на пробный',
        kk: { title: 'Диалогтардың 14%-ында келесі қадам болмады',
          text: nf(ns) + ' диалогта клиент сұрағына жауап алды, бірақ нақты күні бар сынақ сабаққа шақыру алмады. Мұндай диалогтарда сынақ сабаққа жазылу шамамен екі есе төмен. Жауаптың соңында уақыттың екі нұсқасы бар сұрақ көмектеседі.',
          effect: 'сынақ сабаққа жазылу +5–7%' } });
    }
    var noCall = T.lost['Не выходит на связь'] || 0;
    if (noCall && T.nq) {
      issues.push({ id: 'iss-nocall', priority: 'medium',
        title: nf(noCall) + ' заявок с пометкой «не выходит на связь»',
        text: 'Это ' + Math.round(noCall / T.nq * 100) + '% отказов за период. Часть людей оставляет заявку вечером и не берёт трубку утром. Сообщение в WhatsApp перед звонком и второе касание через 2 часа обычно возвращают часть таких заявок.',
        effect: '≈ +' + Math.max(1, Math.round(noCall * 0.15)) + ' квалов',
        kk: { title: '«Байланысқа шықпайды» белгісі бар ' + nf(noCall) + ' өтінім',
          text: 'Бұл кезеңдегі бас тартулардың ' + Math.round(noCall / T.nq * 100) + '%-ы. Кейбір адамдар өтінімді кешке қалдырып, таңертең телефон алмайды. Қоңырау алдындағы WhatsApp хабарламасы және 2 сағаттан кейінгі екінші хабарлама мұндай өтінімдердің бір бөлігін қайтарады.',
          effect: '≈ +' + Math.max(1, Math.round(noCall * 0.15)) + ' квал' } });
    }
    if (T.iw) {
      issues.push({ id: 'iss-inwork', priority: 'low',
        title: nf(T.iw) + ' свежих заявок пока без статуса в CRM',
        text: 'Они пришли за последние дни и ещё не отмечены как квал или отказ. Если пройтись по списку сегодня, часть успеет записаться на ближайший пробный урок.',
        effect: null,
        kk: { title: 'CRM-де әлі мәртебесі жоқ ' + nf(T.iw) + ' жаңа өтінім',
          text: 'Олар соңғы күндері түсті және әлі квал немесе бас тарту деп белгіленбеген. Тізімді бүгін қарап шықсаңыз, бір бөлігі жақын сынақ сабаққа жазылып үлгереді.',
          effect: null } });
    }
    out.groups = [{ key: 'ads', items: ads }, { key: 'leads', items: leads }, { key: 'issues', items: issues }].filter(function (g) { return g.items.length; });
    return out;
  }

  function tenantMe() {
    return { tenant: { id: 't-edu', slug: 'demo-edu', name: NAME, shortName: 'Новалингва', analyticsSince: DAY0, crmType: 'bitrix24', avatarUrl: null } };
  }

  // Числа для теста сборки (diagnostics): помесячные итоги из тех же строк.
  window.__dzDemoMonthly = function () {
    var m = {};
    ROWS.forEach(function (r) {
      var k = r.day.slice(0, 7), x = m[k] || (m[k] = { leads: 0, qualified: 0, trial: 0, attended: 0, won: 0, revenue: 0, spend_kzt: 0 });
      x.leads += r.leads; x.qualified += r.qualified; x.trial += r.trial; x.attended += r.attended; x.won += r.won; x.revenue += r.revenue; x.spend_kzt += r.spend_kzt;
    });
    return m;
  };


  // ── «ИИ-РОП» (GET /api/tenant/rop/queue, /stats, POST /api/tenant/rop/:id/action): выдуманные подсказки продавцу.
  var ROP_DONE = {};
  function ropMin(m) { return new Date(Date.now() - m * 60000).toISOString(); }
  function R(id, name, phone, group, kind, silent, waiting, urgent, prio, summary, blockers, q, last, text, reason) {
    return { id: id, name: name, phone: phone, source: 'ad', campaign: null, silentMin: silent, waitingMin: waiting, stage: 'price_sent', temperature: urgent ? 'hot' : 'warm',
      summary: summary, wants: '', blockers: blockers, unansweredQuestion: q, lastClientText: last, lastClientAt: ropMin(waiting || silent),
      nextAction: { kind: kind, text: text, reason: reason, dueAt: ropMin(5), priority: prio, urgent: urgent, by: 'model' }, group: group };
  }
  function ropQueue() {
    var all = [
      R('e1', 'Алия', '+7 700 000 00 11', 'waiting', 'answer_question', 25, 25, true, 0,
        'Мама ученика 12 лет спрашивает, есть ли пробный урок английского сегодня вечером.',
        ['ждёт ответа про пробный урок'], 'Можно сегодня на пробный урок?', 'Можно сегодня вечером на пробный?',
        'Здравствуйте! Да, сегодня есть пробный урок в [18:00] и [19:30], это бесплатно, 40 минут, педагог определит уровень. Записать вашего сына?',
        'Клиент спрашивает про сегодня — быстрый ответ с временем часто решает запись.'),
      R('e2', 'Ерлан', '+7 700 000 00 12', 'push', 'follow_up', 1400, null, false, 4,
        'Интересовался курсом IELTS, получил расписание групп, замолчал.',
        ['не выбрал группу'], null, 'А сколько стоит IELTS?',
        'Добрый день! Подскажите, к какой дате нужен IELTS и какой балл цель? Подберу группу: утренняя [пн/ср 09:00] или вечерняя [вт/чт 19:00].',
        'Касание с вопросом про цель и двумя группами возвращает чаще, чем «что решили?».'),
      R('e3', null, '+7 700 000 00 13', 'push', 'close_booking', 120, null, false, 2,
        'Записалась на пробный урок, но не подтвердила время.',
        ['не подтвердила время'], null, 'Давайте в субботу',
        'Подскажите, подтверждаем пробный урок в субботу в [11:00]? Место в группе держим за вами.',
        'Клиентка выбрала день — подтверждение доводит до записи.')
    ];
    return { items: all.filter(function (x) { return !ROP_DONE[x.id]; }), upcoming: 3, generatedAt: new Date().toISOString() };
  }

  // ── «Ночной ассистент 🌙» (GET /api/tenant/rop/night, POST …/feedback, …/send, …/settings): выдуманные ночные диалоги.
  // В демо ничего никуда не уходит: «Отправить клиенту» только помечает ответ отправленным в памяти страницы.
  var NT_STATE = { mode: 'dry', fb: {}, sent: {} };
  function ntKeyOf(ago) { return new Date(Date.now() + 5 * 3600000 - ago * 86400000).toISOString().slice(0, 10); }   // дата вечера ночи (Алматы)
  function ntAt(nightsAgo, h, m) { var k = ntKeyOf(nightsAgo + 1); return new Date(new Date(k + 'T' + (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m + ':00+05:00').getTime() + (h < 12 ? 86400000 : 0)).toISOString(); }
  var NT_DIALOGS = [
    { id: 'n1', ago: 0, name: 'Асель', phone: '+7 700 000 00 21', booked: false, salon: null,
      client: [[22, 30, 'Здравствуйте, для ребёнка 9 лет есть курс английского?'], [22, 31, 'Сколько стоит в месяц?']],
      replies: [{ h: 22, m: 42, t: 'Добрый вечер! Я ассистент школы, пока менеджеры отдыхают. Для детей 8–10 лет есть группа английского 3 раза в неделю, стоимость — от 35 000 ₸ в месяц. Утром менеджер пришлёт расписание и запишет на бесплатный пробный урок. Ребёнку удобнее утром или после школы?' }] },
    { id: 'n2', ago: 1, name: 'Ерлан', phone: '+7 700 000 00 22', booked: true, salon: [9, 5, 'Доброе утро, Ерлан! Записали на пробный урок в среду в 18:00.'],
      client: [[23, 10, 'Хочу на пробный урок по программированию']],
      replies: [{ h: 23, m: 21, t: 'Добрый вечер! Я ассистент школы. Пробный урок по программированию бесплатный. Записала ваше пожелание — утром менеджер подтвердит время.', fb: 'good' }] },
    { id: 'n3', ago: 2, name: null, phone: '+7 700 000 00 23', booked: false, salon: null,
      client: [[0, 15, 'А скидки есть если двое детей?']],
      replies: [{ h: 0, m: 26, t: 'Доброй ночи! Я ассистент школы. Да, на второго ребёнка скидка 50%!', fb: 'bad', cm: 'Скидку не обещать, у нас 10% на второго ребёнка — пусть уточняет менеджер' }] }
  ];
  function ntNight() {
    var nights = {}, st = { replies: 0, good: 0, bad: 0, manualSent: 0, booked: 0, dialogs: 0 };
    NT_DIALOGS.forEach(function (d) {
      var night = ntKeyOf(d.ago + 1);
      var reps = d.replies.map(function (r, i) {
        var k = d.id + '|' + night + '|' + i, s = NT_STATE.sent[k], f = NT_STATE.fb[k] || (r.fb ? { verdict: r.fb, comment: r.cm || null } : null);
        if (f && f.verdict === 'good') st.good++; if (f && f.verdict === 'bad') st.bad++; if (s) st.manualSent++;
        return { index: i, at: ntAt(d.ago, r.h, r.m), text: s ? s.text : r.t, sent: !!s || NT_STATE.mode === 'live' && !!r.live, manual: !!s, edited: !!(s && s.edited), feedback: f, canSend: !s && !d.salon, offers: r.offers || [] };
      });
      st.replies += reps.length; st.dialogs++; if (d.booked) st.booked++;
      (nights[night] = nights[night] || []).push({ id: d.id, name: d.name, phone: d.phone, booked: d.booked,
        client: d.client.map(function (c) { return { at: ntAt(d.ago, c[0], c[1]), text: c[2] }; }), replies: reps,
        salon: d.salon ? { at: ntAt(d.ago, d.salon[0], d.salon[1]), text: d.salon[2] } : null, choice: d.choice || null });
    });
    return { mode: NT_STATE.mode, hours: { from: 21, to: 9 }, stats7: { replies: st.replies + 23, good: st.good + 9, bad: st.bad + 2, manualSent: st.manualSent + 4, booked: st.booked + 5, dialogs: st.dialogs + 11 },
      nights: Object.keys(nights).sort().reverse().map(function (k) { return { night: k, dialogs: nights[k] }; }) };
  }
  function ntApi(p, init) {
    var body = {}; try { body = JSON.parse((init && init.body) || '{}'); } catch (e) {}
    if (p === '/api/tenant/rop/night') return ntNight();
    if (p === '/api/tenant/rop/night/settings') { NT_STATE.mode = body.mode; return { ok: true, mode: body.mode }; }
    var k = body.conversationId + '|' + body.night + '|' + body.index;
    if (p === '/api/tenant/rop/night/feedback') { NT_STATE.fb[k] = { verdict: body.verdict, comment: body.comment || null }; return { ok: true }; }
    if (p === '/api/tenant/rop/night/send') { if (NT_STATE.sent[k]) return null; NT_STATE.sent[k] = { text: body.text || ntFindText(body), edited: !!body.text }; return { ok: true }; }
    return null;
  }
  function ntFindText(b) { var d = NT_DIALOGS.filter(function (x) { return x.id === b.conversationId; })[0]; return d ? d.replies[b.index].t : ''; }
  function ropApi(p, init) {
    if (p.indexOf('/api/tenant/rop/night') === 0) return ntApi(p, init);
    if (p === '/api/tenant/rop/queue') return ropQueue();
    if (p === '/api/tenant/rop/stats') return { period: {}, hints: 96, actions: { copied: 28, opened: 22, done: 19 }, worked: 26, replied: 15, booked: 8, bookedSum: 480000, usage: { calls: 0, costUsd: 0 } };
    var m = p.match(/^\/api\/tenant\/rop\/([^/]+)\/action$/);
    if (m) {
      var body = {}; try { body = JSON.parse((init && init.body) || '{}'); } catch (e) {}
      if (body.action === 'done' || body.action === 'dismissed' || body.action === 'snooze') ROP_DONE[decodeURIComponent(m[1])] = true;
      return { ok: true };
    }
    return null;
  }

  // ── Подмена fetch ──
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  function jsonResp(code, obj) { return Promise.resolve(new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json; charset=utf-8' } })); }
  var CLASSES = {}, STATUSES = {};
  Object.keys(CAMPS).forEach(function (k) { if (CAMPS[k].cls !== 'tiktok') { CLASSES[k] = CAMPS[k].cls; STATUSES[k] = 'ACTIVE'; } });
  var BY_ID = {};
  ADS.forEach(function (a) { BY_ID[a.ad_id] = a; });
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : ((input && input.url) || String(input || ''));
    if (url.indexOf('open.er-api.com') >= 0) return jsonResp(200, { result: 'success', rates: { KZT: RATE }, time_last_update_utc: 'Demo' });
    if (url.indexOf('currency-api') >= 0 || url.indexOf('cdn.jsdelivr.net') >= 0) return jsonResp(200, { date: 'demo', usd: { kzt: RATE } });
    if (url.indexOf('api.exchangerate.host') >= 0) return jsonResp(200, { date: 'demo', rates: { KZT: RATE } });
    var qi = url.indexOf('?');
    var p = qi >= 0 ? url.slice(0, qi) : url;
    var q = null;
    try { q = new URLSearchParams(qi >= 0 ? url.slice(qi + 1) : ''); } catch (e) { q = null; }

    if (p === '/api/tenant/me') return jsonResp(200, tenantMe());
    if (p === '/api/tenant/paraplan/summary') return jsonResp(200, null);
    if (p === '/api/tenant/ai-recommendations') return jsonResp(200, aiRecs(q));
    if (p === '/api/tenant/cache/refresh') return jsonResp(200, { ok: true });
    if (/^\/d\/[^/]*\/login$/.test(p) || p === '/demo/edu/login') return jsonResp(200, { ok: true, name: NAME });
    if (p.indexOf('/api/tenant/rop/') === 0) { var rp = ropApi(p, init); return rp === null ? jsonResp(404, { error: 'not mocked', p: p }) : jsonResp(200, rp); }
    if (p.indexOf('/api/tenant/sales/') === 0) { var s = salesApi(p, q); return s === null ? jsonResp(404, { error: 'not mocked', p: p }) : jsonResp(200, s); }
    if (p === '/api/tenant/fb/insights') return jsonResp(200, { data: insights(q) });
    if (p === '/api/tenant/funnel') {
      var agg = {}, order = [];
      inRange(q, function (r) { return r.ad.src === 'wa'; }).forEach(function (r) {
        var id = r.ad.ad_id;
        if (!agg[id]) { agg[id] = { ad_id: id, ad_name: r.ad.ad_name, conversations: 0 }; order.push(id); }
        agg[id].conversations += r.leads;
      });
      return jsonResp(200, { data: order.map(function (id) { return agg[id]; }) });
    }
    if (p === '/api/tenant/quiz-funnel') return jsonResp(200, { data: {} });
    if (p === '/api/tenant/tiktok/insights') { var td = ttInsights(q); return jsonResp(200, { count: td.length, data: td }); }
    if (p === '/api/tenant/fb/campaign-classes') return jsonResp(200, { classes: CLASSES });
    if (p === '/api/tenant/tiktok-funnel') return jsonResp(200, ttFunnel(q));
    if (p === '/api/tenant/crm-leads/untagged') return jsonResp(200, { items: [], total: 0 });
    if (p === '/api/tenant/crm-leads') return jsonResp(200, crmLeads(q));
    if (p === '/api/tenant/fb/statuses') return jsonResp(200, { campaigns: STATUSES, adsets: {}, ads: {} });
    if (p === '/api/tenant/accounts/health') return jsonResp(200, { fb: [{ id: 'act_1', name: CABINET, status: 1 }], tiktok: { status: 'STATUS_ENABLE', ok: true } });
    if (p === '/api/tenant/capi/status') {
      var cw = waAgg(q);
      return jsonResp(200, { connected: true, pixel: '…5307', sent: { total: cw.qualified + cw.won, byEvent: { Lead: cw.qualified, Purchase: cw.won } }, lastSentAt: todayIso('10:41') });
    }
    if (p === '/api/tenant/fb/creatives' || p === '/api/tenant/tiktok/creatives') {
      var data = {};
      (((q && q.get('ad_ids')) || '').split(',').filter(Boolean)).forEach(function (id) {
        var a = BY_ID[id] || BY_ID[String(id).replace(/^tt_/, '')];
        if (!a) return;
        var cr = CREA[a.img];
        data[id] = { title: cr.title, body: cr.body, cta: a.src === 'site' ? 'LEARN_MORE' : 'WHATSAPP_MESSAGE', image: '/demo/edu/creative-' + a.img + '.svg' };
      });
      return jsonResp(200, { data: data });
    }
    if (p.indexOf('/api/') === 0) return jsonResp(404, { error: 'not mocked', p: p });
    return realFetch(input, init);
  };
})();
