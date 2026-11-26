// Запись статуса интеграций (ТЗ этап 3 §3, коммит 2). Джобы после каждого цикла зовут
// reportIntegration(tenantId, integrationId, { ok, error? }) — upsert строки integration_status.
//
// Правила:
//  - ok → state 'ok', lastSuccessAt = now.
//  - ошибка → state 'error', lastErrorAt = now, lastError = sanitizeError(error), errorCount24h +1
//    (прошлая ошибка была раньше чем 24 ч назад → счётчик начинается с 1; успех между ошибками
//    счётчик не сбрасывает — иначе «мигающая» интеграция показывала бы 1 ошибку за сутки).
//  - Состояние 'stale' здесь НЕ пишется: его считает чтение по окнам свежести §3 (коммит 5).
//  - Никогда не бросает: сбой записи статуса — log.warn, джоба работает дальше.
//  - Telegram-алерт — один на эпизод поломки, на ВТОРОЙ ошибке подряд: одиночный сбой (таймаут
//    Meta, икота Altegio) команду не будит, стабильная поломка доходит через один цикл джобы.
//    Успешный цикл закрывает эпизод. Нотифаер подключается снаружи (server.ts), модуль
//    тестируется без Telegram.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'integration-status' });

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LEN = 300;

/**
 * Человеческая причина ошибки без секретов: вырезаем query-параметры с токенами
 * (access_token/token/key/secret), код входящего вебхука Bitrix (/rest/<id>/<код>/),
 * значения Authorization/Bearer. Длина ограничена 300 символами.
 */
export function sanitizeError(e: unknown): string {
  let s = e instanceof Error ? e.message : String(e);
  s = s
    .replace(/\b(access_token|token|key|secret)=([^&\s'"]+)/gi, '$1=***')
    .replace(/\/rest\/(\d+)\/[^/\s'"<>]+\/?/g, '/rest/$1/***/')
    .replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/(authorization["']?\s*[:=]\s*["']?)[^"',\s}]+/gi, '$1***');
  return s.slice(0, MAX_LEN);
}

export type Notifier = (tenantId: string, integrationId: string, error: string) => Promise<unknown>;

let notifier: Notifier | null = null;
const alerted = new Set<string>(); // «тенант:интеграция», по которым в этом эпизоде алерт уже ушёл

/** Подключение нотифаера алертов (server.ts: notifyAllSubscribers). null = без алертов. */
export function setIntegrationErrorNotifier(n: Notifier | null): void {
  notifier = n;
}

/** Пульс платформенных джобов (tenantId='_platform') пишет статус без алерта — за живость
 *  платформы уже отвечает сторож пульсов (lib/heartbeat), дублировать алерты не нужно. */
export async function reportIntegration(
  tenantId: string,
  integrationId: string,
  result: { ok: boolean; error?: string },
  opts: { alert?: boolean } = {},
): Promise<void> {
  const key = tenantId + ':' + integrationId;
  try {
    const now = new Date();
    if (result.ok) {
      alerted.delete(key);
      await prisma.integrationStatus.upsert({
        where: { tenantId_integrationId: { tenantId, integrationId } },
        create: { tenantId, integrationId, state: 'ok', lastSuccessAt: now, errorCount24h: 0 },
        update: { state: 'ok', lastSuccessAt: now },
      });
      return;
    }

    const error = sanitizeError(result.error);
    const prev = await prisma.integrationStatus.findUnique({
      where: { tenantId_integrationId: { tenantId, integrationId } },
      select: { state: true, lastErrorAt: true, errorCount24h: true },
    });
    // Прошлая ошибка была раньше чем 24 ч назад → счётчик начинается с 1.
    const inWindow = !!prev?.lastErrorAt && now.getTime() - prev.lastErrorAt.getTime() < DAY_MS;
    const errorCount24h = inWindow ? prev!.errorCount24h + 1 : 1;

    await prisma.integrationStatus.upsert({
      where: { tenantId_integrationId: { tenantId, integrationId } },
      create: { tenantId, integrationId, state: 'error', lastErrorAt: now, lastError: error, errorCount24h },
      update: { state: 'error', lastErrorAt: now, lastError: error, errorCount24h },
    });

    // Вторая ошибка подряд (прошлый цикл тоже error) и в этом эпизоде ещё не алертили.
    if (opts.alert !== false && notifier && prev?.state === 'error' && !alerted.has(key)) {
      alerted.add(key);
      await notifier(tenantId, integrationId, error);
    }
  } catch (e) {
    // Статус — наблюдаемость, а не бизнес-логика: падение записи не должно валить джобу.
    log.warn({ tenantId, integrationId, err: (e as Error).message }, 'reportIntegration failed');
  }
}

// ---- Чтение статуса (ТЗ §3, окно свежести): state считается при чтении, а не джобой ----

/** ok-порог по интеграциям из таблицы §3 (минуты): успех свежее порога → 'ok', старше → 'stale'.
 *  Верхние границы stale (Altegio 6 ч, остальные 12 ч) отдельного состояния не дают —
 *  «давно не было данных» и есть 'stale'. */
const OK_MIN: Record<string, number> = {
  altegio: 30,      // успешный тик за 30 мин
  amocrm: 120,      // успешный скан за 2 ч
  bitrix24: 120,
  paraplan: 90,     // сводка дашборда считает данные Параплана устаревшими через 90 минут (paraplan-summary)
  meta_ads: 120,    // успешный прогрев за 2 ч
  whatsapp: 1440,   // сообщение за 24 ч
};
const DEFAULT_OK_MIN = 120;

export type IntegrationReadState = {
  state: 'ok' | 'stale' | 'error' | 'off';
  lastSuccessAt: string | null;
  lastError: string | null;
};

/** Статус интеграции на чтении: строка integration_status + окно свежести.
 *  Нет строки (или успеха никогда не было) → 'off'. Ошибка в строке → 'error', даже если успеха ещё не было:
 *  интеграция, которая не заработала с первого тика (неверный пароль Параплана), и есть самая важная проблема. */
export function stateFromRow(
  row: { state: string; lastSuccessAt: Date | null; lastError: string | null } | null | undefined,
  integrationId: string,
  now: Date = new Date(),
): IntegrationReadState {
  if (row?.state === 'error') {
    return { state: 'error', lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null, lastError: row.lastError };
  }
  if (!row?.lastSuccessAt) return { state: 'off', lastSuccessAt: null, lastError: row?.lastError ?? null };
  // «Отключить» пишет state='off', но lastSuccessAt остаётся (история): без этой ветки
  // отключённая интеграция выглядела бы как 'stale'.
  if (row.state === 'off') return { state: 'off', lastSuccessAt: row.lastSuccessAt.toISOString(), lastError: row.lastError };
  if (row.state === 'error') {
    return { state: 'error', lastSuccessAt: row.lastSuccessAt.toISOString(), lastError: row.lastError };
  }
  const ageMin = (now.getTime() - row.lastSuccessAt.getTime()) / 60_000;
  return {
    state: ageMin <= (OK_MIN[integrationId] ?? DEFAULT_OK_MIN) ? 'ok' : 'stale',
    lastSuccessAt: row.lastSuccessAt.toISOString(),
    lastError: row.lastError,
  };
}

/** Переключатель «Запись в amoCRM» (ТЗ §10 п.1): хранится строкой 'amocrm_writes' в
 *  integration_status (state ok = включено, off = выключено) — без миграции. Нет строки =
 *  поведение до переключателя: у подключённого проекта запись включена, у неподключённого нет. */
export function isAmoWritesEnabled(row: { state: string } | null | undefined, amoConnected: boolean): boolean {
  return row ? row.state === 'ok' : amoConnected;
}

/** Разрешена ли сейчас запись в amoCRM этого проекта. Читает строку-переключатель при КАЖДОМ вызове:
 *  выключили посреди прогона — следующая запись уже не уйдёт. Не смогли прочитать базу → «выключено»:
 *  при сомнении в CRM клиента не пишем (записи идемпотентны, следующий цикл повторит).
 *  connected — подключён ли amo у проекта, если вызывающий уже знает (иначе спросим у базы). */
export async function amoWritesEnabled(tenantId: string, connected?: boolean): Promise<boolean> {
  try {
    const [row, t] = await Promise.all([
      prisma.integrationStatus.findUnique({
        where: { tenantId_integrationId: { tenantId, integrationId: 'amocrm_writes' } },
        select: { state: true },
      }),
      connected === undefined
        ? prisma.tenant.findUnique({ where: { id: tenantId }, select: { amoAccessTokenEnc: true } })
        : Promise.resolve(null),
    ]);
    return isAmoWritesEnabled(row, connected ?? !!t?.amoAccessTokenEnc);
  } catch (e) {
    log.warn({ tenantId, err: (e as Error).message }, 'amoWritesEnabled: флаг не прочитан — считаю запись выключенной');
    return false;
  }
}
