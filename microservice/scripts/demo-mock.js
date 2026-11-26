/* Демо-дашборд без пароля и без настоящих данных (/demo/ — салон, /demo/crm/ — школа на Bitrix24).
 *
 * Билд build-demo.mjs инжектит этот файл ПЕРВЫМ скриптом <head> демо-страницы — до темы, шима
 * и рендера. Дальше все /api/tenant/… и /d/<slug>/login отвечают из мок-данных ниже (данные выдуманные,
 * перенесены со стенда приёмки), курс валют — фиксированный 452 ₸/$ без сети, остальные запросы
 * (картинка креатива /demo/creative-color.jpg) — настоящий fetch.
 *
 * Имена сразу нейтральные — они зашиты в данные, а не подменяются в строке ответа: «Демо-салон» /
 * «Демо-школа», ни одного настоящего имени клиента или филиала, телефоны только +7 700 000 00 0X.
 */
(function () {
  'use strict';
  var PATH = (window.location && window.location.pathname) || '';
  var IS_CRM = PATH.indexOf('/demo/crm') === 0;

  // Демо не ставит сервис-воркер клиентского домена: регистрация в сборке заменена билдом на вызов
  // этой функции (та же проверка 'serviceWorker' in navigator в Index.html проходит без изменений).
  window.__dzDemoSwRegister = function () { return Promise.resolve(); };
  window.__dzDemo = true; // демо-страница: тур по дашборду стартует сам при первом открытии (флаг dz-tour-demo)

  // ── Даты: 31 день, последний — сегодня (неполный день, вес 0.4). Календарь — Almaty (UTC+5),
  // как в Index.html (almatyYmd): пресет «30 дней» на странице начинается с almatyToday − 30, и
  // analyticsSince = первый из 31 дня НЕ позже него — жёлтое «до такой-то даты данные неполные»
  // не показывается ни в одном часовом поясе. Все суммы за период считаются ПО ДНЯМ из одних и тех
  // же дней, поэтому неделя, период и график всегда сходятся между собой — как у настоящего сервера.
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function almatyYmd(d) { return new Date(d.getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10); }
  var TODAY = almatyYmd(new Date());
  var DAYS = [];
  for (var di = 30; di >= 0; di--) { var dd = new Date(TODAY + 'T00:00:00Z'); dd.setUTCDate(dd.getUTCDate() - di); DAYS.push(dd.toISOString().slice(0, 10)); }
  var DAY0 = DAYS[0];
  // Веса дней: будни выше выходных, сегодня — неполный. Текстура графика добавляется ниже
  // раскладкой по объявлениям (1 + ((ai+d) % 3) * 0.15).
  var W = DAYS.map(function (day, i) {
    if (i === DAYS.length - 1) return 0.4; // сегодня
    var wd = new Date(day + 'T00:00:00Z').getUTCDay(); // 0=вс, 6=сб
    return (wd === 0 || wd === 6) ? 0.6 : 1.0;
  });
  window.__dzDemoDays = DAYS.slice(); // без тестового крючка даты мока снаружи не достать

  // Метки «сегодня в HH:MM» в ISO со смещением Almaty (переписки раздела «Продажи», отчёт нейросети).
  function tzStr() { return '+05:00'; }
  function todayIso(hm) { return TODAY + 'T' + hm + ':00' + tzStr(); }

  // Режим CRM: адрес страницы начинается с /demo/crm (у стенда был ?crm=1 — у демо два отдельных адреса).
  // До рендера закрываем пояснение «Аналитика с…: в этот день подключили WhatsApp» в обоих режимах:
  // в демо подключения не было, а в CRM это ещё и салонные слова. Нажатие на «Аналитика с» вернёт его.
  try { localStorage.setItem('sinceNoteHidden', DAY0); } catch (e) {}

  var RATE = 452; // тенге за доллар в моке (обоим fetch-источникам шима отвечаем этим числом)
  var CABINET = 'Рекламный кабинет';

  // ── Метаданные объявлений (выдуманные). Числа те же в салоне и в CRM — меняются только имена.
  var META = [
    { ad_id: '120250000000000001', ad_name: 'Маникюр 7 990 · 14.10', campaign_id: 'c1', campaign_name: 'WhatsApp | Маникюр 7 990', adset_id: 'a1', adset_name: 'Winners', spend_kzt: 38020, impressions: 41200, clicks: 510, leads: 62, qualified: 3, won: 2, revenue: 96400, awaiting: 1 },
    { ad_id: '120250000000000002', ad_name: 'Окрашивание 39 990 · 29.09', campaign_id: 'c2', campaign_name: 'Окрашивание от 39 990', adset_id: 'a2', adset_name: 'Женщины 25–45', spend_kzt: 67000, impressions: 80050, clicks: 940, leads: 52, qualified: 4, won: 2, revenue: 99860, awaiting: 1 },
    { ad_id: '120250000000000003', ad_name: 'Окрашивание −30% · копия', campaign_id: 'c2', campaign_name: 'Окрашивание от 39 990', adset_id: 'a3', adset_name: 'Копия winners', spend_kzt: 22062, impressions: 38000, clicks: 430, leads: 29, qualified: 2, won: 2, revenue: 59180, awaiting: 0 },
    // кампания-«утечка» для демо: заявки есть, записей нет — даёт рекомендацию «Проверить» и вывод «Тратит без записей»
    { ad_id: '120250000000000004', ad_name: 'Педикюр 5 990 · 10.10', campaign_id: 'c3', campaign_name: 'WhatsApp | Педикюр 5 990', adset_id: 'a4', adset_name: 'Широкая', spend_kzt: 18400, impressions: 26000, clicks: 290, leads: 14, qualified: 0, won: 0, revenue: 0, awaiting: 0 },
    // Сайтовая кампания (класс 'site', метка «Сайт»): заявки с формы НЕсут utm_source=facebook и не ходят
    // через WhatsApp-переписки. Расход 0: итоги Facebook (145 482 ₸) должны остаться прежними.
    { ad_id: '120250000000000005', ad_name: 'Заявка с сайта · форма', campaign_id: 'c4', campaign_name: 'Заявка с сайта', adset_id: 'a5', adset_name: 'Форма заявки', spend_kzt: 0, impressions: 0, clicks: 0, leads: 10, qualified: 1, won: 1, revenue: 9990, awaiting: 0, src: 'site' },
  ];
  var CRM_NAMES = {
    '120250000000000001': { ad_name: 'Пробный урок бесплатно · 14.10', campaign_name: 'Пробный урок бесплатно', adset_name: 'Основная' },
    '120250000000000002': { ad_name: 'Курс IELTS от 39 990 · 29.09', campaign_name: 'Курс IELTS от 39 990', adset_name: 'Взрослые 25–45' },
    '120250000000000003': { ad_name: 'Летний интенсив · копия', campaign_name: 'Курс IELTS от 39 990', adset_name: 'Копия основной' },
    '120250000000000004': { ad_name: 'Английский для детей · 10.10', campaign_name: 'Английский для детей', adset_name: 'Широкая' },
    '120250000000000005': { ad_name: 'Запись на курс · форма сайта', campaign_name: 'Сайт | Запись на курс', adset_name: 'Форма заявки' },
  };
  // ── TikTok: 2 кампании, 3 объявления. Идентификаторы цифровые (id начинается с '1807' — как у
  // настоящего TikTok); дашборд вешает на них префикс tt_. Раскладка наибольших остатков — та же,
  // что у Facebook. Итоги: расход 40 600 ₸, заявки 31, записи/квалы 3, визиты/продажи 2, выручка
  // 45 000 ₸. Кампания «Топ-услуги» в плюсе (ROAS 1,43×), у «Отзывов» продаж нет — «мало данных».
  var TT_META = [
    { ad_id: '180700000000000101', ad_name: 'Маникюр за 7 990 · TikTok', campaign_id: '180700000000000901', campaign_name: 'Топ-услуги | TikTok', adset_id: '180700000000000801', adset_name: 'Женщины 18–35', spend_kzt: 14600, impressions: 18300, clicks: 310, leads: 14, qualified: 2, won: 1, revenue: 21000, awaiting: 1 },
    { ad_id: '180700000000000102', ad_name: 'Окрашивание · видео до и после', campaign_id: '180700000000000901', campaign_name: 'Топ-услуги | TikTok', adset_id: '180700000000000802', adset_name: 'Видео до и после', spend_kzt: 16800, impressions: 21200, clicks: 260, leads: 12, qualified: 1, won: 1, revenue: 24000, awaiting: 0 },
    { ad_id: '180700000000000103', ad_name: 'Стрижка · отзыв клиентки', campaign_id: '180700000000000902', campaign_name: 'Отзывы | TikTok', adset_id: '180700000000000803', adset_name: 'Широкая', spend_kzt: 9200, impressions: 11500, clicks: 150, leads: 5, qualified: 0, won: 0, revenue: 0, awaiting: 0 },
  ];
  TT_META.forEach(function (m) { m.src = 'tiktok'; });
  var TT_CRM_NAMES = {
    '180700000000000101': { ad_name: 'Пробный урок · TikTok', campaign_name: 'Набор на курсы | TikTok', adset_name: 'Взрослые 25–45' },
    '180700000000000102': { ad_name: 'IELTS · разбор ошибок', campaign_name: 'Набор на курсы | TikTok', adset_name: 'Видео до и после' },
    '180700000000000103': { ad_name: 'Разговорный клуб · TikTok', campaign_name: 'Клуб | TikTok', adset_name: 'Широкая' },
  };
  var TT_ACCOUNT = { account_id: '730000000000000001', account_name: 'TikTok кабинет' };
  Object.keys(TT_CRM_NAMES).forEach(function (id) { CRM_NAMES[id] = TT_CRM_NAMES[id]; });
  // Тексты TikTok-креативов (контент объявления, не интерфейс: язык один).
  var TT_CREA = {
    '180700000000000101': { title: 'Маникюр за 7 990', body: 'Свободные окна на этой неделе. Напишите в директ, чтобы записаться.' },
    '180700000000000102': { title: 'Окрашивание: до и после', body: 'Показываем работу мастеров. Запись открыта на удобное время.' },
    '180700000000000103': { title: 'Отзыв клиентки о стрижке', body: 'Честный рассказ о студии. Запишитесь, пока есть окна.' },
  };

  function nmOf(m) { return IS_CRM ? Object.assign({}, m, CRM_NAMES[m.ad_id]) : m; }

  // Целое по дням методом наибольших остатков: сумма по дням == итог объявления.
  function split(total, w) {
    var s = 0; for (var i = 0; i < w.length; i++) s += w[i];
    var raw = w.map(function (x) { return total * x / s; });
    var out = raw.map(Math.floor);
    var rest = total - out.reduce(function (a, b) { return a + b; }, 0);
    raw.map(function (x, i) { return [x - Math.floor(x), i]; }).sort(function (a, b) { return b[0] - a[0]; }).forEach(function (p) { if (rest > 0) { out[p[1]]++; rest--; } });
    return out;
  }

  // Записи/визиты кладём на конкретные дни: когорта — по дню заявки.
  function buildRows(list, out) {
    list.forEach(function (m, ai) {
      var wAd = W.map(function (x, d) { return x * (1 + ((ai + d) % 3) * 0.15); });
      var sp = split(m.spend_kzt, wAd), im = split(m.impressions, wAd), cl = split(m.clicks, wAd), ld = split(m.leads, wAd);
      var qDays = [2, 9, 14, 20].slice(0, m.qualified), wonDays = qDays.slice(0, m.won), awDays = qDays.slice(m.won, m.won + m.awaiting); // позиции внутри 31 дня: квалы/записи/ожидающие не слипаются в конце месяца
      var revEach = split(m.revenue, wonDays.map(function () { return 1; }));
      DAYS.forEach(function (day, d) {
        out.push({
          day: day, ad: m, spend_kzt: sp[d], impressions: im[d], clicks: cl[d], leads: ld[d],
          qualified: qDays.filter(function (x) { return x === d; }).length,
          won: wonDays.filter(function (x) { return x === d; }).length,
          revenue: wonDays.reduce(function (s, x, i) { return s + (x === d ? revEach[i] : 0); }, 0),
          awaiting: awDays.filter(function (x) { return x === d; }).length,
        });
      });
    });
  }
  var ROWS = []; // { day, ad, spend_kzt, impressions, clicks, leads, qualified, won, revenue, awaiting } — Facebook + сайт
  buildRows(META, ROWS);
  var TT_ROWS = []; // те же числа для TikTok-объявлений
  buildRows(TT_META, TT_ROWS);
  function inRange(q, rows) { var f = (q && q.get('from')) || DAY0, t = (q && q.get('to')) || TODAY; return (rows || ROWS).filter(function (r) { return r.day >= f && r.day <= t; }); }

  function insights(q) {
    // Сайтовые строки включаем и без показов: на них держится строка «Сайт» (заявки только из crm-leads).
    return inRange(q).filter(function (r) { return r.spend_kzt || r.impressions || r.ad.src === 'site'; }).map(function (r) {
      var m = nmOf(r.ad);
      return {
        ad_id: m.ad_id, ad_name: m.ad_name, campaign_id: m.campaign_id, campaign_name: m.campaign_name,
        adset_id: m.adset_id, adset_name: m.adset_name, account_id: 'act_1', account_name: CABINET,
        date_start: r.day, date_stop: r.day, spend: +(r.spend_kzt / RATE).toFixed(2), spend_kzt: r.spend_kzt,
        impressions: r.impressions, clicks: r.clicks,
        // Сайтовая заявка идёт мимо WhatsApp: действий переписки у неё нет.
        actions: r.ad.src === 'site' ? [] : [{ action_type: 'onsite_conversion.messaging_conversation_started_7d', value: String(r.leads) }],
      };
    });
  }

  // TikTok-инсайты: строки по дням, форма как у кеша сервера (readTiktokInsights) + date_start,
  // чтобы дневной график расхода строился. Расход в строках уже в тенге (spend_kzt), spend — в $ по курсу мока.
  function ttInsights(q) {
    return inRange(q, TT_ROWS).filter(function (r) { return r.spend_kzt || r.impressions; }).map(function (r) {
      var m = nmOf(r.ad);
      return {
        ad_id: m.ad_id, ad_name: m.ad_name, campaign_id: m.campaign_id, campaign_name: m.campaign_name,
        adset_id: m.adset_id, adset_name: m.adset_name, account_id: TT_ACCOUNT.account_id, account_name: TT_ACCOUNT.account_name,
        date_start: r.day, date_stop: r.day, spend: +(r.spend_kzt / RATE).toFixed(2), spend_kzt: r.spend_kzt,
        impressions: r.impressions, clicks: r.clicks, currency: 'USD',
      };
    });
  }

  // TikTok CRM-атрибуция: campaigns — полные итоги кампании (ключ = имя в нижнем регистре, как
  // utm_campaign у сервера), byAd — разбивка по объявлению (ключ = цифровой ad_id). Сумма byAd
  // кампании равна её итогу — остатка на кампанию не остаётся.
  function ttFunnel(q) {
    var camps = {}, byAd = {};
    inRange(q, TT_ROWS).forEach(function (r) {
      var m = nmOf(r.ad);
      var camp = m.campaign_name.toLowerCase();
      var c = camps[camp] || (camps[camp] = { leads: 0, qualified: 0, sales: 0, revenue: 0 });
      c.leads += r.leads; c.qualified += r.qualified; c.sales += r.won; c.revenue += r.revenue;
      var a = byAd[m.ad_id] || (byAd[m.ad_id] = Object.assign({ campaign: camp }, { leads: 0, qualified: 0, sales: 0, revenue: 0 }));
      a.leads += r.leads; a.qualified += r.qualified; a.sales += r.won; a.revenue += r.revenue;
    });
    return { data: camps, byAd: byAd };
  }

  function z() { return { leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 }; }
  function crmLeads(q) {
    // Источники заявки: WhatsApp-кампании (переписки у салона, сделки у школы), сайтовая форма
    // (utm_source=facebook, класс 'site') и TikTok (ключи tt_<ad_id>, как у настоящего crm-leads).
    var rs = inRange(q).concat(inRange(q, TT_ROWS));
    var byAd = {}, byAdDay = {};
    var bySource = { facebook: z(), tiktok: z(), whatsapp: z(), untagged: z() };
    var bySourceDay = { facebook: {}, tiktok: {}, whatsapp: {} };
    var visits = 0, awaiting = 0;
    rs.forEach(function (r) {
      var src = r.ad.src || 'wa';
      var isTt = src === 'tiktok';
      var key = isTt ? 'tt_' + r.ad.ad_id : r.ad.ad_id;
      var bucket = isTt ? 'tiktok' : (IS_CRM || src === 'site' ? 'facebook' : 'whatsapp');
      var a = byAd[key] || (byAd[key] = Object.assign({ awaiting: 0, noShow: 0, cancelled: 0, visits: 0, bookedSum: 0, source: bucket }, z()));
      a.leads += r.leads; a.qualified += r.qualified; a.inWork += r.leads - r.qualified; a.won += r.won; a.revenue += r.revenue;
      a.bookedSum += r.revenue; // демо: записей на сумму больше выручки — ждут и не пришедшие ещё заплатят
      a.awaiting += r.awaiting; a.visits += r.won; visits += r.won; awaiting += r.awaiting;
      var b = bySource[bucket];
      b.leads += r.leads; b.qualified += r.qualified; b.inWork += r.leads - r.qualified; b.won += r.won; b.revenue += r.revenue;
      if (r.leads || r.qualified) {
        var d = (byAdDay[key] || (byAdDay[key] = {}))[r.day] || (byAdDay[key][r.day] = { leads: 0, qualified: 0 });
        d.leads += r.leads; d.qualified += r.qualified;
        var s = (bySourceDay[bucket][r.day] || (bySourceDay[bucket][r.day] = { leads: 0, qualified: 0 }));
        s.leads += r.leads; s.qualified += r.qualified;
      }
    });
    // разрез по филиалам и у каждого объявления — как отдаёт настоящий сервер (byAd[].byBranch); иначе фильтр филиала даёт нули
    Object.keys(byAd).forEach(function (id) {
      var a = byAd[id];
      // bookedSum — как у настоящего сервера: Σ живых записей ≥ выручки (пришли + ждут + не пришли), до 100 ₸
      a.bookedSum = Math.round(a.bookedSum * 1.3 / 100) * 100;
      var q1 = Math.ceil(a.qualified * 0.55), w1a = Math.ceil(a.won * 0.5), r1a = Math.round(a.revenue * 0.62), aw1 = Math.min(a.awaiting, q1 - w1a);
      var bk1 = Math.round(a.bookedSum * 0.62 / 100) * 100; // сумма записей филиала: Σ филиалов = объявлению
      a.byBranch = {
        '700001': { qualified: q1, won: w1a, awaiting: aw1, noShow: 0, cancelled: 0, visits: w1a, revenue: r1a, bookedSum: bk1 },
        '700002': { qualified: a.qualified - q1, won: a.won - w1a, awaiting: a.awaiting - aw1, noShow: 0, cancelled: 0, visits: a.won - w1a, revenue: a.revenue - r1a, bookedSum: a.bookedSum - bk1 },
      };
    });
    var tot = z();
    ['facebook', 'tiktok', 'whatsapp'].forEach(function (k) {
      tot.leads += bySource[k].leads; tot.qualified += bySource[k].qualified; tot.inWork += bySource[k].inWork;
      tot.won += bySource[k].won; tot.revenue += bySource[k].revenue;
    });
    var b1 = Math.ceil(tot.qualified * 0.55), w1 = Math.ceil(tot.won * 0.5), r1 = Math.round(tot.revenue * 0.62);
    // итог по bookedSum = Σ по объявлениям (те же строки, что вернутся в byAd)
    var bookedTotal = 0;
    Object.keys(byAd).forEach(function (id) { bookedTotal += byAd[id].bookedSum; });
    if (IS_CRM) {
      // Форма ответа — как у настоящего сервера для Bitrix24: без vocab, филиалов, визитов, «не пришли»
      // и recordsSummary. Отказов в демо нет — не-квалы все в работе.
      var adOut = {};
      Object.keys(byAd).forEach(function (id) {
        var a = byAd[id];
        adOut[id] = { leads: a.leads, qualified: a.qualified, notQual: 0, inWork: a.inWork, won: a.won, revenue: a.revenue, source: a.source };
      });
      return {
        total: tot.leads, qualified: tot.qualified, won: tot.won, revenue: tot.revenue,
        bySource: bySource,
        byAccount: {},
        byAd: adOut, byAdDay: byAdDay, bySourceDay: { facebook: bySourceDay.facebook, tiktok: bySourceDay.tiktok },
        inWork: tot.inWork, notReachedQual: 0, stages: [], lostReasons: [],
      };
    }
    return {
      vocab: 'salon', total: tot.leads, qualified: tot.qualified, won: tot.won, revenue: tot.revenue, bookedSum: bookedTotal, visits: visits, awaiting: awaiting, noShow: 0, cancelled: 0, inWork: tot.inWork,
      bySource: bySource,
      byAd: byAd, byAdDay: byAdDay,
      bySourceDay: { facebook: bySourceDay.facebook, tiktok: bySourceDay.tiktok, whatsapp: bySourceDay.whatsapp },
      stages: [], lostReasons: [],
      branches: [{ id: '700001', title: 'Центр' }, { id: '700002', title: 'Левый берег' }],
      byBranch: {
        '700001': { qualified: b1, won: w1, awaiting: Math.min(awaiting, b1 - w1), noShow: 0, cancelled: 0, visits: w1, revenue: r1 },
        '700002': { qualified: tot.qualified - b1, won: tot.won - w1, awaiting: Math.max(0, awaiting - (b1 - w1)), noShow: 0, cancelled: 0, visits: tot.won - w1, revenue: tot.revenue - r1 },
      },
      recordsSummary: { total: 159, adNew: 10, adRepeat: 16, organic: 94, unmatched: 39 },
      // сверка по филиалам записи: Σ по филиалам = recordsSummary по каждому полю
      recordsSummaryByBranch: {
        '700001': { total: 88, adNew: 6, adRepeat: 9, organic: 52, unmatched: 21 },
        '700002': { total: 71, adNew: 4, adRepeat: 7, organic: 42, unmatched: 18 },
      },
      // Весь салон за период по дате визита (не только клиенты с рекламы): демо-салон заметно
      // больше рекламы — визитов в ~13 раз, выручка 3,45 млн ₸ за 31 день (реклама ~310 тыс.).
      // adNew визитов 9 при 10 записях новых рекламных клиентов: одна запись ещё не пришла.
      salonSummary: {
        visits: { total: 118, adNew: 9, adRepeat: 14, organic: 62, unmatched: 33 },
        revenue: { total: 3450000, adNew: 310430, adRepeat: 376000, organic: 2103570, unmatched: 660000 },
      },
      // Σ по филиалам = salonSummary по каждому полю
      salonSummaryByBranch: {
        '700001': { visits: { total: 66, adNew: 5, adRepeat: 8, organic: 34, unmatched: 19 }, revenue: { total: 1908000, adNew: 171000, adRepeat: 208000, organic: 1158000, unmatched: 371000 } },
        '700002': { visits: { total: 52, adNew: 4, adRepeat: 6, organic: 28, unmatched: 14 }, revenue: { total: 1542000, adNew: 139430, adRepeat: 168000, organic: 945570, unmatched: 289000 } },
      },
      // Новые клиенты салона за период (люди с первой записью, в ЛЮДЯХ, не в записях);
      // byBucket ≤ recordsSummary по каждому филиалу — новый клиент не старше своей первой записи
      newClientsSummary: { people: 62, records: 70, byBucket: { adNew: 10, adRepeat: 6, organic: 26, unmatched: 20 } },
      // Σ по филиалам = newClientsSummary по каждому полю
      newClientsSummaryByBranch: {
        '700001': { people: 36, records: 40, byBucket: { adNew: 6, adRepeat: 4, organic: 16, unmatched: 10 } },
        '700002': { people: 26, records: 30, byBucket: { adNew: 4, adRepeat: 2, organic: 10, unmatched: 10 } },
      },
    };
  }

  // ── Раздел «Продажи»: сводка, внимание, список, переписка, оценка нейросетью ──
  function periodOf(q) { return { from: (q && q.get('from')) || DAY0, to: (q && q.get('to')) || TODAY, timezone: 'Asia/Almaty (UTC+5)' }; }
  function sConv(conversations, qualified, closed) {
    return { conversations: conversations, qualified: qualified, closed: closed, qualifiedRate: conversations ? Math.round(qualified / conversations * 1000) / 1000 : null, closedRate: conversations ? Math.round(closed / conversations * 1000) / 1000 : null, lowData: conversations < 10 };
  }
  function sBlock(total, median) { return { total: total, answered: total - 1, unanswered: 1, unansweredShare: 0.1, pending: 0, medianMin: median, p90Min: 90, over15MinShare: 0.4, over60MinShare: 0.2 }; }
  function sPair(total, median) { return { calendar: sBlock(total, median), workHours: sBlock(total, median) }; }
  function salesSummary(q) {
    return {
      period: periodOf(q), clock: 'work', workHours: { start: '09:00', end: '21:00' },
      crmType: IS_CRM ? 'bitrix24' : 'altegio', stageLabels: IS_CRM ? { qualified: 'Квалифицированы', closed: 'Продажи' } : { qualified: 'Записались', closed: 'Пришли' }, truncated: false,
      totals: { conversations: 61, withIncoming: 61, qualified: 17, outcomes: { closed: 10, open: 48, lost: 3 }, revenue: { KZT: 306000 }, pending: 1 },
      sources: [
        { source: 'ad', share: 0.6, ...sConv(37, 9, 4), revenue: { KZT: 92500 } },
        { source: 'organic', share: 0.3, ...sConv(18, 5, 4), revenue: { KZT: 118500 } },
        { source: 'other', share: 0.1, ...sConv(6, 1, 1), revenue: { KZT: 41000 } },
      ],
      speed: { period: {}, workHours: { start: '09:00', end: '21:00' }, truncated: false, excluded: { managerInitiated: 2, noIncoming: 0 }, overall: sPair(59, 12), bySource: { ad: sPair(35, 15), organic: sPair(18, 11), other: sPair(6, 20) }, byDay: [] },
      bySpeed: [
        { bucket: 'under5', label: 'До 5 мин', ...sConv(22, 12, 8) }, { bucket: 'min5to15', label: 'От 5 до 15 мин', ...sConv(14, 4, 2) },
        { bucket: 'min15to60', label: 'От 15 до 60 мин', ...sConv(9, 2, 1) }, { bucket: 'over60', label: 'Позже часа', ...sConv(11, 1, 0) }, { bucket: 'no_reply', label: 'Без ответа', ...sConv(5, 0, 0) },
      ],
      flags: ['no_reply', 'slow_15', 'slow_60', 'waiting', 'no_followup', 'no_result'].map(function (flag, i) { return { flag: flag, label: flag, conversations: 3 + i, base: 59, share: (3 + i) / 59 }; }),
    };
  }

  // ── Переписки ──
  var PHONE_TAIL = ['01', '02', '03', '04'];
  function sRow(id, o) {
    var idx = Number(id.slice(-2)) - 1;
    return Object.assign({
      id: id, phone: '+7 700 000 00 ' + (PHONE_TAIL[idx] || '0' + (idx + 1)), firstMessageAt: todayIso('14:05'), lastMessageAt: todayIso('16:00'), messagesCount: 6,
      source: 'ad', attributionType: 'ctwa', campaign: { id: 'c1', name: 'Маникюр 7 990' }, ad: { id: 'ad1', name: 'Видео' },
      crmUrl: null, status: 'new', qualified: false, outcome: 'open', speed: 'over60', firstResponseMin: 95, waitingMin: null, flags: ['slow_15', 'slow_60'],
    }, o || {});
  }
  var S_LIST = [
    sRow('w101', { ad: { id: '120250000000000002', name: 'Окрашивание 39 990 · видео до и после · копия 3 · октябрь' } }),
    sRow('w104', { ad: null, campaign: { id: 'c2', name: 'Окрашивание от 39 990' } }),
    sRow('w102', { source: 'organic', campaign: null, ad: null, outcome: 'lost', status: 'cancelled', flags: [] }),
    sRow('w103', { speed: 'no_reply', firstResponseMin: null, waitingMin: 300, flags: ['no_reply', 'waiting'] }),
  ];
  var S_MSGS = [
    { id: 'm1', at: todayIso('14:05'), from: 'client', mediaType: 'text', text: 'Здравствуйте! Сколько стоит окрашивание с укладкой?' },
    { id: 'm2', at: todayIso('15:40'), from: 'manager', mediaType: 'text', text: 'Добрый день! От 39 990, цена зависит от длины волос.' },
    { id: 'm3', at: todayIso('15:41'), from: 'client', mediaType: 'text', text: 'Дороговато. Я подумаю' },
    { id: 'm4', at: todayIso('15:55'), from: 'manager', mediaType: 'text', text: 'Хорошо, обращайтесь.' },
  ];
  // Совет по переписке — одна фраза до 110 знаков, одно действие.
  var Q_ADVICE = [
    'На «дорого» предложите услугу покороче и время записи.',
    'Спросите дату записи в первом же ответе.',
    'Клиенту, пропавшему после цены, напишите на следующий день.',
    'Пообещали уточнить время: назовите срок и ответьте в него.',
    'Назовите, что входит в цену, и уточните длину волос.',
  ];
  // kk — тексты из стенда (те же смыслы, на «Сіз»)
  var Q_ADVICE_KK = [
    '«Қымбат» дегенде қысқарақ қызмет пен жазылу уақытын ұсыныңыз.',
    'Жазылу күнін бірінші жауаптың өзінде сұраңыз.',
    'Бағадан кейін үнсіз қалған клиентке келесі күні жазыңыз.',
    'Уақытты нақтылауға уәде бердіңіз: мерзімін атап, сол уақытта жауап беріңіз.',
    'Бағаға не кіретінін атап, шаштың ұзындығын нақтылаңыз.',
  ];

  function qualityFor(q) {
    return {
      period: periodOf(q), enabled: true,
      coverage: { scored: 414, eligible: 520, total: 612 }, lowData: false,
      stats: {
        conversations: 414, avgTotal: 5.1,
        criteria: { answer: { avg: 1.52, n: 414 }, discovery: { avg: 0.67, n: 414 }, next_step: { avg: 0.77, n: 414 }, objections: { avg: 0.95, n: 171 }, follow_up: IS_CRM ? { avg: null, n: 0 } : { avg: 0.41, n: 120 } },
        lossReasons: { price: 62, time: 28, no_reply: 210, competitor: 21, not_target: 9, other: 5, converted: 79 },
        errors: { conversations: 51, share: 0.123, byKind: { rude: 2, wrong_info: 39, broken_promise: 8, other: 2 } },
      },
      worst: Q_ADVICE.map(function (advice, i) {
        return { id: 'w10' + (i + 1), total: [1, 2, 2, 3, 3][i], advice: advice, adviceKk: Q_ADVICE_KK[i], lossReason: ['price', 'no_reply', 'no_reply', null, 'time'][i], flags: [] };
      }),
      // report: format 2 (сводка нейросети за день)
      report: {
        format: 2, day: TODAY, model: 'claude-sonnet-4-5', createdAt: todayIso('20:05'), itemsShown: 38, worstIds: ['w101'],
        headline: 'Менеджеры не доводят клиента до записи',
        problems: ['no_reply', 'discovery', 'next_step'],
        actions: [
          { do: 'Отвечайте на первый вопрос сразу', example: 'цена, свободные окна' },
          { do: 'Предложите время в конце ответа', example: '«Завтра в 15:00 подойдёт?»' },
          { do: 'Замолчавшему клиенту пишите в тот же день', example: '«Вам удобно в 15:00 или 17:00?»' },
        ],
        kk: {
          headline: 'Менеджерлер клиентті жазылуға дейін жеткізбейді',
          actions: [
            { do: 'Клиенттің бірінші сұрағына бірден жауап беріңіз', example: 'баға, бос уақыттар' },
            { do: 'Жауаптың соңында жазылу уақытын ұсыныңыз', example: '«Ертең 15:00 ыңғайлы ма?»' },
            { do: 'Үнсіз қалған клиентке сол күні жазыңыз', example: '«15:00 немесе 17:00 ыңғайлы ма?»' },
          ],
        },
      },
    };
  }

  function conversationFor(id) {
    var i = Number(id.slice(-1)) || 1;
    return {
      crmType: IS_CRM ? 'bitrix24' : 'altegio', clock: 'work', conversation: sRow(id, i === 1 ? {} : { flags: [] }), flagLabels: {}, nextCursor: null, messages: S_MSGS,
      quality: id === 'w103' ? null : {
        total: [1, 2, 2, 3, 3][i - 1] != null ? [1, 2, 2, 3, 3][i - 1] : 3,
        scores: { answer: 1, discovery: 0, next_step: 0, objections: i === 2 ? null : 1, follow_up: i === 1 ? 0 : null },
        lossReason: id === 'w104' ? 'converted' : ((['price', 'no_reply', 'no_reply', null, 'time'][i - 1]) != null ? ['price', 'no_reply', 'no_reply', null, 'time'][i - 1] : 'other'),
        errors: i === 1 ? [] : [
          { kind: 'broken_promise', quote: 'Сейчас уточню свободное время и напишу', comment: 'Обещала написать, но больше не писала.', comment_kk: 'Жазамын деп уәде берді, бірақ кейін жазбады.' },
          { kind: 'rude', quote: 'Хорошо, обращайтесь.', comment: 'Ответ без интереса к клиенту, на возражение не отреагировала.', comment_kk: 'Клиентке қызығушылықсыз жауап берді, қарсылыққа мән бермеді.' },
        ],
        advice: Q_ADVICE[i - 1] || Q_ADVICE[0], adviceKk: Q_ADVICE_KK[i - 1] || Q_ADVICE_KK[0], evidence: {}, scoredAt: todayIso('20:00'), promptVersion: 'v1',
      },
    };
  }

  function salesApi(p, q) {
    if (p === '/api/tenant/sales/quality') return qualityFor(q);
    if (p === '/api/tenant/sales/summary') return salesSummary(q);
    if (p === '/api/tenant/sales/attention') return { crmType: IS_CRM ? 'bitrix24' : 'altegio', total: 16, items: S_LIST.map(function (r) { return Object.assign({}, r, { reasons: r.flags, waitMin: 120 }); }) };
    if (p === '/api/tenant/sales/conversations') return { crmType: IS_CRM ? 'bitrix24' : 'altegio', total: S_LIST.length, items: S_LIST, nextCursor: null };
    if (p.indexOf('/api/tenant/sales/conversation/') === 0) return conversationFor(decodeURIComponent(p.split('/').pop()));
    return null;
  }

  function tenantMe() {
    return {
      tenant: {
        id: 't1', slug: 'demo', name: IS_CRM ? 'Демо-школа' : 'Демо-салон', shortName: null,
        analyticsSince: DAY0, crmType: IS_CRM ? 'bitrix24' : 'altegio', avatarUrl: null,
      },
    };
  }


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
      R('d1', 'Айгерим', '+7 700 000 00 01', 'waiting', 'reply_now', 18, 18, true, 0,
        'Спросила, есть ли окошко на завтра к топ-мастеру на тотал блонд. Цена названа: 49 990 ₸.',
        ['ждёт ответа про свободное время'], 'Есть окошко на завтра к топ-мастеру?', 'А на завтра есть окошко к топ мастеру?',
        'Добрый день 🌷 Да, завтра у топ-мастера есть [12:00] и [16:30]. Тотал блонд — 49 990 ₸, цена фиксированная на любую длину. Какое время удобнее?',
        'Клиентка спрашивает про завтра — ответ в течение часа сильно повышает шанс записи.'),
      R('d2', 'Мадина', '+7 700 000 00 02', 'waiting', 'night_morning', 520, 520, false, 1,
        'Написала ночью: хочет исправить неудачное окрашивание, прислала фото волос.',
        ['боится снова испортить волосы'], 'Что можно сделать с моими волосами?', '[фото] Очень надо исправить волосы, что посоветуете?',
        'Доброе утро! Вы писали нам вечером про исправление цвета 🌷 Мастер посмотрит волосы на бесплатной консультации, сделает тест-прядь и назовёт точную цену. Сегодня есть [12:00] и [16:30] — записать вас?',
        'Ночная заявка: ответ по сути до 09:30 с окошками на сегодня возвращает вдвое чаще.'),
      R('d3', 'Динара', '+7 700 000 00 03', 'push', 'close_booking', 150, null, false, 2,
        'Выбрала VIP-мастера на субботу 11:00, ссылку на предоплату получила, чек не прислала.',
        ['не внесла предоплату'], null, 'Давайте на субботу в 11',
        'Подскажите, закрепляем за вами субботу 11:00 у VIP-мастера? 🤍 Предоплата 3 000 ₸ — это бронь мастера, она входит в стоимость и возвращается при переносе за 2 дня.',
        'Клиентка выбрала время — короткое напоминание с объяснением предоплаты обычно доводит до записи.'),
      R('d4', null, '+7 700 000 00 04', 'push', 'follow_up', 1380, null, false, 4,
        'Спросила цену мелирования, получила прайс, замолчала.',
        ['не поняла цену на свою длину'], null, 'Сколько стоит мелирование?',
        'Добрый день 🌷 Чтобы не гадать с ценой: подскажите длину волос и когда красились последний раз — скажу, какой вариант подойдёт именно вам. На этой неделе есть [среда 11:00] и [пятница 15:30] 🤍',
        'Повторное касание с конкретикой: 36% записей против 15% без касания.'),
      R('d5', 'Жанна', '+7 700 000 00 05', 'push', 'offer_alternative', 1500, null, false, 3,
        'Сказала «дорого, мне бы на 25». Хотела освежить цвет.',
        ['бюджет до 25 000 ₸'], null, 'Дорого, мне бы на 25',
        'Понимаю 🤍 Если хочется обновить цвет бережно к бюджету, можно сделать корни + тонирование — от 18 000 ₸ у мастера. Или прийти на бесплатную консультацию, мастер предложит этапы. Что вам ближе?',
        'На «дорого» лучше работает доступная альтернатива, а не тот же прайс.')
    ];
    return { items: all.filter(function (x) { return !ROP_DONE[x.id]; }), upcoming: 7, generatedAt: new Date().toISOString() };
  }

  // ── «Ночной ассистент 🌙» (GET /api/tenant/rop/night, POST …/feedback, …/send, …/settings): выдуманные ночные диалоги.
  // В демо ничего никуда не уходит: «Отправить клиенту» только помечает ответ отправленным в памяти страницы.
  var NT_STATE = { mode: 'dry', fb: {}, sent: {} };
  function ntKeyOf(ago) { return new Date(Date.now() + 5 * 3600000 - ago * 86400000).toISOString().slice(0, 10); }   // дата вечера ночи (Алматы)
  function ntAt(nightsAgo, h, m) { var k = ntKeyOf(nightsAgo + 1); return new Date(new Date(k + 'T' + (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m + ':00+05:00').getTime() + (h < 12 ? 86400000 : 0)).toISOString(); }
  var NT_DIALOGS = [
    { id: 'n1', ago: 0, name: 'Аружан', phone: '+7 700 000 00 11', booked: false, salon: null,
      client: [[23, 14, 'Здравствуйте! Сколько стоит airtouch на длинные волосы?'], [23, 15, 'И есть ли окошко на выходных?']],
      replies: [{ h: 23, m: 26, t: 'Добрый вечер 🌷 Я ассистент салона, пока администраторы отдыхают. Airtouch на длинные волосы — от 59 990 ₸, точную цену мастер скажет после консультации. Утром администратор пришлёт свободное время на выходные. Подскажите, какой день удобнее — суббота или воскресенье?' }] },
    { id: 'n2', ago: 0, name: 'Салтанат', phone: '+7 700 000 00 12', booked: true, salon: [9, 12, 'Доброе утро, Салтанат! Записали вас на субботу 11:00 к Жанар 🤍'],
      client: [[1, 40, 'Хочу на окрашивание корней в субботу утром'], [1, 52, 'К топ-мастеру если можно']],
      choice: 'сб 08.11 11:00 · Жанар Ж (топ-мастер) · ЖК Vega',
      replies: [{ h: 1, m: 51, t: 'Корни + тонирование у топ-мастера — от 23 000 ₸ 🌷 В субботу есть 11:00 у Жанар или 15:30 у Томирис — какое удобнее?', fb: 'good', offers: ['сб 08.11 11:00 · Жанар Ж (топ-мастер) · ЖК Vega', 'сб 08.11 15:30 · Томирис (топ-мастер) · ЖК «Центральный»'] },
        { h: 1, m: 53, t: 'Записала ваше пожелание: сб 08.11 11:00 у Жанар Ж (ЖК Vega). Утром администратор подтвердит запись и пришлёт ссылку на предоплату 🌷' }] },
    { id: 'n3', ago: 1, name: null, phone: '+7 700 000 00 13', booked: false, salon: [9, 40, 'Доброе утро! Да, конечно, мастер подберёт уход по вашему типу волос.'],
      client: [[22, 5, 'Волосы после осветления как солома, что делать?']],
      replies: [{ h: 22, m: 16, t: 'Добрый вечер 🌷 Я ассистент салона. Советую сделать кератин — это точно поможет!', fb: 'bad', cm: 'Не обещать результат, предложить консультацию мастера' }] },
    { id: 'n4', ago: 2, name: 'Дана', phone: '+7 700 000 00 14', booked: false, salon: null,
      client: [[21, 47, 'Добрый вечер, у вас есть стрижка горячими ножницами?']],
      replies: [{ h: 21, m: 58, t: 'Добрый вечер 🌷 Я ассистент салона. Да, стрижка горячими ножницами есть — от 14 990 ₸ в зависимости от длины. Утром администратор подскажет свободное время. Вам удобнее в будни или в выходные?' }] }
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
    if (p === '/api/tenant/rop/stats') return { period: {}, hints: 214, actions: { copied: 61, opened: 54, done: 47 }, worked: 58, replied: 33, booked: 17, bookedSum: 611880, usage: { calls: 0, costUsd: 0 } };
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
  function jsonResp(code, obj) {
    return Promise.resolve(new Response(JSON.stringify(obj), { status: code, headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
  }
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : ((input && input.url) || String(input || ''));
    // Курс валют: фиксированный 452 ₸/$ всем трём источникам шима, без запроса в сеть.
    if (url.indexOf('open.er-api.com') >= 0) return jsonResp(200, { result: 'success', rates: { KZT: RATE }, time_last_update_utc: 'Demo' });
    if (url.indexOf('currency-api') >= 0 || url.indexOf('cdn.jsdelivr.net') >= 0) return jsonResp(200, { date: 'demo', usd: { kzt: RATE } });
    if (url.indexOf('api.exchangerate.host') >= 0) return jsonResp(200, { date: 'demo', rates: { KZT: RATE } });

    var qi = url.indexOf('?');
    var p = qi >= 0 ? url.slice(0, qi) : url;
    var q = null;
    try { q = new URLSearchParams(qi >= 0 ? url.slice(qi + 1) : ''); } catch (e) { q = null; }

    if (p === '/api/tenant/me') return jsonResp(200, tenantMe());
    if (p === '/api/tenant/paraplan/summary') return jsonResp(200, null); // Параплан в демо не подключён: пусто, а не 404 в консоли
    if (p === '/api/tenant/cache/refresh') return jsonResp(200, { ok: true });
    if (/^\/d\/[^/]*\/login$/.test(p) || p === '/demo/login' || p === '/demo/crm/login') return jsonResp(200, { ok: true, name: IS_CRM ? 'Демо-школа' : 'Демо-салон' });
    // ИИ-РОП в демо салона; в /demo/crm/ (школа) раздела нет — салонные подсказки там не к месту
    if (p.indexOf('/api/tenant/rop/') === 0) { var rp = IS_CRM ? null : ropApi(p, init); return rp === null ? jsonResp(404, { error: 'not mocked', p: p }) : jsonResp(200, rp); }
    if (p.indexOf('/api/tenant/sales/') === 0) { var s = salesApi(p, q); return s === null ? jsonResp(404, { error: 'not mocked', p: p }) : jsonResp(200, s); }
    if (p === '/api/tenant/fb/insights') return jsonResp(200, { data: insights(q) });
    if (p === '/api/tenant/funnel') {
      var agg = {}, order = [];
      inRange(q).filter(function (r) { return !r.ad.src; }).forEach(function (r) { // сайт и TikTok идут мимо WhatsApp-переписок
        var id = r.ad.ad_id;
        if (!agg[id]) { agg[id] = { ad_id: id, ad_name: nmOf(r.ad).ad_name, conversations: 0 }; order.push(id); }
        agg[id].conversations += r.leads;
      });
      return jsonResp(200, { data: order.map(function (id) { return agg[id]; }) });
    }
    if (p === '/api/tenant/quiz-funnel') return jsonResp(200, { data: {} });
    if (p === '/api/tenant/tiktok/insights') { var td = ttInsights(q); return jsonResp(200, { count: td.length, data: td }); }
    // Классы кампаний — только значения настоящего сервера (whatsapp/site/other): по ним дашборд
    // ставит бейдж назначения и собирает фильтр «Сайт».
    if (p === '/api/tenant/fb/campaign-classes') return jsonResp(200, { classes: { c1: 'whatsapp', c2: 'other', c3: 'other', c4: 'site' } });
    if (p === '/api/tenant/tiktok-funnel') return jsonResp(200, ttFunnel(q));
    if (p === '/api/tenant/crm-leads') return jsonResp(200, crmLeads(q));
    if (p === '/api/tenant/fb/statuses') return jsonResp(200, { campaigns: { c1: 'ACTIVE', c2: 'ACTIVE', c3: 'ACTIVE', c4: 'ACTIVE' }, adsets: {}, ads: {} });
    // TikTok-кабинет активен: ярлык «TikTok: активен» рядом с FB и доступен фильтр «TikTok».
    if (p === '/api/tenant/accounts/health') return jsonResp(200, { fb: [{ id: 'act_1', name: CABINET, status: 1 }], tiktok: { status: 'STATUS_ENABLE', ok: true } });
    // Пиксель в демо подключён: 7 событий за период.
    if (p === '/api/tenant/capi/status') return jsonResp(200, { connected: true, pixel: '…4821', sent: { total: 7, byEvent: { Lead: 5, Purchase: 2 } }, lastSentAt: todayIso('09:12') });
    if (p === '/api/tenant/fb/creatives') {
      var data = {};
      (((q && q.get('ad_ids')) || '').split(',').filter(Boolean)).forEach(function (id) {
        data[id] = { title: 'Окрашивание с укладкой от 39 990 ₸', body: 'Запишитесь в WhatsApp: подберём время на этой неделе.', cta: 'WHATSAPP_MESSAGE', image: '/demo/creative-color.jpg' };
      });
      return jsonResp(200, { data: data });
    }
    // TikTok-креативы: id приходят без префикса tt_ (его снимает дашборд), картинка общая демо-стойки.
    if (p === '/api/tenant/tiktok/creatives') {
      var ttData = {};
      (((q && q.get('ad_ids')) || '').split(',').filter(Boolean)).forEach(function (id) {
        if (TT_CREA[id]) ttData[id] = Object.assign({ image: '/demo/creative-color.jpg' }, TT_CREA[id]);
      });
      return jsonResp(200, { data: ttData });
    }
    if (p.indexOf('/api/') === 0) return jsonResp(404, { error: 'not mocked', p: p });
    // Остальное (креатив-картинка, /brand/*) — по-настоящему, со статического демо-хоста.
    return realFetch(input, init);
  };
})();
