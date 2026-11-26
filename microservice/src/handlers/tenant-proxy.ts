// Tenant-aware прокси для нового Apps Script template. Аутентификация — X-API-Key,
// резолвится через requireTenantApiKey (см. lib/tenant-context.ts). Для legacy
// Orbita ключей работает автоматически через DEFAULT_TENANT_ID fallback.
//
// Все эндпоинты:
//   GET  /api/tenant/me              — кто я (tenant info без секретов)
//   GET  /api/tenant/capi/status     — статус пикселя Meta (ТЗ §5.7), только чтение
//   GET  /api/tenant/funnel          — CTWA-воронка за период (per-tenant)
//   GET  /api/tenant/fb/insights     — proxy FB Graph /insights
//   GET  /api/tenant/amo/pipelines   — proxy /api/v4/leads/pipelines
//   POST /api/tenant/amo/lead-event  — публикация Amo-event (то же что /api/external/amo/lead-event,
//                                       но per-tenant и с явным tenantId; legacy остаётся для Orbita)
//
// Phase 5-MVP: реализую me, funnel, fb/insights, amo/pipelines. lead-event
// добавим в Phase 8 параллельно с новым Apps Script template.

import { analyticsSinceOf, dataSinceOf } from '../services/analytics-since.ts';
import { saveAvatar, deleteAvatar, getAvatar, avatarUrlOf, decodeAvatarPair } from '../services/tenant-avatar.ts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { requireTenantApiKey, DASH_COOKIE } from '../lib/tenant-context.ts';
import { almatyDayRange } from '../lib/date-window.ts';
import { fetchInsights, classifyCampaigns, fetchFbStatuses, fetchFbAccountHealth, fetchCustomConversions } from '../services/tenant-fb.ts';
import { getTenantAmoClient } from '../services/tenant-amo.ts';
import {
  warmTenant, hasCacheForSource,
  readFbInsights, readTiktokInsights, readQuizFunnel, readTiktokFunnel, readCampaignClasses,
} from '../services/metric-cache.ts';

const log = logger.child({ component: 'tenant-proxy' });

/**
 * Ключ rate-limit (ревью DevOps В2). Раньше без X-API-Key ключом был req.ip, а при
 * trustProxy:true это ЛЕВЫЙ (клиентский) элемент X-Forwarded-For — лимит обходился ротацией
 * заголовка. Теперь:
 *   1) cookie-сессия дашборда → ТЕНАНТ СЕССИИ: офис за NAT не делит лимит, ротация XFF ключ
 *      не меняет (одно открытие страницы — до ~50 запросов, 100/мин на IP роняли второй заход);
 *   2) X-API-Key → сам ключ (Apps Script/интеграции, как раньше);
 *   3) иначе — ПОСЛЕДНИЙ элемент X-Forwarded-For: его дописывает НАШ прокси реальным IP,
 *      клиент подделать не может (тот же принцип, что keyGenerator в server.ts).
 * Экспортирован для тестов: спуф/офис-кейсы проверяются без подъёма приложения.
 */
export function tenantRateKey(req: any): string {
  const raw = req.cookies?.[DASH_COOKIE];
  if (raw) {
    const r = req.unsignCookie?.(raw);
    if (r?.valid && r.value) return `tenant:${r.value}`;
  }
  const k = req.headers['x-api-key'];
  if (typeof k === 'string' && k) return `key:${k}`;
  const xff = req.headers['x-forwarded-for']?.toString();
  if (xff) { const p = xff.split(','); return `ip:${p[p.length - 1].trim()}`; }
  return `ip:${req.ip}`;
}

const rateOpts = {
  config: {
    rateLimit: {
      // Чтение дашборда: одно открытие — до ~50 запросов (основной период 9 + неделя до 18 +
      // прогноз до 18 + пиксель/me/страница). 100/мин на IP = 429 на втором заходе или в офисе
      // из 2–3 человек → «источники недоступны». 300/мин на тенанта держит и это, и перебор.
      max: 300,
      timeWindow: '1 minute',
      keyGenerator: tenantRateKey,
    },
  },
};

export async function registerTenantProxy(app: FastifyInstance) {
  // ---- GET /api/tenant/me ----
  app.get('/api/tenant/me', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    return {
      tenant: {
        id: ctx.tenantId,
        slug: ctx.tenant.slug,
        name: ctx.tenant.name,
        shortName: ctx.tenant.shortName ?? null,
        crmType: ctx.tenant.crmType,
        // Параплан подключён: герой и рекомендации сразу на словах Параплана, без ожидания его сводки
        paraplan: !!ctx.tenant.paraplanAccountsEnc,
        amoSubdomain: ctx.tenant.amoSubdomain,
        fbAdAccounts: ctx.tenant.fbAdAccounts,
        siteDomain: ctx.tenant.siteDomain,
        analyticsSince: await analyticsSinceOf(ctx.tenant),
        // раньше этого дня в календаре дашборда выбрать нельзя (данных нет)
        dataSince: await dataSinceOf(ctx.tenant),
        avatarUrl: avatarUrlOf(ctx.tenantId, ctx.tenant.avatarUpdatedAt),
      },
    };
  });

  // ---- POST /api/client-log — телеметрия клиентских ошибок дашборда (ревью DevOps В6) ----
  // Раньше JS-ошибки страницы (safeBlock, failureHandler'ы) жили только в console.error —
  // «данные не подгружаются» не оставляло на сервере НИКАКОГО следа (регресс 21.10).
  // Тело ≤ 4КБ и БЕЗ данных клиента: блок, короткий текст ошибки, UA. В лог — warn с tenantId.
  const clientLogOpts = {
    // bodyLimit — опция САМОГО маршрута (не config): 413 на тело больше 4КБ
    bodyLimit: 4 * 1024,
    config: {
      rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: tenantRateKey },
    },
  };
  app.post('/api/client-log', clientLogOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const P = z.object({
      block: z.string().max(80).optional(),
      message: z.string().max(500),
      ua: z.string().max(200).optional(),
    });
    const r = P.safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: 'bad body' });
    log.warn({ tenantId: ctx.tenantId, block: r.data.block ?? 'unknown', clientMsg: r.data.message, ua: r.data.ua }, 'client log');
    return { ok: true };
  });

  // ---- Аватар компании (ТЗ §8) ----
  // Тело JSON {png512, png256} в base64 — PNG уже перекодированы браузером (canvas).
  // Сервер валидирует структуру PNG сам (сигнатура/IHDR/CRC, вырезание посторонних чанков).
  const avatarRateOpts = {
    config: {
      bodyLimit: 3 * 1024 * 1024, // base64 раздувает на треть
      rateLimit: {
        max: 10,
        timeWindow: '1 hour',
        keyGenerator: tenantRateKey, // запись — свой лимит, ключ по тем же правилам (В2)
      },
    },
  };
  const decodePair = decodeAvatarPair;

  app.post('/api/tenant/avatar', avatarRateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const p = decodePair(req.body);
    if ('error' in p) return reply.code(400).send({ error: p.error, reason: p.reason });
    await saveAvatar(ctx.tenantId, p.png512, p.png256);
    return { ok: true };
  });

  app.delete('/api/tenant/avatar', avatarRateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    await deleteAvatar(ctx.tenantId);
    return { ok: true };
  });

  // ---- Публичная отдача аватаров: байты PNG, кэш на год (версия в ?v=); rate-limit как у соседей ----
  app.get('/media/tenants/:id/avatar-:size.png', rateOpts, async (req, reply) => {
    const P = z.object({ id: z.string().min(1), size: z.enum(['256', '512']) });
    const r = P.safeParse(req.params);
    if (!r.success) return reply.code(404).send({ error: 'not found' });
    const buf = await getAvatar(r.data.id, r.data.size === '256' ? 256 : 512);
    if (!buf) return reply.code(404).send({ error: 'not found' });
    return reply
      .headers({
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      })
      .send(buf);
  });

  // ---- GET /api/tenant/capi/status?from=YYYY-MM-DD&to=YYYY-MM-DD — статус пикселя Meta (ТЗ §5.7) ----
  // Только чтение: конфиг CAPI тенанта + факт отправок из capi_sent_events. Ошибок отправки в базе
  // нет (dispatch пишет их только в лог) — поле «ошибка» в ответе не отдаётся.
  app.get('/api/tenant/capi/status', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    const { fromD, toD } = almatyDayRange(r.data.from, r.data.to); // окно по дню Almaty (UTC+5), не UTC
    const [groups, last] = await Promise.all([
      prisma.capiSentEvent.groupBy({
        by: ['eventName'],
        where: { tenantId: ctx.tenantId, sentAt: { gte: fromD, lte: toD } },
        _count: { _all: true },
      }),
      prisma.capiSentEvent.findFirst({
        where: { tenantId: ctx.tenantId },
        orderBy: { sentAt: 'desc' },
        select: { sentAt: true },
      }),
    ]);
    const byEvent: Record<string, number> = {};
    let total = 0;
    for (const g of groups) {
      byEvent[g.eventName] = g._count._all;
      total += g._count._all;
    }
    const pixelId = ctx.tenant.capiPixelId ?? null;
    // Подписи событий для таблицы пикселя: StageUpdate_* — транслит названия этапа, клиенту нужно
    // само название. У Altegio статусы фиксированы — берём их; у CRM названия этапов живут в CRM,
    // без живого запроса их нет, и экран показывает читаемый транслит.
    const labels: Record<string, string> = {};
    if (ctx.tenant.crmType === 'altegio') {
      const { ALTEGIO_STATUSES } = await import('../connectors/altegio-adapter.ts');
      const map = (ctx.tenant.capiEventMap as Record<string, string> | null) ?? {};
      for (const [statusId, ev] of Object.entries(map)) {
        const st = ALTEGIO_STATUSES.find((x) => x.id === statusId);
        if (st && typeof ev === 'string') labels[ev] = st.name;
      }
    }
    return {
      labels,
      connected: ctx.tenant.capiEnabled && !!pixelId,
      // Полный id пикселя наружу не отдаём — только последние 4 символа, чтобы дашборд мог
      // показать «…1234», а ключ не утекал через ответ API.
      pixel: pixelId ? `…${pixelId.slice(-4)}` : null,
      sent: { total, byEvent },
      lastSentAt: last ? last.sentAt.toISOString() : null,
    };
  });

  // ---- GET /api/tenant/funnel?from=YYYY-MM-DD&to=YYYY-MM-DD&group_by=ad_id|ad_name|campaign|creative ----
  // Аналог /api/external/funnel но per-tenant. Фильтрация по conversation.tenantId.
  app.get('/api/tenant/funnel', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      group_by: z.enum(['ad_id', 'ad_name', 'campaign', 'creative']).default('ad_name'),
    });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });

    const { fromD: fromDate, toD: toDate } = almatyDayRange(r.data.from, r.data.to); // окно по дню Almaty (UTC+5), не UTC
    // OR-окно (зеркало /api/external/funnel): берём переписки, у которых В ПЕРИОД попадает
    // ЛЮБОЕ событие — старт / квал / продажа. Иначе лид, написавший ДО периода, но
    // квалифицированный/купивший В периоде, терялся бы; а квал/продажа ПОСЛЕ периода при
    // старте в периоде — считались бы. Каждую метрику ниже считаем по её собственной дате.
    const convs = await prisma.conversation.findMany({
      where: {
        tenantId: ctx.tenantId,
        sourceAdId: { not: null },
        OR: [
          { firstMessageAt: { gte: fromDate, lte: toDate } },
          { qualifiedAt: { gte: fromDate, lte: toDate } },
          { saleRecordedAt: { gte: fromDate, lte: toDate } },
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
        qualifiedAt: true,
        saleCompleted: true,
        saleAmount: true,
        saleRecordedAt: true,
      },
    });
    const inWin = (d: Date | null) => !!d && d.getTime() >= fromDate.getTime() && d.getTime() <= toDate.getTime();

    type Row = {
      key: string;
      ad_id: string | null;
      ad_name: string | null;
      adset: string | null;
      campaign: string | null;
      creative: string | null;
      conversations: number;
      replied: number;
      ttfr_sum: number;
      ttfr_n: number;
      qualified: number;
      sales_count: number;
      sales_kzt: number;
    };
    const groups = new Map<string, Row>();
    for (const c of convs) {
      let key = '';
      switch (r.data.group_by) {
        case 'ad_id':    key = c.sourceAdId ?? ''; break;
        case 'ad_name':  key = c.sourceAdName ?? c.sourceAdId ?? ''; break;
        // Фолбэк имени (зеркало external.ts:170-173): у CTWA-переписки имя кампании/креатива
        // бывает null (парсер не достал), но sourceAdId есть → без фолбэка `if(!key) continue`
        // молча выбрасывал переписку из воронки → недосчёт conversations/квалов/продаж.
        case 'campaign': key = c.sourceCampaignName ?? c.sourceAdName ?? c.sourceAdId ?? ''; break;
        case 'creative': key = c.sourceCreativeName ?? c.sourceAdName ?? c.sourceAdId ?? ''; break;
      }
      if (!key) continue;
      let row = groups.get(key);
      if (!row) {
        row = {
          key,
          ad_id: c.sourceAdId,
          ad_name: c.sourceAdName,
          adset: c.sourceAdSetName,
          campaign: c.sourceCampaignName,
          creative: c.sourceCreativeName,
          conversations: 0,
          replied: 0,
          ttfr_sum: 0,
          ttfr_n: 0,
          qualified: 0,
          sales_count: 0,
          sales_kzt: 0,
        };
        groups.set(key, row);
      }
      // Переписки/ответы/TTFR — только по стартовавшим В периоде (когорта).
      if (inWin(c.firstMessageAt)) {
        row.conversations++;
        if (c.firstResponseAt) {
          row.replied++;
          // Отсекаем аномалии (зеркало external.ts:237): при клок-скью/переносе порядка при
          // реконсиле ttfr бывает отрицательным или в десятки дней — иначе средний ttfr_sec
          // искажается (может стать отрицательным/раздутым) и расходится с legacy-воронкой.
          const ttfr = (c.firstResponseAt.getTime() - c.firstMessageAt!.getTime()) / 1000;
          if (ttfr >= 0 && ttfr < 86400 * 30) {
            row.ttfr_sum += ttfr;
            row.ttfr_n++;
          }
        }
      }
      // Квал — по дате квала в периоде. Правило заказчика «был квал = значит квал»:
      // текущий статус НЕ проверяем (в отличие от Orbita/external) — дошёл до квала = квал
      // навсегда, даже если потом ушёл в отказ.
      if (inWin(c.qualifiedAt)) row.qualified++;
      // Продажа — по дате закрытия сделки в периоде.
      if (c.saleCompleted && inWin(c.saleRecordedAt)) {
        row.sales_count++;
        row.sales_kzt += Number(c.saleAmount ?? 0);
      }
    }
    const data = Array.from(groups.values()).map(r => ({
      ad_id: r.ad_id,
      ad_name: r.ad_name,
      adset: r.adset,
      campaign: r.campaign,
      creative: r.creative,
      conversations: r.conversations,
      replied: r.replied,
      ttfr_sec: r.ttfr_n > 0 ? Math.round(r.ttfr_sum / r.ttfr_n) : null,
      qualified: r.qualified,
      sales_count: r.sales_count,
      sales_kzt: r.sales_kzt,
    }));
    return { from: r.data.from, to: r.data.to, group_by: r.data.group_by, count: data.length, data };
  });

  // ---- GET /api/tenant/fb/insights ----
  app.get('/api/tenant/fb/insights', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({
      level: z.enum(['ad', 'adset', 'campaign']).default('ad'),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      fields: z.string().optional(),
    });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      // cache-first: если кеш за период наполнен — читаем из него (<1с); иначе live-fallback.
      if (r.data.level === 'ad' && await hasCacheForSource(ctx.tenantId, 'fb', r.data.from, r.data.to)) {
        const data = await readFbInsights(ctx.tenantId, r.data.from, r.data.to);
        return { count: data.length, data, cached: true };
      }
      const data = await fetchInsights(ctx.tenantId, {
        level: r.data.level,
        dateFrom: r.data.from,
        dateTo: r.data.to,
        fields: r.data.fields ? r.data.fields.split(',').map(s => s.trim()) : undefined,
      });
      return { count: data.length, data, cached: false };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'fb insights proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/fb/campaign-classes — авто-кластеры (whatsapp/site/other) ----
  app.get('/api/tenant/fb/campaign-classes', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    try {
      const cached = await readCampaignClasses(ctx.tenantId);
      if (Object.keys(cached).length) return { classes: cached, cached: true };
      const classes = await classifyCampaigns(ctx.tenantId);
      return { classes, cached: false };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'fb classify proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/fb/statuses — live delivery-статус кампаний/адсетов/объявлений ----
  app.get('/api/tenant/fb/statuses', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    try {
      return await fetchFbStatuses(ctx.tenantId);
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'fb statuses proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/fb/custom-conversions — кастомные конверсии кабинетов (id → категория) ----
  // Для колонок «Лиды / Записи / Продажи (Meta)»: CAPI-события, которые Meta приписала объявлениям.
  // Ошибка не роняет дашборд: пустой список = колонки пустые, остальные данные на месте.
  app.get('/api/tenant/fb/custom-conversions', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    try {
      return { conversions: await fetchCustomConversions(ctx.tenantId) };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'custom conversions proxy failed');
      return { conversions: [] };
    }
  });

  // ---- GET /api/tenant/accounts/health — биллинг/состояние рекламных кабинетов FB + TikTok ----
  app.get('/api/tenant/accounts/health', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const { fetchTiktokAccountHealth } = await import('../services/tenant-tiktok.ts');
    const [fb, tiktok] = await Promise.all([
      fetchFbAccountHealth(ctx.tenantId).catch((e) => { log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'fb acct health failed'); return []; }),
      fetchTiktokAccountHealth(ctx.tenantId).catch(() => null),
    ]);
    return { fb, tiktok };
  });

  // ---- GET /api/tenant/quiz-funnel — атрибуция квиз-лидов по UTM на креативы ----
  app.get('/api/tenant/quiz-funnel', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      // У тенанта с Парапланом квалы/продажи на переписках ставит Параплан (/api/tenant/funnel) —
      // отдать здесь числа из Bitrix-сделок = удвоить их (решение владельца 23.10 «Параплан главнее»).
      if (ctx.tenant.paraplanAccountsEnc) return { data: {}, cached: false };
      // Bitrix-тенанты: funnel из Bitrix-сделок (live). Amo-путь (кеш/live) ниже — не тронут.
      if (ctx.tenant.crmType === 'bitrix24') {
        const { runBitrixSiteFunnel } = await import('../services/bitrix-funnel.ts');
        const data = await runBitrixSiteFunnel(ctx.tenantId, r.data.from, r.data.to);
        return { data, cached: false };
      }
      // Altegio: сайтовой воронки нет — квалы/продажи рекламы приходят из /crm-leads и /funnel.
      // Отдать здесь те же числа = удвоить их и завести фантомные строки QUIZ_NOIMP.
      if (ctx.tenant.crmType === 'altegio') return { data: {}, cached: false };
      if (await hasCacheForSource(ctx.tenantId, 'amo', r.data.from, r.data.to)) {
        const data = await readQuizFunnel(ctx.tenantId, r.data.from, r.data.to);
        return { data, cached: true };
      }
      const { runQuizFunnel } = await import('../services/tenant-quiz.ts');
      const data = await runQuizFunnel(ctx.tenantId, r.data.from, r.data.to);
      return { data, cached: false };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'quiz-funnel proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/tiktok/insights — ad-level отчёт TikTok ----
  app.get('/api/tenant/tiktok/insights', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      if (await hasCacheForSource(ctx.tenantId, 'tiktok', r.data.from, r.data.to)) {
        const data = await readTiktokInsights(ctx.tenantId, r.data.from, r.data.to);
        return { count: data.length, data, cached: true };
      }
      const { fetchTiktokInsights } = await import('../services/tenant-tiktok.ts');
      const data = await fetchTiktokInsights(ctx.tenantId, r.data.from, r.data.to);
      return { count: data.length, data, cached: false };
    } catch (e) {
      // Источник не подключён — не сбой: отдаём пустой набор с флагом, иначе дашборд пугает
      // клиента «часть источников недоступна», хотя канала у него просто нет.
      if ((e as any)?.notConfigured) return { count: 0, data: [], cached: false, notConfigured: true };
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'tiktok insights proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/tiktok-funnel — CRM-атрибуция TikTok-лидов (utm_source=tiktok + utm_campaign) ----
  app.get('/api/tenant/tiktok-funnel', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      if (ctx.tenant.crmType === 'bitrix24') {
        const { runBitrixTiktokFunnel } = await import('../services/bitrix-funnel.ts');
        const data = await runBitrixTiktokFunnel(ctx.tenantId, r.data.from, r.data.to);
        return { data, cached: false };
      }
      // Altegio: UTM нет — TikTok-заявок не бывает. Без этой ветки уходило в amo-путь и падало
      // («amoSubdomain не задан») → 502 → плашка «часть данных недоступна» на каждом заходе Luma.
      if (ctx.tenant.crmType === 'altegio') return { data: {}, byAd: {}, cached: false };
      // data = кампании (ПОЛНЫЕ итоги — старые копии дашборда читают как раньше);
      // byAd = разбивка по объявлениям (utm_content=TikTok ad_id) — новый дашборд вешает
      // на конкретное объявление, на кампанию кладёт только остаток.
      if (await hasCacheForSource(ctx.tenantId, 'ttfunnel', r.data.from, r.data.to)) {
        const res = await readTiktokFunnel(ctx.tenantId, r.data.from, r.data.to);
        return { data: res.campaigns, byAd: res.byAd, cached: true };
      }
      const { runTiktokFunnel } = await import('../services/tenant-tiktok-funnel.ts');
      const res = await runTiktokFunnel(ctx.tenantId, r.data.from, r.data.to);
      return { data: res.campaigns, byAd: res.byAd, cached: false };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'tiktok-funnel proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/crm-leads?from&to — заявки по факту попадания в amoCRM (1:1 с CRM) ----
  // Считает из локальной таблицы crm_leads (наполняется вебхуком + ежечасным сканом). Не по FB.
  app.get('/api/tenant/crm-leads', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      // Bitrix-тенанты: заявки живьём из Bitrix (crm_leads наполняет только amo-конвейер, для
      // Bitrix туда никто не пишет → метрика была пустой). Amo-путь ниже не тронут.
      if (ctx.tenant.crmType === 'bitrix24') {
        const { countBitrixLeads } = await import('../services/bitrix-funnel.ts');
        return await countBitrixLeads(ctx.tenantId, r.data.from, r.data.to);
      }
      // Altegio: заявки = рекламные WhatsApp-переписки, квал/продажа — из записей салона.
      if (ctx.tenant.crmType === 'altegio') {
        const { countAltegioLeads } = await import('../services/altegio-funnel.ts');
        return await countAltegioLeads(ctx.tenantId, r.data.from, r.data.to);
      }
      const { countCrmLeads } = await import('../services/crm-leads.ts');
      return await countCrmLeads(ctx.tenantId, r.data.from, r.data.to);
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'crm-leads proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/crm-leads/untagged?from&to — список сделок без метки (для дозаполнения UTM) ----
  app.get('/api/tenant/crm-leads/untagged', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      // Bitrix-ветка — как у /crm-leads, /quiz-funnel, /tiktok-funnel. Без неё дашборд противоречил
      // сам себе: «Без метки: 127 заявок» + ссылка «Показать» → пустой список (crm_leads у Bitrix пуст).
      if (ctx.tenant.crmType === 'bitrix24') {
        const { listUntaggedBitrixDeals } = await import('../services/bitrix-funnel.ts');
        const deals = await listUntaggedBitrixDeals(ctx.tenantId, r.data.from, r.data.to);
        const amoBase = ctx.tenant.bitrixDomain ? `https://${ctx.tenant.bitrixDomain}/crm/deal/details/` : '';
        return { deals, amoBase };
      }
      // Altegio: заявка — это рекламная переписка, «без метки» у неё не бывает.
      if (ctx.tenant.crmType === 'altegio') return { deals: [], amoBase: '' };
      const { listUntaggedCrmLeads } = await import('../services/crm-leads.ts');
      const deals = await listUntaggedCrmLeads(ctx.tenantId, r.data.from, r.data.to);
      const amoBase = ctx.tenant.amoSubdomain ? `https://${ctx.tenant.amoSubdomain}/leads/detail/` : '';
      return { deals, amoBase };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'crm-leads untagged failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- POST /api/tenant/cache/refresh?from&to — форс-синк кеша за период (кнопка «Обновить») ----
  app.post('/api/tenant/cache/refresh', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      const { counts, failed } = await warmTenant(ctx.tenantId, r.data.from, r.data.to);
      return { ok: true, counts, ...(failed.length ? { failed } : {}) };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'cache refresh failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/fb/creatives?ad_ids=1,2,3 — превью креативов (картинка/видео) для показа на дашборде ----
  app.get('/api/tenant/fb/creatives', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ ad_ids: z.string().min(1) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    const adIds = r.data.ad_ids.split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);
    try {
      const { fetchAdCreatives } = await import('../services/tenant-fb.ts');
      const data = await fetchAdCreatives(ctx.tenantId, adIds);
      return { data };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'fb creatives proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/fb/ad-preview?ad_id=… — iframe-превью объявления (видео играет внутри него) ----
  // Файл видео без прав на Страницу недоступен (#10), а превью объявления доступно: окно креатива
  // показывает его вместо статичной картинки. 404 — превью нет (или объявление не из кабинетов тенанта).
  app.get('/api/tenant/fb/ad-preview', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ ad_id: z.string().regex(/^\d{1,30}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      const { fetchAdPreviewSrc } = await import('../services/tenant-fb.ts');
      const src = await fetchAdPreviewSrc(ctx.tenantId, r.data.ad_id);
      if (!src) return reply.code(404).send({ error: 'no preview' });
      return { src };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'fb ad-preview proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/tiktok/creatives?ad_ids=1,2,3 — видеокреативы TikTok (постер + play url) ----
  app.get('/api/tenant/tiktok/creatives', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ ad_ids: z.string().min(1) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    const adIds = r.data.ad_ids.split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);
    try {
      const { fetchTiktokCreatives } = await import('../services/tenant-tiktok.ts');
      const data = await fetchTiktokCreatives(ctx.tenantId, adIds);
      return { data };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'tiktok creatives proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/google-ads/insights — ad-level отчёт Google Ads ----
  app.get('/api/tenant/google-ads/insights', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    try {
      const { fetchGoogleAdsInsights } = await import('../services/tenant-google-ads.ts');
      const data = await fetchGoogleAdsInsights(ctx.tenantId, r.data.from, r.data.to);
      return { count: data.length, data };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'google ads insights proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });

  // ---- GET /api/tenant/amo/pipelines ----
  app.get('/api/tenant/amo/pipelines', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    try {
      const client = await getTenantAmoClient(ctx.tenantId);
      const pipelines = await client.fetchPipelines();
      return { pipelines };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'amo pipelines proxy failed');
      return reply.code(502).send({ error: 'upstream error' });
    }
  });
}
