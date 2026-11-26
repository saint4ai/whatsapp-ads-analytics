// Generic входящие вебхуки: POST /api/hooks/in/:token.
// token → тенант + конфиг (resolveTenantByWebhookToken). kind='crm_event' → парсим CRM-событие
// (Bitrix ONCRMDEALUPDATE): deal id → adapter.fetchDeal → classifyDeal → applyCrmEvent.
// kind='custom' → просто логируем (пусть клиент шлёт произвольные вебхуки — их можно смотреть в EventLog).

import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { resolveTenantByWebhookToken } from '../lib/tenant-context.ts';
import { getCrmAdapter } from '../connectors/registry.ts';
import { classifyDeal } from '../connectors/stage-suggest.ts';
import { applyCrmEvent } from '../connectors/apply-event.ts';
import type { SavedStageConfig } from '../connectors/types.ts';

const log = logger.child({ component: 'hooks' });
const rateOpts = { config: { rateLimit: { max: 300, timeWindow: '1 minute' } } };

// Редактируем секреты перед логированием в EventLog: Bitrix кладёт в body свой
// auth[application_token] (плоский ключ) — не пишем его в открытый лог.
function redactSecrets(body: any): any {
  if (!body || typeof body !== 'object') return body;
  const out: any = Array.isArray(body) ? [] : {};
  for (const [k, v] of Object.entries(body)) {
    if (/^auth/i.test(k)) { out[k] = '[redacted]'; continue; }
    out[k] = v && typeof v === 'object' ? redactSecrets(v) : v;
  }
  return out;
}

// Bitrix шлёт form-urlencoded с bracket-ключами; @fastify/formbody кладёт их ПЛОСКО.
function extractBitrixDealId(body: any): string | null {
  if (!body || typeof body !== 'object') return null;
  const v = body['data[FIELDS][ID]'] ?? body?.data?.FIELDS?.ID ?? body['data[ID]'] ?? body?.data?.ID;
  const s = v == null ? '' : String(v);
  return s || null;
}

// amoCRM шлёт form-urlencoded: leads[add][0][id], leads[status][0][id], leads[update][0][id],
// account[subdomain]. @fastify/formbody кладёт ключи плоско.
function isAmoPayload(body: any): boolean {
  if (!body || typeof body !== 'object') return false;
  if (body.leads || body.account) return true;
  return Object.keys(body).some((k) => k.startsWith('leads[') || k.startsWith('account['));
}

function extractAmoLeadIds(body: any): string[] {
  if (!body || typeof body !== 'object') return [];
  const ids = new Set<string>();
  for (const [k, v] of Object.entries(body)) {
    if (/^leads\[(add|status|update)\]\[\d+\]\[id\]$/.test(k) && v != null) ids.add(String(v));
  }
  for (const grp of ['add', 'status', 'update']) {
    const arr = body?.leads?.[grp];
    if (Array.isArray(arr)) for (const l of arr) if (l?.id) ids.add(String(l.id));
  }
  return [...ids];
}

/** Altegio-вебхук → запись, которую надо перечитать. Формат подтверждён на бою (81 событие,
 *  event_log 16.10.2026): { company_id, resource, resource_id, status, data }. Запись: resource
 *  'record' → resource_id. Оплата/продажа товара по записи → data.record_id (обновить критерий
 *  оплаты). Сотрудники, расписание, клиенты — не про записи, игнорируем: раньше их id принимался
 *  за id записи и тратил по 3 холостых запроса к API на событие. */
export function altegioHookRecordRef(body: any): { recordId: string; locationId: string } | null {
  if (!body || typeof body !== 'object') return null;
  const locationId = /^\d+$/.test(String(body.company_id ?? '')) ? String(body.company_id) : null;
  if (!locationId) return null;
  const recordId = body.resource === 'record' ? body.resource_id : body.data?.record_id;
  if (!/^\d+$/.test(String(recordId ?? '')) || Number(recordId) <= 0) return null;
  return { recordId: String(recordId), locationId };
}

export async function registerHooks(app: FastifyInstance) {
  app.post('/api/hooks/in/:token', rateOpts, async (req, reply) => {
    const token = (req.params as { token: string }).token;
    const resolved = await resolveTenantByWebhookToken(token);
    if (!resolved) return reply.code(404).send({ error: 'unknown webhook' });
    const { ctx, webhook } = resolved;

    // Лог сырого события (для отладки/аудита; ретеншн event_log чистится джобой).
    await prisma.eventLog.create({
      data: { level: 'info', event: `hook.in.${webhook.kind}`, payload: { tenantId: ctx.tenantId, body: redactSecrets(req.body) } as object },
    }).catch(() => {});

    if (webhook.kind !== 'crm_event' && webhook.kind !== 'altegio') return { ok: true, stored: true };

    // Altegio: события записей/клиентов/оплат. Форма пейлоада в доке не специфицирована —
    // извлекаем (record_id, location_id) эвристикой по нескольким формам; свежую версию записи
    // всё равно дочитываем из API, поэтому доверять пейлоаду на слово не нужно.
    if (webhook.kind === 'altegio') {
      try {
        const ids = altegioHookRecordRef(req.body);
        if (!ids) return { ok: true, ignored: 'not a record event' };
        // Филиал обязан принадлежать тенанту: приложение Altegio одно на платформу, и чужой
        // филиал, прилетевший на этот URL, разложил бы записи по чужим перепискам.
        const ownLocs = ((ctx.tenant.altegioLocationIds as unknown[]) ?? []).map(String);
        if (!ownLocs.includes(ids.locationId)) return { ok: true, ignored: 'foreign location' };
        const { getAppointment } = await import('../services/altegio-client.ts');
        const { loadAltegioConfig } = await import('../services/altegio-funnel.ts');
        const { applyAltegioRecord } = await import('../connectors/altegio-apply.ts');
        const rec = await getAppointment(ids.locationId, ids.recordId).catch(() => null);
        if (!rec?.id) return { ok: true, ignored: 'record not found' };
        const { stage, extra } = await loadAltegioConfig(ctx.tenantId);
        const res = await applyAltegioRecord(ctx.tenantId, rec, stage, extra);
        log.info({ tenantId: ctx.tenantId, recordId: ids.recordId, locationId: ids.locationId, res }, 'altegio webhook processed');
        return { ok: true, ...res };
      } catch (e) {
        log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'altegio webhook failed');
        return reply.code(200).send({ ok: false, error: (e as Error).message });
      }
    }

    // amoCRM: нативный вебхук (leads[add]/[status]/[update]) → зеркалим сделку в crm_leads.
    if (isAmoPayload(req.body)) {
      try {
        const leadIds = extractAmoLeadIds(req.body);
        if (!leadIds.length) return { ok: true, ignored: 'no amo lead id' };
        const { getTenantAmoClient } = await import('../services/tenant-amo.ts');
        const { upsertCrmLead } = await import('../services/crm-leads.ts');
        const client = await getTenantAmoClient(ctx.tenantId);
        let upserted = 0;
        for (const id of leadIds.slice(0, 50)) {
          try {
            const lead = await client.fetch<any>(`/api/v4/leads/${id}?with=contacts`);
            if (lead?.id) { await upsertCrmLead(ctx.tenantId, lead); upserted++; }
          } catch (e) { log.warn({ tenantId: ctx.tenantId, id, err: (e as Error).message }, 'amo webhook lead fetch failed'); }
        }
        log.info({ tenantId: ctx.tenantId, leads: leadIds.length, upserted }, 'amo crm webhook processed');
        return { ok: true, upserted };
      } catch (e) {
        log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'amo crm webhook failed');
        return reply.code(200).send({ ok: false, error: (e as Error).message });
      }
    }

    try {
      const dealId = extractBitrixDealId(req.body);
      if (!dealId) return { ok: true, ignored: 'no deal id' };

      const adapter = await getCrmAdapter(ctx.tenantId);
      const deal = await adapter.fetchDeal(dealId);
      if (!deal) return { ok: true, ignored: 'deal not found' };

      const pipelines = await adapter.fetchPipelines();
      const pipeline = pipelines.find((p) => p.id === deal.pipelineId) || pipelines[0];
      if (!pipeline) return { ok: true, ignored: 'no pipeline' };

      const cfgRow = await prisma.amoPipelineConfig.findUnique({
        where: { tenantId_pipelineId: { tenantId: ctx.tenantId, pipelineId: Number(deal.pipelineId) || 0 } },
      });
      const cfg: SavedStageConfig = {
        pipelineId: deal.pipelineId,
        qualifiedStatusIds: cfgRow ? ((cfgRow.qualifiedStatusIds as any[]) || []).map(String) : [],
        wonStatusId: cfgRow?.wonStatusId != null ? String(cfgRow.wonStatusId) : null,
        lossStatusId: cfgRow?.lossStatusId != null ? String(cfgRow.lossStatusId) : null,
        // Порог продажи читаем и здесь: вебхук и дашборд обязаны давать ОДИН вердикт по одной
        // сделке. Разойдись они — получим две правды на одном экране (весь сегодняшний день об этом).
        saleStatusId: cfgRow?.saleStatusId ?? null,
      };
      const verdict = classifyDeal(pipeline, cfg, deal.statusId);
      const res = await applyCrmEvent({
        tenantId: ctx.tenantId, crmType: adapter.type, externalId: deal.id,
        phone: deal.phone, verdict, price: deal.price,
      });
      log.info({ tenantId: ctx.tenantId, dealId, statusId: deal.statusId, verdict, res }, 'crm webhook processed');
      return { ok: true, ...res, verdict };
    } catch (e) {
      log.warn({ tenantId: ctx.tenantId, err: (e as Error).message }, 'crm webhook failed');
      // 200 — чтобы Bitrix не ретраил бесконечно; ошибка уже в логах/EventLog.
      return reply.code(200).send({ ok: false, error: (e as Error).message });
    }
  });
}
