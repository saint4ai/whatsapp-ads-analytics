// Fastify entry point.

import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import staticPlugin from '@fastify/static';
import rateLimit from '@fastify/rate-limit';
import compress from '@fastify/compress';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { config, assertPublicBaseUrl } from './lib/config.ts';
import { logger } from './lib/logger.ts';
import { prisma, checkRlsRole } from './lib/prisma.ts';
import { initEncryption } from './lib/crypto.ts';
import { heartbeats, startHeartbeatWatchdog, stopHeartbeatWatchdog, onBeat } from './lib/heartbeat.ts';
import { reportIntegration, setIntegrationErrorNotifier } from './integrations/status.ts';
import { INTEGRATIONS } from './integrations/catalog.ts';
import { renderSwSource, staticCacheHeader } from './lib/static-cache.ts';
import { evolution } from './services/evolution-client.ts';
import { registerWebhook } from './handlers/webhook.ts';
import { registerAdmin } from './handlers/admin.ts';
import { registerExternal } from './handlers/external.ts';
import { registerTelegram, getWebhookSecret } from './handlers/telegram.ts';
import { registerReportBot, getReportWebhookSecret } from './handlers/report-bot.ts';
import { registerTenantAdmin } from './handlers/tenant-admin.ts';
import { registerBalanceAlertAdmin } from './handlers/balance-alert-admin.ts';
import { registerGroupChatsAdmin } from './handlers/group-chats-admin.ts';
import { registerTenantProxy } from './handlers/tenant-proxy.ts';
import { registerTenantParaplan } from './handlers/tenant-paraplan.ts';
import { registerTenantAiRecommendations } from './handlers/tenant-ai-recommendations.ts';
import { registerTenantSales } from './handlers/tenant-sales.ts';
import { registerTenantRop } from './handlers/tenant-rop.ts';
import { registerTenantRopNight } from './handlers/tenant-rop-night.ts';
import { registerQualityAdmin } from './handlers/quality-admin.ts';
import { registerRopAdmin } from './handlers/rop-admin.ts';
import { registerAiUsageAdmin } from './handlers/ai-usage-admin.ts';
import { registerHooks } from './handlers/hooks.ts';
import { registerWaConnect } from './handlers/wa-connect.ts';
import { registerWaCloud } from './handlers/wa-cloud.ts';
import { registerDashboardWeb } from './handlers/dashboard-web.ts';
import { runWithTenantScope } from './lib/tenant-store.ts';
import { setWebhook as setTelegramWebhook, isTelegramConfigured, notifyAllSubscribers } from './services/telegram.ts';
import { setReportWebhook, isReportBotConfigured } from './services/report-bot.ts';
import { startEvolutionMonitor, stopEvolutionMonitor } from './jobs/evolution-monitor.ts';
import { startReconcileCron, stopReconcileCron } from './jobs/amo-reconcile.ts';
import { startTenantReconcileCron, stopTenantReconcileCron } from './jobs/tenant-amo-reconcile.ts';
import { startTokenExpiryMonitor, stopTokenExpiryMonitor } from './jobs/token-expiry-monitor.ts';
import { startOrganicMonitor, stopOrganicMonitor } from './jobs/organic-monitor.ts';
import { startSourceIdBackfillCron, stopSourceIdBackfillCron } from './jobs/source-id-backfill.ts';
import { startBitrixContactResolverCron, stopBitrixContactResolverCron } from './jobs/bitrix-contact-resolver.ts';
import { startBitrixSiteResolverCron, stopBitrixSiteResolverCron } from './jobs/bitrix-site-resolver.ts';
import { startAmoSiteResolverCron, stopAmoSiteResolverCron } from './jobs/amo-site-resolver.ts';
import { startBitrixUtmWritebackCron, stopBitrixUtmWritebackCron } from './jobs/bitrix-utm-writeback.ts';
import { startCapiDispatchCron, stopCapiDispatchCron } from './jobs/capi-dispatch.ts';
import { startMessageReconcileCron, stopMessageReconcileCron } from './jobs/message-reconcile.ts';
import { startReportScheduler, stopReportScheduler } from './jobs/report-scheduler.ts';
import { startAmoWebhookMonitor, stopAmoWebhookMonitor } from './jobs/amo-webhook-monitor.ts';
import { startConversionAlertCron, stopConversionAlertCron } from './jobs/conversion-alert.ts';
import { startAdBalanceAlertCron, stopAdBalanceAlertCron } from './jobs/ad-balance-alert.ts';
import { startAttributionHealthCron, stopAttributionHealthCron } from './jobs/attribution-health.ts';
import { startAmoTokenRefreshCron, stopAmoTokenRefreshCron } from './jobs/amo-token-refresh.ts';
import { startCohortScheduler, stopCohortScheduler } from './jobs/cohort-scheduler.ts';
import { startPoster, stopPoster } from './jobs/poster.ts';
import { startJoinNudge, stopJoinNudge } from './jobs/join-nudge.ts';
import { startCacheRefresh, stopCacheRefresh } from './jobs/cache-refresh.ts';
import { startAltegioSync, stopAltegioSync } from './jobs/altegio-sync.ts';
import { startParaplanSync, stopParaplanSync } from './jobs/paraplan-sync.ts';
import { startWaHistoryNightly, stopWaHistoryNightly } from './jobs/wa-history-nightly.ts';
import { startConversationQuality, stopConversationQuality } from './jobs/conversation-quality.ts';
import { startAiRop, stopAiRop } from './jobs/ai-rop.ts';
import { startStt, stopStt } from './jobs/stt.ts';
import { startRopNotify, stopRopNotify } from './jobs/rop-notify.ts';
import { startNight, stopNight } from './jobs/night-assistant.ts';
import { startFxRate, stopFxRate } from './jobs/fx-rate.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

// RLS-durability: выставляется на старте (start()). true = роль обходит RLS → изоляция БД отключена.
let rlsBypassable: boolean | null = null;

const app = Fastify({
  logger: false, // используем свой pino
  trustProxy: true,
  bodyLimit: 10 * 1024 * 1024, // 10 МБ для media payload'ов webhook'а
});

await app.register(cookie, { secret: config.SESSION_SECRET });
await app.register(formbody);
// Сжатие ответов (brotli/gzip): дашборд-эндпоинты отдают крупный JSON — fb/insights за 30 дней
// ~562КБ. Замер: brotli сжимает такой ответ на ~96% (562КБ→20КБ), gzip на ~93% (37КБ) → транзит
// Google Apps Script → сервер падает в разы, «кнопки» дашборда рендерятся заметно быстрее.
// threshold=1024: мелкие ответы (me/статусы) не жмём — оверхед > выгоды.
await app.register(compress, { global: true, threshold: 1024, encodings: ['br', 'gzip'] });
// Rate-limit: глобально не включён, конкретные routes opt-in через config.rateLimit
await app.register(rateLimit, {
  global: false,
  // ПОСЛЕДНИЙ элемент X-Forwarded-For — его дописывает НАШ прокси (Caddy/nginx) реальным IP
  // клиента; клиент может подделать только начало списка. Первый элемент брать нельзя —
  // тогда брутфорс логина обходится сменой заголовка на каждый запрос.
  keyGenerator: (req) => {
    const xff = req.headers['x-forwarded-for']?.toString();
    if (xff) { const p = xff.split(','); return p[p.length - 1].trim(); }
    return req.ip;
  },
});
await app.register(staticPlugin, {
  root: PUBLIC_DIR,
  prefix: '/',
  // Cache-политика статики (ревью DevOps В4): /sw.js — no-cache (деплой воркера доезжает сразу),
  // /brand/* — неделя. Остальное — как раньше, по эвристике браузера.
  setHeaders: (res, pathName) => {
    const h = staticCacheHeader(pathName);
    if (h) res.header('Cache-Control', h); // res здесь FastifyReply → .header(), не .setHeader()
  },
});

// /sw.js отдаём динамически, а не файлом: подставляем BUILD_SHA в имя кэша воркера
// (статичное 'dash-shell-v1' жило в кэше PWA-клиентов вечно) и запрещаем промежуточное
// кэширование — иначе браузер вправе держать старый воркер до 24ч (ревью DevOps В4).
let swTemplate: string | null = null;
app.get('/sw.js', async (_req, reply) => {
  swTemplate ??= await readFile(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
  return reply
    .type('application/javascript; charset=utf-8')
    .header('Cache-Control', 'no-cache')
    .send(renderSwSource(swTemplate, process.env.BUILD_SHA || 'dev'));
});

// RLS: свежий per-request ALS-scope для tenant-контекста БД (см. lib/tenant-store.ts). Без этого
// enterWith тёк бы контекстом дашборд-запроса в фоновые/крон-вставки. Крон/фон вне запроса — стора нет.
app.addHook('onRequest', (_req, _reply, done) => runWithTenantScope(done));

// Единый обработчик ошибок: полный лог на сервере, клиенту — санитизированный ответ. На мульти-тенант
// SaaS нельзя течь stack/внутренности БД наружу. Явные reply.code(4xx).send(...) в хендлерах сюда не
// попадают (это не throw) — обрабатываются только необработанные исключения и ошибки валидации/rate-limit.
app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
  const sc = err.statusCode;
  const status = sc && sc >= 400 && sc < 500 ? sc : 500;
  if (status >= 500) {
    logger.error({ err, url: req.url?.split('?')[0], method: req.method }, 'unhandled error');
    return reply.code(500).send({ error: 'internal error' });
  }
  return reply.code(status).send({ error: err.message || 'bad request' }); // 4xx: понятное сообщение, без stack
});

// Тонкий access-log для /api/external и /admin/amo/reconcile — нужен для диагностики
// Apps Script integration. Спам остального API в логах не нужен.
app.addHook('onResponse', async (req, reply) => {
  const u = req.url || '';
  if (u.startsWith('/api/external/') || u.startsWith('/admin/amo/reconcile')) {
    logger.info({
      method: req.method,
      url: u.split('?')[0],
      query: u.includes('?') ? u.slice(u.indexOf('?') + 1, u.indexOf('?') + 200) : undefined,
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
      ua: String(req.headers['user-agent'] || '').slice(0, 80),
    }, 'access');
  }
});

// Health (liveness): 200/503 по db (процесс+БД). Evolution — ИНФОРМАЦИОННО в теле, НЕ гейтит код:
// иначе блип Evolution (WhatsApp) валит container-healthcheck + Caddy → падает весь дашборд, хотя
// сам сервис (дашборд-API, amo-вебхук) жив. Мониторинг видит evolution.ok в теле.
app.get('/health', async (_req, reply) => {
  // Наружу /health публичен → НЕ течём текст ошибки БД (может содержать хост/детали подключения):
  // отдаём только булев ok, сам текст пишем в серверный лог.
  const dbCheck = prisma.$queryRaw`SELECT 1`.then(() => ({ ok: true as const }))
    .catch((e: Error) => { logger.error({ err: e.message }, 'health: db check failed'); return { ok: false as const }; });
  const evoCheck = evolution.isHealthy().then(ok => ({ ok }))
    .catch((e: Error) => { logger.warn({ err: e.message }, 'health: evolution check failed'); return { ok: false }; });
  const [db, evo] = await Promise.all([dbCheck, evoCheck]);
  const allOk = db.ok; // liveness = процесс+БД; Evolution не гейтит
  reply.code(allOk ? 200 : 503);
  return {
    ok: allOk,
    db,
    evolution: evo,
    // Пульс cron-джоб (информационно, НЕ влияет на 200/503 — чтобы Docker не рестартил
    // весь сервис из-за одной зависшей джобы). Оператор/монитор видит staleness по ageSec.
    crons: heartbeats(),
    // RLS-бэкстоп: если true — роль приложения обходит Row-Level Security (защита БД-слоя отключена,
    // нужен ALTER ROLE). null = ещё не проверено. Мониторинг должен алёртить на rls_bypassable=true.
    rls_bypassable: rlsBypassable,
    version: '0.1.0',
    // Коммит, из которого собран образ (build-arg BUILD_SHA в make deploy). 'unknown' = образ собран
    // мимо make deploy → происхождение кода на проде неизвестно. Отвечает на «что сейчас на проде?».
    sha: process.env.BUILD_SHA || 'unknown',
    ts: new Date().toISOString(),
  };
});

await registerWebhook(app);
await registerAdmin(app);
await registerExternal(app);
await registerTelegram(app);
await registerReportBot(app); // клиентский бот отчётов (свой токен/webhook, отдельно от ops)
// Параллельная multi-tenant интеграция:
// - tenant-admin: CRUD клиентов + Amo OAuth
// - tenant-proxy: API для нового Apps Script template (X-API-Key per tenant)
await registerTenantAdmin(app);
await registerBalanceAlertAdmin(app); // вкладка «Баланс кабинета»: алерт о депозите Meta в WhatsApp-чат клиента
await registerGroupChatsAdmin(app); // вкладка «Групповые чаты»: просмотр групп номеров клиента (только чтение)
await registerTenantProxy(app);
await registerTenantParaplan(app);
await registerTenantAiRecommendations(app);
await registerTenantSales(app); // раздел «Продажи»: скорость ответа, конверсия, переписки (только чтение)
await registerTenantRop(app); // раздел «ИИ-РОП»: подсказки продавцу (очередь, действия, итоги); выкл у проекта → 404
await registerTenantRopNight(app); // «ИИ-РОП» → «Ночной ассистент 🌙»: оценки, ручная отправка, режим; не настроен → 404
await registerQualityAdmin(app); // оценка качества переписок нейросетью: догрузка и статус (admin-сессия)
await registerRopAdmin(app); // ИИ-РОП: модели, лимиты, плейбук, расход, тестовый прогон (admin-сессия)
await registerAiUsageAdmin(app); // «Расход ИИ»: единый учёт ai_usage по платформе и проектам (admin-сессия)
await registerHooks(app); // generic входящие вебхуки /api/hooks/in/:token
await registerWaConnect(app); // публичный клиент подключения WhatsApp по ссылке (/wa/connect/:token)
await registerWaCloud(app); // вебхук WhatsApp Cloud API (WABA): /wa/cloud/:token — копии событий номера, провайдера не трогаем
await registerDashboardWeb(app); // серверная доставка дашборда клиенту (/d/:slug + код-пароль)

// Корень админки → СПИСОК КЛИЕНТОВ (мульти-тенант). Раньше здесь висел admin.html — легаси
// одно-тенантный WhatsApp/amo-пульт эпохи Orb Academy, и «главной» была не та страница. За той же
// admin-сессией (requireAuth), что и /admin/*, поэтому смена корня ничего не открывает лишнего.
app.get('/', async (_req, reply) => {
  return reply.sendFile('tenants.html');
});
app.get('/tenants', async (_req, reply) => {
  return reply.sendFile('tenants.html');
});

// Легаси WhatsApp/Evolution-пульт остаётся доступным напрямую (пока не встроен в карточку клиента).
app.get('/whatsapp', async (_req, reply) => {
  return reply.sendFile('admin.html');
});

const start = async () => {
  try {
    await prisma.$connect();
    logger.info('prisma connected');
    // RLS-durability чек (см. lib/prisma.checkRlsRole): если роль приложения SUPERUSER/BYPASSRLS —
    // FORCE ROW LEVEL SECURITY не работает, мультитенант-изоляция на слое БД молча отключена. Частый
    // случай — свежий restore пересоздал роль суперюзером. Не роняем старт (app-фильтр tenantId цел),
    // но пишем ГРОМКИЙ error + отражаем в /health (rls_bypassable) для мониторинга.
    try {
      const rls = await checkRlsRole();
      rlsBypassable = rls.superuser || rls.bypassRls;
      if (rlsBypassable) {
        logger.error({ ...rls }, `RLS BYPASS: роль "${rls.user}" обходит Row-Level Security → изоляция БД ОТКЛЮЧЕНА. Ремедиация: ALTER ROLE ${rls.user} NOSUPERUSER NOBYPASSRLS; (см. 007_rls_read_only.sql)`);
      } else {
        logger.info({ ...rls }, 'RLS role OK (не SUPERUSER/BYPASSRLS)');
      }
    } catch (e) {
      logger.warn({ err: (e as Error).message }, 'RLS role check failed (non-fatal)');
    }
    // Публичные ссылки строятся от PUBLIC_BASE_URL; он optional, а фолбэк — внутренний
    // http://microservice:3010. Не задан → наружу уйдут нерабочие ссылки БЕЗ падения сервиса.
    // Особенно важно при переезде на домен: делаем провал громким.
    assertPublicBaseUrl(logger);
    // Fail-fast: проверяем ключ шифрования на старте (иначе первый decrypt() токена упадёт 500).
    if (config.MASTER_ENCRYPTION_KEY) {
      logger.info({ keyBytes: initEncryption() }, 'encryption key loaded');
    } else {
      logger.warn('MASTER_ENCRYPTION_KEY не задан — шифрование недоступно (только dev)');
    }
    await app.listen({ host: config.HOST, port: config.PORT });
    logger.info({ url: `http://${config.HOST}:${config.PORT}` }, 'orbita-evo-microservice started');

    // Telegram webhook регистрируем после успешного listen — чтобы наш endpoint уже работал.
    // Если PUBLIC_BASE_URL не задан (локальная dev-среда без публичного адреса) — пропускаем.
    if (isTelegramConfigured() && config.PUBLIC_BASE_URL) {
      setTelegramWebhook(`${config.PUBLIC_BASE_URL}/telegram/webhook`, getWebhookSecret())
        .then(() => logger.info('telegram webhook registered'))
        .catch((e) => logger.warn({ err: e.message }, 'telegram webhook setup failed (non-fatal)'));
    }

    // Report-бот (клиентский) — свой webhook, свой секрет. Тоже non-fatal.
    if (isReportBotConfigured() && config.PUBLIC_BASE_URL) {
      setReportWebhook(`${config.PUBLIC_BASE_URL}/telegram/report-webhook`, getReportWebhookSecret())
        .then(() => logger.info('report-bot webhook registered'))
        .catch((e) => logger.warn({ err: e.message }, 'report-bot webhook setup failed (non-fatal)'));
    }

    // Фоновый монитор Evolution-инстансов (раз в 5 мин, broadcast в Telegram при offline)
    startEvolutionMonitor();

    // Reconcile-cron: раз в час тянем из Amo /v4/leads c обновлёнными статусами и
    // догоняем квал-переходы / продажи через self-call /api/external/amo/lead-events.
    // Не зависит от Apps Script ежедневного прогона. Anti-flap встроен.
    startReconcileCron();

    // Per-tenant reconcile (раз в час): связывает WhatsApp-переписки КАЖДОГО тенанта с его
    // сделками Amo и подтягивает квал/продажи. Без него WhatsApp-квалы не появлялись автоматически
    // (только по ручному запуску) — дашборд Orb Academy показывал 0 WhatsApp-квалов при живых сделках.
    startTenantReconcileCron();

    // FB token expiry monitor: каждые 24h проверяет debug_token. Если до истечения
    // < 14 дней — шлёт Telegram-алерт всем подписчикам. Без этого FB token молча умирает
    // через ~60 дней и дашборд тихо перестаёт получать spend/leads из FB Insights.
    startTokenExpiryMonitor();

    // Organic-monitor: раз в сутки шлёт в Telegram сводку чатов без CTWA-атрибуции.
    // Цель — поймать случаи когда WhatsApp/Evolution не передал externalAdReply.
    // Если organic >30% от всех новых — алерт «парсер webhook что-то теряет».
    startOrganicMonitor();

    // Source_id backfill: каждый час re-сканирует conv'ы без sourceAdId и догоняет
    // attribution из event_log (если в payload первого incoming сообщения был
    // externalAdReply, который webhook-парсер пропустил по любой причине).
    // Это страховка — гарантирует максимальное извлечение CTWA-атрибуции.
    startSourceIdBackfillCron();

    // Bitrix-contact-resolver: раз в 7 минут материализует связь WhatsApp-переписка → контакт Bitrix
    // (по телефону), чтобы дашборд атрибутировал сделки к рекламе из готового поля, а не резолвил
    // findbycomm на каждой загрузке. Свежие/непривязанные за 14 дней, ретрай ненайденных.
    startBitrixContactResolverCron();

    // Site-resolvers: раз в 10 минут ставят метку «Сайт» перепискам без рекламы, начавшимся после
    // заявки с сайта клиента (site-attribution): Bitrix — через чтение сделок контакта, amo — по
    // локальному зеркалу crm_leads, без запросов к amo.
    startBitrixSiteResolverCron();
    startAmoSiteResolverCron();

    // Bitrix-utm-writeback: раз в 7 минут пишет UTM-метки FB (кампания/группа/объявление) в
    // стандартные поля привязанных сделок Bitrix — для фильтрации в CRM и сверки с дашбордом.
    // Только опт-ин тенанты (bitrixUtmWriteback=true); пишем в пустой UTM_SOURCE, не перезатирая.
    startBitrixUtmWritebackCron();

    // CAPI-dispatch: раз в 10 минут шлёт в пиксель Meta события достигнутых этапов (квал/продажа/…)
    // по сделкам с ctwa_clid — чтобы Meta оптимизировала WhatsApp-рекламу под качественных.
    // Только опт-ин тенанты (capiEnabled=true); дедуп по (сделка, этап).
    startCapiDispatchCron();

    // Message-reconcile: раз в 15 минут добирает сообщения/диалоги, которые webhook
    // мог не дописать при сбое (гонка/pool_timeout) — восстанавливает из EventLog.
    startMessageReconcileCron();

    // Report-scheduler: клиентские отчёты по таргету в 08:00 Almaty (ежедневно/пн/1-е число).
    startReportScheduler();

    // Сторож amo-вебхука: amo отключает подписку после серии неудачных доставок (рестарт на
    // деплое) — и квалы молча уезжают на ежечасный скан. Раз в 6ч переподписываем + алёрт.
    startAmoWebhookMonitor();

    // Conversion-alert: раз в сутки проверяет ratio quals/sales за 7 дней. Если квалов
    // ≥5 а продаж 0 — Telegram-алерт «воронка не доводит до оплаты».
    startConversionAlertCron();

    // Attribution-health: раз в сутки ловит пробелы атрибуции per-tenant (backlog
    // несматченных Amo-событий + CTWA-метки без привязки к объявлению).
    startAttributionHealthCron();

    // Ad-balance-alert: раз в час считает остаток депозита рекламного кабинета Meta и при остатке
    // ниже порога / статусе «требуется оплата» пишет в WhatsApp-чат с клиентом. Только тенантам
    // с tenants.balance_alert.enabled (миграция 039).
    startAdBalanceAlertCron();

    // Retention cron: раз в сутки чистим старые EventLog (>14 дней) и resolved
    // UnmatchedAmoEvent (>90 дней — audit-trail держим 3 мес). Без этого диск
    // 25GB заполнится за год при ~50 событий/мин (~26M/год jsonb).
    startRetentionCron();

    // Multi-tenant: каждые 30 мин рефрешим Amo OAuth-токены за 2ч до истечения.
    // Без этого AmoCRM access_token молча истекает через 24ч и tenant-proxy
    // /api/tenant/amo/* падает в 401.
    startAmoTokenRefreshCron();

    // Когорты воркшопа onAI:
    // - cohort-scheduler: ежедневно 20:00 Almaty создаёт WhatsApp-группу когорты,
    //   сидит расписание постов и ротирует landing-ссылку.
    // - poster: раз в минуту шлёт «дозревшие» ScheduledPost в группу когорты.
    // - join-nudge: каждые 5 мин догоняет зарегавшихся, но не вступивших в группу.
    startCohortScheduler();
    startPoster();
    startJoinNudge();

    // Кеш метрик дашборда: свежее окно каждые 30 мин, полное окно 90д раз в сутки.
    startCacheRefresh();

    // Altegio: поллинг записей (changed_after) каждые 5 мин → квалы/продажи переписок WhatsApp.
    startAltegioSync();

    // Параплан CRM: поллинг раз в 30 мин (только чтение) → квалы/первые продажи переписок и дневные итоги филиалов.
    startParaplanSync();

    // Altegio: ночная склейка исторических WhatsApp-лидов без номера + пересчёт квалов (03:00 Almaty).
    startWaHistoryNightly();

    // Оценка качества переписок нейросетью (Anthropic): 03:00 Almaty пакет Haiku по включённым проектам,
    // опрос пакетов раз в 5 мин, сводка Sonnet. Нет ANTHROPIC_API_KEY: не стартует, один warn.
    startConversationQuality();

    // ИИ-РОП: разбор переписок в моменте и подсказки продавцу (раз в минуту, только проекты с rop_enabled).
    // Без ключа Anthropic работает правилами; лимит расхода — у каждого проекта в админке.
    startAiRop();
    // Расшифровка голосовых клиентов (свой сервис orbita-stt, без внешних API): выборочно, для ИИ-РОПа. Нет STT_URL — выкл.
    startStt();
    // ИИ-РОП: уведомления в рабочую группу WhatsApp продавцов (только у проектов с rop_notify.enabled).
    startRopNotify();
    // ИИ-РОП: ночной ассистент (по умолчанию выключен и в пробном режиме у каждого проекта).
    startNight();

    // Ежедневный курс USD→KZT (НБК) в БД: 01:00 Almaty + бэкфилл 90д на старте.
    // Траты конвертируются по курсу дня (см. jobs/fx-rate.ts, metric-cache).
    startFxRate();

    // Сторож пульсов cron-джоб (ревью DevOps В3): молчание дольше двух интервалов джобы
    // или 3 ошибки подряд → Telegram-алерт. Без этого падение синка Altegio/Bitrix было
    // видно только grep'ом логов — узнаём от клиента, а не от сервиса.
    if (isTelegramConfigured()) {
      startHeartbeatWatchdog(async (text) => { await notifyAllSubscribers(text); });
      logger.info('heartbeat watchdog started');
    } else {
      logger.warn('heartbeat watchdog НЕ запущен: TELEGRAM_BOT_TOKEN не задан — падения cron-джоб молча');
    }

    // Статусы интеграций (ТЗ этап 3 §3, коммит 2): алерт на ПЕРЕХОД интеграции проекта в error.
    // Секретов в тексте нет — reportIntegration передаёт уже санитизированный lastError.
    setIntegrationErrorNotifier(async (tenantId, integrationId, error) => {
      const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } });
      const name = INTEGRATIONS.find((i) => i.id === integrationId)?.name.ru ?? integrationId;
      await notifyAllSubscribers(`🔴 ${t?.slug ?? tenantId} · ${name}: ${error}`);
    });

    // Пульс платформенных джобов на диск (та же таблица, tenantId='_platform'): каждое
    // beat/beatFail → integration_status. Не чаще раза в минуту на джобу (poster тикает ежеминутно).
    // Алерты здесь выключены (alert:false) — за живость платформы отвечает сторож выше.
    const lastPulseAt = new Map<string, number>();
    onBeat((name, ok) => {
      const now = Date.now();
      if (now - (lastPulseAt.get(name) ?? 0) < 60_000) return;
      lastPulseAt.set(name, now);
      void reportIntegration('_platform', name, { ok, error: ok ? undefined : 'ошибочный тик джобы' }, { alert: false });
    });
  } catch (err) {
    logger.error({ err }, 'failed to start');
    process.exit(1);
  }
};

/**
 * Retention cron — раз в 24ч чистит старые записи чтобы не съесть SSD.
 * EventLog: 14 дней (raw webhook payloads, отладочный материал).
 * UnmatchedAmoEvent: только resolved старше 90 дней (live unresolved не трогаем).
 */
let retentionTimer: NodeJS.Timeout | null = null;
function startRetentionCron() {
  const runCleanup = async () => {
    try {
      const eventCutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      const unmatchedCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const deliveryCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const [eventLog, unmatched, deliveries] = await Promise.all([
        prisma.eventLog.deleteMany({ where: { createdAt: { lt: eventCutoff } } }),
        prisma.unmatchedAmoEvent.deleteMany({
          where: { resolvedAt: { lt: unmatchedCutoff, not: null } },
        }),
        prisma.webhookDelivery.deleteMany({ where: { createdAt: { lt: deliveryCutoff } } }),
      ]);
      logger.info(
        { eventLogDeleted: eventLog.count, unmatchedDeleted: unmatched.count, deliveriesDeleted: deliveries.count },
        'retention cleanup done'
      );
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'retention cleanup failed');
    }
  };
  // Первый запуск через 60 сек после старта (не блокирует listen), далее раз в сутки.
  setTimeout(runCleanup, 60_000);
  retentionTimer = setInterval(runCleanup, 24 * 60 * 60 * 1000);
}
function stopRetentionCron() {
  if (retentionTimer) { clearInterval(retentionTimer); retentionTimer = null; }
}

['SIGINT', 'SIGTERM'].forEach((sig) =>
  process.on(sig, async () => {
    logger.info({ sig }, 'shutting down');
    stopEvolutionMonitor();
    stopReconcileCron();
    stopTokenExpiryMonitor();
    stopOrganicMonitor();
    stopSourceIdBackfillCron();
    stopBitrixContactResolverCron();
    stopBitrixSiteResolverCron();
    stopAmoSiteResolverCron();
    stopBitrixUtmWritebackCron();
    stopCapiDispatchCron();
    stopMessageReconcileCron();
    stopReportScheduler();
    stopAmoWebhookMonitor();
    stopConversionAlertCron();
    stopAdBalanceAlertCron();
    stopAttributionHealthCron();
    stopRetentionCron();
    stopAmoTokenRefreshCron();
    stopCohortScheduler();
    stopPoster();
    stopJoinNudge();
    stopCacheRefresh();
    stopAltegioSync();
    stopParaplanSync();
    stopWaHistoryNightly();
    stopConversationQuality();
    stopAiRop();
    stopStt();
    stopRopNotify();
    stopNight();
    stopFxRate();
    stopTenantReconcileCron();
    stopHeartbeatWatchdog();
    // Дренаж: webhook-обработка fire-and-forget (returns 200, дальше handleEvent async).
    // Даём 3с in-flight событиям дописаться в БД, иначе при деплое теряется 1-2 события.
    await new Promise((r) => setTimeout(r, 3000));
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  }),
);

// Последняя линия обороны: не даём процессу упасть молча. Логируем и выходим/продолжаем.
process.on('uncaughtException', (err) => {
  logger.error({ err: (err as Error).message, stack: (err as Error).stack }, 'uncaught exception');
  process.exit(1); // Docker healthcheck/restart:unless-stopped поднимет контейнер заново
});
process.on('unhandledRejection', (reason) => {
  logger.error({ reason: reason instanceof Error ? reason.message : String(reason) }, 'unhandled rejection');
});

start();
