// Уведомления ИИ-РОПа в рабочую группу WhatsApp продавцов (решение владельца 06.11).
//
// Событие = подсказка, которая СЕЙЧАС видна в очереди дашборда («Дожать сейчас» / «В работе») с готовым текстом
// модели. Источник — сам ropQueue (общий предикат queueVisibility), поэтому группа и карточки совпадают.
// Ключ подсказки = kind + dueAt + hintedAt: пока ключ тот же, второй раз не шлём; сменился (новая подсказка) — шлём.
//
// Отправка — с номера салона (инстанс клиента) в его рабочую группу через evolution.sendText, как алерт баланса.
// Клиенту мы ничего не пишем: только своим продавцам. Номер клиента в группе салона показывать можно.
//  - тихие часы (по умолчанию 21:00–09:00 Алматы): копим, с 09:00 шлём по важности (срочные первыми);
//  - не чаще 1 сообщения в 20 с, не больше 40 в час (остальное — в следующий час);
//  - ошибка отправки → подсказку не помечаем, повтор через 5 мин, без падений;
//  - включение: всё, что уже видно в очереди, помечается отправленным БЕЗ отправки (не заваливаем группу
//    бэклогом), кроме срочных (urgent или клиент ждёт ответа < 3 ч) — их шлём.

import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { tenantStore } from '../lib/tenant-store.ts';
import { evolution } from './evolution-client.ts';
import { ropQueue, type QueueItem } from './ai-rop.ts';

const log = logger.child({ component: 'rop-notify' });

export const MIN_GAP_MS = 20_000;
export const MAX_PER_HOUR = 40;
export const RETRY_MS = 5 * 60_000;
export const SEED_URGENT_WAIT_MIN = 180;
const ALMATY_MS = 5 * 3600_000;
/** Раздел ИИ-РОПа у клиента: dash.example.kz/<slug>#rop. */
export const DASH_BASE = 'https://dash.example.kz';

export const NotifyConfig = z.object({
  enabled: z.boolean().default(false),
  instance: z.string().min(1).max(100),
  groupJid: z.string().regex(/^[\d-]+@g\.us$/, 'нужен id группы …@g.us'),
  quietFrom: z.number().int().min(0).max(23).default(21),
  quietTo: z.number().int().min(0).max(23).default(9),
  /** Когда включили (служебное): до этого момента бэклог помечается без отправки. */
  seededAt: z.string().nullable().optional(),
});
export type NotifyConfig = z.infer<typeof NotifyConfig>;

export function parseNotify(raw: unknown): NotifyConfig | null {
  const r = NotifyConfig.safeParse(raw);
  return r.success ? r.data : null;
}

/** Ключ подсказки: тот же ключ — то же событие, второй раз не шлём. */
export function notifyKey(it: Pick<QueueItem, 'nextAction' | 'hintedAt'>): string {
  return `${it.nextAction.kind}|${it.nextAction.dueAt}|${it.hintedAt ?? ''}`;
}

/** В группу уходит только карточка с готовым текстом модели (заготовки правил — нет). */
export function isNotifiable(it: QueueItem): boolean {
  return it.nextAction.by === 'model' && !!it.nextAction.text.trim() && !it.nextAction.preparing;
}

/** Срочное: шлём даже при включении (не попадает под «пометить бэклог без отправки»). */
export function isSeedUrgent(it: QueueItem): boolean {
  return it.nextAction.urgent || (it.group === 'waiting' && it.waitingMin != null && it.waitingMin < SEED_URGENT_WAIT_MIN);
}

/** Тихие часы по Алматы: [from, to) через полночь (21 → 9). from === to — тихих часов нет. */
export function inQuietHours(now: Date, from: number, to: number): boolean {
  if (from === to) return false;
  const h = new Date(now.getTime() + ALMATY_MS).getUTCHours();
  return from > to ? h >= from || h < to : h >= from && h < to;
}

/** Начало текущего часа (для лимита 40 в час). */
export const hourStart = (now: Date) => new Date(Math.floor(now.getTime() / 3600_000) * 3600_000);

const KIND: Record<string, string> = {
  reply_now: 'Клиент ждёт ответа', answer_question: 'Вопрос без ответа', follow_up: 'Повторное касание',
  close_booking: 'Довести до записи', offer_alternative: 'Предложить альтернативу', night_morning: 'Ночная заявка',
  confirm: 'Подтвердить запись', none: 'Подсказка',
};

function dur(min: number): string {
  if (min < 60) return `${min} мин`;
  if (min < 48 * 60) return `${Math.round(min / 60)} ч`;
  return `${Math.round(min / 1440)} дн`;
}
const noDash = (s: string) => s.replace(/\s*[—–]\s*/g, ' - ');
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const cutTail = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
export function waDigits(raw: string | null): string {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
  else if (d.length === 10) d = '7' + d;
  return d.length >= 10 ? d : '';
}
function prettyPhone(raw: string | null): string {
  const d = waDigits(raw);
  return d.length === 11 && d.startsWith('7') ? `+7 ${d.slice(1, 4)} ${d.slice(4, 7)} ${d.slice(7, 9)} ${d.slice(9)}` : (raw ?? '');
}

/** Текст сообщения в группу (WhatsApp-разметка *жирный*, _курсив_; без длинного тире). */
export function formatNotify(it: QueueItem, slug: string): string {
  const a = it.nextAction;
  const when = it.waitingMin != null ? `ждёт ${dur(it.waitingMin)}` : it.silentMin != null ? `молчит ${dur(it.silentMin)}` : '';
  const head = `🔔 *${KIND[a.kind] ?? KIND.none}*${when ? ` · ${when}` : ''}${a.urgent ? ' · срочно' : ''}`;
  const who = `👤 ${it.name ? `${it.name} · ${prettyPhone(it.phone)}` : prettyPhone(it.phone) || 'клиент'} · ${it.source === 'ad' ? 'реклама' : 'не реклама'}`;
  const quoteSrc = it.unansweredQuestion || it.lastClientText;
  const lines = [head, oneLine(noDash(who))];
  if (quoteSrc) lines.push(`💬 «${cutTail(oneLine(noDash(quoteSrc)).replace(/^…/, ''), 160)}»`);
  const why = it.blockers[0] ? it.blockers.slice(0, 2).join('; ') : '';
  if (why) lines.push(`🧩 ${cutTail(oneLine(noDash(why)), 140)}`);
  lines.push('✍️ *Готовый текст:*', noDash(a.text.trim()));
  const wa = waDigits(it.phone);
  if (wa) lines.push(`📲 Открыть чат: https://wa.me/${wa}`);
  lines.push(`_ИИ-РОП · ${DASH_BASE}/${slug}#rop_`);
  return lines.join('\n');
}

// ───────────────────────── отправка ─────────────────────────

/** Тесты подменяют паузу между сообщениями и отправку. */
export let sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export let sendToGroup = (instance: string, groupJid: string, text: string): Promise<unknown> => evolution.sendText(instance, groupJid, text);
export function setNotifyIo(io: { sleep?: typeof sleep; send?: typeof sendToGroup }): void {
  if (io.sleep) sleep = io.sleep;
  if (io.send) sendToGroup = io.send;
}

const lastSentAt = new Map<string, number>();
const retryAt = new Map<string, number>();
export function resetNotifyState(): void { lastSentAt.clear(); retryAt.clear(); }

export interface NotifyRun { visible: number; candidates: number; seeded: number; sent: number; quiet: boolean; hourLeft: number; error?: string }

/**
 * Такт уведомлений проекта. maxPerTick — сколько отправить за такт (по умолчанию 3: с паузой 20 с это ~40 с,
 * укладывается в минуту джоба). now — «текущее время» такта.
 */
export function runTenantNotify(tenantId: string, now: Date = new Date(), maxPerTick = 3): Promise<NotifyRun> {
  return tenantStore.run({ tenant: tenantId }, async () => {
    const res: NotifyRun = { visible: 0, candidates: 0, seeded: 0, sent: 0, quiet: false, hourLeft: 0 };
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, ropEnabled: true, ropNotify: true } });
    const cfg = parseNotify(t?.ropNotify);
    if (!t?.ropEnabled || !cfg?.enabled) return res;
    if ((retryAt.get(tenantId) ?? 0) > now.getTime()) { res.error = 'retry_wait'; return res; }

    const q = await ropQueue(tenantId, now);
    if (!q) return res;
    const items = q.items.filter(isNotifiable);   // порядок очереди: срочные → клиент ждёт → приоритет → срок
    res.visible = items.length;
    const states = await prisma.ropChatState.findMany({
      where: { tenantId, conversationId: { in: items.map((i) => i.id) } },
      select: { conversationId: true, notifiedKey: true },
    });
    const sentKey = new Map(states.map((s) => [s.conversationId, s.notifiedKey]));
    let todo = items.filter((i) => sentKey.get(i.id) !== notifyKey(i));

    // Первое включение: бэклог помечаем без отправки, срочные — оставляем к отправке.
    if (!cfg.seededAt) {
      const quiet = todo.filter((i) => !isSeedUrgent(i));
      for (const i of quiet) {
        await prisma.ropChatState.update({ where: { conversationId: i.id }, data: { notifiedKey: notifyKey(i) } });
      }
      res.seeded = quiet.length;
      todo = todo.filter(isSeedUrgent);
      await prisma.tenant.update({ where: { id: tenantId }, data: { ropNotify: { ...cfg, seededAt: now.toISOString() } as Prisma.InputJsonValue } });
    }
    res.candidates = todo.length;
    if (!todo.length) return res;
    if (inQuietHours(now, cfg.quietFrom, cfg.quietTo)) { res.quiet = true; return res; }   // копим до утра

    const sentThisHour = await prisma.ropChatState.count({ where: { tenantId, notifiedAt: { gte: hourStart(now) } } });
    res.hourLeft = Math.max(0, MAX_PER_HOUR - sentThisHour);
    const batch = todo.slice(0, Math.min(maxPerTick, res.hourLeft));
    for (const it of batch) {
      // Пауза между сообщениями: не чаще 1 в 20 с (и между тактами тоже).
      const wait = (lastSentAt.get(tenantId) ?? 0) + MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      // Карточку могли закрыть или отметить «сделано», пока ждали: перед отправкой проверяем ещё раз.
      const fresh = await prisma.ropChatState.findFirst({ where: { tenantId, conversationId: it.id }, select: { closed: true, status: true, notifiedKey: true } });
      if (!fresh || fresh.closed || (fresh.status !== 'open' && fresh.status !== 'snoozed') || fresh.notifiedKey === notifyKey(it)) continue;
      try {
        await sendToGroup(cfg.instance, cfg.groupJid, formatNotify(it, t.slug));
      } catch (e) {
        res.error = (e as Error).message.slice(0, 200);
        retryAt.set(tenantId, now.getTime() + RETRY_MS);   // не помечаем: повтор через 5 мин
        log.warn({ slug: t.slug, err: res.error }, 'rop-notify: отправка в группу не удалась, повтор через 5 мин');
        break;
      }
      lastSentAt.set(tenantId, Date.now());
      await prisma.ropChatState.update({ where: { conversationId: it.id }, data: { notifiedKey: notifyKey(it), notifiedAt: now } });
      res.sent++;
    }
    return res;
  });
}

/** Пример для кнопки «Отправить тест» в админке: последняя видимая подсказка с текстом модели. */
export async function sendTestNotify(tenantId: string, cfg: Pick<NotifyConfig, 'instance' | 'groupJid'>, slug: string, now: Date = new Date()): Promise<{ sent: boolean; text: string }> {
  const q = await ropQueue(tenantId, now);
  const it = q?.items.find(isNotifiable);
  const text = it ? `🧪 Тест уведомлений ИИ-РОПа\n\n${formatNotify(it, slug)}`
    : '🧪 Тест уведомлений ИИ-РОПа: сейчас в очереди нет подсказок с готовым текстом. Сюда будут приходить клиенты, которых пора дожать.';
  await sendToGroup(cfg.instance, cfg.groupJid, text);
  return { sent: true, text };
}
