// «ИИ-РОП»: разбор переписок WhatsApp в моменте и подсказки продавцу «кого и чем дожать».
// Логика (правила, промпт, разбор, бюджет) — в ai-rop-core.ts; здесь БД, вызов модели, очередь и итоги.
//
// Клиентам мы ничего не отправляем: только подсказки в дашборде. Altegio — только чтение (наша копия
// altegio_records). Пишем только в свои таблицы: rop_chat_state, rop_events, rop_usage.
//
// Персональные данные: в модель уходят роли, время, тексты без телефонов и почты (redactForModel), прошлая
// сводка и факты. Имени, телефона, id проекта и переписки в промпте нет.
//
// Изоляция проектов: каждая функция берёт tenantId, ставит ALS-контекст (RLS app.current_tenant) и вдобавок
// пишет явный tenantId в каждый where.

import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import { config } from '../lib/config.ts';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { tenantStore } from '../lib/tenant-store.ts';
import { safeError } from './conversation-quality.ts';
import { nightInfo } from './night-assistant.ts';
import { recordAiUsage, spentByFeatures } from './ai-usage.ts';
import {
  DEFAULT_MODEL, MAX_NEW_MESSAGES, MAX_OUTPUT_TOKENS, RESULT_SCHEMA, ROP_MODELS, WAITING_KINDS,
  almatyDay, buildPrompt, budgetLeft, canCall, dueChats, isHot, isSubstantive, mergeAction, modelMayClose,
  parseResult, pickModel, queueVisibility, ropCostUsd, ruleVerdict, systemText,
  type Booking, type Budget, type DueCandidate, type ModelResult, type NextAction, type RopMsg, type RuleVerdict,
} from './ai-rop-core.ts';

const log = logger.child({ component: 'ai-rop' });

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Новые чаты берём за 7 дней: включение проекта не разбирает всю историю. */
const LOOKBACK_MS = 7 * DAY;
/** Хвост переписки для правил (касания, предоплата, запись в чате). */
const TAIL = 60;
/** Потолок вызовов модели на проект за один такт джоба (минута): без всплесков после простоя. */
export const MAX_MODEL_CALLS_PER_TICK = 15;
/** Есть подсказки без текста модели (первые часы после включения, всплеск) — такт разбирает больше, в рамках бюджета. */
export const BACKLOG_MODEL_CALLS_PER_TICK = 60;
const BACKLOG_SCAN = 300;
/** Перепроверка открытых подсказок правилами (запись появилась в Altegio, сроки): раз в 15 минут на чат. */
const RECHECK_MS = 15 * 60_000;
const RECHECK_LIMIT = 100;
/** Ошибка модели по чату → пауза, чтобы не жечь бюджет повторами. */
const CHAT_BACKOFF_MS = 30 * 60_000;
const TENANT_BACKOFF_MS = 60 * 60_000; // ключ отклонён, лимит API и т.п.

const chatBackoff = new Map<string, number>();
const tenantBackoff = new Map<string, number>();
/** Для тестов: сбросить паузы после ошибок. */
export function resetRopBackoff(): void { chatBackoff.clear(); tenantBackoff.clear(); }

function withTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  if (!tenantId) throw new Error('tenantId обязателен');
  return tenantStore.run({ tenant: tenantId }, fn);
}

// ───────────────────────── настройки проекта ─────────────────────────

const playbookCache = new Map<string, string | null>();
/** Плейбук из файла rop-playbooks/<slug>.md (если в БД пусто). */
export function playbookFile(slug: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return null;
  if (playbookCache.has(slug)) return playbookCache.get(slug)!;
  let text: string | null = null;
  try { text = readFileSync(new URL(`./rop-playbooks/${slug}.md`, import.meta.url), 'utf8'); } catch { text = null; }
  playbookCache.set(slug, text);
  return text;
}

export interface RopSettings {
  tenantId: string; slug: string; enabled: boolean;
  dailyUsd: number; monthlyUsd: number | null;
  model: string | null; hotModel: string | null;
  playbook: string | null; playbookFromFile: boolean;
}

export async function ropSettings(tenantId: string): Promise<RopSettings | null> {
  const t = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { id: true, slug: true, ropEnabled: true, ropDailyUsd: true, ropMonthlyUsd: true, ropModel: true, ropHotModel: true, ropPlaybook: true },
  });
  if (!t) return null;
  const db = t.ropPlaybook?.trim() ? t.ropPlaybook : null;
  const file = db ? null : playbookFile(t.slug);
  return {
    tenantId: t.id, slug: t.slug, enabled: t.ropEnabled,
    dailyUsd: Number(t.ropDailyUsd?.toString() ?? 2), monthlyUsd: t.ropMonthlyUsd == null ? null : Number(t.ropMonthlyUsd.toString()),
    model: t.ropModel && ROP_MODELS.includes(t.ropModel) ? t.ropModel : null,
    hotModel: t.ropHotModel && ROP_MODELS.includes(t.ropHotModel) ? t.ropHotModel : null,
    playbook: db ?? file, playbookFromFile: !db && !!file,
  };
}

// ───────────────────────── расход ─────────────────────────

const dayDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
const num = (d: Prisma.Decimal | number | null | undefined) => (d == null ? 0 : Number(d.toString()));
const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

/** Потрачено сегодня и с начала месяца (по Алматы). */
/** Потрачено ИИ-РОПом (обычный и горячий разбор) сегодня и с начала месяца, по Алматы — из единого учёта ai_usage. */
export async function spentUsd(tenantId: string, now: Date): Promise<{ today: number; month: number }> {
  return spentByFeatures(tenantId, ['rop', 'rop_hot'], now);
}

// ───────────────────────── модель ─────────────────────────

let clientCache: { key: string; client: Anthropic } | null = null;
export function ropKeyConfigured(): boolean { return !!config.ANTHROPIC_API_KEY; }
function getClient(): Anthropic {
  const key = config.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY не задан');
  if (!clientCache || clientCache.key !== key) clientCache = { key, client: new Anthropic({ apiKey: key, maxRetries: 2 }) };
  return clientCache.client;
}

/** Запрос модели: системный промпт с плейбуком кешируется (одинаковый для всех чатов проекта), thinking выкл. */
export function buildRequest(model: string, system: string, prompt: string): Anthropic.Messages.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: prompt }],
    thinking: { type: 'disabled' },
    output_config: { effort: 'low', format: { type: 'json_schema', schema: RESULT_SCHEMA } },
  } as Anthropic.Messages.MessageCreateParamsNonStreaming;
}

export interface ModelCall { result: ModelResult | null; tokensIn: number; tokensOut: number; cost: number; stop: string | null; usage: { input: number; cacheWrite: number; cacheRead: number; output: number } }

/** Тесты подменяют вызов модели (без сети). */
export let modelCaller = async (req: Anthropic.Messages.MessageCreateParamsNonStreaming): Promise<Anthropic.Messages.Message> =>
  getClient().messages.create(req);
export function setModelCaller(fn: typeof modelCaller): void { modelCaller = fn; }

async function callModel(model: string, system: string, prompt: string): Promise<ModelCall> {
  const res = await modelCaller(buildRequest(model, system, prompt));
  const u = res.usage as Anthropic.Messages.Usage;
  const usage = { input: u.input_tokens, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens };
  const text = res.stop_reason === 'end_turn' ? (res.content.find((b): b is Anthropic.Messages.TextBlock => b.type === 'text')?.text ?? null) : null;
  return {
    result: text ? parseResult(text) : null,
    tokensIn: usage.input + usage.cacheWrite + usage.cacheRead,
    tokensOut: usage.output,
    cost: ropCostUsd(model, usage),
    stop: res.stop_reason,
    usage,
  };
}

// ───────────────────────── загрузка чата ─────────────────────────

interface ChatData {
  messages: RopMsg[];
  booking: Booking;
  isGroup: boolean;
  source: { ad: boolean; campaign: string | null };
}

async function loadChat(tenantId: string, conversationId: string, now: Date): Promise<ChatData | null> {
  const conv = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: { chatId: true, attributionType: true, sourceAdId: true, sourceCampaignName: true },
  });
  if (!conv) return null;
  const rows = await prisma.message.findMany({
    where: { conversationId, tenantId },
    orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
    take: TAIL,
    select: { fromMe: true, type: true, text: true, timestamp: true, transcript: true },
  });
  const messages = rows.reverse();
  const recs = await prisma.altegioRecord.findMany({
    where: { tenantId, conversationId },
    select: { attendance: true, deleted: true, bookedAt: true, visitAt: true },
  });
  return {
    messages,
    booking: bookingOf(recs, messages, now),
    isGroup: conv.chatId.endsWith('@g.us'),
    source: { ad: conv.attributionType === 'ad' || !!conv.sourceAdId, campaign: conv.sourceCampaignName },
  };
}

/**
 * Запись в Altegio для правил: активная — не удалена и визит впереди (с запасом 12 ч) или запись создана в окне
 * переписки; визит засчитан за последние 2 дня — «был на визите». Старые записи постоянного клиента не считаются.
 */
export function bookingOf(
  recs: Array<{ attendance: number; deleted: boolean; bookedAt: Date | null; visitAt: Date | null }>, messages: RopMsg[], now: Date,
): Booking {
  const windowStart = messages.length ? messages[0].timestamp.getTime() - HOUR : now.getTime();
  const active = recs.filter((r) => !r.deleted && ((r.visitAt && r.visitAt.getTime() >= now.getTime() - 12 * HOUR) || (r.bookedAt && r.bookedAt.getTime() >= windowStart)));
  const visited = recs.some((r) => !r.deleted && r.attendance === 1 && r.visitAt && r.visitAt.getTime() >= now.getTime() - 2 * DAY);
  const latest = [...active].sort((a, b) => (b.bookedAt?.getTime() ?? 0) - (a.bookedAt?.getTime() ?? 0))[0];
  // Последний засчитанный визит за 60 дней: «вопрос после визита» (уход, средства) — постоянный клиент, не новая заявка.
  const came = recs.filter((r) => !r.deleted && r.attendance === 1 && r.visitAt && r.visitAt.getTime() <= now.getTime() && r.visitAt.getTime() >= now.getTime() - 60 * DAY)
    .map((r) => r.visitAt!.getTime());
  return { active: active.length > 0, visited, bookedAt: latest?.bookedAt ?? null, visitAt: latest?.visitAt ?? null, lastVisitAt: came.length ? new Date(Math.max(...came)) : null };
}

// ───────────────────────── разбор одного чата ─────────────────────────

type StateRow = Awaited<ReturnType<typeof prisma.ropChatState.findUnique>>;

export interface ChatOutcome {
  conversationId: string;
  closed: boolean;
  closeReason?: string;
  kind?: string;
  by: 'rules' | 'model';
  model?: string;
  cost: number;
  skippedModel?: 'budget' | 'no_key' | 'backoff' | 'no_new' | 'interval' | 'tick_cap';
  text?: string;
  error?: string;
}

interface RunCtx {
  settings: RopSettings;
  budget: Budget;
  now: Date;
  modelCalls: number;
  /** Потолок вызовов модели в этом такте (15; 60, пока есть подсказки без текста). */
  cap: number;
  /** Ручной прогон из админки: без паузы и частоты, но с бюджетом. */
  force: boolean;
  allowModel: boolean;
}

/** Факты для API (дашборд): кто и когда писал, последняя реплика клиента. */
interface StoredFacts { clientAt: string | null; lastAt: string | null; lastFrom: string | null; lastClientText: string | null; question?: string | null; visitedAt?: string | null }

function storedFacts(v: RuleVerdict): StoredFacts {
  const f = v.facts;
  return {
    clientAt: f.lastClientAt?.toISOString() ?? null,
    lastAt: f.lastAt?.toISOString() ?? null,
    lastFrom: f.lastFrom,
    // Конец неотвеченной реплики, начиная с вопроса: начало («спасибо, всё понравилось…») продавцу не нужно.
    lastClientText: f.lastFrom === 'client' ? f.lastClientShown : null,
    question: f.lastFrom === 'client' ? f.question : null,
    visitedAt: f.visitedAt?.toISOString() ?? null,
  };
}

const readAction = (v: unknown): (NextAction & { facts?: StoredFacts }) | null =>
  v && typeof v === 'object' && typeof (v as NextAction).kind === 'string' ? (v as NextAction & { facts?: StoredFacts }) : null;

interface Prepared { chat: ChatData; v: RuleVerdict }
async function prepareChat(ctx: RunCtx, conversationId: string): Promise<Prepared | null> {
  const chat = await loadChat(ctx.settings.tenantId, conversationId, ctx.now);
  if (!chat) return null;
  return { chat, v: ruleVerdict({ messages: chat.messages, booking: chat.booking, isGroup: chat.isGroup, now: ctx.now }) };
}

/** Порядок вызовов модели: клиент ждёт ответа и срочные первыми, затем приоритет, затем свежие. */
export function modelOrder(a: { kind: string; urgent: boolean; priority: number; at: number }, b: typeof a): number {
  const w = (x: typeof a) => (x.urgent ? 0 : WAITING_KINDS.has(x.kind as never) ? 1 : 2);
  return w(a) - w(b) || a.priority - b.priority || b.at - a.at;
}

/**
 * mode: new — в чате новые сообщения; recheck — перепроверка правилами (модель не зовём); backlog — подсказка ждёт
 * текста модели (в прошлый раз упёрлись в лимит такта / паузу после ошибки), новых сообщений может и не быть.
 */
async function analyzeChat(ctx: RunCtx, conversationId: string, prev: StateRow, mode: 'new' | 'recheck' | 'backlog', pre?: Prepared | null): Promise<ChatOutcome> {
  const { now, settings } = ctx;
  const tenantId = settings.tenantId;
  const prepared = pre ?? await prepareChat(ctx, conversationId);
  if (!prepared) return { conversationId, closed: true, closeReason: 'missing', by: 'rules', cost: 0 };
  const { chat, v } = prepared;
  const lastMsgAt = chat.messages.length ? chat.messages[chat.messages.length - 1].timestamp : null;
  const since = prev?.analyzedUntil ?? new Date(now.getTime() - LOOKBACK_MS);
  const fresh = chat.messages.filter((m) => m.timestamp > since);
  const hasNew = fresh.some(isSubstantive);
  const prevAction = readAction(prev?.nextAction);

  // Модель: только открытый диалог с новыми содержательными сообщениями, в пределах бюджета и частоты.
  let call: ModelCall | null = null;
  let model: string | undefined;
  let skipped: ChatOutcome['skippedModel'];
  let error: string | undefined;
  const wantModel = !v.closed && (mode === 'backlog' || (mode === 'new' && hasNew) || (mode === 'new' && ctx.force));
  if (!v.closed && mode !== 'recheck') {
    const hot = isHot(v, prev?.temperature ?? null);
    model = pickModel({ model: settings.model, hotModel: settings.hotModel }, hot);
    const backoffUntil = Math.max(chatBackoff.get(conversationId) ?? 0, tenantBackoff.get(tenantId) ?? 0);
    if (!wantModel) skipped = 'no_new';
    else if (!ctx.allowModel || !ropKeyConfigured()) skipped = 'no_key';
    else if (!ctx.force && backoffUntil > now.getTime()) skipped = 'backoff';
    else if (!ctx.force && prev?.lastModelAt && now.getTime() - prev.lastModelAt.getTime() < 10 * 60_000) skipped = 'interval';
    else if (ctx.modelCalls >= ctx.cap && !ctx.force) skipped = 'tick_cap';
    else if (!canCall(ctx.budget, model)) skipped = 'budget';
    else {
      const newMsgs = fresh.length ? fresh : chat.messages;
      const prompt = buildPrompt({
        now, facts: v.facts, verdict: v, booking: chat.booking, source: chat.source,
        prevSummary: prev?.summary ?? null, newMessages: newMsgs.slice(-MAX_NEW_MESSAGES), totalNew: newMsgs.length, langMessages: chat.messages,
      });
      ctx.modelCalls++;
      try {
        call = await callModel(model, systemText(settings.playbook), prompt);
        ctx.budget.spentToday += call.cost;
        ctx.budget.spentMonth += call.cost;
        // Единый учёт расхода ИИ (ai_usage): горячий разбор отдельной функцией rop_hot.
        await recordAiUsage({ tenantId, feature: hot ? 'rop_hot' : 'rop', model, usage: call.usage, costUsd: call.cost, at: now });
        if (!call.result) {
          error = `ответ модели не разобран (stop_reason=${call.stop})`;
          chatBackoff.set(conversationId, now.getTime() + CHAT_BACKOFF_MS);
        }
      } catch (e) {
        error = safeError(e);
        const status = (e as { status?: number }).status;
        if (status === 401 || status === 403 || status === 429 || status === 529) tenantBackoff.set(tenantId, now.getTime() + TENANT_BACKOFF_MS);
        else chatBackoff.set(conversationId, now.getTime() + CHAT_BACKOFF_MS);
        log.warn({ slug: settings.slug, err: error }, 'ai-rop model call failed');
      }
    }
  }
  const m = call?.result ?? null;

  // Итог: закрыт правилами или моделью, иначе следующий шаг.
  const closedByModel = modelMayClose(v, m);
  // Модель раньше закрыла диалог по смыслу, а нового содержательного нет (реакция, «ок») — закрытие держим.
  const keepClosed = !m && !v.closed && !!prev?.closed && !hasNew;
  const closed = v.closed || closedByModel || keepClosed;
  const closeReason = v.closed ? v.reason : closedByModel ? (m!.closeReason ?? 'done') : keepClosed ? prev!.closeReason : null;
  const merged = !closed && !v.closed ? mergeAction(v, m, prevAction) : null;
  // Текста модели нет, а он нужен (новые сообщения, бэклог, или прошлый раз отложили) — помечаем: разберём в бэклоге.
  const action = merged ? { ...merged, pending: !m && (wantModel || (!!prevAction?.pending && merged.by === 'rules')) } : null;

  // Статус подсказки: новое сообщение после «сделано / не актуально / позже» — снова открыта.
  let status = prev?.status ?? 'open';
  let statusAt = prev?.statusAt ?? null;
  if (status !== 'open' && lastMsgAt && statusAt && lastMsgAt > statusAt) { status = 'open'; statusAt = now; }
  const sameHint = !!prevAction && !!action && !prev?.closed && prevAction.kind === action.kind && prevAction.dueAt === action.dueAt;
  const hintedAt = action ? (sameHint ? prev?.hintedAt ?? now : now) : prev?.hintedAt ?? null;

  const data = {
    analyzedUntil: lastMsgAt ?? prev?.analyzedUntil ?? null,
    lastModelAt: call ? now : prev?.lastModelAt ?? null,
    summary: m?.summary || prev?.summary || null,
    stage: m?.stage ?? (closed ? 'closed' : prev?.stage ?? null),
    closed,
    closeReason,
    temperature: m?.temperature ?? prev?.temperature ?? null,
    wants: m?.wants ?? prev?.wants ?? null,
    blockers: (m?.blockers ?? (prev?.blockers as string[] | undefined) ?? []) as Prisma.InputJsonValue,
    unansweredQuestion: m ? (m.unansweredQuestion || v.facts.question || null) : v.closed || v.facts.lastFrom !== 'client' ? null : prev?.unansweredQuestion || v.facts.question || null,
    nextAction: action ? ({ ...action, facts: storedFacts(v) } as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
    hintedAt,
    status,
    statusAt,
    model: call ? model! : prev?.model ?? null,
    tokensIn: (prev?.tokensIn ?? 0) + (call?.tokensIn ?? 0),
    tokensOut: (prev?.tokensOut ?? 0) + (call?.tokensOut ?? 0),
    costUsd: new Prisma.Decimal(((num(prev?.costUsd) + (call?.cost ?? 0))).toFixed(6)),
    updatedAt: now,
  };
  await prisma.ropChatState.upsert({
    where: { conversationId },
    create: { conversationId, tenantId, ...data },
    update: data,
  });
  return {
    conversationId, closed, closeReason: closeReason ?? undefined, kind: action?.kind, by: m ? 'model' : 'rules',
    model: call ? model : undefined, cost: call?.cost ?? 0, skippedModel: skipped, text: action?.text, error,
  };
}

// ───────────────────────── прогон проекта ─────────────────────────

/** Кандидаты: личные чаты с сообщениями после analyzed_until (за 7 дней). Один запрос на проект. */
async function loadCandidates(tenantId: string, now: Date): Promise<DueCandidate[]> {
  const since = new Date(now.getTime() - LOOKBACK_MS);
  const rows = await prisma.$queryRaw<Array<{ id: string; last_message_at: Date; last_model_at: Date | null; new_count: number; oldest_new: Date | null }>>`
    SELECT c.id, c.last_message_at, s.last_model_at,
           count(m.id)::int AS new_count, min(m.timestamp) AS oldest_new
    FROM conversations c
    LEFT JOIN rop_chat_state s ON s.conversation_id = c.id AND s.tenant_id = ${tenantId}
    JOIN messages m ON m.conversation_id = c.id AND m.tenant_id = ${tenantId}
                   AND m.timestamp > COALESCE(s.analyzed_until, ${since})
    WHERE c.tenant_id = ${tenantId}
      AND c.last_message_at > ${since}
      AND c.chat_id NOT LIKE '%@g.us' AND c.chat_id NOT LIKE '%@broadcast' AND c.chat_id NOT LIKE '%@newsletter'
      AND (s.analyzed_until IS NULL OR c.last_message_at > s.analyzed_until)
    GROUP BY c.id, c.last_message_at, s.last_model_at
    ORDER BY c.last_message_at DESC
    LIMIT 500`;
  return rows.map((r) => ({
    conversationId: r.id, lastMessageAt: new Date(r.last_message_at), oldestNewAt: r.oldest_new ? new Date(r.oldest_new) : null,
    newCount: r.new_count, lastModelAt: r.last_model_at ? new Date(r.last_model_at) : null,
  }));
}

export interface RunResult {
  slug: string; due: number; analyzed: number; modelCalls: number; costUsd: number; rechecked: number;
  /** Подсказок, ждущих текста модели (pending) на начало такта, до 300. */
  backlog: number;
  budgetLeftUsd: number; limitReached: boolean; outcomes: ChatOutcome[];
}

/**
 * Такт проекта: чаты к разбору (пауза/ожидание/объём) → правила → модель по смысловым случаям в пределах
 * бюджета; затем перепроверка открытых подсказок правилами (запись в Altegio появилась, диалог остыл).
 * opts.limit + force — ручной прогон из админки («Разобрать сейчас N чатов»): свежие чаты без ожидания паузы.
 */
export function runTenant(tenantId: string, now: Date = new Date(), opts: { limit?: number; force?: boolean } = {}): Promise<RunResult> {
  return withTenant(tenantId, async () => {
    const settings = await ropSettings(tenantId);
    if (!settings) throw new Error('проект не найден');
    const spent = await spentUsd(tenantId, now);
    const budget: Budget = { dailyUsd: settings.dailyUsd, monthlyUsd: settings.monthlyUsd, spentToday: spent.today, spentMonth: spent.month };
    // Бэклог: открытые подсказки, которым нужен текст модели. Есть — такт разбирает больше (в рамках бюджета).
    const backlog = opts.force ? [] : await prisma.ropChatState.findMany({
      where: { tenantId, closed: false, status: 'open', nextAction: { path: ['pending'], equals: true } },
      take: BACKLOG_SCAN,
    });
    const ctx: RunCtx = { settings, budget, now, modelCalls: 0, cap: backlog.length ? BACKLOG_MODEL_CALLS_PER_TICK : MAX_MODEL_CALLS_PER_TICK, force: !!opts.force, allowModel: true };

    const cands = await loadCandidates(tenantId, now);
    let ids = opts.force ? cands.map((c) => c.conversationId) : dueChats(cands, now);
    if (opts.limit) ids = ids.slice(0, opts.limit);
    // Сначала правила по всем чатам к разбору, потом модель в порядке важности: клиент ждёт ответа → касания.
    const prepared: Array<{ id: string; pre: Prepared | null; key: { kind: string; urgent: boolean; priority: number; at: number } }> = [];
    for (const id of ids) {
      try {
        const pre = await prepareChat(ctx, id);
        const v = pre?.v;
        prepared.push({ id, pre, key: v && !v.closed
          ? { kind: v.kind, urgent: v.urgent, priority: v.priority, at: v.facts.lastAt?.getTime() ?? 0 }
          : { kind: 'none', urgent: false, priority: 9, at: 0 } });
      } catch (e) { log.warn({ slug: settings.slug, err: safeError(e) }, 'ai-rop chat failed'); }
    }
    prepared.sort((a, b) => modelOrder(a.key, b.key));
    const outcomes: ChatOutcome[] = [];
    for (const { id, pre } of prepared) {
      const prev = await prisma.ropChatState.findUnique({ where: { conversationId: id } });
      if (prev && prev.tenantId !== tenantId) continue;
      try { outcomes.push(await analyzeChat(ctx, id, prev, 'new', pre)); }
      catch (e) { log.warn({ slug: settings.slug, err: safeError(e) }, 'ai-rop chat failed'); }
    }

    // Бэклог в порядке важности, пока есть место в такте и бюджет.
    const done = new Set(ids);
    const queue = backlog.filter((s) => !done.has(s.conversationId)).map((s) => {
      const a = readAction(s.nextAction)!;
      return { s, key: { kind: a.kind, urgent: !!a.urgent, priority: a.priority, at: new Date(a.facts?.lastAt ?? a.dueAt).getTime() } };
    }).sort((a, b) => modelOrder(a.key, b.key));
    for (const { s } of queue) {
      if (ctx.modelCalls >= ctx.cap || !canCall(ctx.budget, pickModel(settings, false))) break;
      try { outcomes.push(await analyzeChat(ctx, s.conversationId, s, 'backlog')); done.add(s.conversationId); }
      catch (e) { log.warn({ slug: settings.slug, err: safeError(e) }, 'ai-rop backlog failed'); }
    }

    let rechecked = 0;
    if (!opts.force) {
      const stale = await prisma.ropChatState.findMany({
        where: { tenantId, closed: false, updatedAt: { lt: new Date(now.getTime() - RECHECK_MS) } },
        orderBy: { updatedAt: 'asc' },
        take: RECHECK_LIMIT,
      });
      for (const s of stale) {
        if (done.has(s.conversationId)) continue;
        try { await analyzeChat(ctx, s.conversationId, s, 'recheck'); rechecked++; }
        catch (e) { log.warn({ slug: settings.slug, err: safeError(e) }, 'ai-rop recheck failed'); }
      }
    }
    const cost = outcomes.reduce((a, o) => a + o.cost, 0);
    const left = budgetLeft(budget);
    return {
      slug: settings.slug, due: ids.length, backlog: backlog.length, analyzed: outcomes.length, modelCalls: ctx.modelCalls, costUsd: round5(cost), rechecked,
      budgetLeftUsd: round5(left), limitReached: !canCall(budget, pickModel(settings, false)), outcomes,
    };
  });
}

// ───────────────────────── клиентский API: очередь, действия, итоги ─────────────────────────

export interface QueueItem {
  id: string;
  name: string | null;
  phone: string | null;
  source: 'ad' | 'organic';
  campaign: string | null;
  silentMin: number | null;
  waitingMin: number | null;
  stage: string | null;
  temperature: string | null;
  summary: string | null;
  wants: string | null;
  blockers: string[];
  unansweredQuestion: string | null;
  lastClientText: string | null;
  lastClientAt: string | null;
  /** Клиент уже был на визите (Altegio или «спасибо за визит» в чате): постоянный, а не новая заявка. */
  visitedAt: string | null;
  nextAction: { kind: string; text: string; reason: string; dueAt: string; priority: number; urgent: boolean; by: string; late: boolean; preparing: boolean };
  group: 'waiting' | 'push';
  /** Когда появилась текущая подсказка (часть ключа уведомления в группу). */
  hintedAt: string | null;
  /** Ночью с клиентом говорил ночной ассистент: что хочет, что сделать администратору (метка «вела ночью нейросеть»). */
  night?: { replies: number; wants: string | null; adminTodo: string | null; lastReply: string | null; dryRun: boolean; choice?: string | null };
}

const minutesSince = (iso: string | null | undefined, now: Date) => (iso ? Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000)) : null);

/** Порядок очереди: срочные → клиент ждёт → срок наступил давно → приоритет. */
export function sortQueue(items: QueueItem[]): QueueItem[] {
  return [...items].sort((a, b) =>
    Number(b.nextAction.urgent) - Number(a.nextAction.urgent)
    || Number(b.group === 'waiting') - Number(a.group === 'waiting')
    || a.nextAction.priority - b.nextAction.priority
    || new Date(a.nextAction.dueAt).getTime() - new Date(b.nextAction.dueAt).getTime());
}

/** Очередь «Кого дожать сейчас». null — раздел у проекта выключен. */
export function ropQueue(tenantId: string, now: Date = new Date()): Promise<{ items: QueueItem[]; upcoming: number; preparing: number; generatedAt: string } | null> {
  return withTenant(tenantId, async () => {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { ropEnabled: true } });
    if (!t?.ropEnabled) return null;
    const rows = await prisma.ropChatState.findMany({
      where: {
        tenantId, closed: false, nextAction: { not: Prisma.DbNull },
        OR: [{ status: 'open' }, { status: 'snoozed', snoozeUntil: { lte: now } }],
      },
      include: { conversation: { select: { contactName: true, contactPushName: true, contactPhone: true, attributionType: true, sourceAdId: true, sourceCampaignName: true, tenantId: true } } },
      take: 500,
    });
    const items: QueueItem[] = [];
    let upcoming = 0;
    let preparing = 0;
    // Касание без текста модели (бэклог) не показываем заготовкой: ждём текст. Исключение — лимит исчерпан
    // или ключа нет: тогда текста не будет, показываем заготовку правил.
    const s = await ropSettings(tenantId);
    const spent = await spentUsd(tenantId, now);
    const modelOk = !!s && ropKeyConfigured() && canCall({ dailyUsd: s.dailyUsd, monthlyUsd: s.monthlyUsd, spentToday: spent.today, spentMonth: spent.month }, pickModel(s, false));
    for (const r of rows) {
      const a = readAction(r.nextAction);
      if (!a || !a.needed || r.conversation.tenantId !== tenantId) continue;
      const waiting = WAITING_KINDS.has(a.kind);
      // Общий предикат с уведомлениями в группу (queueVisibility): что на экране, то и в группе.
      const vis = queueVisibility(a, now, modelOk);
      if (vis === 'upcoming') { upcoming++; continue; }
      // Без готового текста карточку не показываем вовсе (и «клиент ждёт» тоже): пустая карточка выглядит как ошибка.
      if (vis === 'preparing') { preparing++; continue; }
      const noText = false;
      const c = r.conversation;
      items.push({
        id: r.conversationId,
        name: c.contactName || c.contactPushName || null,
        phone: c.contactPhone,
        source: c.attributionType === 'ad' || c.sourceAdId ? 'ad' : 'organic',
        campaign: c.sourceCampaignName,
        silentMin: minutesSince(a.facts?.lastAt, now),
        waitingMin: a.facts?.lastFrom === 'client' ? minutesSince(a.facts?.clientAt, now) : null,
        stage: r.stage,
        temperature: r.temperature,
        summary: r.summary,
        wants: r.wants,
        blockers: Array.isArray(r.blockers) ? (r.blockers as unknown[]).filter((x): x is string => typeof x === 'string') : [],
        unansweredQuestion: r.unansweredQuestion || a.facts?.question || null,
        lastClientText: a.facts?.lastClientText ? (a.facts.lastClientText.length > 300 ? '…' + a.facts.lastClientText.slice(-299) : a.facts.lastClientText) : null,
        lastClientAt: a.facts?.clientAt ?? null,
        visitedAt: a.facts?.visitedAt ?? null,
        // Клиент ждёт ответа, а текста модели ещё нет: карточка остаётся с вопросом клиента и «готовим текст…».
        nextAction: { kind: a.kind, text: noText ? '' : a.text, reason: a.reason, dueAt: a.dueAt, priority: a.priority, urgent: a.urgent, by: a.by, late: !!a.late, preparing: noText },
        group: waiting ? 'waiting' : 'push',
        hintedAt: r.hintedAt?.toISOString() ?? null,
      });
    }
    const night = await nightInfo(tenantId, items.map((i) => i.id), now).catch(() => new Map());
    for (const it of items) {
      const n = night.get(it.id);
      if (!n) continue;
      it.night = n;
      // Клиент ночью выбрал окошко — самый горячий: первым, «подтвердить и отправить предоплату» (этап 2)
      if (n.choice) it.nextAction = { ...it.nextAction, priority: 0, urgent: true };
    }
    return { items: sortQueue(items).slice(0, 200), upcoming, preparing, generatedAt: now.toISOString() };
  });
}

export const ROP_ACTIONS = ['copied', 'opened', 'done', 'dismissed', 'snooze'] as const;
export type RopAction = (typeof ROP_ACTIONS)[number];

/** Действие продавца по подсказке. Пишет только в наши таблицы. false — нет такой подсказки у проекта. */
export function ropAction(tenantId: string, conversationId: string, action: RopAction, hours: number | undefined, now: Date = new Date()): Promise<boolean | null> {
  return withTenant(tenantId, async () => {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { ropEnabled: true } });
    if (!t?.ropEnabled) return null;
    const s = await prisma.ropChatState.findFirst({ where: { tenantId, conversationId } });
    if (!s) return false;
    const kind = readAction(s.nextAction)?.kind ?? null;
    await prisma.ropEvent.create({ data: { tenantId, conversationId, action: action === 'snooze' ? 'snoozed' : action, kind, at: now } });
    if (action === 'done' || action === 'dismissed') {
      await prisma.ropChatState.update({ where: { conversationId }, data: { status: action, statusAt: now, snoozeUntil: null } });
    } else if (action === 'snooze') {
      const h = Math.min(72, Math.max(1, Math.round(hours ?? 3)));
      await prisma.ropChatState.update({ where: { conversationId }, data: { status: 'snoozed', statusAt: now, snoozeUntil: new Date(now.getTime() + h * HOUR) } });
    }
    return true;
  });
}

export interface RopStats {
  period: { from: string; to: string };
  hints: number;
  actions: Record<string, number>;
  worked: number;
  replied: number;
  booked: number;
  bookedSum: number;
  usage: { calls: number; costUsd: number };
}

/** Итоги за период: подсказки, действия, кто ответил и записался после действия продавца, расход модели. */
export function ropStats(tenantId: string, from: string, to: string): Promise<RopStats | null> {
  return withTenant(tenantId, async () => {
    const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { ropEnabled: true } });
    if (!t?.ropEnabled) return null;
    const fromD = new Date(`${from}T00:00:00+05:00`);
    const toD = new Date(new Date(`${to}T00:00:00+05:00`).getTime() + DAY);
    const [hints, events, usage] = await Promise.all([
      prisma.ropChatState.count({ where: { tenantId, hintedAt: { gte: fromD, lt: toD } } }),
      prisma.ropEvent.findMany({ where: { tenantId, at: { gte: fromD, lt: toD } }, select: { conversationId: true, action: true, at: true }, orderBy: { at: 'asc' } }),
      prisma.aiUsage.aggregate({ where: { tenantId, feature: { in: ['rop', 'rop_hot'] }, day: { gte: dayDate(from), lte: dayDate(to) } }, _sum: { calls: true, costUsd: true } }),
    ]);
    const actions: Record<string, number> = {};
    const firstWork = new Map<string, Date>(); // первое «скопировал / открыл / сделано» по диалогу
    for (const e of events) {
      actions[e.action] = (actions[e.action] ?? 0) + 1;
      if ((e.action === 'copied' || e.action === 'opened' || e.action === 'done') && !firstWork.has(e.conversationId)) firstWork.set(e.conversationId, e.at);
    }
    const ids = [...firstWork.keys()];
    let replied = 0; let booked = 0; let bookedSum = 0;
    if (ids.length) {
      const [lastIn, recs] = await Promise.all([
        prisma.message.groupBy({ by: ['conversationId'], where: { tenantId, conversationId: { in: ids }, fromMe: false, timestamp: { gte: fromD } }, _max: { timestamp: true } }),
        prisma.altegioRecord.findMany({ where: { tenantId, conversationId: { in: ids }, deleted: false }, select: { conversationId: true, bookedAt: true, price: true } }),
      ]);
      for (const r of lastIn) if (r._max.timestamp && r._max.timestamp > firstWork.get(r.conversationId)!) replied++;
      const bookedConv = new Set<string>();
      for (const r of recs) {
        if (!r.bookedAt || r.bookedAt <= firstWork.get(r.conversationId)!) continue;
        bookedSum += num(r.price);
        bookedConv.add(r.conversationId);
      }
      booked = bookedConv.size;
    }
    return {
      period: { from, to }, hints, actions, worked: ids.length, replied, booked, bookedSum: Math.round(bookedSum),
      usage: { calls: usage._sum.calls ?? 0, costUsd: round5(num(usage._sum.costUsd)) },
    };
  });
}

// ───────────────────────── админка: расход ─────────────────────────

export interface UsageReport {
  today: number; week: number; month: number; calls: { today: number; week: number; month: number };
  avgCallUsd: number | null; byModel: Array<{ model: string; calls: number; costUsd: number }>;
  forecastMonthUsd: number; limitReached: { day: boolean; month: boolean };
}

export function usageReport(tenantId: string, s: RopSettings, now: Date = new Date()): Promise<UsageReport> {
  return withTenant(tenantId, async () => {
    const today = almatyDay(now);
    const monthStart = `${today.slice(0, 7)}-01`;
    const weekStart = almatyDay(new Date(now.getTime() - 6 * DAY));
    const minStart = weekStart < monthStart ? weekStart : monthStart;
    const rows = await prisma.aiUsage.findMany({ where: { tenantId, feature: { in: ['rop', 'rop_hot'] }, day: { gte: dayDate(minStart), lte: dayDate(today) } } });
    const agg = { today: 0, week: 0, month: 0 };
    const calls = { today: 0, week: 0, month: 0 };
    const byModel = new Map<string, { calls: number; costUsd: number }>();
    for (const r of rows) {
      const d = r.day.toISOString().slice(0, 10);
      const c = num(r.costUsd);
      if (d === today) { agg.today += c; calls.today += r.calls; }
      if (d >= weekStart) { agg.week += c; calls.week += r.calls; }
      if (d >= monthStart) {
        agg.month += c; calls.month += r.calls;
        const m = byModel.get(r.model) ?? { calls: 0, costUsd: 0 };
        m.calls += r.calls; m.costUsd += c; byModel.set(r.model, m);
      }
    }
    const dayOfMonth = Number(today.slice(8, 10));
    const [y, mo] = today.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    // Прогноз по темпу последних 7 дней (если данных меньше — по месяцу).
    const pace = calls.week ? agg.week / 7 : agg.month / dayOfMonth;
    const b: Budget = { dailyUsd: s.dailyUsd, monthlyUsd: s.monthlyUsd, spentToday: agg.today, spentMonth: agg.month };
    const model = pickModel(s, false);
    return {
      today: round5(agg.today), week: round5(agg.week), month: round5(agg.month), calls,
      avgCallUsd: calls.month ? round5(agg.month / calls.month) : null,
      byModel: [...byModel.entries()].map(([k, v]) => ({ model: k, calls: v.calls, costUsd: round5(v.costUsd) })).sort((a, z) => z.costUsd - a.costUsd),
      forecastMonthUsd: round5(agg.month + pace * (daysInMonth - dayOfMonth)),
      limitReached: { day: !canCall({ ...b, monthlyUsd: null }, model), month: b.monthlyUsd != null && !canCall({ ...b, dailyUsd: Infinity, spentToday: 0 }, model) },
    };
  });
}

export const ROP_DEFAULT_MODEL = DEFAULT_MODEL;
