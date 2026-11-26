/**
 * Apps Script template для нового клиента — аналитика WhatsApp + FB Ads.
 * Тонкий клиент: вся бизнес-логика в микросервисе, тут только агрегация
 * двух источников (FB Insights и WhatsApp-воронка) в одну таблицу.
 *
 * Установка:
 *   1. Расширения → Apps Script → импортировать этот файл
 *   2. Project Settings → Script Properties → добавить:
 *        MICROSERVICE_URL = https://<ваш-микросервис>
 *        TENANT_API_KEY   = tk_xxx (получить в админке микросервиса)
 *   3. Запустить функцию setup() один раз — создаст листы и проверит подключение
 *   4. Меню «Аналитика» → «Обновить отчёт» / либо ставится триггер на ежедневный
 *
 * Листы:
 *   • Параметры        — даты периода, режим обновления
 *   • Воронка          — данные с /api/tenant/funnel (WA-conversations + sales)
 *   • FB Insights      — spend/impressions/clicks с /api/tenant/fb/insights
 *   • Дашборд          — мердж по ad_id с ROMI и квал-конверсией
 */

const PROPS = PropertiesService.getScriptProperties();

const SHEETS = {
  PARAMS: 'Параметры',
  FUNNEL: 'Воронка',
  INSIGHTS: 'FB Insights',
  DASHBOARD: 'Дашборд',
  LOG: 'Лог',
};

// ─── Меню ────────────────────────────────────────────────────────────
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Аналитика')
    .addItem('Обновить отчёт', 'runDailyReport')
    .addSeparator()
    .addItem('Проверить подключение', 'testConnection')
    .addItem('Первичная настройка (setup)', 'setup')
    .addToUi();
}

// ─── Setup: первый запуск ────────────────────────────────────────────
function setup() {
  const ms = PROPS.getProperty('MICROSERVICE_URL');
  const key = PROPS.getProperty('TENANT_API_KEY');
  if (!ms || !key) {
    throw new Error(
      'Не заданы MICROSERVICE_URL и/или TENANT_API_KEY в Script Properties.\n' +
      'Project Settings → Script Properties → добавить оба значения.',
    );
  }
  const me = callApi('/api/tenant/me');
  log_(`✅ Подключено к: ${me.tenant.name} (${me.tenant.slug})`);

  const ss = SpreadsheetApp.getActive();
  ensureSheet_(SHEETS.PARAMS, [['Параметр', 'Значение']]);
  const params = ss.getSheetByName(SHEETS.PARAMS);
  if (params.getLastRow() < 2) {
    const today = new Date();
    const from = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);
    params.getRange(2, 1, 2, 2).setValues([
      ['Дата от', Utilities.formatDate(from, 'Asia/Almaty', 'yyyy-MM-dd')],
      ['Дата до', Utilities.formatDate(today, 'Asia/Almaty', 'yyyy-MM-dd')],
    ]);
  }
  ensureSheet_(SHEETS.FUNNEL, [['ad_id', 'ad_name', 'campaign', 'creative', 'conversations', 'replied', 'qualified', 'sales_count', 'sales_kzt', 'ttfr_sec']]);
  ensureSheet_(SHEETS.INSIGHTS, [['ad_id', 'ad_name', 'campaign_name', 'spend', 'impressions', 'clicks', 'cpm', 'ctr']]);
  ensureSheet_(SHEETS.DASHBOARD, [['ad_id', 'ad_name', 'campaign', 'spend', 'conversations', 'qualified', 'sales_count', 'revenue', 'cpl', 'ROMI %']]);
  ensureSheet_(SHEETS.LOG, [['ts', 'event', 'detail']]);
  log_('✅ Setup завершён. Меню «Аналитика» → «Обновить отчёт».');
}

// ─── Test: проверить токен и доступ ──────────────────────────────────
function testConnection() {
  try {
    const me = callApi('/api/tenant/me');
    SpreadsheetApp.getUi().alert('✅ OK\n\n' +
      `Tenant: ${me.tenant.name}\n` +
      `Slug: ${me.tenant.slug}\n` +
      `Amo subdomain: ${me.tenant.amoSubdomain || '(не задан)'}\n` +
      `FB ad accounts: ${(me.tenant.fbAdAccounts || []).join(', ') || '(не задан)'}`,
    );
  } catch (e) {
    SpreadsheetApp.getUi().alert('❌ Ошибка подключения\n\n' + e.message);
  }
}

// ─── Главный отчёт ───────────────────────────────────────────────────
function runDailyReport() {
  const { from, to } = getPeriod_();
  log_(`▶️ Отчёт за ${from} → ${to}`);

  const funnel = callApi(`/api/tenant/funnel?from=${from}&to=${to}&group_by=ad_id`);
  writeFunnel_(funnel.data || []);
  log_(`Воронка: ${funnel.count || 0} строк`);

  const insights = callApi(`/api/tenant/fb/insights?level=ad&from=${from}&to=${to}`);
  writeInsights_(insights.data || []);
  log_(`FB Insights: ${insights.count || 0} строк`);

  buildDashboard_();
  log_(`✅ Готово`);
}

// ─── Запись данных в листы ───────────────────────────────────────────
function writeFunnel_(rows) {
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEETS.FUNNEL);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
  if (rows.length === 0) return;
  const data = rows.map(r => [
    r.ad_id || '',
    r.ad_name || '',
    r.campaign || '',
    r.creative || '',
    r.conversations || 0,
    r.replied || 0,
    r.qualified || 0,
    r.sales_count || 0,
    r.sales_kzt || 0,
    r.ttfr_sec || '',
  ]);
  sh.getRange(2, 1, data.length, data[0].length).setValues(data);
}

function writeInsights_(rows) {
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEETS.INSIGHTS);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).clearContent();
  if (rows.length === 0) return;
  // Аггрегация по ad_id (Insights возвращает per-day rows; мерджим в total per ad)
  const agg = {};
  rows.forEach(r => {
    const key = r.ad_id || '';
    if (!key) return;
    if (!agg[key]) {
      agg[key] = { ad_id: key, ad_name: r.ad_name || '', campaign_name: r.campaign_name || '', spend: 0, impressions: 0, clicks: 0 };
    }
    agg[key].spend += parseFloat(r.spend || 0);
    agg[key].impressions += parseInt(r.impressions || 0);
    agg[key].clicks += parseInt(r.clicks || 0);
    if (!agg[key].ad_name && r.ad_name) agg[key].ad_name = r.ad_name;
    if (!agg[key].campaign_name && r.campaign_name) agg[key].campaign_name = r.campaign_name;
  });
  const data = Object.values(agg).map(r => [
    r.ad_id, r.ad_name, r.campaign_name,
    r.spend.toFixed(2), r.impressions, r.clicks,
    r.impressions ? (r.spend / r.impressions * 1000).toFixed(2) : '',
    r.impressions ? (r.clicks / r.impressions * 100).toFixed(2) : '',
  ]);
  if (data.length === 0) return;
  sh.getRange(2, 1, data.length, data[0].length).setValues(data);
}

function buildDashboard_() {
  const ss = SpreadsheetApp.getActive();
  const fSh = ss.getSheetByName(SHEETS.FUNNEL);
  const iSh = ss.getSheetByName(SHEETS.INSIGHTS);
  const dSh = ss.getSheetByName(SHEETS.DASHBOARD);

  if (dSh.getLastRow() > 1) dSh.getRange(2, 1, dSh.getLastRow() - 1, dSh.getLastColumn()).clearContent();

  const fRows = fSh.getLastRow() > 1
    ? fSh.getRange(2, 1, fSh.getLastRow() - 1, 9).getValues()
    : [];
  const iRows = iSh.getLastRow() > 1
    ? iSh.getRange(2, 1, iSh.getLastRow() - 1, 8).getValues()
    : [];

  const byAd = {};
  fRows.forEach(r => {
    const adId = String(r[0] || '').trim();
    if (!adId) return;
    byAd[adId] = byAd[adId] || { ad_id: adId, ad_name: '', campaign: '', spend: 0, conversations: 0, qualified: 0, sales: 0, revenue: 0 };
    byAd[adId].ad_name = r[1] || byAd[adId].ad_name;
    byAd[adId].campaign = r[2] || byAd[adId].campaign;
    byAd[adId].conversations += Number(r[4] || 0);
    byAd[adId].qualified += Number(r[6] || 0);
    byAd[adId].sales += Number(r[7] || 0);
    byAd[adId].revenue += Number(r[8] || 0);
  });
  iRows.forEach(r => {
    const adId = String(r[0] || '').trim();
    if (!adId) return;
    byAd[adId] = byAd[adId] || { ad_id: adId, ad_name: r[1] || '', campaign: r[2] || '', spend: 0, conversations: 0, qualified: 0, sales: 0, revenue: 0 };
    byAd[adId].ad_name = byAd[adId].ad_name || r[1];
    byAd[adId].campaign = byAd[adId].campaign || r[2];
    byAd[adId].spend += Number(r[3] || 0);
  });

  const data = Object.values(byAd)
    .filter(r => r.spend > 0 || r.conversations > 0)
    .sort((a, b) => b.revenue - a.revenue || b.spend - a.spend)
    .map(r => [
      r.ad_id,
      r.ad_name,
      r.campaign,
      r.spend.toFixed(2),
      r.conversations,
      r.qualified,
      r.sales,
      r.revenue.toFixed(2),
      r.conversations > 0 ? (r.spend / r.conversations).toFixed(0) : '',  // CPL — стоимость диалога
      r.spend > 0 ? (((r.revenue - r.spend) / r.spend) * 100).toFixed(0) : '',  // ROMI %
    ]);
  if (data.length === 0) return;
  dSh.getRange(2, 1, data.length, data[0].length).setValues(data);
}

// ─── Helpers ─────────────────────────────────────────────────────────
function callApi(path) {
  const ms = PROPS.getProperty('MICROSERVICE_URL');
  const key = PROPS.getProperty('TENANT_API_KEY');
  if (!ms) throw new Error('MICROSERVICE_URL не задан');
  if (!key) throw new Error('TENANT_API_KEY не задан');
  const url = ms.replace(/\/$/, '') + path;
  const res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { 'X-API-Key': key },
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  const body = res.getContentText();
  if (code !== 200) {
    throw new Error(`HTTP ${code}: ${body.slice(0, 300)}`);
  }
  return JSON.parse(body);
}

function getPeriod_() {
  const params = SpreadsheetApp.getActive().getSheetByName(SHEETS.PARAMS);
  const data = params.getRange(2, 1, params.getLastRow() - 1, 2).getValues();
  const map = {};
  data.forEach(r => { if (r[0]) map[String(r[0]).trim()] = r[1]; });
  const fmt = (v) => v instanceof Date
    ? Utilities.formatDate(v, 'Asia/Almaty', 'yyyy-MM-dd')
    : String(v).slice(0, 10);
  let from = fmt(map['Дата от']);
  let to = fmt(map['Дата до']);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    const d = new Date(Date.now() - 30 * 86400_000);
    from = Utilities.formatDate(d, 'Asia/Almaty', 'yyyy-MM-dd');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    to = Utilities.formatDate(new Date(), 'Asia/Almaty', 'yyyy-MM-dd');
  }
  return { from, to };
}

function ensureSheet_(name, headerRows) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0 && headerRows && headerRows.length > 0) {
    sh.getRange(1, 1, headerRows.length, headerRows[0].length).setValues(headerRows);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headerRows[0].length).setFontWeight('bold').setBackground('#f0f0f0');
  }
  return sh;
}

function log_(msg) {
  Logger.log(msg);
  try {
    const sh = SpreadsheetApp.getActive().getSheetByName(SHEETS.LOG);
    if (sh) sh.appendRow([new Date(), 'log', String(msg).slice(0, 500)]);
  } catch (_) {}
}

// ─── Cron-trigger (опционально) ──────────────────────────────────────
/**
 * Установить ежедневный триггер на 02:00 Asia/Almaty.
 * Запускается один раз вручную из редактора Apps Script.
 */
function installDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'runDailyReport') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runDailyReport')
    .timeBased()
    .atHour(2)
    .everyDays(1)
    .inTimezone('Asia/Almaty')
    .create();
  log_('✅ Daily trigger установлен на 02:00');
}
