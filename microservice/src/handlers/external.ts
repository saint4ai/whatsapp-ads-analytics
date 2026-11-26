// Внешний REST для Apps Script.
// Аутентификация: header X-API-Key.
// Источник данных: Conversation (CTWA-атрибуция + TTFR + sale-данные на conv).
// Sale-данные приходят из Apps Script через POST /api/external/amo/lead-event
// (Phase 4 — источник истины=микросервис, Apps Script публикует Amo-события).

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { normalizePhone } from '../lib/phone.ts';
import { safeEqual } from '../lib/crypto.ts';

const log = logger.child({ component: 'external' });

function requireApiKey(req: FastifyRequest, reply: FastifyReply): boolean {
  const key = req.headers['x-api-key'];
  if (typeof key !== 'string' || !safeEqual(key, config.APPS_SCRIPT_API_KEY)) {
    reply.code(401).send({ error: 'unauthorized' });
    return false;
  }
  return true;
}

// Реальный TCP-пир соединения (НЕ X-Forwarded-For, который подделываем при trustProxy). Self-call
// микросервиса приходит с loopback; внешний трафик — через Caddy с docker-IP. Нужен для ручек,
// которые доверяют tenant_id из тела: снаружи их пускать нельзя (кросс-тенант запись, M-11).
function isLoopbackPeer(req: FastifyRequest): boolean {
  const ip = req.socket?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

interface FunnelRow {
  ad_id: string;
  ad_name: string | null;
  adset: string | null;
  campaign: string | null;
  creative: string | null;
  conversations: number;
  replied: number;
  ttfr_sec: number | null;
  // leads намеренно отсутствует: его источник — amoCRM-UTM, считается в Apps Script.
  // qualified — теперь берём из Conversation.qualifiedAt (matched by phone).
  qualified: number;
  sales_count: number;
  sales_kzt: number;
}

// Rate-limit для external API: 100 req/min, ключ = X-API-Key (если есть) или IP
const externalRateOpts = {
  config: {
    rateLimit: {
      max: 100,
      timeWindow: '1 minute',
      keyGenerator: (req: any) => {
        const k = req.headers['x-api-key'];
        return typeof k === 'string' && k ? `key:${k}` : `ip:${req.ip}`;
      },
    },
  },
};

export async function registerExternal(app: FastifyInstance) {
  /**
   * GET /api/external/funnel?from=YYYY-MM-DD&to=YYYY-MM-DD&group_by=ad_name|ad_id|campaign|creative
   * Возвращает агрегаты CTWA-воронки за период, сгруппированные по объявлению/кампании/креативу.
   */
  app.get('/api/external/funnel', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;

    const Q = z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
      group_by: z.enum(['ad_id', 'ad_name', 'campaign', 'creative']).default('ad_name'),
      // daily=1 — добавит per-day breakdown (rows[].daily). Без этого — только агрегаты за период.
      daily: z.enum(['0', '1']).default('0'),
    });
    const parsed = Q.safeParse(req.query);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: 'bad request', message: issues });
    }
    const { from, to, group_by } = parsed.data;
    const wantDaily = parsed.data.daily === '1';

    // [from 00:00, to+1 00:00) — включающее окно по дате
    const fromDate = new Date(from + 'T00:00:00.000+05:00'); // Almaty-полночь (UTC+5), не UTC
    const toDate = new Date(to + 'T00:00:00.000+05:00');
    toDate.setUTCDate(toDate.getUTCDate() + 1); // эксклюзивная граница = Almaty-полночь следующего дня

    // Семантика двух временных полей:
    //  - firstMessageAt — когда клиент впервые написал в WhatsApp (cohort).
    //    По нему считаем: conversations, replied, qualified.
    //  - saleRecordedAt — когда сделка реально закрылась (Amo closed_at, проксированный через push).
    //    По нему считаем: sales_count, sales_kzt.
    //
    // Это исправляет двойной счёт revenue при просмотре разных периодов (баг #3 аудита).
    // Conversation попадает в выборку, если ЛЮБОЕ из её событий (первое сообщение или закрытие сделки)
    // случилось в окне.
    // Conversation попадает в выборку, если ЛЮБОЕ из её ключевых событий случилось в окне:
    //  - firstMessageAt — старт CTWA-разговора
    //  - qualifiedAt — переход на квал-этап в Amo
    //  - saleRecordedAt — закрытие сделки
    //
    // Это критично: квалификация и продажа могут происходить значительно позже первого
    // сообщения, и без отдельного OR-условия квал-лиды/sales показывались бы как 0
    // когда их firstMessageAt вне окна (баг fixed 2026-05-01).
    // Только CTWA-разговоры (sourceAdId IS NOT NULL). Organic-чаты (без клика по рекламе)
    // в дашборде не нужны — окупаемость считается только по креативам. Лиды без CTWA
    // мониторятся отдельно через daily Telegram-сводку (см. organic-monitor cron).
    const convs = await prisma.conversation.findMany({
      where: {
        tenantId: config.DEFAULT_TENANT_ID, // легаси-роут = старый Orbita-дашборд, только его данные
        sourceAdId: { not: null },
        OR: [
          { firstMessageAt: { gte: fromDate, lt: toDate } },
          { qualifiedAt: { gte: fromDate, lt: toDate } },
          { saleRecordedAt: { gte: fromDate, lt: toDate } },
        ],
      },
      select: {
        sourceAdId: true,
        sourceAdName: true,
        sourceAdSetName: true,
        sourceCampaignName: true,
        sourceCreativeName: true,
        firstMessageAt: true,
        firstResponseAt: true,
        saleCompleted: true,
        saleAmount: true,
        saleRecordedAt: true,
        qualifiedAt: true,
        // Для проверки «текущий статус всё ещё qualified» — не считаем как квал
        // если лид сейчас в LOST/откачен в начало воронки. Защита от старых qualifiedAt
        // которые не сбрасываются при движении назад по воронке.
        amoPipelineId: true,
        amoStatusId: true,
      },
    });

    // Текущие qualified-статусы по pipeline (defaults Казахский+KIDS + override из БД).
    // Зеркало defaults в src/jobs/amo-reconcile.ts — менять синхронно.
    const dbConfigs = await prisma.amoPipelineConfig.findMany({ where: { tenantId: config.DEFAULT_TENANT_ID } });
    const qualifiedByPipeline = new Map<number, Set<number>>([
      [7086054, new Set([60868846, 82830342, 66141998, 60121482, 60121486, 60868842, 142])],
      [8672530, new Set([79978774, 84249414, 70288306, 85015242, 80812514, 80812518, 142])],
    ]);
    for (const c of dbConfigs) {
      qualifiedByPipeline.set(c.pipelineId, new Set((c.qualifiedStatusIds as number[]) || []));
    }
    const isCurrentlyQualified = (pipelineId: number | null, statusId: number | null): boolean => {
      if (!pipelineId || !statusId) return false;
      return qualifiedByPipeline.get(pipelineId)?.has(statusId) ?? false;
    };

    type AdMeta = {
      sourceAdId: string | null;
      sourceAdName: string | null;
      sourceCampaignName: string | null;
      sourceCreativeName: string | null;
    };
    // Organic = разговор без CTWA-клика (sourceAdId=null). Группируем все organic в один
    // bucket. Это нужно чтобы видеть и квал-лидов, написавших в WA напрямую — иначе
    // менеджеры теряют видимость на тех, кого реально надо вести.
    const ORGANIC_KEY = '__organic__';
    const keyOf = (c: AdMeta): string => {
      if (!c.sourceAdId) return ORGANIC_KEY;
      switch (group_by) {
        case 'ad_id': return c.sourceAdId;
        case 'campaign': return c.sourceCampaignName ?? c.sourceAdName ?? 'unknown';
        case 'creative': return c.sourceCreativeName ?? c.sourceAdName ?? 'unknown';
        case 'ad_name':
        default: return c.sourceAdName ?? c.sourceAdId ?? 'unknown';
      }
    };

    type DayMetrics = {
      conversations: number; replied: number;
      qualified: number;
      sales_count: number; sales_kzt: number;
    };
    type Bucket = {
      ad_id: string | null; ad_name: string | null; adset: string | null;
      campaign: string | null; creative: string | null;
      conversations: number; replied: number;
      ttfrSecSum: number; ttfrCount: number;
      qualified: number;
      sales_count: number; sales_kzt: number;
      daily: Map<string, DayMetrics>; // YYYY-MM-DD → metrics
    };
    const buckets = new Map<string, Bucket>();

    const isInWindow = (d: Date | null) =>
      !!d && d.getTime() >= fromDate.getTime() && d.getTime() < toDate.getTime();

    const isoDay = (d: Date) => d.toISOString().slice(0, 10);

    const getDay = (b: Bucket, key: string): DayMetrics => {
      let dm = b.daily.get(key);
      if (!dm) {
        dm = { conversations: 0, replied: 0, qualified: 0, sales_count: 0, sales_kzt: 0 };
        b.daily.set(key, dm);
      }
      return dm;
    };

    for (const c of convs) {
      const k = keyOf(c);
      let b = buckets.get(k);
      if (!b) {
        const isOrganic = k === ORGANIC_KEY;
        b = {
          ad_id: isOrganic ? null : c.sourceAdId,
          ad_name: isOrganic ? 'WA: organic' : c.sourceAdName,
          adset: isOrganic ? '—' : c.sourceAdSetName,
          campaign: isOrganic ? 'WA: organic' : c.sourceCampaignName,
          creative: isOrganic ? null : c.sourceCreativeName,
          conversations: 0, replied: 0,
          ttfrSecSum: 0, ttfrCount: 0,
          qualified: 0,
          sales_count: 0, sales_kzt: 0,
          daily: new Map(),
        };
        buckets.set(k, b);
      }

      // Conversations/replied/TTFR — по firstMessageAt (cohort).
      if (isInWindow(c.firstMessageAt)) {
        b.conversations++;
        const day = isoDay(c.firstMessageAt!);
        if (wantDaily) getDay(b, day).conversations++;

        if (c.firstResponseAt) {
          b.replied++;
          if (wantDaily) getDay(b, day).replied++;
          const ttfr = Math.round((c.firstResponseAt.getTime() - c.firstMessageAt!.getTime()) / 1000);
          if (ttfr >= 0 && ttfr < 86400 * 30) {
            b.ttfrSecSum += ttfr;
            b.ttfrCount++;
          }
        }
      }

      // Qualified — по qualifiedAt + проверке current status. Если лид перешёл на квал
      // и потом съехал в LOST или назад в ЛИД — он уже не qualified, не считаем.
      // Без этой проверки в дашборде долго торчат «зомби-квалы» (qualifiedAt стоит,
      // но лид давно в LOST). См. кейс Индиры 30.04 — quals в Казахском → LOST.
      if (c.qualifiedAt && isInWindow(c.qualifiedAt) && isCurrentlyQualified(c.amoPipelineId, c.amoStatusId)) {
        b.qualified++;
        if (wantDaily) getDay(b, isoDay(c.qualifiedAt)).qualified++;
      }

      // Sales — по saleRecordedAt (когда реально закрылась сделка).
      if (c.saleCompleted && isInWindow(c.saleRecordedAt)) {
        b.sales_count++;
        b.sales_kzt += Number(c.saleAmount ?? 0);
        if (wantDaily) {
          const saleDay = isoDay(c.saleRecordedAt!);
          const dm = getDay(b, saleDay);
          dm.sales_count++;
          dm.sales_kzt += Number(c.saleAmount ?? 0);
        }
      }
    }

    const rows: FunnelRow[] = Array.from(buckets.values()).map(b => {
      const row: any = {
        ad_id: b.ad_id ?? '',
        ad_name: b.ad_name,
        adset: b.adset,
        campaign: b.campaign,
        creative: b.creative,
        conversations: b.conversations,
        replied: b.replied,
        ttfr_sec: b.ttfrCount > 0 ? Math.round(b.ttfrSecSum / b.ttfrCount) : null,
        qualified: b.qualified,
        sales_count: b.sales_count,
        sales_kzt: b.sales_kzt,
      };
      if (wantDaily) {
        row.daily = Array.from(b.daily.entries())
          .sort(([a], [c]) => a.localeCompare(c))
          .map(([date, m]) => ({ date, ...m }));
      }
      return row;
    });

    rows.sort((a, b) => b.conversations - a.conversations);

    log.info({ from, to, group_by, rows: rows.length, total_conv: convs.length, daily: wantDaily }, 'funnel');
    return {
      from, to, group_by,
      generated_at: new Date().toISOString(),
      rows,
    };
  });

  /**
   * GET /api/external/conversations?from=...&to=...&ad_id=...
   * Drill-down: список разговоров за период (опц. фильтр по объявлению).
   */
  app.get('/api/external/conversations', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    const Q = z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      ad_id: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    });
    const parsed = Q.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad request', message: parsed.error.message });
    }
    const { from, to, ad_id, limit } = parsed.data;
    const fromDate = new Date(from + 'T00:00:00.000+05:00'); // Almaty-полночь (UTC+5), не UTC
    const toDate = new Date(to + 'T00:00:00.000+05:00');
    toDate.setUTCDate(toDate.getUTCDate() + 1); // эксклюзивная граница = Almaty-полночь следующего дня

    const where: any = { tenantId: config.DEFAULT_TENANT_ID, firstMessageAt: { gte: fromDate, lt: toDate } };
    if (ad_id) where.sourceAdId = ad_id;

    const items = await prisma.conversation.findMany({
      where,
      take: limit,
      orderBy: { firstMessageAt: 'desc' },
      select: {
        id: true, contactPhone: true, contactPushName: true,
        firstMessageAt: true, firstResponseAt: true, lastMessageAt: true,
        sourceAdId: true, sourceAdName: true, sourceCampaignName: true, sourceCreativeName: true,
        ctwaClid: true, attributionType: true,
        saleCompleted: true, saleAmount: true, saleCurrency: true,
      },
    });
    return { from, to, ad_id, count: items.length, conversations: items };
  });

  /**
   * GET /api/external/amo/config — Apps Script тянет конфигурацию пайплайнов с qualified-этапами.
   * Apps Script мерджит это поверх дефолтного CONFIG.PIPELINES в Код.js (дополнительные
   * пайплайны добавляются, существующим перезаписывается qualifiedStatusIds).
   *
   * Ответ: { pipelines: { "<pipeline_id>": { name, qualifiedStatusIds: [Int, ...] } } }
   */
  app.get('/api/external/amo/config', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    const items = await prisma.amoPipelineConfig.findMany({ where: { tenantId: config.DEFAULT_TENANT_ID } });
    const pipelines: Record<string, {
      name: string;
      qualifiedStatusIds: number[];
      wonStatusId: number | null;
      lossStatusId: number | null;
    }> = {};
    for (const it of items) {
      pipelines[String(it.pipelineId)] = {
        name: it.pipelineName,
        qualifiedStatusIds: (it.qualifiedStatusIds as number[]) || [],
        wonStatusId: it.wonStatusId,
        lossStatusId: it.lossStatusId,
      };
    }
    return { pipelines };
  });

  /** GET /api/external/health — легковесный ping. */
  app.get('/api/external/health', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    return { ok: true, ts: new Date().toISOString() };
  });

  /**
   * GET /api/external/coverage?from=YYYY-MM-DD&to=YYYY-MM-DD
   * Coverage WhatsApp-канала: какой % amo-sales за окно были привязаны к Conversation
   * (т.е. имеют CTWA-атрибуцию через WhatsApp). Считаем по closed_at-окну.
   *
   * amoSalesTotal     = все sale-события (won) за окно (Conversation с saleCompleted=true + UnmatchedAmoEvent с isWon=true)
   * amoSalesWithConv  = только те которые сматчены (Conversation с saleCompleted=true)
   * pct               = amoSalesWithConv / amoSalesTotal * 100
   */
  app.get('/api/external/coverage', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    const Q = z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
    });
    const parsed = Q.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad request', message: parsed.error.message });
    }
    const { from, to } = parsed.data;
    const fromDate = new Date(from + 'T00:00:00.000+05:00'); // Almaty-полночь (UTC+5), не UTC
    const toDate = new Date(to + 'T00:00:00.000+05:00');
    toDate.setUTCDate(toDate.getUTCDate() + 1); // эксклюзивная граница = Almaty-полночь следующего дня

    const [matched, unmatched] = await Promise.all([
      prisma.conversation.count({
        where: {
          tenantId: config.DEFAULT_TENANT_ID,
          saleCompleted: true,
          saleRecordedAt: { gte: fromDate, lt: toDate },
        },
      }),
      prisma.unmatchedAmoEvent.count({
        where: {
          tenantId: config.DEFAULT_TENANT_ID,
          isWon: true,
          resolvedAt: null, // только реально orphan, resolved уже учтены в Conversation
          occurredAt: { gte: fromDate, lt: toDate },
        },
      }),
    ]);
    const total = matched + unmatched;
    const pct = total > 0 ? (matched / total) * 100 : null;
    return {
      from, to,
      amoSalesWithConv: matched,
      amoSalesTotal: total,
      pct,
    };
  });

  /**
   * Общий метод применения одного amo lead-event к Conversation.
   * Вынесен из POST /amo/lead-event чтобы переиспользовать в batch-эндпоинте.
   */
  type LeadEventInput = {
    amo_lead_id: string;
    amo_pipeline_id?: number;
    amo_status_id?: number;
    is_won: boolean;
    is_lost: boolean;
    is_qualified?: boolean;            // лид в qualified-status (этап квал-лида)
    qualified_status_id?: number;      // конкретный status_id из qualifiedStatusIds
    amount?: number;
    currency: string;
    ctwa_clid?: string;
    phone?: string;
    occurred_at?: string;
  };
  type LeadEventResult = {
    amo_lead_id: string;
    action: 'saved' | 'no_match';
    matched: boolean;
    matched_by?: 'amo_lead_id' | 'ctwa_clid' | 'phone';
    conversationId?: string;
    saleCompleted?: boolean;
    saleAmount?: any;
    qualifiedAt?: Date | null;
  };
  async function applyLeadEvent(b: LeadEventInput, tenantIdArg?: string): Promise<LeadEventResult> {
    const occurredAt = b.occurred_at ? new Date(b.occurred_at) : new Date();
    // tenantIdArg не передан (legacy Apps Script push) → DEFAULT_TENANT_ID (Orbita).
    // Per-tenant реконсил передаёт явный tenantId. Все матчеры ниже фильтруют по tenantId
    // (multi-tenant isolation — нельзя матчить чужие conv'ы по phone/ctwa_clid).
    const tenantId = tenantIdArg ?? config.DEFAULT_TENANT_ID;

    let conv = await prisma.conversation.findUnique({
      where: { tenantId_amoLeadId: { tenantId, amoLeadId: b.amo_lead_id } },
    });
    if (!conv && b.ctwa_clid) {
      conv = await prisma.conversation.findFirst({
        where: { tenantId, ctwaClid: b.ctwa_clid }, orderBy: { firstMessageAt: 'desc' },
      });
    }
    if (!conv && b.phone) {
      const phoneE164 = normalizePhone(b.phone);
      if (phoneE164) {
        conv = await prisma.conversation.findFirst({
          where: { tenantId, contactPhone: phoneE164 }, orderBy: { firstMessageAt: 'desc' },
        });
      }
    }
    if (!conv) {
      // Не теряем — сохраняем в UnmatchedAmoEvent для ретро-матчинга.
      // Дедуп по amo_lead_id (UNIQUE), так что повторные пуши того же лида апсёртятся.
      const phoneE164 = b.phone ? normalizePhone(b.phone) : null;
      await prisma.unmatchedAmoEvent.upsert({
        where: { tenantId_amoLeadId: { tenantId, amoLeadId: b.amo_lead_id } },
        create: {
          tenantId,
          amoLeadId: b.amo_lead_id,
          amoPipelineId: b.amo_pipeline_id ?? null,
          amoStatusId: b.amo_status_id ?? null,
          isQualified: !!b.is_qualified,
          qualifiedAmoStatusId: b.qualified_status_id ?? null,
          isWon: !!b.is_won,
          isLost: !!b.is_lost,
          amount: b.amount ?? null,
          currency: b.currency || 'KZT',
          ctwaClid: b.ctwa_clid ?? null,
          contactPhone: phoneE164,
          occurredAt,
          rawPayload: b as unknown as object,
        },
        update: {
          amoPipelineId: b.amo_pipeline_id ?? null,
          amoStatusId: b.amo_status_id ?? null,
          isQualified: !!b.is_qualified,
          qualifiedAmoStatusId: b.qualified_status_id ?? null,
          isWon: !!b.is_won,
          isLost: !!b.is_lost,
          amount: b.amount ?? null,
          currency: b.currency || 'KZT',
          ctwaClid: b.ctwa_clid ?? null,
          contactPhone: phoneE164,
          occurredAt,
          rawPayload: b as unknown as object,
        },
      });
      return { amo_lead_id: b.amo_lead_id, action: 'no_match', matched: false };
    }

    const matchedBy = conv.amoLeadId === b.amo_lead_id ? 'amo_lead_id'
                    : (b.ctwa_clid && conv.ctwaClid === b.ctwa_clid) ? 'ctwa_clid'
                    : 'phone';

    const updateData: any = {
      amoLeadId: b.amo_lead_id,
      amoPipelineId: b.amo_pipeline_id ?? conv.amoPipelineId ?? null,
      amoStatusId: b.amo_status_id ?? conv.amoStatusId ?? null,
    };
    if (b.is_won) {
      updateData.saleCompleted = true;
      updateData.saleAmount = b.amount ?? null;
      updateData.saleCurrency = b.currency || 'KZT';
      updateData.saleRecordedAt = occurredAt;
    } else if (b.is_lost) {
      updateData.saleCompleted = false;
      updateData.saleAmount = null;
      updateData.saleRecordedAt = occurredAt;
    }

    // Qualified — атомарный first-time через CAS (compare-and-swap):
    // Concurrent calls с одним phone могут оба прочитать qualifiedAt=null и оба написать.
    // Решение: отдельный updateMany с WHERE qualifiedAt IS NULL — на SQL-уровне выиграет первый.
    // Если уже qualified — обновляем только qualifiedAmoStatusId (переход на next quality-этап).
    if (b.is_qualified) {
      try {
        const r = await prisma.conversation.updateMany({
          where: { id: conv.id, qualifiedAt: null },
          data: {
            qualifiedAt: occurredAt,
            qualifiedAmoStatusId: b.qualified_status_id ?? b.amo_status_id ?? null,
            qualifiedBy: matchedBy === 'amo_lead_id' ? 'phone' : matchedBy,
          },
        });
        if (r.count === 0 && b.qualified_status_id && conv.qualifiedAmoStatusId !== b.qualified_status_id) {
          // Был уже qualified — обновляем только status_id
          updateData.qualifiedAmoStatusId = b.qualified_status_id;
        }
      } catch (e) {
        log.warn({ err: (e as Error).message, convId: conv.id }, 'qualified CAS failed');
      }
    }

    const updated = await prisma.conversation.update({ where: { id: conv.id }, data: updateData })
      .catch(e => {
        // UNIQUE-conflict на amoLeadId: лид уже привязан к другой Conversation.
        // НЕ пытаемся писать без amoLeadId (иначе sale улетит на "чужой" conv).
        // Возвращаем conv как есть и сохраняем event в UnmatchedAmoEvent для аудита.
        if (String(e?.message ?? '').includes('Unique constraint')) {
          log.warn({ err: e.message, convId: conv.id, amoLeadId: b.amo_lead_id },
            'amoLeadId UNIQUE conflict — skipping update, will record as unmatched');
          // Сохраняем как unmatched чтобы не потерять данные в audit-trail
          const phoneE164 = b.phone ? normalizePhone(b.phone) : null;
          prisma.unmatchedAmoEvent.upsert({
            where: { tenantId_amoLeadId: { tenantId, amoLeadId: b.amo_lead_id } },
            create: {
              tenantId,
              amoLeadId: b.amo_lead_id,
              amoPipelineId: b.amo_pipeline_id ?? null,
              amoStatusId: b.amo_status_id ?? null,
              isQualified: !!b.is_qualified,
              qualifiedAmoStatusId: b.qualified_status_id ?? null,
              isWon: !!b.is_won, isLost: !!b.is_lost,
              amount: b.amount ?? null, currency: b.currency || 'KZT',
              ctwaClid: b.ctwa_clid ?? null,
              contactPhone: phoneE164,
              occurredAt,
              rawPayload: b as unknown as object,
              resolvedBy: 'unique_conflict',
            },
            update: { occurredAt, rawPayload: b as unknown as object },
          }).catch(() => {/* swallow secondary error */});
          return null;
        }
        throw e;
      });
    if (!updated) {
      return { amo_lead_id: b.amo_lead_id, action: 'no_match', matched: false };
    }

    return {
      amo_lead_id: b.amo_lead_id,
      action: 'saved',
      matched: true,
      matched_by: matchedBy,
      conversationId: conv.id,
      saleCompleted: updated.saleCompleted,
      saleAmount: updated.saleAmount,
      qualifiedAt: updated.qualifiedAt,
    };
  }

  /**
   * POST /api/external/amo/lead-event
   * Apps Script публикует событие из Amo (создание/закрытие лида) для матчинга к Conversation.
   * Идемпотентно по amo_lead_id.
   *
   * Логика матчинга:
   *   1) Conversation с этим amo_lead_id уже есть → обновляем
   *   2) ctwa_clid → Conversation
   *   3) phone (E.164 после нормализации) → Conversation
   *   4) no_match — Apps Script не должен паниковать
   */
  app.post('/api/external/amo/lead-event', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;

    const Body = z.object({
      amo_lead_id: z.union([z.string(), z.number()]).transform(v => String(v)),
      amo_pipeline_id: z.coerce.number().int().optional(),
      amo_status_id: z.coerce.number().int().optional(),
      is_won: z.boolean().default(false),
      is_lost: z.boolean().default(false),
      is_qualified: z.boolean().default(false),
      qualified_status_id: z.coerce.number().int().optional(),
      amount: z.coerce.number().optional(),
      currency: z.string().default('KZT'),
      ctwa_clid: z.string().optional(),
      phone: z.string().optional(),
      occurred_at: z.string().optional(),
    });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: 'bad request', message: issues });
    }
    const r = await applyLeadEvent(parsed.data);
    log.info({
      amo_lead_id: r.amo_lead_id, action: r.action,
      matched_by: r.matched_by, conversationId: r.conversationId,
    }, 'amo lead-event');
    return { ok: true, ...r };
  });

  /**
   * POST /api/external/rematch
   * Прогон всех unresolved UnmatchedAmoEvent через applyLeadEvent.
   * Body (опц.): { limit?: number, lead_id?: string }
   * - lead_id — рематч только конкретного события (из admin UI)
   * - limit — ограничение для batch (default 500, max 5000)
   * Возвращает { scanned, resolved, still_unmatched }.
   */
  app.post('/api/external/rematch', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    const Body = z.object({
      lead_id: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(5000).default(500),
    });
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad request', message: parsed.error.message });
    }
    const where: any = parsed.data.lead_id
      ? { tenantId: config.DEFAULT_TENANT_ID, amoLeadId: parsed.data.lead_id }
      : { tenantId: config.DEFAULT_TENANT_ID, resolvedAt: null };

    const events = await prisma.unmatchedAmoEvent.findMany({
      where, take: parsed.data.limit, orderBy: { occurredAt: 'asc' },
    });

    let resolved = 0;
    for (const ev of events) {
      const r = await applyLeadEvent({
        amo_lead_id: ev.amoLeadId,
        amo_pipeline_id: ev.amoPipelineId ?? undefined,
        amo_status_id: ev.amoStatusId ?? undefined,
        is_won: ev.isWon,
        is_lost: ev.isLost,
        amount: ev.amount ? Number(ev.amount) : undefined,
        currency: ev.currency,
        ctwa_clid: ev.ctwaClid ?? undefined,
        phone: ev.contactPhone ?? undefined,
        occurred_at: ev.occurredAt.toISOString(),
      });
      if (r.matched) {
        await prisma.unmatchedAmoEvent.update({
          where: { id: ev.id },
          data: { resolvedAt: new Date(), resolvedConvId: r.conversationId, resolvedBy: 'manual' },
        });
        resolved++;
      }
    }

    log.info({ scanned: events.length, resolved }, 'rematch run');
    return { ok: true, scanned: events.length, resolved, still_unmatched: events.length - resolved };
  });

  /**
   * POST /api/external/amo/lead-events  (batch версия для Apps Script)
   * Body: { events: [<LeadEvent>, ...] }
   * Лимит 1000 событий за запрос. Каждое обрабатывается через applyLeadEvent (та же логика, что у single-эндпоинта).
   */
  app.post('/api/external/amo/lead-events', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    const EventSchema = z.object({
      amo_lead_id: z.union([z.string(), z.number()]).transform(v => String(v)),
      amo_pipeline_id: z.coerce.number().int().optional(),
      amo_status_id: z.coerce.number().int().optional(),
      is_won: z.boolean().default(false),
      is_lost: z.boolean().default(false),
      is_qualified: z.boolean().default(false),
      qualified_status_id: z.coerce.number().int().optional(),
      amount: z.coerce.number().optional(),
      currency: z.string().default('KZT'),
      ctwa_clid: z.string().optional(),
      phone: z.string().optional(),
      occurred_at: z.string().optional(),
    });
    const Body = z.object({ events: z.array(EventSchema).min(1).max(1000) });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      return reply.code(400).send({ error: 'bad request', message: issues });
    }
    const events = parsed.data.events;

    let matched = 0, no_match = 0, errors = 0;
    const results: LeadEventResult[] = [];
    for (const ev of events) {
      try {
        const r = await applyLeadEvent(ev);
        results.push(r);
        if (r.matched) matched++; else no_match++;
      } catch (e) {
        errors++;
        results.push({ amo_lead_id: ev.amo_lead_id, action: 'no_match', matched: false });
      }
    }

    log.info({ count: events.length, matched, no_match, errors }, 'amo lead-events batch');
    return { ok: true, count: events.length, matched, no_match, errors, results };
  });

  /**
   * POST /api/external/amo/reconcile
   * Manual trigger reconcile-прогона из Apps Script. Это запасной вариант — нормально
   * cron делает раз в час сам. Apps Script может вызвать когда хочет «здесь и сейчас»
   * подтянуть свежие quals/sales (например после нажатия «Обновить и пересчитать»).
   * Anti-flap: если был запуск в последнюю минуту — вернёт skipped='anti_flap'.
   * Body (optional): { lookback_minutes?: number (15..1440, default 90) }
   */
  app.post('/api/external/amo/reconcile', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    const Body = z.object({
      lookback_minutes: z.coerce.number().int().min(15).max(1440).optional(),
    });
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad request', message: parsed.error.message });
    }
    const { runReconcile } = await import('../jobs/amo-reconcile.ts');
    const result = await runReconcile({
      lookbackMinutes: parsed.data.lookback_minutes,
      trigger: 'apps_script',
    });
    return result;
  });

  /**
   * POST /api/external/amo/lead-events-for-tenant (внутренний, для per-tenant реконсила)
   * Body: { tenant_id, events: [...] }. Применяет события к conversations КОНКРЕТНОГО tenant'а
   * (applyLeadEvent с явным tenantId — фильтрует матчеры по этому tenant'у).
   */
  app.post('/api/external/amo/lead-events-for-tenant', externalRateOpts, async (req, reply) => {
    if (!requireApiKey(req, reply)) return;
    // Ручка доверяет tenant_id из тела (пишет в любого тенанта) — законный вызывающий только
    // сам микросервис по loopback (tenant-amo-reconcile.ts). Снаружи (через Caddy) — 403, иначе
    // держатель общего APPS_SCRIPT_API_KEY писал бы продажи/квалы в чужого тенанта (M-11).
    if (!isLoopbackPeer(req)) {
      log.warn({ ip: req.socket?.remoteAddress }, 'lead-events-for-tenant: не-loopback вызов отклонён');
      return reply.code(403).send({ error: 'internal endpoint' });
    }
    const EventSchema = z.object({
      amo_lead_id: z.union([z.string(), z.number()]).transform(v => String(v)),
      amo_pipeline_id: z.coerce.number().int().optional(),
      amo_status_id: z.coerce.number().int().optional(),
      is_won: z.boolean().default(false),
      is_lost: z.boolean().default(false),
      is_qualified: z.boolean().default(false),
      qualified_status_id: z.coerce.number().int().optional(),
      amount: z.coerce.number().optional(),
      currency: z.string().default('KZT'),
      ctwa_clid: z.string().optional(),
      phone: z.string().optional(),
      occurred_at: z.string().optional(),
    });
    const Body = z.object({ tenant_id: z.string().min(1), events: z.array(EventSchema).min(1).max(1000) });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad request', message: parsed.error.message });
    }
    let matched = 0, no_match = 0, errors = 0;
    for (const ev of parsed.data.events) {
      try {
        const r = await applyLeadEvent(ev, parsed.data.tenant_id);
        if (r.matched) matched++; else no_match++;
      } catch (e) { errors++; }
    }
    log.info({ tenantId: parsed.data.tenant_id, count: parsed.data.events.length, matched, no_match, errors }, 'amo lead-events for tenant');
    return { ok: true, count: parsed.data.events.length, matched, no_match, errors };
  });
}
