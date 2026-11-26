// Фоновый монитор Evolution-инстансов. Делает ДВА pass'а каждый tick:
//
//   1. ConnectionStatus check + восстановление (P0.2):
//      Берём connected/disconnected/needs_qr (не только connected — иначе после webhook-перевода
//      в disconnected инстанс выпадал из мониторинга). Если Evolution поднялся — reconcile+recovered.
//      Если down: needs_qr (webhook классифицировал device_removed/loggedOut) → ссылка на новый QR;
//      прочий обрыв → auto-restart (сохраняет pair, anti-loop max 3 / 5 мин) → не помогло → needs_qr+ссылка.
//
//   2. Silent-disconnect watchdog:
//      Evolution говорит OPEN, но НИ ОДНОГО входящего сообщения дольше N часов (мёртвый WebSocket
//      Baileys при open-статусе). Решение: POST /instance/restart. По умолчанию OFF (алёрт).
//
// Никаких очередей: один setInterval, чистится на SIGTERM.

import { prisma } from '../lib/prisma.ts';
import { beat } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { logger } from '../lib/logger.ts';
import { evolution, mapState } from '../services/evolution-client.ts';
import { notifyAllSubscribers, isTelegramConfigured } from '../services/telegram.ts';
import { config, publicBase, adminBase } from '../lib/config.ts';
import { makeConnectToken } from '../lib/connect-token.ts';

const log = logger.child({ component: 'evo-monitor' });

// Ссылка на админку в алёртах — из конфига (раньше был захардкожен старый домен orbita.*).
const ADMIN_URL = `${adminBase()}/tenants`; // отдельный хост админки (ADMIN_BASE_URL), если задан

const CHECK_INTERVAL_MS = 5 * 60 * 1000;   // 5 минут
const ALERT_AFTER_MS = 2 * 60 * 1000;      // алёртим если оффлайн > 2 минут (фильтрует случайные blip'ы)

// Watchdog config (можно переопределить через env)
// ВАЖНО: тишина (отсутствие inbound-сообщений) ≠ disconnect. Просто клиенты могут не писать.
// Поэтому по умолчанию НЕ делаем auto-restart — только Telegram-алёрт чтобы оператор сам решил.
// Auto-restart по тишине включается только при WATCHDOG_AUTO_RESTART_ON_SILENCE=true.
// Для надёжного auto-restart есть Pass 1: connectionStatus !== open → restart автоматически.
const WATCHDOG_TZ = process.env.WATCHDOG_TZ || 'Asia/Almaty';
const WATCHDOG_ACTIVE_FROM = Number(process.env.WATCHDOG_ACTIVE_FROM || 8);
const WATCHDOG_ACTIVE_TO = Number(process.env.WATCHDOG_ACTIVE_TO || 22);
// Threshold увеличен — 4ч active / 8ч night. Меньше false-positive когда клиенты просто не пишут.
const WATCHDOG_INBOUND_THRESHOLD_MIN = Number(process.env.WATCHDOG_INBOUND_THRESHOLD_MIN || 240);
const WATCHDOG_NIGHT_THRESHOLD_MIN = Number(process.env.WATCHDOG_NIGHT_THRESHOLD_MIN || 480);
const WATCHDOG_MIN_RESTART_INTERVAL_MIN = Number(process.env.WATCHDOG_MIN_RESTART_INTERVAL_MIN || 60);
const WATCHDOG_MAX_FAILED_RESTARTS = Number(process.env.WATCHDOG_MAX_FAILED_RESTARTS || 3);
const WATCHDOG_NOTIFY_DEBOUNCE_MIN = Number(process.env.WATCHDOG_NOTIFY_DEBOUNCE_MIN || 240);
const WATCHDOG_ENABLED = (process.env.WATCHDOG_ENABLED || 'true') !== 'false';
// По дефолту FALSE — restart по тишине только опциально и осознанно
const WATCHDOG_AUTO_RESTART_ON_SILENCE = (process.env.WATCHDOG_AUTO_RESTART_ON_SILENCE || 'false') === 'true';

// instanceName → трекинг обрыва: время, отправленные алёрты, счётчик авто-рестартов (anti-loop)
const downSince = new Map<string, { firstSeenDownAt: Date; alerted: boolean; qrAlerted: boolean; restarts: number; lastRestartAt: number }>();
const MAX_AUTO_RESTARTS = 3;                       // после N безуспешных рестартов → эскалация в needs_qr
const RESTART_MIN_INTERVAL_MS = 5 * 60 * 1000;     // не рестартить чаще раза в 5 мин (anti-loop)

let timer: NodeJS.Timeout | null = null;

export function startEvolutionMonitor(): void {
  if (timer) return;
  log.info({ intervalSec: CHECK_INTERVAL_MS / 1000 }, 'evolution monitor started');
  // Первый прогон сразу — но не в первые 30 секунд старта (ждём пока Evolution-контейнер прогрузится)
  setTimeout(() => { runOnce().catch((e) => log.error({ err: e.message }, 'monitor first-run failed')); }, 30_000);
  timer = setInterval(() => {
    runOnce().catch((e) => log.error({ err: e.message }, 'monitor tick failed'));
  }, CHECK_INTERVAL_MS);
  // Не блокируем выход процесса — это фоновая задача
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopEvolutionMonitor(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('evolution monitor stopped');
}

async function runOnce(): Promise<void> {
  beat('evolution-monitor'); // пульс в начале тика (есть ранние return) — видно на /health что монитор жив
  // Берём список инстансов которые ОЖИДАЛОСЬ были connected.
  // (silent_disconnect статус — это escalated state нашего watchdog'а; для них
  // отдельный pass проверки не делаем, ждём ручного reset через UI)
  // ВАЖНО: берём не только connected, но и disconnected/needs_qr — иначе после того как
  // webhook перевёл инстанс в disconnected, он выпадал из мониторинга (слепая зона, P0.2).
  const dbInstances = await prisma.instance.findMany({
    where: { status: { in: ['connected', 'disconnected', 'needs_qr'] }, deletedAt: null, kind: 'evolution' },   // waba (Cloud API) — без сессии Evolution
    select: { id: true, tenantId: true, instanceName: true, phoneNumber: true, status: true, errorMessage: true },
  });
  if (dbInstances.length === 0) {
    downSince.clear();
    return;
  }

  let evoList: Awaited<ReturnType<typeof evolution.fetchInstances>>;
  try {
    evoList = await evolution.fetchInstances();
  } catch (e: any) {
    log.warn({ err: e?.message }, 'evolution fetchInstances failed — skip tick');
    return;
  }

  // Статус интеграции WhatsApp (ТЗ §3) — один отчёт на тенант за тик: есть хоть один живой
  // инстанс → ok; все по этому тенанту лежат → error с причиной (хуже ok — перезаписывает).
  const waState = new Map<string, { ok: boolean; errors: Set<string> }>();

  // Pass 1: восстановление + алёрты
  for (const dbi of dbInstances) {
    const evo = evoList.find((e) => e.name === dbi.instanceName);
    const liveConnected = !!evo && mapState(evo.connectionStatus) === 'connected';

    if (liveConnected) {
      // Поднялся (в т.ч. если webhook пропустил CONNECTION_UPDATE) — reconcile в connected + recovered-алёрт.
      if (!waState.has(dbi.tenantId)) waState.set(dbi.tenantId, { ok: true, errors: new Set() });
      if (dbi.status !== 'connected') {
        await prisma.instance.update({
          where: { id: dbi.id },
          data: { status: 'connected', qrCode: null, pairingCode: null, lastConnectedAt: new Date() },
        }).catch((e: any) => log.warn({ err: e.message, name: dbi.instanceName }, 'reconcile→connected failed'));
      }
      const t = downSince.get(dbi.instanceName);
      if (t?.alerted || t?.qrAlerted) await alertRecovered(dbi.instanceName, dbi.phoneNumber);
      downSince.delete(dbi.instanceName);
      continue;
    }

    // DOWN:
    const t = downSince.get(dbi.instanceName)
      ?? { firstSeenDownAt: new Date(), alerted: false, qrAlerted: false, restarts: 0, lastRestartAt: 0 };
    downSince.set(dbi.instanceName, t);

    // Статус WhatsApp у тенанта: инстанс лежит → ошибка с человеческой причиной.
    const wa = waState.get(dbi.tenantId) ?? { ok: false, errors: new Set<string>() };
    wa.ok = false;
    wa.errors.add(dbi.status === 'needs_qr' ? 'привязка слетела, нужен новый QR' : 'инстанс отключён');
    waState.set(dbi.tenantId, wa);

    if (dbi.status === 'needs_qr') {
      // Невосстановимо (webhook классифицировал device_removed/loggedOut) — restart бесполезен,
      // шлём ссылку на новый QR один раз.
      if (!t.qrAlerted) { await alertNeedsQr(dbi.id, dbi.instanceName, dbi.phoneNumber); t.qrAlerted = true; }
      continue;
    }

    // Обрыв без известной причины (webhook мог пропустить CONNECTION_UPDATE) — трактуем как
    // recoverable: пробуем auto-restart (сохраняет привязку) с anti-loop; исчерпали → эскалация в needs_qr.
    if (t.restarts < MAX_AUTO_RESTARTS && Date.now() - t.lastRestartAt > RESTART_MIN_INTERVAL_MS) {
      log.warn({ name: dbi.instanceName, attempt: t.restarts + 1 }, 'watchdog auto-restart (recoverable assumption)');
      await evolution.restartInstance(dbi.instanceName).catch((e: any) => log.warn({ err: e?.message, name: dbi.instanceName }, 'auto-restart failed'));
      t.restarts++; t.lastRestartAt = Date.now();
      if (!t.alerted && Date.now() - t.firstSeenDownAt.getTime() >= ALERT_AFTER_MS) { await alertDown(dbi.instanceName, dbi.phoneNumber); t.alerted = true; }
    } else if (t.restarts >= MAX_AUTO_RESTARTS && !t.qrAlerted) {
      // Рестарты не подняли → скорее всего pair мёртв: переводим в needs_qr + ссылка.
      await prisma.instance.update({ where: { id: dbi.id }, data: { status: 'needs_qr' } })
        .catch((e: any) => log.warn({ err: e.message }, 'escalate→needs_qr failed'));
      await alertNeedsQr(dbi.id, dbi.instanceName, dbi.phoneNumber); t.qrAlerted = true;
    }
  }

  // Итог тика в статусы интеграций — по одному отчёту на тенант. Без алерта: про WhatsApp
  // этот же монитор уже шлёт свои алерты (с выдержкой и ссылкой на QR) — второй был бы дублем.
  for (const [tenantId, st] of waState) {
    void reportIntegration(tenantId, 'whatsapp',
      st.ok ? { ok: true } : { ok: false, error: [...st.errors].join('; ') }, { alert: false });
  }

  // Pass 2: silent-disconnect watchdog
  if (WATCHDOG_ENABLED) {
    for (const dbi of dbInstances) {
      const evo = evoList.find((e) => e.name === dbi.instanceName);
      // Watchdog работает только когда Evolution говорит open (если не open — pass 1 уже алёртит)
      if (!evo || mapState(evo.connectionStatus) !== 'connected') continue;
      try {
        await checkSilentDisconnect(dbi);
      } catch (e: any) {
        log.warn({ err: e?.message, name: dbi.instanceName }, 'watchdog check failed');
      }
    }
  }
}

// ─── Watchdog: silent-disconnect detection ───

interface WatchdogState {
  lastSilentDetectedAt?: string;
  lastRestartAt?: string;
  lastRestartFailedAt?: string;
  consecutiveFailedRestarts?: number;
  frozenUntil?: string;
  lastNotifiedAt?: string;
  legacyMessage?: string;
}

function parseWatchdogState(raw: string | null): WatchdogState {
  if (!raw) return {};
  try {
    const o = JSON.parse(raw);
    if (o && typeof o === 'object' && 'watchdog' in o) return o.watchdog || {};
    if (o && typeof o === 'object' && ('lastSilentDetectedAt' in o || 'lastRestartAt' in o)) return o;
    return { legacyMessage: raw };
  } catch {
    return { legacyMessage: raw };
  }
}

async function saveWatchdogState(instanceId: string, state: WatchdogState): Promise<void> {
  await prisma.instance.update({
    where: { id: instanceId },
    data: { errorMessage: JSON.stringify({ watchdog: state }) },
  }).catch((e: any) => log.warn({ err: e.message, instanceId }, 'watchdog state save failed'));
}

function isActiveHour(now: Date): boolean {
  try {
    const h = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: WATCHDOG_TZ }).format(now));
    return h >= WATCHDOG_ACTIVE_FROM && h < WATCHDOG_ACTIVE_TO;
  } catch {
    return true; // если TZ кривой — считаем что всегда active
  }
}

async function checkSilentDisconnect(dbi: { id: string; instanceName: string; phoneNumber: string | null; errorMessage: string | null }): Promise<void> {
  const now = new Date();
  const state = parseWatchdogState(dbi.errorMessage);

  // Frozen после escalation — ждём ручного reset
  if (state.frozenUntil && new Date(state.frozenUntil).getTime() > now.getTime()) return;

  // Threshold по времени суток
  const thresholdMin = isActiveHour(now) ? WATCHDOG_INBOUND_THRESHOLD_MIN : WATCHDOG_NIGHT_THRESHOLD_MIN;

  // Последнее inbound-сообщение для этого инстанса
  const lastInbound = await prisma.message.findFirst({
    where: { instanceId: dbi.id, fromMe: false },
    orderBy: { timestamp: 'desc' },
    select: { timestamp: true },
  });
  const lastInboundTs = lastInbound?.timestamp?.getTime() ?? 0;
  const silenceMin = lastInboundTs ? Math.round((now.getTime() - lastInboundTs) / 60000) : Infinity;

  // Всё ОК — сбрасываем счётчик failed restarts
  if (silenceMin <= thresholdMin) {
    if ((state.consecutiveFailedRestarts || 0) > 0) {
      await saveWatchdogState(dbi.id, { ...state, consecutiveFailedRestarts: 0, frozenUntil: undefined });
    }
    return;
  }

  // Тишина дольше threshold. По дефолту НЕ рестартим — только Telegram alert.
  // Это снижает false positive. Restart запускается только если включён WATCHDOG_AUTO_RESTART_ON_SILENCE.
  const lastNotifiedTs = state.lastNotifiedAt ? new Date(state.lastNotifiedAt).getTime() : 0;
  const minutesSinceNotify = lastNotifiedTs ? (now.getTime() - lastNotifiedTs) / 60000 : Infinity;

  if (!WATCHDOG_AUTO_RESTART_ON_SILENCE) {
    // Информационный alert (debounced) — пользователь сам решает рестартить или нет
    if (minutesSinceNotify >= WATCHDOG_NOTIFY_DEBOUNCE_MIN) {
      await alertSilenceObserved(dbi.instanceName, dbi.phoneNumber, silenceMin);
      await saveWatchdogState(dbi.id, { ...state, lastNotifiedAt: now.toISOString() });
    }
    return;
  }

  // Auto-restart режим (по умолчанию выключен)
  const lastRestartTs = state.lastRestartAt ? new Date(state.lastRestartAt).getTime() : 0;
  const minutesSinceRestart = lastRestartTs ? (now.getTime() - lastRestartTs) / 60000 : Infinity;
  if (minutesSinceRestart < WATCHDOG_MIN_RESTART_INTERVAL_MIN) return;

  const consecutiveFails = state.consecutiveFailedRestarts || 0;
  if (consecutiveFails >= WATCHDOG_MAX_FAILED_RESTARTS) {
    log.error({ name: dbi.instanceName, consecutiveFails }, 'watchdog: escalating, freezing for 6h');
    await prisma.instance.update({ where: { id: dbi.id }, data: { status: 'silent_disconnect' } });
    await saveWatchdogState(dbi.id, {
      ...state,
      frozenUntil: new Date(now.getTime() + 6 * 3600 * 1000).toISOString(),
      lastNotifiedAt: now.toISOString(),
    });
    await alertEscalation(dbi.instanceName, dbi.phoneNumber, silenceMin, consecutiveFails);
    return;
  }

  log.warn({ name: dbi.instanceName, silenceMin, attempt: consecutiveFails + 1 }, 'watchdog: auto-restart on silence');
  let restartOk = false;
  try {
    await evolution.restartInstance(dbi.instanceName);
    restartOk = true;
  } catch (e: any) {
    log.error({ err: e.message, name: dbi.instanceName }, 'watchdog: restart failed');
  }

  const newState: WatchdogState = {
    ...state,
    lastSilentDetectedAt: now.toISOString(),
    lastRestartAt: now.toISOString(),
    consecutiveFailedRestarts: restartOk ? consecutiveFails : consecutiveFails + 1,
  };
  if (!restartOk) newState.lastRestartFailedAt = now.toISOString();

  await saveWatchdogState(dbi.id, newState);

  await prisma.eventLog.create({
    data: {
      level: restartOk ? 'info' : 'error',
      event: restartOk ? 'watchdog.restart' : 'watchdog.restart_failed',
      payload: { instanceName: dbi.instanceName, silenceMin, attempt: consecutiveFails + 1, restartOk } as any,
    },
  }).catch(() => {});

  if (minutesSinceNotify >= WATCHDOG_NOTIFY_DEBOUNCE_MIN || !restartOk) {
    await alertSilentDisconnect(dbi.instanceName, dbi.phoneNumber, silenceMin, consecutiveFails + 1, restartOk);
    newState.lastNotifiedAt = now.toISOString();
    await saveWatchdogState(dbi.id, newState);
  }
}

async function alertSilenceObserved(instanceName: string, phone: string | null, silenceMin: number): Promise<void> {
  if (!isTelegramConfigured()) return;
  const hours = Math.floor(silenceMin / 60);
  const mins = silenceMin % 60;

  // Auto-diagnosis: проверяем connectionState + unread vs event-log mismatch.
  // Это превращает «страшный алерт без контекста» в «всё нормально, клиенты не пишут»
  // ИЛИ «есть unread но webhook их не получает — silent disconnect, нужен restart».
  let diagnosis = '';
  let isLikelySilentDisconnect = false;
  try {
    const state = await evolution.getConnectionState(instanceName);
    const stateOk = state === 'open';

    // Берём список чатов, считаем unread
    const chats = await evolution.findChats(instanceName).catch(() => [] as any[]);
    const totalUnread = chats.reduce((acc, c) => acc + (c?.unreadCount || 0), 0);

    // Ищем самое свежее unread-сообщение и сверяем с last event_log
    let newestUnreadAt: Date | null = null;
    for (const c of chats) {
      if ((c?.unreadCount || 0) > 0) {
        const t = Number(c?.updatedAt || c?.lastMessageTimestamp || 0);
        const dt = t > 1e12 ? new Date(t) : new Date(t * 1000);
        if (!newestUnreadAt || dt > newestUnreadAt) newestUnreadAt = dt;
      }
    }
    const newestUnreadAgoMin = newestUnreadAt
      ? Math.round((Date.now() - newestUnreadAt.getTime()) / 60000)
      : null;

    // Silent-disconnect: state=open + есть unread свежее чем silenceMin (т.е. сообщение
    // пришло в Evolution, но к нам через webhook не дошло)
    if (stateOk && newestUnreadAgoMin != null && newestUnreadAgoMin < silenceMin - 30) {
      isLikelySilentDisconnect = true;
      diagnosis =
        `🔴 <b>Похоже на silent-disconnect</b>: инстанс online, но в Evolution есть\n` +
        `${totalUnread} непрочитанных сообщений (свежее ${newestUnreadAgoMin} мин назад).\n` +
        `Webhook их к нам не доставил → нужен restart инстанса.\n`;
    } else if (stateOk && totalUnread === 0) {
      diagnosis =
        `🟢 <b>Инстанс работает корректно</b>, в Evolution unread=0.\n` +
        `Скорее всего клиенты просто не пишут — вечер/ночь/выходной.\n`;
    } else if (stateOk && totalUnread > 0) {
      diagnosis =
        `🟡 <b>Инстанс online</b>, в Evolution есть ${totalUnread} unread, но это старые\n` +
        `(свежее: ${newestUnreadAgoMin ?? '?'} мин назад). Новых сообщений нет.\n`;
    } else {
      diagnosis =
        `🔴 <b>Инстанс offline</b> (state=${state}). Нужен restart.\n`;
    }
  } catch (e: any) {
    diagnosis = `⚠ Не удалось получить диагностику: ${e.message}\n`;
  }

  const msg = `ℹ️ <b>WhatsApp: тишина ${hours}ч ${mins}мин</b>\n\n` +
    `Инстанс: <code>${escapeHtml(instanceName)}</code>\n` +
    `Номер: <code>${escapeHtml(phone ?? '—')}</code>\n\n` +
    diagnosis +
    `\nadmin → Инстансы: ${ADMIN_URL}`;
  await notifyAllSubscribers(msg);

  // Если silent-disconnect — пишем в event_log для мониторинга
  if (isLikelySilentDisconnect) {
    await prisma.eventLog.create({
      data: {
        level: 'warn',
        event: 'watchdog.silent_disconnect_suspected',
        payload: { instanceName, silenceMin } as any,
      },
    }).catch(() => {});
  }
}

async function alertSilentDisconnect(instanceName: string, phone: string | null, silenceMin: number, attempt: number, restartOk: boolean): Promise<void> {
  if (!isTelegramConfigured()) return;
  const icon = restartOk ? '🟡' : '⚠️';
  const verb = restartOk ? 'выполнен' : 'не удался';
  const msg = `${icon} <b>WhatsApp silent-disconnect</b>\n\n` +
    `Инстанс: <code>${escapeHtml(instanceName)}</code>\n` +
    `Номер: <code>${escapeHtml(phone ?? '—')}</code>\n` +
    `Тишина: ${silenceMin} мин (нет inbound-сообщений)\n` +
    `Auto-restart ${verb} (попытка ${attempt}/${WATCHDOG_MAX_FAILED_RESTARTS})\n\n` +
    (restartOk ? `Backfill сообщений возможен. Проверьте /admin → Диалоги через 1-2 мин.\n` : `Следующая попытка через ${WATCHDOG_MIN_RESTART_INTERVAL_MIN} мин.\n`) +
    `${ADMIN_URL}`;
  await notifyAllSubscribers(msg);
  log.warn({ instanceName, silenceMin, attempt, restartOk }, 'watchdog broadcast');
}

async function alertEscalation(instanceName: string, phone: string | null, silenceMin: number, fails: number): Promise<void> {
  if (!isTelegramConfigured()) return;
  const msg = `🚨 <b>CRITICAL: Watchdog escalation</b>\n\n` +
    `Инстанс: <code>${escapeHtml(instanceName)}</code>\n` +
    `Номер: <code>${escapeHtml(phone ?? '—')}</code>\n` +
    `Тишина ${silenceMin} мин, ${fails} рестартов подряд не помогли.\n` +
    `Watchdog заморожен на 6 часов — ручное вмешательство.\n\n` +
    `1) Проверь логи: <code>docker logs orbita-evo-api</code>\n` +
    `2) В админке → Reset Watchdog после фикса\n` +
    `${ADMIN_URL}`;
  await notifyAllSubscribers(msg);
}

async function alertDown(instanceName: string, phone: string | null): Promise<void> {
  if (!isTelegramConfigured()) {
    log.warn({ instanceName }, 'instance down but telegram not configured — skip alert');
    return;
  }
  const msg = `🚨 <b>WhatsApp отключён</b>\n\n` +
    `Инстанс: <code>${escapeHtml(instanceName)}</code>\n` +
    `Номер: <code>${escapeHtml(phone ?? '—')}</code>\n` +
    `Время: ${new Date().toLocaleString('ru-RU')}\n\n` +
    `Зайдите в админку и нажмите «Переподключить» (сохраняет привязку, без нового QR):\n` +
    `${ADMIN_URL}`;
  await notifyAllSubscribers(msg);
  log.warn({ instanceName, phone }, 'broadcast: instance down');
}

async function alertNeedsQr(instanceId: string, instanceName: string, phone: string | null): Promise<void> {
  if (!isTelegramConfigured()) { log.warn({ instanceName }, 'needs_qr but telegram not configured — skip alert'); return; }
  const base = publicBase(); // клиентская ссылка — с ПУБЛИЧНОГО хоста, не с админского
  const link = `${base}/wa/connect/${makeConnectToken(instanceId)}`;
  const msg = `🔴 <b>WhatsApp: нужен новый QR</b>\n\n` +
    `Инстанс: <code>${escapeHtml(instanceName)}</code>\n` +
    `Номер: <code>${escapeHtml(phone ?? '—')}</code>\n\n` +
    `Привязка слетела — restart НЕ поможет. Отправьте клиенту ссылку для переподключения:\n${link}`;
  await notifyAllSubscribers(msg, { parse_mode: 'HTML' });
  log.warn({ instanceName }, 'broadcast: needs new QR');
}

async function alertRecovered(instanceName: string, phone: string | null): Promise<void> {
  if (!isTelegramConfigured()) return;
  const msg = `✅ <b>WhatsApp восстановлен</b>\n\n` +
    `Инстанс: <code>${escapeHtml(instanceName)}</code>\n` +
    `Номер: <code>${escapeHtml(phone ?? '—')}</code>\n` +
    `Время: ${new Date().toLocaleString('ru-RU')}`;
  await notifyAllSubscribers(msg);
  log.info({ instanceName }, 'broadcast: instance recovered');
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!));
}
