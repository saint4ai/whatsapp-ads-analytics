// ORBITA ADS ANALYTICS — clean rewrite with full metrics
// Tokens in Script Properties: AMO_TOKEN, FB_TOKEN

const CONFIG = {
  VERSION: '2026-04-29-evo-integration',

  AMO: {
    DOMAIN: 'orbita-edu.amocrm.ru',
    PAGE_LIMIT: 250,
    PAGE_DELAY_MS: 600,
    PIPELINE_DELAY_MS: 800,
    MAX_PAGES: 50,
    MAX_RETRIES: 4,
    BACKOFF_MS: 5000
  },

  FB: {
    API_VERSION: 'v19.0',
    ACCOUNTS: [
    { id: 'act_688536450091617', label: 'ORBITAKAZ3' },
    { id: 'act_1254961403085855', label: 'ORBITAKAZ4' }
  ],
    CHUNK_DAYS: 7,
    PAGE_LIMIT: 100,
    PAGE_DELAY_MS: 1500,
    CHUNK_DELAY_MS: 4000,
    MAX_PAGES: 30,
    MAX_RETRIES: 4,
    BACKOFF_MS: 8000,
    BANDWIDTH_BACKOFF_MS: 90000,
    INCLUDE_STATUSES: true
  },

  EXECUTION: {
    MAX_RUN_MS: 280000,
    CONTINUATION_DELAY_MS: 60000
  },

  PERIOD: {
    // 14 дней для incremental — у Orbita ~2.6k leads + ~4k sales за 30 дней,
    // что не помещается в 6-мин лимит Apps Script даже с continuation.
    // Полный refresh (30+ дней) — через runFullRefresh.
    // INCREMENTAL_DAYS=30 — hourly cron, укладывается за 4-5 мин (verified).
    // FULL_DAYS=30 — runFullRefresh = тому же объёму. ПРИЧИНА: continuation chain не
    // сохраняет промежуточные fbData/amoData, при каждой следующей итерации pipeline
    // начинается с нуля. 60+ дней при Apps Script 6-мин лимите архитектурно не
    // помещается — нужен chunked refactor с inter-chunk persistence (backlog).
    INCREMENTAL_DAYS: 7,
    FULL_DAYS: 30
  },

  USD_TO_KZT: 470,
  TIMEZONE: 'GMT+5',

  AMO_VALID_SOURCES: ['fb', 'ig'],

  // Источники Amo-лидов разнесены по категориям. paid → попадают в основную таблицу
  // per-ad/campaign (есть UTM); site → отдельная секция "Лиды с сайта" в Sheet (без ad_key);
  // organic/paid_other → пока отбрасываются.
  // НЕИЗВЕСТНЫЕ source-значения логируются в processAmoLeads_ для последующей настройки конфига.
  AMO_SOURCES: {
    paid: ['fb', 'ig',                      // CTWA / FB Ads (UTM tagged)
           'fblf',                          // Facebook Lead Form (medium=paid, campaign=ad_id)
           'platfig'],                      // Orbita paid-Instagram кампания (medium=Kids_LeadMagnet)
    site: ['site', 'web', 'lp', 'website',
           'website_form', 'form',
           'orbita-edu.example', 'orbita.example'],  // web-форма с лендинга
    organic: ['organic', 'direct',
              'whatsapp_organic', 'wa',
              // Orbita-specific organic — Instagram bio-link источники
              'inst_shapka', 'insta_shapka_kids', 'insta_shapka_os',
              'kids_shapka'],
    paid_other: ['google', 'yandex',
                 'tiktok', 'youtube',
                 'fn', 'an'],               // встречены редко, не идентифицированы; парковка чтобы не светиться unknown
  },

  UTM_FIELDS: {
    source: 2628603,
    medium: 2628605,
    campaign: 2628607,
    content: 2628609
  },

  PIPELINES: {
    7086054: {
      name: 'Казахский',
      qualifiedStatusIds: [60868846, 82830342, 66141998, 60121482, 60121486, 60868842, 142],
      qualifiedLossReasonIds: [5549183, 5549189, 5549193, 5549195, 5549199, 5549201],
      lossReasonFieldId: 2712507,
      wonStatusId: 142,
      lossStatusId: 143
    },
    8672530: {
      name: 'KIDS',
      qualifiedStatusIds: [79978774, 84249414, 70288306, 85015242, 80812514, 80812518, 142],
      qualifiedLossReasonIds: [5549183, 5549189, 5549193, 5549195, 5549199, 5549201],
      lossReasonFieldId: 2712507,
      wonStatusId: 142,
      lossStatusId: 143
    }
  },

  // Микросервис сквозной аналитики WhatsApp (Evolution + CTWA-атрибуция)
  // EVO_SERVICE_URL и EVO_SERVICE_API_KEY кладутся в Script Properties.
  // Для отключения интеграции — не задавать EVO_SERVICE_URL.
  EVO: {
    GROUP_BY: 'ad_name',
    TIMEOUT_MS: 30000
  },

  SHEET_NAME: 'Аналитика рекламы'
};

const META_COLUMNS = ['Campaign', 'AdSet', 'Ad', 'Campaign Status', 'AdSet Status', 'Ad Status', 'Channel', 'Воронка', 'Метрика'];
const META_COUNT = META_COLUMNS.length;

// ─────────── Точки входа ───────────

/**
 * Public entry point — вызывается из дашборда (google.script.run.runFetchAdsAnalytics)
 * И из daily-trigger (08:00 Asia/Almaty).
 * Возвращает {ok, message?, reason?, lastUpdate?, durationSec?, continued?} — структурированный
 * результат для frontend и для логирования триггер-исключений.
 */
function runFetchAdsAnalytics() {
  return runWithLock_(() => fetchAdsAnalytics_(false));
}
function runFullRefresh()  { return runWithLock_(() => fetchAdsAnalytics_(true)); }
function runWithStatuses() { return runWithLock_(() => { CONFIG.FB.INCLUDE_STATUSES = true; return fetchAdsAnalytics_(false); }); }

/**
 * Включает СЕГОДНЯ в окно. По умолчанию пайплайн идёт до вчера (FB Insights имеет лаг 24-72ч,
 * сегодняшние FB-метрики неполные). Этот режим запускают вручную когда нужны realtime
 * WhatsApp/Amo данные за сегодня — например только что подключили новый инстанс и хотим увидеть
 * сегодняшние CTWA-разговоры в дашборде.
 *
 * FB-spend за сегодня может быть занижен — это известный trade-off.
 */
function runIncludeToday() {
  return runWithLock_(() => fetchAdsAnalytics_(false, /* includeToday */ true));
}

/** Continuation-trigger callback. Под защитой того же лока чтобы не схлестнуться с manual run. */
function continueFetchAdsAnalytics_() {
  return runWithLock_(() => {
    const state = loadState_();
    if (!state) { Logger.log('Нет сохранённого состояния'); return { continued: false }; }
    return fetchAdsAnalytics_(state.fullRefresh);
  });
}

/**
 * Lock + try/catch wrapper. Защищает от concurrent runs (manual + cron одновременно).
 * Catch ошибки — Logger + email на owner-аккаунт (видно если триггер упал утром).
 */
function runWithLock_(fn) {
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(0)) {
    Logger.log('⏭ runFetchAdsAnalytics: уже идёт другой запуск (lock taken)');
    return { ok: false, reason: 'already_running', message: 'Уже идёт другой запуск (cron или другая вкладка). Попробуйте через минуту.' };
  }
  const t0 = Date.now();
  try {
    const result = fn() || {};
    const durationSec = Math.round((Date.now() - t0) / 1000);
    const lastUpdate = PropertiesService.getDocumentProperties().getProperty('lastUpdate');
    return { ok: true, durationSec, lastUpdate, continued: !!result.continued };
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    const stack = (err && err.stack) ? err.stack : '';
    Logger.log(`❌ runFetchAdsAnalytics упал: ${msg}\n${stack}`);
    // Email owner — для silent-failure алерта в утреннем cron
    try {
      const owner = Session.getEffectiveUser().getEmail();
      if (owner) {
        MailApp.sendEmail({
          to: owner,
          subject: '[ORBITA] runFetchAdsAnalytics упал',
          body: `Время: ${new Date().toISOString()}\nОшибка: ${msg}\n\nStack:\n${stack}\n\nДашборд: ` +
                `https://script.google.com/macros/s/${ScriptApp.getScriptId()}/exec`,
        });
      }
    } catch (mailErr) { Logger.log('Email failed: ' + mailErr); }
    return { ok: false, message: msg };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Установить hourly триггер: runIncludeToday запускается каждый час.
 * Это держит дашборд всегда актуальным — без нажатия «Обновить и пересобрать».
 * Идемпотентно: старые runFetchAdsAnalytics / runIncludeToday триггеры удаляются.
 *
 * Apps Script execution time limit = 6 мин на runIncludeToday → за глаза, runUpdate
 * в норме укладывается в ~3 мин. Если упрётся — встроенный continuation сам разделит.
 *
 * Quota: hourly × 24 = 24 прогона/сутки × ~3 мин = 72 мин/день из 360-мин дневного лимита.
 * UrlFetch quota: ~50 calls/прогон × 24 = 1200 calls/день из 20k. Безопасно.
 */
function installHourlyTrigger() {
  uninstallDailyTrigger();
  ScriptApp.newTrigger('runIncludeToday')
    .timeBased()
    .everyHours(1)
    .create();
  // Nightly cleanup в 03:00 Asia/Almaty: clearSheet + runIncludeToday. Это удаляет
  // ghost-rows от переименованных кампаний (Kids_PU_WA → Kids_PU_WA_AI → AI1) и
  // мёртвых ad'ов которые больше не возвращаются FB Insights в окне. Без этого
  // mergeIntoSheet_ накапливает мусор бесконечно.
  ScriptApp.newTrigger('runNightlyCleanup')
    .timeBased()
    .atHour(3)
    .nearMinute(0)
    .everyDays(1)
    .create();
  Logger.log('✅ Установлены triggers: hourly runIncludeToday + nightly runNightlyCleanup @ 03:00');
  listMyTriggers();
}

/**
 * Nightly cleanup: clearSheet + полный re-build через runIncludeToday.
 * Защита от накопления ghost-rows когда кампании переименовываются в FB
 * (campaign_name меняется → mergeIntoSheet_ создаёт новую row, старая остаётся).
 * Раз в сутки полный сброс гарантирует что в Sheet только актуальные данные.
 */
function runNightlyCleanup() {
  return runWithLock_(() => {
    Logger.log('⏰ Nightly cleanup: стираю Sheet и пересобираю с нуля');
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
    if (sheet) {
      const lastRow = sheet.getLastRow();
      if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).clear();
      Logger.log(`  Стёрто ${lastRow - 1} rows`);
    }
    return fetchAdsAnalytics_(false, /* includeToday */ true);
  });
}

/** Backwards-compat: старое имя оставлено как alias на hourly. */
function installDailyTrigger() {
  installHourlyTrigger();
}

/** Удалить все триггеры на runFetchAdsAnalytics И runIncludeToday. Continuation-триггеры не трогает. */
function uninstallDailyTrigger() {
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(t => {
    const h = t.getHandlerFunction();
    if (h === 'runFetchAdsAnalytics' || h === 'runIncludeToday' || h === 'runNightlyCleanup') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  Logger.log(`Удалено triggers (daily/hourly/nightly): ${removed}`);
}

/** Дамп всех project-триггеров — для отладки. */
function listMyTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  if (triggers.length === 0) { Logger.log('(нет триггеров)'); return; }
  triggers.forEach(t => {
    Logger.log(`  ${t.getHandlerFunction()} | source=${t.getTriggerSource()} | uid=${t.getUniqueId()}`);
  });
}

// ─────────── Главная функция ───────────

function fetchAdsAnalytics_(fullRefresh, includeToday) {
  assertTokens_();

  // Подтягиваем override CONFIG.PIPELINES из микросервиса (admin UI tab "Amo: квал-этапы").
  // Если admin сохранил конфиг через UI — добавляются новые пайплайны и/или перезаписываются
  // qualifiedStatusIds существующих. Без override CONFIG.PIPELINES остаётся как hardcoded.
  applyAmoConfigOverride_();

  // Self-install hourly trigger если ещё не стоит. Idempotent.
  // Триггер runIncludeToday × раз в час держит дашборд актуальным без ручных нажатий.
  // Старый daily runFetchAdsAnalytics триггер мигрируем (uninstall пере-install внутри).
  const triggers = ScriptApp.getProjectTriggers();
  const hasHourly = triggers.some(t =>
    t.getHandlerFunction() === 'runIncludeToday' && t.getEventType() === ScriptApp.EventType.CLOCK
  );
  const hasNightly = triggers.some(t =>
    t.getHandlerFunction() === 'runNightlyCleanup' && t.getEventType() === ScriptApp.EventType.CLOCK
  );
  const hasOldDaily = triggers.some(t => t.getHandlerFunction() === 'runFetchAdsAnalytics');
  if (!hasHourly || !hasNightly || hasOldDaily) {
    Logger.log('  ⚙ Triggers неполные — устанавливаю hourly + nightly');
    installHourlyTrigger();
  }

  const t0 = Date.now();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.SHEET_NAME) || ss.insertSheet(CONFIG.SHEET_NAME);

  // Окно: по умолчанию идёт до вчера (FB Insights имеет лаг). includeToday=true — включает сегодня
  // (для WhatsApp realtime данных, FB-spend за сегодня может быть занижен).
  const endDate = dateOnly_(new Date());
  if (!includeToday) endDate.setDate(endDate.getDate() - 1);

  const days = fullRefresh ? CONFIG.PERIOD.FULL_DAYS : CONFIG.PERIOD.INCREMENTAL_DAYS;
  const start = new Date(endDate);
  start.setDate(start.getDate() - (days - 1));

  Logger.log(`════ ${fullRefresh ? 'FULL' : 'INCREMENTAL'}${includeToday ? ' +TODAY' : ''} | ${fmt(start)} → ${fmt(endDate)} (${days}d) ════`);

  // Pre-save state + continuation-trigger ЗАРАНЕЕ для full-refresh (большие окна
  // 60+ дней могут быть жёстко прибиты Apps Script'ом по 6-мин лимиту до того
  // как сработает периодическая проверка MAX_RUN_MS. Если успешно завершимся —
  // clearState_ + removeContinuationTriggers_ в конце уберут.
  if (fullRefresh) {
    saveState_({ fullRefresh, includeToday, startedAt: t0 });
    scheduleContinuation_();
    Logger.log('  ⚙ Pre-save: state + continuation-trigger установлены на случай timeout');
  }

  const fbT0 = Date.now();
  const fbData = fetchFbInsights_(start, endDate);
  Logger.log(`FB Insights: ${Object.keys(fbData).length} adKeys, ${sec(Date.now() - fbT0)}s`);

  if (Date.now() - t0 > CONFIG.EXECUTION.MAX_RUN_MS) {
    saveState_({ fullRefresh });
    scheduleContinuation_();
    Logger.log('⏸ Время вышло после FB. Триггер на продолжение поставлен.');
    return { continued: true };
  }

  const amoT0 = Date.now();
  // Дедлайн для amo: t0 + MAX_RUN_MS. fetchAmoData_ внутри пропустит pipeline'ы если осталось <60с.
  // fbData передаём чтобы site-лиды (utm_source='site/web/...') которые имеют utm_content,
  // совпадающий с уникальным FB ad_name, мэтчились к этому ad'у в основной таблице
  // (получая spend-привязку для ROMI). См. processAmoLeads_ → site → adByName lookup.
  const amoData = fetchAmoData_(start, endDate, t0 + CONFIG.EXECUTION.MAX_RUN_MS, fbData);
  Logger.log(`Amo: ${Object.keys(amoData).length} adKeys, ${sec(Date.now() - amoT0)}s`);

  if (Date.now() - t0 > CONFIG.EXECUTION.MAX_RUN_MS) {
    saveState_({ fullRefresh });
    scheduleContinuation_();
    Logger.log('⏸ Время вышло после Amo. Триггер на продолжение поставлен.');
    return { continued: true };
  }

  // EVO микросервис: сквозная аналитика WhatsApp (CTWA-разговоры + продажи)
  // Не блокируем основной пайплайн если микросервис недоступен.
  const evoT0 = Date.now();
  const evoData = fetchEvoFunnelData_(start, endDate);
  Logger.log(`Evo: ${Object.keys(evoData).length} ad_names, ${sec(Date.now() - evoT0)}s`);

  if (CONFIG.FB.INCLUDE_STATUSES) {
    const stT0 = Date.now();
    enrichStatuses_(fbData);
    Logger.log(`FB statuses: ${sec(Date.now() - stT0)}s`);
  }

  const wT0 = Date.now();
  if (fullRefresh) {
    writeFull_(sheet, start, endDate, fbData, amoData, evoData);
  } else {
    mergeIntoSheet_(sheet, start, endDate, fbData, amoData, evoData);
  }
  Logger.log(`Sheet write: ${sec(Date.now() - wT0)}s`);

  clearState_();
  removeContinuationTriggers_();
  PropertiesService.getDocumentProperties().setProperty('lastUpdate', new Date().toISOString());
  Logger.log(`✅ Done in ${sec(Date.now() - t0)}s`);
  return { continued: false };
}

// ─────────── Facebook ───────────

function fetchFbInsights_(start, end) {
  const result = {};
  const fbToken = getFbToken_();
  const cfg = CONFIG.FB;

  for (const acc of cfg.ACCOUNTS) {
    let chunkStart = new Date(start);
    while (chunkStart <= end) {
      const chunkEnd = new Date(chunkStart);
      chunkEnd.setDate(chunkEnd.getDate() + cfg.CHUNK_DAYS - 1);
      if (chunkEnd > end) chunkEnd.setTime(end.getTime());

      Logger.log(`  FB chunk ${acc.label}: ${fmt(chunkStart)} → ${fmt(chunkEnd)}`);
      fetchFbChunk_(acc, chunkStart, chunkEnd, result, fbToken);

      Utilities.sleep(cfg.CHUNK_DELAY_MS);
      chunkStart = new Date(chunkEnd);
      chunkStart.setDate(chunkStart.getDate() + 1);
    }
  }

  // Резолвим channel (wa | site | unknown) для каждого ad_id через FB Graph creative.
  // Кеш в Script Properties на 24ч — не дёргаем FB Graph каждый run для тех же ad'ов.
  const adIds = [...new Set(Object.values(result).map(r => r.adId).filter(Boolean))];
  const channels = fetchAdChannels_(adIds, fbToken);
  Object.values(result).forEach(r => {
    r.channel = channels[r.adId] || 'unknown';
  });
  Logger.log(`  Channel-резолв: ${Object.keys(channels).length} ad'ов (wa=${Object.values(channels).filter(c => c === 'wa').length}, site=${Object.values(channels).filter(c => c === 'site').length}, unknown=${Object.values(channels).filter(c => c === 'unknown').length})`);

  return result;
}

/**
 * Определяет канал каждого ad'а (wa / site / unknown) через FB Graph creative.object_story_spec.
 * Кеширует результат на 24ч в DocumentProperties (key=`ch_${adId}`, value=`wa|site|unknown|TS`),
 * чтобы не дёргать FB Graph каждый run.
 *
 * Эвристика канала:
 * - link начинается с https://wa.me/ или https://api.whatsapp.com/ → 'wa'
 * - call_to_action.type === 'WHATSAPP_MESSAGE' → 'wa'
 * - destination_type === 'MESSAGING_WHATSAPP' → 'wa'
 * - object_story_spec нет / link отсутствует → 'unknown' (не кешируем чтобы попробовать ещё раз)
 * - иначе → 'site'
 */
function fetchAdChannels_(adIds, fbToken) {
  const result = {};
  if (!adIds.length) return result;

  const props = PropertiesService.getDocumentProperties();
  // 6h вместо 24h: если ad переименовали или поменяли CTA с site→wa, дашборд догонит
  // обновление в течение 6 часов вместо суток. На FB Graph rate-limit это безопасно
  // (50 ads/batch × 4 раз в день = ~10-20 batch/day).
  const TTL_MS = 6 * 60 * 60 * 1000;
  const now = Date.now();
  const toFetch = [];

  // 1. Cache lookup
  for (const id of adIds) {
    const cached = props.getProperty('ch_' + id);
    if (cached) {
      const [val, ts] = cached.split('|');
      if (val && ts && (now - Number(ts)) < TTL_MS && val !== 'unknown') {
        result[id] = val;
        continue;
      }
    }
    toFetch.push(id);
  }
  if (!toFetch.length) return result;

  // 2. Batch FB Graph (50 IDs per request — лимит ?ids=).
  // ВАЖНО: на v19.0 поле `destination_type` не доступно в combined ?ids= запросе (HTTP 400),
  // поэтому резолвим только по creative.object_story_spec.{link_data,video_data,photo_data}.link
  // и call_to_action.type.
  const cfg = CONFIG.FB;
  const fields = 'creative{object_story_spec,object_type}';
  const BATCH = 50;
  for (let i = 0; i < toFetch.length; i += BATCH) {
    const chunk = toFetch.slice(i, i + BATCH);
    const url = `https://graph.facebook.com/${cfg.API_VERSION}/?ids=${chunk.join(',')}` +
      `&fields=${encodeURIComponent(fields)}` +
      `&access_token=${encodeURIComponent(fbToken)}`;
    const payload = fetchWithRetry_(url, null, 'FB Channels', cfg);
    if (!payload) {
      // На фейле — все unknown, без кеширования (попробуем в следующий run)
      chunk.forEach(id => { result[id] = 'unknown'; });
      continue;
    }
    for (const id of chunk) {
      const ad = payload[id];
      const ch = detectAdChannel_(ad);
      result[id] = ch;
      // Кешируем только определённый ответ — unknown пробуем ещё раз позже
      if (ch !== 'unknown') {
        props.setProperty('ch_' + id, `${ch}|${now}`);
      }
    }
    Utilities.sleep(500);
  }
  return result;
}

function detectAdChannel_(ad) {
  if (!ad) return 'unknown';
  const spec = ad.creative?.object_story_spec;
  if (!spec) return 'unknown';
  // link_data / video_data / photo_data — где у FB лежит линк зависит от типа креатива
  const ld = spec.link_data || spec.video_data || spec.photo_data || {};
  const link = String(ld.link || '').toLowerCase();
  if (link.startsWith('https://wa.me/') || link.startsWith('https://api.whatsapp.com/')) return 'wa';
  if (link.includes('wa.me/') || link.includes('whatsapp.com/')) return 'wa';
  const ctaType = String(ld.call_to_action?.type || '').toUpperCase();
  if (ctaType === 'WHATSAPP_MESSAGE') return 'wa';
  if (link) return 'site';
  return 'unknown';
}

function fetchFbChunk_(account, chunkStart, chunkEnd, result, fbToken) {
  const cfg = CONFIG.FB;
  const timeRange = encodeURIComponent(JSON.stringify({ since: fmt(chunkStart), until: fmt(chunkEnd) }));
  const fields = 'date_start,spend,impressions,clicks,actions,campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name';
  // НЕ фильтруем по effective_status: FB по умолчанию отдаёт все ads со spend>0 в окне,
  // включая paused. Явный filtering (ACTIVE/PAUSED/...) наоборот ИСКЛЮЧАЛ ads в статусах
  // DISAPPROVED/WITH_ISSUES/etc — а у них тоже бывает spend в окне (если ad был активен,
  // потратил, и потом отклонён модерацией). Без фильтра — полная сумма spend.
  let url = `https://graph.facebook.com/${cfg.API_VERSION}/${account.id}/insights?` +
    `fields=${fields}&level=ad&time_range=${timeRange}&time_increment=1` +
    `&limit=${cfg.PAGE_LIMIT}&access_token=${encodeURIComponent(fbToken)}`;

  let pages = 0;

  while (url && pages < cfg.MAX_PAGES) {
    const payload = fetchWithRetry_(url, null, 'FB Insights', cfg);
    if (!payload) {
      Logger.log(`  ⚠ FB chunk ${fmt(chunkStart)}-${fmt(chunkEnd)} page ${pages + 1} skipped`);
      return;
    }

    for (const row of (payload.data || [])) {
      const key = makeAdKey_(row.campaign_name, row.adset_name, row.ad_name);
      if (!result[key]) {
        result[key] = {
          campaignId: row.campaign_id || '', campaign: row.campaign_name || '', campaignStatus: '',
          adsetId: row.adset_id || '',       adset: row.adset_name || '',       adsetStatus: '',
          adId: row.ad_id || '',             ad: row.ad_name || '',             adStatus: '',
          dailyStats: {}
        };
      }
      // FB-«Лиды» — суммируем разные типы action'ов:
      //  - lead — классические Lead Form ads
      //  - onsite_conversion.messaging_conversation_started_7d — старт WhatsApp/Messenger диалога с CTWA-объявления
      //  - onsite_conversion.messaging_first_reply — первое реальное сообщение клиента в WhatsApp/Messenger (опционально)
      //  - onsite_conversion.lead_grouped — групповой лид в новых типах кампаний
      // Это важно для WA-кампаний (KIDS_WA, Kids_PU_WA_AI*) у которых нет lead-форм, но есть CTWA-конверсии.
      const FB_LEAD_ACTION_TYPES = [
        'lead',
        'onsite_conversion.messaging_conversation_started_7d',
        'onsite_conversion.lead_grouped',
      ];
      let leadsValue = 0;
      for (const a of (row.actions || [])) {
        if (FB_LEAD_ACTION_TYPES.includes(a.action_type)) {
          leadsValue += Number(a.value) || 0;
        }
      }
      result[key].dailyStats[row.date_start] = {
        spend: Number(row.spend) || 0,
        impressions: Number(row.impressions) || 0,
        clicks: Number(row.clicks) || 0,
        leads: leadsValue,
      };
    }

    url = payload.paging?.next || null;
    pages++;
    if (url) Utilities.sleep(cfg.PAGE_DELAY_MS);
  }
}

function enrichStatuses_(fbData) {
  const fbToken = getFbToken_();
  const adIds = new Set(), adsetIds = new Set(), campaignIds = new Set();

  Object.values(fbData).forEach(item => {
    if (item.adId) adIds.add(item.adId);
    if (item.adsetId) adsetIds.add(item.adsetId);
    if (item.campaignId) campaignIds.add(item.campaignId);
  });

  const ads = fetchStatusesByIds_([...adIds], fbToken);
  const sets = fetchStatusesByIds_([...adsetIds], fbToken);
  const camps = fetchStatusesByIds_([...campaignIds], fbToken);

  Object.values(fbData).forEach(item => {
    item.adStatus = ads[item.adId] || '';
    item.adsetStatus = sets[item.adsetId] || '';
    item.campaignStatus = camps[item.campaignId] || '';
  });
}

function fetchStatusesByIds_(ids, fbToken) {
  const result = {};
  if (!ids.length) return result;

  const BATCH = 50;
  const cfg = CONFIG.FB;

  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const url = `https://graph.facebook.com/${cfg.API_VERSION}/?` +
      `ids=${encodeURIComponent(batch.join(','))}&fields=id,effective_status` +
      `&access_token=${encodeURIComponent(fbToken)}`;

    const payload = fetchWithRetry_(url, null, 'FB statuses', cfg);
    if (payload) {
      batch.forEach(id => {
        if (payload[id]) result[id] = payload[id].effective_status || '';
      });
    }
    Utilities.sleep(2000);
  }

  return result;
}

// ─────────── AmoCRM ───────────

function fetchAmoData_(start, end, deadlineTs, fbData) {
  const data = {};
  const siteData = {};  // pid → dateStr → {total, qualified, salesKzt, salesCount} — лиды с сайта без adKey
  const pipelineIds = Object.keys(CONFIG.PIPELINES).map(Number);

  // Обратный индекс ad_name → adKey для site-spend attribution. Для каждого ad_name
  // фиксируем список adKey'ов (campaign|||adset|||ad), которые с ним связаны.
  // Если ad_name уникален (1 adKey) — site-лид с utm_content=ad_name мэтчится к этому ad.
  // Если ad_name дублируется в нескольких кампаниях — НЕ мэтчим (неоднозначность),
  // лид падает в общий siteData.
  const adByName = {};
  for (const adKey of Object.keys(fbData || {})) {
    const ad = (fbData[adKey] && fbData[adKey].ad) || adKey.split('|||')[2];
    if (!ad) continue;
    if (!adByName[ad]) adByName[ad] = [];
    adByName[ad].push(adKey);
  }
  const bounds = {
    from: Math.floor(start.getTime() / 1000),
    to: Math.floor(end.getTime() / 1000) + 86399
  };

  for (const pid of pipelineIds) {
    // Time-budget guard: если до deadline осталось < 60с — пропускаем оставшиеся pipelines.
    // Continuation-trigger подберёт их в следующем тике.
    if (deadlineTs && Date.now() > deadlineTs - 60000) {
      Logger.log(`  ⏭ Amo pipeline ${pid} skipped — time budget low. Будет в continuation.`);
      continue;
    }

    Logger.log(`  Amo pipeline ${pid} (${CONFIG.PIPELINES[pid].name}): leads ...`);
    const leads = fetchAmoLeads_(pid, bounds.from, bounds.to, 'created_at', deadlineTs);
    Logger.log(`    leads: ${leads.length}`);
    processAmoLeads_(leads, data, 'lead', siteData, adByName);

    Utilities.sleep(CONFIG.AMO.PIPELINE_DELAY_MS);

    if (deadlineTs && Date.now() > deadlineTs - 60000) {
      Logger.log(`  ⏭ Amo pipeline ${pid} sales skipped — time budget low.`);
      continue;
    }

    Logger.log(`  Amo pipeline ${pid}: sales ...`);
    const sales = fetchAmoLeads_(pid, bounds.from, bounds.to, 'closed_at', deadlineTs);
    const wonSales = sales.filter(l => l.status_id === CONFIG.PIPELINES[pid].wonStatusId);
    Logger.log(`    sales: ${wonSales.length} / ${sales.length}`);
    processAmoLeads_(wonSales, data, 'sale', siteData, adByName);

    // Phase 4: публикуем события Amo в микросервис для CTWA-атрибуции к WhatsApp-разговорам.
    // Объединяем leads (created_at в окне) + sales (closed_at в окне) для покрытия:
    //   - qualified-переходов open-лидов (status стал qualified, лид ещё не закрыт)
    //   - won/lost закрытий
    // Дедуп по id чтобы не дублировать лидов которые попали в оба списка.
    const merged = new Map();
    for (const l of leads) merged.set(l.id, l);
    for (const l of sales) merged.set(l.id, l); // sales содержит более свежий status_id если меняли
    pushAmoClosesToEvo_(Array.from(merged.values()), CONFIG.PIPELINES[pid]);

    Utilities.sleep(CONFIG.AMO.PIPELINE_DELAY_MS);
  }

  // Старая контрактная форма — adKey-grouped data. siteData (per-pid лиды с сайта)
  // доступен через нерасширяемое свойство 'siteData' (Object.keys(data) его не выдаст).
  Object.defineProperty(data, 'siteData', { value: siteData, enumerable: false });
  return data;
}

function fetchAmoLeads_(pipelineId, from, to, dateField, deadlineTs) {
  const cfg = CONFIG.AMO;
  const amoToken = getAmoToken_();
  const all = [];
  let page = 1;

  while (page <= cfg.MAX_PAGES) {
    // Time-budget guard: если до глобального deadline осталось < 60с — выходим из пагинации.
    // Без этого Amo с 4000+ leads застревает в одной воронке и убивает execution time лимит,
    // и continuation-trigger даже не успевает поставиться (см. taskloss bug 2026-05-01).
    if (deadlineTs && Date.now() > deadlineTs - 60000) {
      Logger.log(`    ⏭ Amo pagination остановлена на page ${page}, leads=${all.length} — time budget низок`);
      break;
    }

    const url = `https://${cfg.DOMAIN}/api/v4/leads?` +
      `filter[${dateField}][from]=${from}&filter[${dateField}][to]=${to}` +
      `&filter[pipeline_id]=${pipelineId}&limit=${cfg.PAGE_LIMIT}&page=${page}` +
      `&with=custom_fields_values,contacts`;

    const payload = fetchWithRetry_(url, { Authorization: 'Bearer ' + amoToken }, 'Amo', cfg);
    if (!payload) break;

    const leads = payload._embedded?.leads || [];
    all.push(...leads);

    if (!payload._links?.next) break;
    page++;
    Utilities.sleep(cfg.PAGE_DELAY_MS);
  }

  return all;
}

/**
 * Категоризирует Amo source в одну из секций CONFIG.AMO_SOURCES.
 * Возвращает: 'paid' | 'site' | 'organic' | 'paid_other' | 'unknown'.
 * 'unknown' — источник пришёл, но не в одной из категорий → логировать чтобы дополнить config.
 */
function classifyAmoSource_(source) {
  if (!source) return 'unknown';
  const s = String(source).toLowerCase();
  const map = CONFIG.AMO_SOURCES || {};
  for (const [category, values] of Object.entries(map)) {
    if (values.includes(s)) return category;
  }
  return 'unknown';
}

function processAmoLeads_(leads, data, type, siteData, adByName) {
  const u = CONFIG.UTM_FIELDS;
  const unknownSources = new Set();
  let siteAttributed = 0;
  let siteFallback = 0;

  for (const lead of leads) {
    const fs = lead.custom_fields_values || [];
    const source   = getField_(fs, u.source).toLowerCase();
    const medium   = getField_(fs, u.medium);
    const campaign = getField_(fs, u.campaign);
    const content  = getField_(fs, u.content);

    const category = classifyAmoSource_(source);

    // Site-leads: пытаемся привязать к конкретному FB ad через utm_content (=ad_name).
    // Если utm_content уникален и матчится с FB ad_name — пишем в основную таблицу
    // как paid-лид (получая spend-привязку → корректный ROMI).
    // Иначе — fallback в общую site-секцию без ad_key.
    if (category === 'site' && siteData) {
      const pid = lead.pipeline_id;
      const dateStr = type === 'sale'
        ? Utilities.formatDate(new Date(lead.closed_at * 1000), CONFIG.TIMEZONE, 'yyyy-MM-dd')
        : Utilities.formatDate(new Date(lead.created_at * 1000), CONFIG.TIMEZONE, 'yyyy-MM-dd');

      // Site→ad attribution: utm_content есть И в FB Insights ровно 1 ad с таким именем
      const matches = (content && adByName && adByName[content]) || [];
      if (matches.length === 1) {
        const adKey = matches[0];
        if (!data[adKey]) data[adKey] = {};
        if (!data[adKey][pid]) data[adKey][pid] = {};
        if (!data[adKey][pid][dateStr]) {
          data[adKey][pid][dateStr] = { total: 0, qualified: 0, salesKzt: 0, salesCount: 0 };
        }
        const cell = data[adKey][pid][dateStr];
        if (type === 'lead') {
          cell.total++;
          if (isQualified_(lead)) cell.qualified++;
        } else {
          cell.salesKzt += Number(lead.price) || 0;
          cell.salesCount++;
        }
        siteAttributed++;
        continue;
      }

      // Fallback: либо utm_content пустой, либо ad_name неоднозначен (несколько кампаний с одним ad).
      // Пишем в общую site-секцию.
      if (!siteData[pid]) siteData[pid] = {};
      if (!siteData[pid][dateStr]) {
        siteData[pid][dateStr] = { total: 0, qualified: 0, salesKzt: 0, salesCount: 0 };
      }
      const sCell = siteData[pid][dateStr];
      if (type === 'lead') {
        sCell.total++;
        if (isQualified_(lead)) sCell.qualified++;
      } else {
        sCell.salesKzt += Number(lead.price) || 0;
        sCell.salesCount++;
      }
      siteFallback++;
      continue;
    }

    // Логируем неизвестные категории чтобы пользователь мог дополнить CONFIG.AMO_SOURCES
    if (category === 'unknown' && source) {
      unknownSources.add(source);
    }

    // Основная таблица — все paid-источники из AMO_SOURCES.paid (fb, ig, fblf, platfig, ...).
    // Раньше использовали AMO_VALID_SOURCES=['fb','ig'] — это отбрасывало fblf (Facebook
    // Lead Form) и platfig лиды. На ORBITA это ~970 лидов из Kids_LeadMagnet за 14d терялось.
    // Теперь категория 'paid' из classifyAmoSource_ — единый источник правды.
    if (category !== 'paid' || !medium || !campaign || !content) continue;

    const adKey = makeAdKey_(medium, campaign, content);
    const pid = lead.pipeline_id;
    const dateStr = type === 'sale'
      ? Utilities.formatDate(new Date(lead.closed_at * 1000), CONFIG.TIMEZONE, 'yyyy-MM-dd')
      : Utilities.formatDate(new Date(lead.created_at * 1000), CONFIG.TIMEZONE, 'yyyy-MM-dd');

    if (!data[adKey]) data[adKey] = {};
    if (!data[adKey][pid]) data[adKey][pid] = {};
    if (!data[adKey][pid][dateStr]) {
      data[adKey][pid][dateStr] = { total: 0, qualified: 0, salesKzt: 0, salesCount: 0 };
    }

    const cell = data[adKey][pid][dateStr];

    if (type === 'lead') {
      cell.total++;
      if (isQualified_(lead)) cell.qualified++;
    } else {
      cell.salesKzt += Number(lead.price) || 0;
      cell.salesCount++;
    }
  }

  // Сообщаем про неклассифицированные source-значения. Если что-то накопилось —
  // нужно добавить в CONFIG.AMO_SOURCES (paid/site/organic/paid_other).
  if (unknownSources.size > 0) {
    Logger.log(`  ⚠ Amo source без категории (${unknownSources.size}): ${[...unknownSources].slice(0, 10).join(', ')} — добавь в CONFIG.AMO_SOURCES`);
  }
  if (siteAttributed + siteFallback > 0) {
    Logger.log(`  Site→ad attribution: ${siteAttributed} привязано к FB ad'у через utm_content, ${siteFallback} в общий siteData (нет матча)`);
  }
}

// ─────────── Amo config override из микросервиса ───────────

/**
 * Тянет конфигурацию qualified-этапов из микросервиса (что admin отметил в UI «Amo: квал-этапы»)
 * и мерджит в CONFIG.PIPELINES в runtime.
 *
 * Если EVO_SERVICE_URL не задан / endpoint ответил не-200 — тихо пропускаем (default остаётся).
 * Если override содержит pipeline которого нет в hardcoded CONFIG.PIPELINES — добавляем его
 * со всеми нужными полями (qualifiedLossReasonIds=[] по дефолту, won/loss из override).
 */
function applyAmoConfigOverride_() {
  const props = PropertiesService.getScriptProperties();
  const docProps = PropertiesService.getDocumentProperties();
  const url = props.getProperty('EVO_SERVICE_URL');
  const apiKey = props.getProperty('EVO_SERVICE_API_KEY');
  if (!url || !apiKey) {
    docProps.setProperty('lastAmoConfigError', JSON.stringify({
      at: new Date().toISOString(),
      reason: 'EVO_SERVICE_URL/EVO_SERVICE_API_KEY not set',
    }));
    return;
  }

  try {
    const resp = UrlFetchApp.fetch(`${url.replace(/\/$/, '')}/api/external/amo/config`, {
      method: 'get',
      headers: { 'X-API-Key': apiKey },
      muteHttpExceptions: true,
      timeout: 5000,
    });
    if (resp.getResponseCode() !== 200) {
      const reason = `Amo config HTTP ${resp.getResponseCode()}`;
      Logger.log('  ' + reason);
      docProps.setProperty('lastAmoConfigError', JSON.stringify({ at: new Date().toISOString(), reason }));
      return;
    }
    docProps.deleteProperty('lastAmoConfigError');
    const data = JSON.parse(resp.getContentText());
    const overrides = data.pipelines || {};
    const pids = Object.keys(overrides);
    if (!pids.length) {
      Logger.log('  Amo config override: пустой (admin ещё не настраивал) — оставляем hardcoded CONFIG.PIPELINES');
      return;
    }

    let added = 0, updated = 0;
    for (const pid of pids) {
      const ov = overrides[pid];
      const numPid = Number(pid);
      const existing = CONFIG.PIPELINES[numPid];
      if (existing) {
        // Перезаписываем только то что прислал админ
        if (Array.isArray(ov.qualifiedStatusIds)) existing.qualifiedStatusIds = ov.qualifiedStatusIds;
        if (typeof ov.wonStatusId === 'number')   existing.wonStatusId = ov.wonStatusId;
        if (typeof ov.lossStatusId === 'number')  existing.lossStatusId = ov.lossStatusId;
        updated++;
      } else {
        // Новый пайплайн — добавляем целиком. qualifiedLossReasonIds оставляем пустым
        // (нет UI для loss-reasons; если нужно — расширим позже).
        CONFIG.PIPELINES[numPid] = {
          name: ov.name || `Pipeline ${pid}`,
          qualifiedStatusIds: Array.isArray(ov.qualifiedStatusIds) ? ov.qualifiedStatusIds : [],
          qualifiedLossReasonIds: [],
          lossReasonFieldId: null,
          wonStatusId: typeof ov.wonStatusId === 'number' ? ov.wonStatusId : 142,
          lossStatusId: typeof ov.lossStatusId === 'number' ? ov.lossStatusId : 143,
        };
        added++;
      }
    }
    Logger.log(`  Amo config override applied: ${updated} updated, ${added} new pipelines`);
  } catch (e) {
    Logger.log(`  Amo config override error (ignored): ${e.message}`);
    docProps.setProperty('lastAmoConfigError', JSON.stringify({
      at: new Date().toISOString(),
      reason: `network/parse: ${e.message}`,
    }));
  }
}

// ─────────── Evolution Microservice (CTWA-аналитика WhatsApp) ───────────

/**
 * Тянет агрегаты сквозной аналитики из микросервиса.
 * Возвращает { adNameKey: { conversations, replied, ttfr_sec, sales_count, sales_kzt, leads, qualified } }
 * где adNameKey — это значение поля ad_name (то же что utm_content в Amo, и Ad name в FB),
 * чтобы матчиться с buildRows_ через FB metadata.
 *
 * Если микросервис не настроен или недоступен — возвращает пустой объект, основной пайплайн продолжается.
 */
function fetchEvoFunnelData_(start, end) {
  const props = PropertiesService.getScriptProperties();
  const docProps = PropertiesService.getDocumentProperties();
  const url = props.getProperty('EVO_SERVICE_URL');
  const apiKey = props.getProperty('EVO_SERVICE_API_KEY');
  if (!url || !apiKey) {
    Logger.log('  EVO: EVO_SERVICE_URL/EVO_SERVICE_API_KEY не заданы в Script Properties — пропускаем');
    docProps.setProperty('lastEvoError', JSON.stringify({
      at: new Date().toISOString(),
      reason: 'EVO_SERVICE_URL/EVO_SERVICE_API_KEY not set in Script Properties',
    }));
    return {};
  }

  // daily=1 — микросервис вернёт per-day breakdown, чтобы избежать "первый день получает всё"
  // искажения per-day ROMI. См. external.ts /api/external/funnel.
  const fullUrl = `${url.replace(/\/$/, '')}/api/external/funnel?from=${fmt(start)}&to=${fmt(end)}&group_by=${CONFIG.EVO.GROUP_BY}&daily=1`;
  try {
    const resp = UrlFetchApp.fetch(fullUrl, {
      method: 'get',
      headers: { 'X-API-Key': apiKey },
      muteHttpExceptions: true,
      timeout: CONFIG.EVO.TIMEOUT_MS
    });
    const code = resp.getResponseCode();
    if (code !== 200) {
      const reason = `EVO HTTP ${code}: ${resp.getContentText().slice(0, 200)}`;
      Logger.log('  ' + reason);
      docProps.setProperty('lastEvoError', JSON.stringify({ at: new Date().toISOString(), reason }));
      return {};
    }
    // Успех — стираем lastEvoError если был
    docProps.deleteProperty('lastEvoError');
    const payload = JSON.parse(resp.getContentText());
    const result = {};
    for (const row of (payload.rows || [])) {
      // Ключ — ad_name (если есть), иначе ad_id. Совпадает с тем как FB-метаданные приходят в buildRows_.
      const key = row.ad_name || row.ad_id || '';
      if (!key) continue;
      // daily — per-day breakdown { date → {conversations, replied, qualified, sales_count, sales_kzt} }
      // Объединяем как Map для O(1) lookup в buildRows_.
      const dailyMap = {};
      for (const d of (row.daily || [])) {
        dailyMap[d.date] = {
          conversations: Number(d.conversations) || 0,
          replied: Number(d.replied) || 0,
          qualified: Number(d.qualified) || 0,
          sales_count: Number(d.sales_count) || 0,
          sales_kzt: Number(d.sales_kzt) || 0,
        };
      }
      result[key] = {
        conversations: Number(row.conversations) || 0,
        replied: Number(row.replied) || 0,
        ttfr_sec: row.ttfr_sec == null ? null : Number(row.ttfr_sec),
        leads: Number(row.leads) || 0,
        qualified: Number(row.qualified) || 0,
        sales_count: Number(row.sales_count) || 0,
        sales_kzt: Number(row.sales_kzt) || 0,
        // Meta для orphan-рендера в buildRows_
        ad_id: row.ad_id || null,
        ad_name: row.ad_name || null,
        adset: row.adset || null,
        campaign: row.campaign || null,
        creative: row.creative || null,
        // Per-day breakdown для корректного daily ROMI
        daily: dailyMap,
      };
    }
    return result;
  } catch (e) {
    Logger.log(`  EVO fetch error: ${e.message}`);
    docProps.setProperty('lastEvoError', JSON.stringify({
      at: new Date().toISOString(),
      reason: `network/parse: ${e.message}`,
    }));
    return {};
  }
}

/**
 * Phase 4: публикация Amo-событий в микросервис.
 * Принимает leads (открытые + закрытые) и шлёт события с тремя флагами:
 *   - is_qualified: lead в любом qualified-статусе pipelinе'а (этап квал-лида)
 *   - is_won: lead.status_id === wonStatusId (продажа)
 *   - is_lost: lead.status_id === lossStatusId (отказ)
 *
 * Микросервис матчит на Conversation по amo_lead_id → ctwa_clid → phone (fallback)
 * и пишет qualifiedAt (first-time only) и/или saleCompleted в Conversation.
 *
 * Без Script Properties или без CTWA-источника — no-op.
 * Один HTTP-запрос на все события — критично для 6-минутного лимита Apps Script.
 *
 * Имя оставлено `pushAmoClosesToEvo_` для обратной совместимости с вызывающим кодом.
 */
function pushAmoClosesToEvo_(leads, pipelineCfg) {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('EVO_SERVICE_URL');
  const apiKey = props.getProperty('EVO_SERVICE_API_KEY');
  if (!url || !apiKey) return;

  // ВАЖНО: source-фильтр здесь СНЯТ. Шлём ВСЕ закрытые/квалифицированные сделки в микросервис
  // независимо от Amo source (fb/ig/site/google/organic — всё). Это нужно для CTWA-attribution
  // workflow: если у клиента БЫЛ WhatsApp-разговор — даже если в Amo он зашёл с сайта/google —
  // окупаемость креатива WhatsApp засчитается через phone-matching на стороне микросервиса.
  // Микросервис матчит по amo_lead_id → ctwa_clid → phone fallback. Если CTWA-Conversation
  // нет — no_match (тихо). Funnel endpoint показывает revenue только для conversations с sourceAdId,
  // т.е. organic-чаты не попадут в неверную атрибуцию.
  // UTM-flow в основной таблице (processAmoLeads_) НЕ затронут — там свой фильтр по source ['fb','ig'].
  if (!leads.length) return;

  const phoneByContactId = fetchPhonesForLeads_(leads);
  const qualifiedSet = new Set(pipelineCfg.qualifiedStatusIds || []);

  // Собираем массив событий: только если хоть один из трёх флагов true И есть phone
  const events = [];
  for (const lead of leads) {
    const isWon = lead.status_id === pipelineCfg.wonStatusId;
    const isLost = lead.status_id === pipelineCfg.lossStatusId;
    const isQualified = qualifiedSet.has(lead.status_id);
    if (!isWon && !isLost && !isQualified) continue;

    const mainContact = (lead._embedded?.contacts || []).find(c => c.is_main)
                     || (lead._embedded?.contacts || [])[0];
    const phone = mainContact ? phoneByContactId.get(mainContact.id) : null;
    if (!phone) continue;

    // occurred_at: closed_at для won/lost, updated_at для qualified без закрытия.
    // Падаем на created_at если ничего из перечисленного нет.
    const ts = (isWon || isLost) ? lead.closed_at
             : (lead.updated_at || lead.created_at);

    events.push({
      amo_lead_id: String(lead.id),
      amo_pipeline_id: lead.pipeline_id,
      amo_status_id: lead.status_id,
      is_qualified: isQualified,
      qualified_status_id: isQualified ? lead.status_id : undefined,
      is_won: isWon,
      is_lost: isLost,
      amount: Number(lead.price) || 0,
      currency: 'KZT',
      phone: phone,
      occurred_at: ts ? new Date(ts * 1000).toISOString() : new Date().toISOString(),
    });
  }
  if (!events.length) {
    Logger.log(`  EVO push: 0 events (из ${leads.length} leads — нет phone или не в won/lost/qualified)`);
    return;
  }

  // Backend принимает до 1000 событий за раз. Бьём на чанки на всякий случай.
  const CHUNK_SIZE = 500;
  let totalMatched = 0, totalNoMatch = 0, totalErrors = 0;

  for (let i = 0; i < events.length; i += CHUNK_SIZE) {
    const chunk = events.slice(i, i + CHUNK_SIZE);
    try {
      const resp = UrlFetchApp.fetch(`${url.replace(/\/$/, '')}/api/external/amo/lead-events`, {
        method: 'post',
        contentType: 'application/json',
        headers: { 'X-API-Key': apiKey },
        payload: JSON.stringify({ events: chunk }),
        muteHttpExceptions: true,
        timeout: CONFIG.EVO?.TIMEOUT_MS || 30000,
      });
      const code = resp.getResponseCode();
      if (code !== 200) {
        totalErrors += chunk.length;
        Logger.log(`  EVO batch HTTP ${code}: ${resp.getContentText().slice(0, 200)}`);
        continue;
      }
      const data = JSON.parse(resp.getContentText());
      totalMatched += Number(data.matched) || 0;
      totalNoMatch += Number(data.no_match) || 0;
      totalErrors  += Number(data.errors) || 0;
    } catch (e) {
      totalErrors += chunk.length;
      Logger.log(`  EVO batch error: ${e.message}`);
    }
  }

  Logger.log(`  EVO push: ${totalMatched} matched, ${totalNoMatch} no_match, ${totalErrors} errors (из ${events.length} событий)`);
}

/**
 * Подтянуть телефоны контактов пачкой (50 за запрос — лимит Amo).
 * Возвращает Map<contactId, phoneE164>.
 */
function fetchPhonesForLeads_(leads) {
  const contactIds = new Set();
  for (const lead of leads) {
    const cs = lead._embedded?.contacts || [];
    const main = cs.find(c => c.is_main) || cs[0];
    if (main?.id) contactIds.add(main.id);
  }
  const phoneByContactId = new Map();
  if (!contactIds.size) return phoneByContactId;

  const cfg = CONFIG.AMO;
  const amoToken = getAmoToken_();
  const ids = Array.from(contactIds);

  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const params = batch.map(id => `filter[id][]=${id}`).join('&');
    const url = `https://${cfg.DOMAIN}/api/v4/contacts?${params}&with=custom_fields_values&limit=250`;
    const payload = fetchWithRetry_(url, { Authorization: 'Bearer ' + amoToken }, 'Amo', cfg);
    if (!payload) continue;
    for (const c of (payload._embedded?.contacts || [])) {
      const phoneField = (c.custom_fields_values || []).find(f => f.field_code === 'PHONE');
      const phone = phoneField?.values?.[0]?.value;
      if (phone) phoneByContactId.set(c.id, phone);
    }
    if (i + 50 < ids.length) Utilities.sleep(cfg.PAGE_DELAY_MS);
  }

  return phoneByContactId;
}

function isQualified_(lead) {
  const cfg = CONFIG.PIPELINES[lead.pipeline_id];
  if (!cfg) return false;
  if (cfg.qualifiedStatusIds.includes(lead.status_id)) return true;
  if (lead.status_id === cfg.lossStatusId && cfg.lossReasonFieldId) {
    const f = (lead.custom_fields_values || []).find(x => x.field_id === cfg.lossReasonFieldId);
    const enumId = f?.values?.[0]?.enum_id || null;
    return cfg.qualifiedLossReasonIds.includes(enumId);
  }
  return false;
}

// ─────────── Универсальный fetch с retry ───────────

function fetchWithRetry_(url, headers, label, cfg) {
  for (let attempt = 1; attempt <= cfg.MAX_RETRIES; attempt++) {
    try {
      const opts = { muteHttpExceptions: true };
      if (headers) opts.headers = headers;

      const resp = UrlFetchApp.fetch(url, opts);
      const code = resp.getResponseCode();
      const body = resp.getContentText();

      if (code === 200) {
        return JSON.parse(body);
      }

      if (code === 204) return { _embedded: { leads: [] } };

      const isBandwidth = body.includes('Bandwidth quota exceeded') || body.includes('User request limit reached');
      const retryable = code === 429 || code === 500 || code === 502 || code === 503 || isBandwidth;

      if (!retryable) {
        Logger.log(`  ${label} HTTP ${code}: ${body.slice(0, 200)}`);
        return null;
      }

      const baseDelay = isBandwidth ? (cfg.BANDWIDTH_BACKOFF_MS || cfg.BACKOFF_MS * 4) : cfg.BACKOFF_MS;
      const delay = baseDelay * Math.pow(2, attempt - 1);
      Logger.log(`  ${label} retry ${attempt}/${cfg.MAX_RETRIES} ${isBandwidth ? 'BW' : 'HTTP'+code}, sleep ${sec(delay)}s`);
      Utilities.sleep(delay);
    } catch (e) {
      const msg = String(e.message || e);
      const isBandwidth = msg.includes('Bandwidth quota exceeded');
      const baseDelay = isBandwidth ? (cfg.BANDWIDTH_BACKOFF_MS || cfg.BACKOFF_MS * 4) : cfg.BACKOFF_MS;
      const delay = baseDelay * Math.pow(2, attempt - 1);
      Logger.log(`  ${label} error ${attempt}/${cfg.MAX_RETRIES}: ${msg.slice(0, 150)}, sleep ${sec(delay)}s`);
      if (attempt === cfg.MAX_RETRIES) return null;
      Utilities.sleep(delay);
    }
  }
  return null;
}

// ─────────── Запись в таблицу ───────────

function writeFull_(sheet, start, end, fbData, amoData, evoData) {
  sheet.clear();

  const headers = [...META_COLUMNS];
  const isoDates = [];
  const cur = new Date(start);
  while (cur <= end) {
    isoDates.push(fmt(cur));
    headers.push(fmtRu(cur));
    cur.setDate(cur.getDate() + 1);
  }

  const rows = buildRows_(fbData, amoData, isoDates, evoData || {});
  rows.unshift(headers);

  sheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
  sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#f0f0f0');
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(META_COUNT);

  Logger.log(`  Written: ${rows.length - 1} rows`);
}

function mergeIntoSheet_(sheet, start, end, fbData, amoData, evoData) {
  if (sheet.getLastRow() < 2) {
    Logger.log('  Sheet empty, full write');
    writeFull_(sheet, start, end, fbData, amoData, evoData);
    return;
  }

  let allValues = sheet.getDataRange().getValues();
  let oldHeaders = allValues[0].map(String);
  // Миграция: если на листе нет колонки 'Channel' — вставляем её в позицию 6 во все строки.
  // Старый формат: [Campaign, AdSet, Ad, CampStatus, AdSetStatus, AdStatus, Воронка, Метрика, ...dates]
  // Новый формат: [..., AdStatus, Channel, Воронка, Метрика, ...dates]. Без миграции merge сдвинул бы метрики.
  if (oldHeaders.indexOf('Channel') < 0) {
    Logger.log('  Migration: вставляю Channel колонку в legacy Sheet');
    allValues = allValues.map(row => {
      const out = [...row];
      out.splice(6, 0, '');
      return out;
    });
    allValues[0][6] = 'Channel';
    oldHeaders = allValues[0].map(String);
  }
  const oldDateLabels = oldHeaders.slice(META_COUNT);

  const updateDates = [];
  const cur = new Date(start);
  while (cur <= end) {
    updateDates.push({ iso: fmt(cur), label: fmtRu(cur) });
    cur.setDate(cur.getDate() + 1);
  }

  const allLabelsSet = new Set([...oldDateLabels, ...updateDates.map(d => d.label)]);
  const allLabels = [...allLabelsSet]
    .filter(l => /^\d{2}\.\d{2}\.\d{4}$/.test(l))
    .sort((a, b) => parseRuLabel_(a) - parseRuLabel_(b));

  const newHeaders = [...oldHeaders.slice(0, META_COUNT), ...allLabels];

  const oldRows = new Map();
  for (let i = 1; i < allValues.length; i++) {
    const r = allValues[i];
    if (!r[0] && !r[1] && !r[2]) continue;
    oldRows.set(makeRowKey_(r[0], r[1], r[2], r[7], r[8]), r);
  }

  const newRows = buildRows_(fbData, amoData, updateDates.map(d => d.iso), evoData || {});
  const newByKey = new Map();
  for (const r of newRows) {
    newByKey.set(makeRowKey_(r[0], r[1], r[2], r[7], r[8]), r);
  }

  // Orphan-dedup: если в newByKey есть «настоящая» row с meta=[Camp,AdSet,Ad,...] — удаляем
  // соответствующую orphan-row из oldRows с meta=['—','—',Ad,...]. Это защищает от дубликатов
  // когда FB Insights догнал свежий ad после первоначального orphan-рендера.
  // Ad считаем тем же если ad_name (META[2]) совпадает И первый row — настоящий, второй — orphan.
  const newAdNames = new Map(); // ad_name → true (есть настоящая row)
  for (const r of newRows) {
    if (r[0] && r[0] !== '—' && r[2]) newAdNames.set(r[2], true);
  }
  const orphanKeysToRemove = [];
  for (const [k, r] of oldRows) {
    const isOrphanRow = (r[0] === '—' || r[0] === '-') && r[2] && newAdNames.has(r[2]);
    if (isOrphanRow) orphanKeysToRemove.push(k);
  }
  if (orphanKeysToRemove.length) {
    Logger.log(`  Orphan-dedup: убираю ${orphanKeysToRemove.length} устаревших orphan-rows (FB Insights догнал)`);
    for (const k of orphanKeysToRemove) oldRows.delete(k);
  }

  const allKeys = new Set([...oldRows.keys(), ...newByKey.keys()]);
  const final = [newHeaders];

  for (const key of allKeys) {
    const oldRow = oldRows.get(key);
    const newRow = newByKey.get(key);
    const meta = (newRow || oldRow).slice(0, META_COUNT);

    if (oldRow && newRow) {
      meta[3] = newRow[3] || oldRow[3];
      meta[4] = newRow[4] || oldRow[4];
      meta[5] = newRow[5] || oldRow[5];
      // Channel: prefer new value when resolved, иначе сохраняем старый
      // (FB Graph мог временно не ответить — не теряем известный канал)
      meta[6] = (newRow[6] && newRow[6] !== 'unknown') ? newRow[6] : (oldRow[6] || newRow[6] || 'unknown');
    }

    const row = [...meta];
    for (const label of allLabels) {
      const updateIdx = updateDates.findIndex(d => d.label === label);
      const inUpdateWindow = updateIdx >= 0;
      if (newRow && inUpdateWindow) {
        row.push(Number(newRow[META_COUNT + updateIdx]) || 0);
      } else if (inUpdateWindow) {
        // Дата В окне обновления, но в новых данных этого row нет → значит данных больше нет
        // (например, conversation выпал из cohort'а или был перезаписан). Кладём 0, не stale.
        row.push(0);
      } else if (oldRow) {
        // Дата ВНЕ окна обновления → сохраняем исторические данные
        const oldIdx = oldHeaders.indexOf(label);
        row.push(oldIdx >= 0 ? Number(oldRow[oldIdx]) || 0 : 0);
      } else {
        row.push(0);
      }
    }
    final.push(row);
  }

  const dataRows = final.slice(1).sort((a, b) => {
    for (let i = 0; i < META_COUNT; i++) {
      const c = String(a[i]).localeCompare(String(b[i]), 'ru');
      if (c !== 0) return c;
    }
    return 0;
  });

  const out = [final[0], ...dataRows];

  sheet.clear();
  sheet.getRange(1, 1, out.length, out[0].length).setValues(out);
  sheet.getRange(1, 1, 1, out[0].length).setFontWeight('bold').setBackground('#f0f0f0');
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(META_COUNT);

  Logger.log(`  Merged: ${out.length - 1} rows, ${allLabels.length} dates`);
}

function buildRows_(fbData, amoData, isoDates, evoData) {
  evoData = evoData || {};
  const adKeys = [...new Set([...Object.keys(fbData), ...Object.keys(amoData)])];
  const pipelineIds = Object.keys(CONFIG.PIPELINES)
    .sort((a, b) => CONFIG.PIPELINES[a].name.localeCompare(CONFIG.PIPELINES[b].name, 'ru'));

  const rows = [];

  for (const adKey of adKeys) {
    const fb = fbData[adKey];
    const [fbCamp, fbAdset, fbAd] = adKey.split('|||');
    const adName = fb?.ad || fbAd;
    // Channel: FB Graph creative.cta_type → 'wa' / 'site'. Но для paused-кампаний
    // FB Graph иногда не возвращает cta_type → channel='unknown'. Хотя через этот ad
    // фактически пришли CTWA-разговоры (есть в evoData из микросервиса). Override:
    // если evoData содержит реальные WA-разговоры по этому ad_name — channel точно 'wa'.
    const evoForAd = evoData[adName];
    const hasWaTraffic = evoForAd && (
      (evoForAd.conversations || 0) > 0 ||
      (evoForAd.replied || 0) > 0 ||
      (evoForAd.qualified || 0) > 0 ||
      (evoForAd.sales_count || 0) > 0
    );
    const channel = hasWaTraffic ? 'wa' : (fb?.channel || 'unknown');
    const meta = [
      fb?.campaign || fbCamp,
      fb?.adset || fbAdset,
      adName,
      fb?.campaignStatus || '',
      fb?.adsetStatus || '',
      fb?.adStatus || '',
      channel
    ];

    const spendRow = [...meta, '-', 'Траты FB'];
    const impressionsRow = [...meta, '-', 'Показы FB'];
    const clicksRow = [...meta, '-', 'Клики FB'];
    const leadsFbRow = [...meta, '-', 'Лиды FB'];

    for (const date of isoDates) {
      const day = fb?.dailyStats?.[date];
      spendRow.push(day?.spend || 0);
      impressionsRow.push(day?.impressions || 0);
      clicksRow.push(day?.clicks || 0);
      leadsFbRow.push(day?.leads || 0);
    }
    rows.push(spendRow, impressionsRow, clicksRow, leadsFbRow);

    // WhatsApp / Evolution метрики per-day. Микросервис теперь отдаёт daily-breakdown
    // в evo.daily[YYYY-MM-DD] (если daily=1 в запросе). Это убирает искажение «вся выручка
    // в первый день окна». TTFR — единый период-агрегат (per-day усреднение бессмысленно).
    const evo = evoData[adName];
    if (evo && (evo.conversations > 0 || evo.replied > 0 || evo.sales_count > 0 || evo.qualified > 0)) {
      const waConvRow     = [...meta, '-', 'WA-разговоры'];
      const waReplRow     = [...meta, '-', 'WA-ответили'];
      const waTtfrRow     = [...meta, '-', 'WA-TTFR сек'];
      const waQualRow     = [...meta, '-', 'WA-квал лиды'];
      const waSalesRow    = [...meta, '-', 'WA-Продажи KZT'];
      const waSalesCntRow = [...meta, '-', 'WA-Кол-во продаж'];

      const daily = evo.daily || {};
      isoDates.forEach((iso, i) => {
        const d = daily[iso];
        waConvRow.push(d?.conversations || 0);
        waReplRow.push(d?.replied || 0);
        waTtfrRow.push(i === 0 ? (evo.ttfr_sec || 0) : 0);
        waQualRow.push(d?.qualified || 0);
        waSalesRow.push(d?.sales_kzt || 0);
        waSalesCntRow.push(d?.sales_count || 0);
      });
      rows.push(waConvRow, waReplRow, waTtfrRow, waQualRow, waSalesRow, waSalesCntRow);
    }

    for (const pid of pipelineIds) {
      const pipeName = CONFIG.PIPELINES[pid].name;
      const pipe = amoData[adKey]?.[pid] || {};
      const hasData = Object.values(pipe).some(d =>
        d.total > 0 || d.qualified > 0 || d.salesKzt > 0 || d.salesCount > 0
      );
      if (!hasData) continue;

      const lRow = [...meta, pipeName, 'Лиды AmoCRM'];
      const qRow = [...meta, pipeName, 'Квал лиды'];
      const sRow = [...meta, pipeName, 'Продажи'];
      const scRow = [...meta, pipeName, 'Кол-во продаж'];

      for (const date of isoDates) {
        const d = pipe[date];
        lRow.push(d?.total || 0);
        qRow.push(d?.qualified || 0);
        sRow.push(d?.salesKzt || 0);
        scRow.push(d?.salesCount || 0);
      }
      rows.push(lRow, qRow, sRow, scRow);
    }

    // ROMI = (revenue − spend) / spend × 100% per-day.
    // Источник revenue — MAX(Amo direct per-day, WA-Продажи per-day). MAX избегает двойного счёта
    // когда одна и та же сделка пришла в обе таблицы.
    // WA-Продажи теперь per-day (микросервис отдаёт daily breakdown), поэтому ROMI корректен по дням.
    const romiRow = [...meta, '-', 'ROMI %'];
    isoDates.forEach((date) => {
      const day = fb?.dailyStats?.[date];
      const spend = day?.spend || 0;
      let amoRev = 0;
      for (const pid of pipelineIds) {
        amoRev += amoData[adKey]?.[pid]?.[date]?.salesKzt || 0;
      }
      const waRev = evoData[adName]?.daily?.[date]?.sales_kzt || 0;
      const revenue = Math.max(amoRev, waRev);
      const romi = spend > 0 ? Math.round((revenue - spend) / spend * 100) : 0;
      romiRow.push(romi);
    });
    rows.push(romiRow);
  }

  // Секция «Лиды с сайта» — отдельный блок без ad_key.
  // Меta-колонки заполняем '—' чтобы не путать с реальными FB-кампаниями.
  const siteData = amoData.siteData || {};
  const siteMeta = ['—', '—', 'Лиды с сайта', '', '', '', 'site'];
  const sitePipelineIds = Object.keys(siteData).map(Number);
  for (const pid of sitePipelineIds) {
    const pipeName = CONFIG.PIPELINES[pid]?.name || `pid:${pid}`;
    const pipe = siteData[pid] || {};
    const hasData = Object.values(pipe).some(d =>
      d.total > 0 || d.qualified > 0 || d.salesKzt > 0 || d.salesCount > 0
    );
    if (!hasData) continue;

    const lRow = [...siteMeta, pipeName, 'Лиды AmoCRM'];
    const qRow = [...siteMeta, pipeName, 'Квал лиды'];
    const sRow = [...siteMeta, pipeName, 'Продажи'];
    const scRow = [...siteMeta, pipeName, 'Кол-во продаж'];
    for (const date of isoDates) {
      const d = pipe[date];
      lRow.push(d?.total || 0);
      qRow.push(d?.qualified || 0);
      sRow.push(d?.salesKzt || 0);
      scRow.push(d?.salesCount || 0);
    }
    rows.push(lRow, qRow, sRow, scRow);
  }

  // WA-only ads: объявления, которые есть в evoData (приходит трафик в WhatsApp),
  // но FB Insights не вернул их в этом окне (реклама только запустилась, или ad_name из
  // микросервиса не совпадает с FB-Insights). Без этого блока такие ads исчезали из Sheet
  // → дашборд не видел WhatsApp-кампании. Рендерим как отдельные строки с meta из микросервиса.
  const evoOrphans = Object.keys(evoData).filter(name =>
    !adKeys.some(k => k.endsWith('|||' + name))
  );
  if (evoOrphans.length) {
    Logger.log(`  EVO-only ads (нет в FB Insights за окно): ${evoOrphans.length} — рендерю отдельно`);
  }
  for (const orphanKey of evoOrphans) {
    const evo = evoData[orphanKey];
    if (!(evo.conversations > 0 || evo.replied > 0 || evo.qualified > 0 || evo.sales_count > 0)) continue;

    // meta из микросервиса (резолвится через FB Graph), fallback на ad_name из ключа.
    // Channel='wa' — orphan'ы попадают сюда только если в evoData есть WA-разговоры,
    // т.е. реально CTWA-креативы (ad на сайт не нагенерит externalAdReply).
    const meta = [
      evo.campaign || '—',
      evo.adset    || '—',
      evo.ad_name  || orphanKey,
      '', // campaignStatus — неизвестен, FB Insights не вернул
      '',
      '',
      'wa'
    ];

    // FB-метрики для orphan'ов = 0 (spend нет в Insights, либо ad ещё не в окне)
    const spendRow       = [...meta, '-', 'Траты FB',  ...isoDates.map(() => 0)];
    const impressionsRow = [...meta, '-', 'Показы FB', ...isoDates.map(() => 0)];
    const clicksRow      = [...meta, '-', 'Клики FB',  ...isoDates.map(() => 0)];
    const leadsFbRow     = [...meta, '-', 'Лиды FB',   ...isoDates.map(() => 0)];
    rows.push(spendRow, impressionsRow, clicksRow, leadsFbRow);

    // WA-метрики per-day из evo.daily — это критично: при выборе даты-фильтра в дашборде
    // (например «01.05—01.05») row'ы должны иметь conv/qual в правильной date-колонке.
    // Раньше всё суммировалось в первый день окна (distrib(val)) — это ломало фильтр по дате,
    // данные становились невидимыми если юзер сужал период.
    const daily = evo.daily || {};
    const waConvRow     = [...meta, '-', 'WA-разговоры'];
    const waReplRow     = [...meta, '-', 'WA-ответили'];
    const waTtfrRow     = [...meta, '-', 'WA-TTFR сек'];
    const waQualRow     = [...meta, '-', 'WA-квал лиды'];
    const waSalesRow    = [...meta, '-', 'WA-Продажи KZT'];
    const waSalesCntRow = [...meta, '-', 'WA-Кол-во продаж'];
    isoDates.forEach((iso, i) => {
      const d = daily[iso];
      waConvRow.push(d?.conversations || 0);
      waReplRow.push(d?.replied || 0);
      waTtfrRow.push(i === 0 ? (evo.ttfr_sec || 0) : 0);
      waQualRow.push(d?.qualified || 0);
      waSalesRow.push(d?.sales_kzt || 0);
      waSalesCntRow.push(d?.sales_count || 0);
    });
    rows.push(waConvRow, waReplRow, waTtfrRow, waQualRow, waSalesRow, waSalesCntRow);
    // ROMI для orphan = 0/0 = 0 (нет spend); если потом FB sync подтянет данные — пересчитается.
    rows.push([...meta, '-', 'ROMI %', ...isoDates.map(() => 0)]);
  }

  return rows;
}

// ─────────── Helpers ───────────

function fmt(d)   { return Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyy-MM-dd'); }
function fmtRu(d) { return Utilities.formatDate(d, CONFIG.TIMEZONE, 'dd.MM.yyyy'); }
function sec(ms)  { return Math.round(ms / 1000); }

function dateOnly_(d) {
  const s = Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  return new Date(`${s}T00:00:00${tzOffset_()}`);
}

function tzOffset_() {
  const m = CONFIG.TIMEZONE.match(/^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (!m) throw new Error(`Bad timezone: ${CONFIG.TIMEZONE}`);
  return `${m[1]}${m[2].padStart(2,'0')}:${(m[3]||'00').padStart(2,'0')}`;
}

function parseRuLabel_(label) {
  const p = String(label).split('.');
  if (p.length !== 3) return new Date(0);
  return new Date(`${p[2]}-${p[1]}-${p[0]}T00:00:00`);
}

function makeAdKey_(c, s, a) { return `${(c||'').trim()}|||${(s||'').trim()}|||${(a||'').trim()}`; }
function makeRowKey_(c, s, a, f, m) { return `${c}|||${s}|||${a}|||${f}|||${m}`; }
function getField_(fs, id) { const f = fs.find(x => x.field_id === id); return f?.values?.[0]?.value ? String(f.values[0].value).trim() : ''; }

function assertTokens_() {
  const p = PropertiesService.getScriptProperties();
  const miss = [];
  if (!p.getProperty('AMO_TOKEN')) miss.push('AMO_TOKEN');
  if (!p.getProperty('FB_TOKEN')) miss.push('FB_TOKEN');
  if (miss.length) throw new Error('Add to Script Properties: ' + miss.join(', '));
}
function getAmoToken_() { return PropertiesService.getScriptProperties().getProperty('AMO_TOKEN'); }
function getFbToken_()  { return PropertiesService.getScriptProperties().getProperty('FB_TOKEN'); }

// ─────────── State ───────────

function loadState_() {
  const raw = PropertiesService.getDocumentProperties().getProperty('orbita_state');
  return raw ? JSON.parse(raw) : null;
}
function saveState_(s) { PropertiesService.getDocumentProperties().setProperty('orbita_state', JSON.stringify(s)); }
function clearState_() { PropertiesService.getDocumentProperties().deleteProperty('orbita_state'); }

function scheduleContinuation_() {
  removeContinuationTriggers_();
  ScriptApp.newTrigger('continueFetchAdsAnalytics_')
    .timeBased().after(CONFIG.EXECUTION.CONTINUATION_DELAY_MS).create();
}
function removeContinuationTriggers_() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'continueFetchAdsAnalytics_') ScriptApp.deleteTrigger(t);
  });
}

/**
 * Аварийная очистка: убирает continuation-триггеры и сохранённое state.
 * Сам document-lock (если кто-то реально работает) НЕ снимает — тот отпустится сам максимум через 6 мин.
 *
 * Запускать вручную из Apps Script editor если runIncludeToday/runFetchAdsAnalytics
 * упорно отвечает "уже идёт другой запуск" дольше 7 минут — значит зависший state.
 */
function clearStuckContinuation() {
  removeContinuationTriggers_();
  clearState_();
  Logger.log('✅ Continuation-триггеры удалены, saved state очищен. Можно запускать runIncludeToday / runFetchAdsAnalytics.');
  listMyTriggers();
}

// ─────────── Web app ───────────

/**
 * Diagnostic helper: дампим уникальные значения campaign / adset / ad из Sheet.
 * Используется для отладки расхождения между FB и тем что лежит в Sheet (например
 * старые orphan-rows от прошлых прогонов с другим именем кампании).
 */
function dumpSheetCampaigns_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) return { ok: false, error: 'sheet not found' };
  const rng = sheet.getDataRange().getValues();
  if (rng.length < 2) return { ok: true, total: 0, campaigns: {} };
  const campaigns = {}; // campaign → { adsets: { adset → Set<ad>}, rowCount }
  for (let i = 1; i < rng.length; i++) {
    const r = rng[i];
    const camp = String(r[0] || '');
    const adset = String(r[1] || '');
    const ad = String(r[2] || '');
    if (!campaigns[camp]) campaigns[camp] = { adsets: {}, rowCount: 0, channels: new Set() };
    if (!campaigns[camp].adsets[adset]) campaigns[camp].adsets[adset] = new Set();
    if (ad) campaigns[camp].adsets[adset].add(ad);
    campaigns[camp].rowCount++;
    if (r[6]) campaigns[camp].channels.add(String(r[6]));
  }
  // Сериализация
  const out = {};
  for (const c of Object.keys(campaigns)) {
    const cv = campaigns[c];
    out[c] = {
      rowCount: cv.rowCount,
      channels: [...cv.channels],
      adsets: {},
    };
    for (const a of Object.keys(cv.adsets)) out[c].adsets[a] = [...cv.adsets[a]];
  }
  return { ok: true, total: rng.length - 1, campaigns: out };
}

/**
 * Стирает Sheet (хедеры остаются, всё остальное — выпиливаем).
 * Нужно когда в Sheet застряли старые orphan-rows от прошлых прогонов с устаревшими
 * именами кампаний — mergeIntoSheet_ их не удаляет автоматически.
 * После этого runIncludeToday запишет только актуальные данные.
 */
/**
 * Diagnostic: текущее состояние pipeline (state, triggers, last update).
 * Используется чтобы проверить — стоит ли continuation-trigger после timeout'а runFullRefresh.
 */
function getStatus_() {
  const docProps = PropertiesService.getDocumentProperties();
  const triggers = ScriptApp.getProjectTriggers().map(t => ({
    handler: t.getHandlerFunction(),
    eventType: String(t.getEventType()),
    uid: t.getUniqueId(),
  }));
  return {
    ok: true,
    state: docProps.getProperty('orbita_state'),
    lastUpdate: docProps.getProperty('lastUpdate'),
    lastEvoError: docProps.getProperty('lastEvoError'),
    lastAmoConfigError: docProps.getProperty('lastAmoConfigError'),
    triggers,
    triggerCount: triggers.length,
  };
}

/**
 * Аварийный reset: убирает все continuation-trigger'ы и сохранённое state.
 * Используется если runFullRefresh попал в continuation-loop (60+ дней не сходится
 * в Apps Script лимите архитектурно — каждая continuation-итерация re-fetch'ит данные).
 */
function resetState_() {
  let removed = 0;
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'continueFetchAdsAnalytics_') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });
  PropertiesService.getDocumentProperties().deleteProperty('orbita_state');
  return { ok: true, removedTriggers: removed, stateCleared: true };
}

function clearSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) return { ok: false, error: 'sheet not found' };
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).clear();
  return { ok: true, cleared: lastRow - 1 };
}

function doGet(e) {
  // HTTP-trigger через GET ?action=runIncludeToday&token=... — для удалённого пинка
  // (в т.ч. ассистентом). Авторизация по EVO_SERVICE_API_KEY (тот же ключ что у микросервиса).
  // Без token — отдаём дашборд как раньше.
  const action = (e?.parameter?.action || '').toString();
  if (action) {
    const token = (e?.parameter?.token || '').toString();
    const expectedToken = PropertiesService.getScriptProperties().getProperty('EVO_SERVICE_API_KEY') || '';
    if (!expectedToken || token !== expectedToken) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: false, error: 'unauthorized' }))
        .setMimeType(ContentService.MimeType.JSON);
    }
    let result;
    try {
      if (action === 'runIncludeToday')      result = runIncludeToday();
      else if (action === 'runFullRefresh')  result = runFullRefresh();
      else if (action === 'runContinue')     result = continueFetchAdsAnalytics_();
      else if (action === 'dumpSheetCampaigns') result = dumpSheetCampaigns_();
      else if (action === 'clearSheet')      result = clearSheet_();
      else if (action === 'getStatus')       result = getStatus_();
      else if (action === 'resetState')      result = resetState_();
      else result = { ok: false, error: 'unknown action' };
    } catch (err) {
      result = { ok: false, error: String(err?.message || err) };
    }
    return ContentService
      .createTextOutput(JSON.stringify(result))
      .setMimeType(ContentService.MimeType.JSON);
  }
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('ORBITA Ads Analytics')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function getDashboardData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) return { ok: false, message: `Лист "${CONFIG.SHEET_NAME}" не найден.` };

  const range = sheet.getDataRange();
  const values = range.getValues();
  const display = range.getDisplayValues();
  if (values.length < 2) return { ok: false, message: 'В листе пока нет данных.' };

  const headers = display[0];
  const metricCol = headers.indexOf('Метрика');
  if (metricCol < 0) return { ok: false, message: 'Не найден столбец "Метрика".' };

  const dateStartCol = metricCol + 1;
  const csCol = headers.indexOf('Campaign Status');
  const asCol = headers.indexOf('AdSet Status');
  const adsCol = headers.indexOf('Ad Status');
  const chCol = headers.indexOf('Channel');

  const dates = headers.slice(dateStartCol).map((label, i) => ({
    index: i, label: String(label),
    iso: parseRuLabel_(label).toISOString().slice(0, 10)
  }));

  const rows = values.slice(1).filter(r => r[0] || r[1] || r[2]).map((row, i) => ({
    campaign: String(display[i+1][0] || ''),
    adset: String(display[i+1][1] || ''),
    ad: String(display[i+1][2] || ''),
    campaignStatus: csCol >= 0 ? String(display[i+1][csCol] || '') : '',
    adsetStatus: asCol >= 0 ? String(display[i+1][asCol] || '') : '',
    adStatus: adsCol >= 0 ? String(display[i+1][adsCol] || '') : '',
    channel: chCol >= 0 ? String(display[i+1][chCol] || 'unknown') : 'unknown',
    funnel: String(display[i+1][metricCol - 1] || ''),
    metric: String(display[i+1][metricCol] || ''),
    values: row.slice(dateStartCol).map(v => Number(v) || 0)
  }));

  // Coverage за окно дат текущего Sheet — для badge в шапке.
  // Если эндпоинт не отвечает — coverage:null, badge не показывается.
  let coverage = null;
  try {
    if (dates.length > 0) {
      const fromIso = dates[0].iso;
      const toIso = dates[dates.length - 1].iso;
      coverage = fetchEvoCoverage_(fromIso, toIso);
    }
  } catch (e) { Logger.log('coverage fetch failed: ' + e.message); }

  // Health-flags: дашборд должен показать красный banner если последний прогон
  // не смог получить EVO-данные или Amo config override. Это критично — без алертов
  // юзер будет смотреть на 0 и думать что лидов нет, хотя реально микросервис упал.
  const docProps = PropertiesService.getDocumentProperties();
  const evoErrRaw = docProps.getProperty('lastEvoError');
  const amoCfgErrRaw = docProps.getProperty('lastAmoConfigError');
  const evoError = evoErrRaw ? JSON.parse(evoErrRaw) : null;
  const amoConfigError = amoCfgErrRaw ? JSON.parse(amoCfgErrRaw) : null;

  return {
    ok: true,
    version: CONFIG.VERSION,
    spreadsheetId: ss.getId(),
    spreadsheetName: ss.getName(),
    sheetName: sheet.getName(),
    generatedAt: new Date().toISOString(),
    lastUpdate: PropertiesService.getDocumentProperties().getProperty('lastUpdate') || '',
    usdToKzt: CONFIG.USD_TO_KZT,
    dates,
    rows,
    coverage,
    evoError,        // {at, reason} или null если последний fetch успешен
    amoConfigError,  // {at, reason} или null
  };
}

/**
 * Тянет coverage-метрику из микросервиса для periode [from, to] (YYYY-MM-DD).
 * Возвращает {amoSalesTotal, amoSalesWithConv, pct} или null если endpoint недоступен/не настроен.
 */
function fetchEvoCoverage_(fromIso, toIso) {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('EVO_SERVICE_URL');
  const apiKey = props.getProperty('EVO_SERVICE_API_KEY');
  if (!url || !apiKey) return null;

  const fullUrl = `${url.replace(/\/$/, '')}/api/external/coverage?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`;
  try {
    const resp = UrlFetchApp.fetch(fullUrl, {
      method: 'get',
      headers: { 'X-API-Key': apiKey },
      muteHttpExceptions: true,
      timeout: CONFIG.EVO.TIMEOUT_MS,
    });
    if (resp.getResponseCode() !== 200) {
      Logger.log(`coverage HTTP ${resp.getResponseCode()}: ${resp.getContentText().slice(0, 200)}`);
      return null;
    }
    return JSON.parse(resp.getContentText());
  } catch (e) {
    Logger.log('coverage fetch error: ' + e.message);
    return null;
  }
}
