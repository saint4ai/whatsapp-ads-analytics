// Админка Параплана (ТЗ админки, задача «Параплан — новый модуль подключения»).
// Здесь только то, что нужно экрану: проверка аккаунта с лимитом частоты, сохранение списка аккаунтов
// (пароль только на запись), статусы филиалов, настройки частоты синка и смещение тиков. Сам клиент Параплана
// (services/paraplan-client.ts) и джоб синка не трогаем: зовём только их экспорты.
// Протокол: documents/paraplan-readonly-protocol.md (белый список запросов, капча после 5 неудачных входов).

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { encrypt } from '../lib/crypto.ts';
import {
  decryptParaplanAccounts, getParaplanStatus, hostThrottledUntil, resetParaplanAccount,
  type ParaplanAccount, type ParaplanProbeResult,
} from '../services/paraplan-client.ts';

// ─── Настройки частоты ───────────────────────────────────────────────────────

/** Строка-хранилище в integration_status (без миграции): состояние всегда 'off', JSON лежит в last_error.
 *  Каталожные интеграции её не видят (экран и «Проблемы» берут только id из каталога). */
export const PARAPLAN_SETTINGS_ID = 'paraplan_settings';

export const PARAPLAN_DEFAULTS = { intervalMin: 30, maxRequestsPerTick: 60, pauseSec: 1 } as const;

/** Границы мягкие в сторону бережности к Параплану: интервал не меньше 15 минут, потолок запросов не выше
 *  прежних 60, пауза между запросами не меньше секунды. Интервал не больше 60: сводка дашборда считает данные
 *  устаревшими через 90 минут после последней полной синхронизации (paraplan-summary). */
export const PARAPLAN_LIMITS = {
  intervalMin: { min: 15, max: 60 },
  maxRequestsPerTick: { min: 10, max: 60 },
  pauseSec: { min: 1, max: 10 },
} as const;

export const paraplanSettingsSchema = z.object({
  intervalMin: z.number().int().min(PARAPLAN_LIMITS.intervalMin.min).max(PARAPLAN_LIMITS.intervalMin.max),
  maxRequestsPerTick: z.number().int().min(PARAPLAN_LIMITS.maxRequestsPerTick.min).max(PARAPLAN_LIMITS.maxRequestsPerTick.max),
  pauseSec: z.number().int().min(PARAPLAN_LIMITS.pauseSec.min).max(PARAPLAN_LIMITS.pauseSec.max),
});
export type ParaplanSettings = z.infer<typeof paraplanSettingsSchema>;

/** Читает сохранённые значения; битое или вне границ → значение по умолчанию (не падает). */
export function parseParaplanSettings(raw: string | null | undefined): ParaplanSettings {
  let obj: Record<string, unknown> = {};
  try { obj = raw ? JSON.parse(raw) : {}; } catch { obj = {}; }
  const pick = (k: keyof ParaplanSettings): number => {
    const one = paraplanSettingsSchema.shape[k].safeParse(obj?.[k]);
    return one.success ? one.data : PARAPLAN_DEFAULTS[k];
  };
  return { intervalMin: pick('intervalMin'), maxRequestsPerTick: pick('maxRequestsPerTick'), pauseSec: pick('pauseSec') };
}

export async function getParaplanSettings(tenantId: string): Promise<ParaplanSettings> {
  const row = await prisma.integrationStatus.findUnique({
    where: { tenantId_integrationId: { tenantId, integrationId: PARAPLAN_SETTINGS_ID } },
    select: { lastError: true },
  });
  return parseParaplanSettings(row?.lastError);
}

export async function saveParaplanSettings(tenantId: string, s: ParaplanSettings): Promise<void> {
  const json = JSON.stringify(s);
  await prisma.integrationStatus.upsert({
    where: { tenantId_integrationId: { tenantId, integrationId: PARAPLAN_SETTINGS_ID } },
    create: { tenantId, integrationId: PARAPLAN_SETTINGS_ID, state: 'off', lastError: json },
    update: { state: 'off', lastError: json },
  });
}

/** Джоб синка читает настройки через getParaplanSettings, ставит тики по nextParaplanTickAt и передаёт потолок
 *  запросов и паузу в клиент (jobs/paraplan-sync.ts). Пока флаг false, экран честно пишет, что сохранённые
 *  значения ещё не применяются. */
export const PARAPLAN_SETTINGS_APPLIED_BY_SYNC = true;

// ─── Смещение тиков ──────────────────────────────────────────────────────────

/** Смещение тика филиала внутри интервала, мс: хеш tenantId+companyId. Детерминировано (после рестарта то же
 *  самое) и всегда в [0, интервал): тики тенантов и филиалов расходятся и не бьют по Параплану одновременно. */
export function paraplanTickOffsetMs(tenantId: string, companyId: string, intervalMin: number): number {
  const interval = intervalMin * 60_000;
  const h = createHash('sha256').update(`${tenantId}:${companyId}`).digest();
  return h.readUInt32BE(0) % interval;
}

/** Ближайший тик филиала строго после now (мс с эпохи): сетка «каждые интервал минут» со сдвигом offset. */
export function nextParaplanTickAt(tenantId: string, companyId: string, intervalMin: number, now: number = Date.now()): number {
  const interval = intervalMin * 60_000;
  const offset = paraplanTickOffsetMs(tenantId, companyId, intervalMin);
  return (Math.floor((now - offset) / interval) + 1) * interval + offset;
}

// ─── Лимит частоты «Проверить» ───────────────────────────────────────────────

/** Не чаще раза в 30 секунд на аккаунт, и не больше трёх неудачных входов подряд за 15 минут: пять неудач
 *  подряд включают капчу на учётку сотрудника клиента (протокол §3), нам важно не дойти до пяти. */
export const PROBE_MIN_GAP_MS = 30_000;
export const PROBE_FAIL_LIMIT = 3;
export const PROBE_FAIL_WINDOW_MS = 15 * 60_000;

const probeLast = new Map<string, number>();
const probeFails = new Map<string, number[]>();
const probeKey = (tenantId: string, username: string) => `${tenantId}:${username.trim().toLowerCase()}`;

export type ProbeGate = { ok: true } | { ok: false; kind: 'interval' | 'lockout'; retryAfterSec: number };

/** Можно ли сейчас проверять этот аккаунт. Не меняет состояние: отметка о проверке ставится probeMark. */
export function probeGate(tenantId: string, username: string, now: number = Date.now()): ProbeGate {
  const key = probeKey(tenantId, username);
  const fails = (probeFails.get(key) ?? []).filter((ts) => now - ts < PROBE_FAIL_WINDOW_MS);
  if (fails.length >= PROBE_FAIL_LIMIT) {
    return { ok: false, kind: 'lockout', retryAfterSec: Math.ceil((fails[0] + PROBE_FAIL_WINDOW_MS - now) / 1000) };
  }
  const last = probeLast.get(key);
  if (last !== undefined && now - last < PROBE_MIN_GAP_MS) {
    return { ok: false, kind: 'interval', retryAfterSec: Math.ceil((last + PROBE_MIN_GAP_MS - now) / 1000) };
  }
  return { ok: true };
}

/** Отметить проверку. Неудачным входом считаем только отказ логина или пароля: пауза хоста, сбой Параплана
 *  и капча на счётчик не влияют (они не от нашего неверного ввода). */
export function probeMark(tenantId: string, username: string, outcome: ParaplanProbeResult, now: number = Date.now()): void {
  const key = probeKey(tenantId, username);
  probeLast.set(key, now);
  if (outcome.ok) { probeFails.delete(key); return; }
  if (outcome.reason === 'login_failed') {
    probeFails.set(key, [...(probeFails.get(key) ?? []).filter((ts) => now - ts < PROBE_FAIL_WINDOW_MS), now]);
  }
}

/** Для тестов. */
export function resetProbeLimits(): void { probeLast.clear(); probeFails.clear(); }

// ─── Тексты: причина + выход ─────────────────────────────────────────────────

const LOGIN_HINT = 'После 5 неудачных входов Параплан попросит капчу: проверьте логин и пароль.';

/** Отказ проверки аккаунта (кнопка «Проверить»): что случилось и что делать. */
export function probeFailText(reason: string, throttledUntil?: Date | null): { message: string; hint: string } {
  switch (reason) {
    case 'captcha':
      return {
        message: 'Параплан просит войти вручную',
        hint: 'Войдите в кабинет, пройдите капчу, затем «Сбросить остановку».',
      };
    case 'login_failed':
      return { message: 'Логин или пароль не подошли', hint: LOGIN_HINT };
    case 'throttled': {
      const at = throttledUntil ? ` Пауза до ${hhmm(throttledUntil)}.` : '';
      return { message: 'Параплан просит не частить', hint: `Запрос не отправлялся.${at} Повторите проверку позже.` };
    }
    case 'http_error':
      return { message: 'Параплан ответил ошибкой сервера', hint: 'Подождите несколько минут и проверьте ещё раз.' };
    case 'shape_changed':
      return {
        message: 'Параплан изменил формат ответа',
        hint: 'Не сохраняйте подключение и сообщите разработчику: нужно сверить разбор с новой версией API.',
      };
    case 'paraplan_payment_overdue':
      return {
        message: 'У компании просрочена оплата Параплана',
        hint: 'Вход прошёл, но часть данных недоступна. Оплатите тариф в Параплане и проверьте ещё раз.',
      };
    default:
      return { message: 'Не получилось войти', hint: 'Проверьте, что сервер видит paraplancrm.ru, и повторите. Если повторяется, сообщите разработчику.' };
  }
}

export function gateText(g: Extract<ProbeGate, { ok: false }>): string {
  return g.kind === 'interval'
    ? `Этот сотрудник проверяется не чаще раза в 30 секунд. Подождите ${g.retryAfterSec} с.`
    : `Три неудачных входа подряд. Остановитесь, чтобы Параплан не включил капчу: проверьте логин и пароль в самом кабинете и повторите через ${Math.ceil(g.retryAfterSec / 60)} мин.`;
}

/** Состояние филиала в синке: причина + выход, и нужна ли кнопка «Сбросить остановку».
 *  Сброс не показываем там, где он только повторил бы тот же отказ: при неверном пароле сначала меняют пароль
 *  (новый пароль сам создаёт новую сессию), иначе лишний вход приблизит капчу. */
export function branchReasonText(reason: string | null): { text: string; fix: string | null; canReset: boolean } {
  switch (reason) {
    case null:
      return { text: 'Ждём первый проход синка', fix: 'Он начнётся сам, в пределах интервала синка.', canReset: false };
    case 'captcha':
      return { text: 'Параплан просит войти вручную', fix: 'Войдите в кабинет под этим сотрудником, пройдите капчу и нажмите «Сбросить остановку».', canReset: true };
    case 'login_failed':
      return { text: 'Логин или пароль не подошли', fix: `Введите верный пароль в строке филиала и сохраните: остановка снимется сама. ${LOGIN_HINT}`, canReset: false };
    case 'unauthorized':
      return { text: 'Параплан закрыл сессию сотрудника', fix: 'Проверьте, что сотрудник не удалён и пароль не менялся, затем нажмите «Сбросить остановку».', canReset: true };
    case 'company_mismatch':
      return { text: 'У служебного пользователя нет роли в этом филиале', fix: 'Добавьте сотруднику роль «Только просмотр» в этом филиале в Параплане и нажмите «Сбросить остановку».', canReset: true };
    case 'shape_changed':
      return { text: 'Параплан изменил формат ответа', fix: 'Данные филиала остановлены, чтобы не показывать нули. Сообщите разработчику.', canReset: false };
    case 'throttled':
      return { text: 'Параплан просит не частить', fix: 'Синк подождёт сам, делать ничего не нужно.', canReset: false };
    case 'partial':
      return { text: 'За один проход прочитано не всё', fix: 'Остальное дочитают следующие проходы, делать ничего не нужно.', canReset: false };
    case 'http_error':
      return { text: 'Параплан ответил ошибкой сервера', fix: 'Следующая попытка на следующем проходе. Если так несколько проходов подряд, сообщите разработчику.', canReset: false };
    case 'paraplan_payment_overdue':
      return { text: 'У компании просрочена оплата Параплана', fix: 'Продажи абонементов недоступны, остальное читается. Оплатите тариф в Параплане: статус вернётся сам.', canReset: false };
    default:
      return { text: 'Не удалось прочитать данные', fix: 'Если повторяется несколько проходов подряд, сообщите разработчику.', canReset: false };
  }
}

function hhmm(d: Date): string {
  return d.toLocaleTimeString('ru-RU', { timeZone: 'Asia/Almaty', hour: '2-digit', minute: '2-digit' });
}

// ─── Аккаунты тенанта ────────────────────────────────────────────────────────

export const PASSWORD_MASK = '•••• задан';

const accountInput = z.object({
  companyId: z.string().trim().min(1).max(64).regex(/^[\w-]+$/),
  branch: z.string().trim().min(1).max(80),
  username: z.string().trim().min(1).max(120),
  password: z.string().min(1).max(200).optional(),
});
export const paraplanPutSchema = z.object({ accounts: z.array(accountInput).min(1).max(10) });
export type ParaplanAccountInput = z.infer<typeof accountInput>;

/** Пароль наружу не отдаём никогда: логин показываем (он нужен, чтобы понять, чей это сотрудник), пароль маской. */
export function maskParaplanAccounts(accounts: ParaplanAccount[]) {
  return accounts.map((a) => ({ companyId: a.companyId, branch: a.branch, username: a.username, password: PASSWORD_MASK, passwordSet: true }));
}

/** Склеить присланные строки с сохранёнными: пароль не прислали и логин тот же → берём прежний пароль
 *  (экран его не знает). Ошибка с текстом для экрана: два аккаунта на один филиал, нет пароля.
 *  Один служебный пользователь может обслуживать несколько филиалов (решение Александра 24.10.2026): строки с
 *  одним логином разрешены, но пароль у них один (вход общий), разные пароли это ошибка ввода. */
export function mergeParaplanAccounts(stored: ParaplanAccount[], input: ParaplanAccountInput[]): { ok: true; accounts: ParaplanAccount[] } | { ok: false; error: string } {
  const seenCompany = new Set<string>();
  const loginPassword = new Map<string, { password: string; branch: string }>();
  const accounts: ParaplanAccount[] = [];
  for (const a of input) {
    if (seenCompany.has(a.companyId)) return { ok: false, error: `Два аккаунта на один филиал («${a.branch}»). Оставьте один.` };
    seenCompany.add(a.companyId);
    const prev = stored.find((s) => s.companyId === a.companyId);
    const password = a.password ?? (prev && prev.username === a.username ? prev.password : undefined);
    if (!password) return { ok: false, error: `Для филиала «${a.branch}» введите пароль и нажмите «Проверить».` };
    const login = a.username.toLowerCase();
    const same = loginPassword.get(login);
    if (same && same.password !== password) {
      return { ok: false, error: `У сотрудника «${a.username}» один пароль на все его филиалы, а в строках «${same.branch}» и «${a.branch}» пароли разные.` };
    }
    loginPassword.set(login, { password, branch: a.branch });
    accounts.push({ companyId: a.companyId, branch: a.branch, username: a.username, password });
  }
  return { ok: true, accounts };
}

/** Филиал уже подключён у другого проекта: записи одного клиента не должны попасть в дашборд другого
 *  (та же защита, что у филиалов Altegio). Возвращает имя проекта-владельца или null. */
export async function paraplanBranchOwner(tenantId: string, companyId: string): Promise<string | null> {
  const others = await prisma.tenant.findMany({
    where: { deletedAt: null, id: { not: tenantId }, paraplanAccountsEnc: { not: null } },
    select: { name: true, paraplanAccountsEnc: true },
  });
  for (const o of others) {
    try {
      if (decryptParaplanAccounts(o.paraplanAccountsEnc).some((a) => a.companyId === companyId)) return o.name;
    } catch { /* битое поле у чужого проекта сравнению не мешает */ }
  }
  return null;
}

export async function loadParaplanAccounts(tenantId: string): Promise<ParaplanAccount[] | null> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { paraplanAccountsEnc: true } });
  if (!t) return null;
  return decryptParaplanAccounts(t.paraplanAccountsEnc);
}

/** Записать список; у убранных и сменивших логин филиалов сбросить сессию и статус в памяти синка. */
export async function saveParaplanAccounts(tenantId: string, before: ParaplanAccount[], accounts: ParaplanAccount[]): Promise<void> {
  await prisma.tenant.update({ where: { id: tenantId }, data: { paraplanAccountsEnc: encrypt(JSON.stringify(accounts)) } });
  for (const b of before) {
    const now = accounts.find((a) => a.companyId === b.companyId);
    if (!now || now.username !== b.username) resetParaplanAccount(tenantId, b.companyId);
  }
}

/** Экран статуса: по каждому филиалу итоги последнего прохода синка (в памяти процесса) + причина и выход. */
export function paraplanBranchesView(tenantId: string, accounts: ParaplanAccount[], settings: ParaplanSettings, now: number = Date.now()) {
  return accounts.map((a) => {
    const st = getParaplanStatus(tenantId, a.companyId);
    const reason = st ? st.reason : null;
    const text = branchReasonText(reason);
    return {
      companyId: a.companyId,
      branch: a.branch,
      username: a.username,
      ok: !!st?.ok,
      reason: st?.ok ? null : reason,
      pending: !st,
      text: st?.ok ? 'Данные идут' : text.text,
      fix: st?.ok ? null : text.fix,
      canReset: !st?.ok && text.canReset,
      lastSyncAt: st?.lastSyncAt ?? null,
      throttledUntil: st?.throttledUntil ?? null,
      lastTick: st?.lastTick ?? null,
      offsetSec: Math.round(paraplanTickOffsetMs(tenantId, a.companyId, settings.intervalMin) / 1000),
      nextTickAt: new Date(nextParaplanTickAt(tenantId, a.companyId, settings.intervalMin, now)).toISOString(),
    };
  });
}

export function paraplanHostPause(): string | null {
  return hostThrottledUntil()?.toISOString() ?? null;
}
