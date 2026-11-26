// Остаток предоплаченного баланса рекламного кабинета Meta и решение «слать ли алерт».
// Чистые функции без I/O — крон jobs/ad-balance-alert.ts подаёт сюда данные Graph API.
//
// Зачем считать самим: у кабинета с ручным пополнением (клиент вносит депозит картой, Meta
// списывает накопленный расход с «Предоплаченного баланса») API НЕ отдаёт поле «доступные
// средства»: is_prepay_account=false, funding_source_details — просто карта. Повод (01.11, Luma):
// депозит кончился 31.10 в 00:48 по Алматы, кабинет ушёл в «Требуется оплата», реклама стояла
// до утра — клиенту забыли напомнить пополнить.
//
// Модель (сверена с историей Luma ADS до цента: 12.08–02.09 внесено 2620,00 $ = списано 2620,00 $):
//   остаток = Σ пополнений − Σ списаний − ещё не списанный расход (balance),
// считая ОТ последнего момента, когда деньги кончились (статус «Требуется оплата»/«Отсрочка»):
// тогда баланс ≈ 0. Считать «за всю жизнь» нельзя — до перехода на депозиты кабинет платил
// картой напрямую, и те списания с пополнениями не сходятся. Чем дольше кабинет не обнуляется,
// тем больше может набежать погрешность (купоны, редкие прямые списания картой) — поэтому
// рядом с порогом есть точный алерт по статусу кабинета.

import { z } from 'zod';

export interface FbActivity { event_type: string; event_time: string; extra_data?: string }

/** Настройка алерта тенанта (tenants.balance_alert). Одна схема для крона и админки. */
export const BalanceAlertConfig = z.object({
  enabled: z.boolean(),
  adAccount: z.string().regex(/^act_\d+$/),
  instance: z.string().min(1),
  groupJid: z.string().regex(/@g\.us$/),
  // Порог остатка депозита; отрицательный = «уже крутится в долг на N» (Luma: −100).
  thresholdUsd: z.number().min(-10_000).max(100_000).default(200),
  state: z.object({ lowAt: z.string().optional(), stopAt: z.string().optional() }).default({}),
});
export type BalanceAlertConfig = z.infer<typeof BalanceAlertConfig>;

/** account_status кабинета Meta: 1 ACTIVE; 3 UNSETTLED, 8 PENDING_SETTLEMENT, 9 IN_GRACE_PERIOD —
 *  проблемы оплаты, показ остановлен или вот-вот остановится. Прочие (2 DISABLED и т.п.) — не про деньги. */
export const ACTIVE_STATUS = 1;
export const BILLING_PROBLEM_STATUSES = new Set([3, 8, 9]);

/** Подписи статуса в журнале activities, означающие «деньги кончились». Журнал отдаёт их на языке
 *  пользователя токена, поэтому держим и русские, и английские. Сравнение — без регистра. */
const FUNDS_OUT_LABELS = new Set([
  'требуется оплата', 'в состоянии отсрочки платежей',
  'unsettled', 'payment required', 'in grace period', 'pending settlement',
]);

/** Повтор алерта, пока ситуация не исправлена: не чаще раза в сутки. */
export const REPEAT_MS = 24 * 60 * 60 * 1000;

/** Тихие часы: сообщение пишется в общий чат с клиентом — ночью не будим. Алматы = UTC+5 круглый
 *  год (без перехода на летнее время с 01.03.2024). Ночной алерт уйдёт в первый утренний прогон. */
export const SEND_FROM_HOUR = 9;
export const SEND_TO_HOUR = 21;
export function inSendWindow(now: Date): boolean {
  const h = (now.getUTCHours() + 5) % 24;
  return h >= SEND_FROM_HOUR && h < SEND_TO_HOUR;
}

function extra(e: FbActivity): any {
  try { return JSON.parse(e.extra_data || '{}'); } catch { return {}; }
}

/** Событие «деньги кончились» (точка отсчёта остатка). Нужна и чтению журнала: дальше страницы,
 *  где оно нашлось, листать незачем — старые события в расчёт не идут. */
export function isFundsOutEvent(e: FbActivity): boolean {
  return e.event_type === 'ad_account_update_status'
    && FUNDS_OUT_LABELS.has(String(extra(e).new_value ?? '').trim().toLowerCase());
}

export interface RemainingResult {
  /** null — точки отсчёта (обнуления) нет в окне журнала: остаток посчитать нельзя. */
  remainingCents: number | null;
  anchorAt: string | null;
  addedCents: number;
  chargedCents: number;
}

/**
 * Остаток в центах валюты кабинета. activities — журнал кабинета в ЛЮБОМ порядке; balanceCents —
 * поле balance кабинета (расход, ещё не списанный с баланса; в Ads Manager — «Задолженность»).
 */
export function computeRemaining(activities: FbActivity[], balanceCents: number): RemainingResult {
  const byTime = activities.slice().sort((a, b) => a.event_time.localeCompare(b.event_time));
  let anchorAt: string | null = null;
  for (const e of byTime) if (isFundsOutEvent(e)) anchorAt = e.event_time; // берём ПОСЛЕДНЕЕ обнуление
  if (!anchorAt) return { remainingCents: null, anchorAt: null, addedCents: 0, chargedCents: 0 };

  let addedCents = 0, chargedCents = 0;
  for (const e of byTime) {
    if (e.event_time <= anchorAt) continue;
    if (e.event_type === 'funding_event_successful') addedCents += Number(extra(e).amount) || 0;
    if (e.event_type === 'ad_account_billing_charge') chargedCents += Number(extra(e).new_value) || 0;
  }
  return { remainingCents: addedCents - chargedCents - (Number(balanceCents) || 0), anchorAt, addedCents, chargedCents };
}

export interface BalanceAlertState { lowAt?: string; stopAt?: string }
export type AlertKind = 'low' | 'stop' | null;

/**
 * Решение по одному прогону крона. Возвращает, какой алерт слать (или null), и новое состояние.
 *  - статус «проблема оплаты» → 'stop' (раз в сутки, пока не оплатят);
 *  - кабинет активен и остаток ниже порога → 'low' (раз в сутки, пока не пополнят);
 *  - пополнили (остаток ≥ порога) / кабинет снова активен → состояние сбрасывается, и следующий
 *    спад сразу даст новый алерт.
 * Состояние меняет вызывающий только ПОСЛЕ успешной отправки — иначе упавшая отправка
 * «съела» бы алерт на сутки.
 */
export function decideAlert(p: {
  status: number; remainingCents: number | null; thresholdCents: number; state: BalanceAlertState; now: Date;
}): { kind: AlertKind; state: BalanceAlertState } {
  const st: BalanceAlertState = { ...p.state };
  const due = (at?: string) => !at || p.now.getTime() - new Date(at).getTime() >= REPEAT_MS;

  if (BILLING_PROBLEM_STATUSES.has(p.status)) {
    if (due(st.stopAt)) return { kind: 'stop', state: { ...st, stopAt: p.now.toISOString() } };
    return { kind: null, state: st };
  }
  if (p.status !== ACTIVE_STATUS) return { kind: null, state: st }; // заблокирован и т.п. — не про деньги

  delete st.stopAt; // снова активен — эпизод остановки закрыт
  if (p.remainingCents == null) return { kind: null, state: st };
  if (p.remainingCents >= p.thresholdCents) { delete st.lowAt; return { kind: null, state: st }; }
  if (due(st.lowAt)) return { kind: 'low', state: { ...st, lowAt: p.now.toISOString() } };
  return { kind: null, state: st };
}

/** Подпись: сообщение уходит от номера клиента — без неё участники примут его за администратора. */
const SIGN = '\n\n— ИИ-помощник Радара';

function money(cents: number, currency: string): string {
  const v = Math.max(0, cents) / 100;
  const s = v.toLocaleString('ru-RU', { maximumFractionDigits: v >= 100 ? 0 : 2 });
  return currency === 'USD' ? `${s} $` : `${s} ${currency}`;
}

function daysPhrase(days: number): string {
  if (days < 1) return 'меньше чем на сутки';
  const r = Math.round(days * 2) / 2; // до полудня: «1,5 дня», «3 дня»
  if (!Number.isInteger(r)) return `примерно на ${String(r).replace('.', ',')} дня`;
  const n = r % 100, d = r % 10;
  const w = n >= 11 && n <= 14 ? 'дней' : d === 1 ? 'день' : d >= 2 && d <= 4 ? 'дня' : 'дней';
  return `примерно на ${r} ${w}`;
}

/** Текст «осталось меньше порога». perDayCents — средний расход в день за последнюю неделю.
 *  Порог может быть отрицательным (просьба Luma 01.11: писать, когда реклама уже крутится в долг
 *  на 200 $): остаток < 0 → депозит кончился, Meta копит задолженность до проваленного списания.
 *  Когда именно остановит — Meta не сообщает (у Luma 31.10 — при ~360 $ долга), прогноз не даём. */
export function formatLow(name: string, remainingCents: number, perDayCents: number, currency: string): string {
  if (remainingCents < 0) {
    const pace = perDayCents > 0 ? ` (расход ~${money(perDayCents, currency)}/день)` : '';
    return `⚠️ Депозит на рекламном кабинете ${name} закончился, реклама уже крутится в долг: задолженность ~${money(-remainingCents, currency)}${pace}. Meta может остановить показы в любой момент — пожалуйста, пополните баланс.${SIGN}`;
  }
  const rest = `⚠️ На рекламном кабинете ${name} осталось ~${money(remainingCents, currency)}.`;
  const when = perDayCents > 0
    ? ` При текущем расходе (~${money(perDayCents, currency)}/день) хватит ${daysPhrase(remainingCents / perDayCents)}.`
    : '';
  return `${rest}${when} Пожалуйста, пополните баланс, чтобы реклама не остановилась.${SIGN}`;
}

export function formatStop(name: string): string {
  return `🛑 Реклама ${name} остановлена: Meta требует оплату. Пополните баланс рекламного кабинета, показы возобновятся сразу после оплаты.${SIGN}`;
}

/** Когда остаток пересечёт порог при текущем расходе. null — расхода нет или остаток неизвестен;
 *  если уже ниже порога — сейчас. */
export function forecastCross(remainingCents: number | null, thresholdCents: number, perDayCents: number, now: Date): Date | null {
  if (remainingCents == null || perDayCents <= 0) return null;
  if (remainingCents < thresholdCents) return now;
  return new Date(now.getTime() + ((remainingCents - thresholdCents) / perDayCents) * 86_400_000);
}

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

/** «4 ноября, в середине дня» по Алматы (UTC+5). Часть дня — грубо: прогноз по среднему расходу,
 *  точный час обещать клиенту нельзя. */
export function almatyWhen(d: Date): string {
  const a = new Date(d.getTime() + 5 * 3_600_000);
  const h = a.getUTCHours();
  const part = h < 6 ? 'ночью' : h < 12 ? 'утром' : h < 15 ? 'в середине дня' : h < 18 ? 'во второй половине дня' : 'вечером';
  return `${a.getUTCDate()} ${MONTHS[a.getUTCMonth()]}, ${part}`;
}

/** Порог словами: «на балансе останется меньше 200 $» / «реклама уйдёт в долг на 100 $». */
function thresholdPhrase(thresholdCents: number, currency: string): string {
  return thresholdCents >= 0
    ? `на балансе останется меньше ${money(thresholdCents, currency)}`
    : `депозит закончится и реклама уйдёт в долг на ${money(-thresholdCents, currency)}`;
}

/** Приветствие ИИ-помощника для кнопки в админке. Оператор видит и правит текст до отправки. */
export function formatIntro(p: {
  name: string; remainingCents: number | null; perDayCents: number; currency: string; thresholdCents: number; now: Date;
}): string {
  const head = `Добрый день! 👋 Я ИИ-помощник Радара. Буду следить за балансом рекламного кабинета ${p.name} и писать сюда, когда ${thresholdPhrase(p.thresholdCents, p.currency)}.`;
  let body = '';
  if (p.remainingCents != null) {
    const now = p.remainingCents >= 0
      ? `Сейчас на балансе ~${money(p.remainingCents, p.currency)}.`
      : `Сейчас депозит уже закончился, задолженность ~${money(-p.remainingCents, p.currency)}.`;
    const at = forecastCross(p.remainingCents, p.thresholdCents, p.perDayCents, p.now);
    const when = !at ? '' : at.getTime() <= p.now.getTime()
      ? ' Это уже произошло — пожалуйста, пополните баланс.'
      : ` При текущем расходе (~${money(p.perDayCents, p.currency)} в день) это произойдёт примерно ${almatyWhen(at)}. Я напомню, не беспокойтесь!`;
    body = `\n\n${now}${when}`;
  }
  return `${head}${body}${SIGN}`;
}
