// Per-tenant Amo reconcile: тянет сделки tenant'а через ЕГО Amo-клиент (subdomain+token),
// матчит к его WhatsApp-разговорам (по телефону) и ставит qualified/won/amount в нашу Postgres.
// В отличие от jobs/amo-reconcile.ts (legacy Orbita, глобальный config.AMOCRM_ACCESS_TOKEN) — per-tenant.
//
// Поток: AmoPipelineConfig(квал/won/loss) → телефоны conv'ов tenant'а → сделки по телефону →
// события → POST /api/external/amo/lead-events-for-tenant (applyLeadEvent с явным tenantId).

import { prisma } from '../lib/prisma.ts';
import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { getTenantAmoClient, type TenantAmoClient } from '../services/tenant-amo.ts';
import { syncCrmLeads } from '../services/crm-leads.ts';
import { beat } from '../lib/heartbeat.ts';
import { reportIntegration, amoWritesEnabled } from '../integrations/status.ts';

const log = logger.child({ component: 'tenant-amo-reconcile' });

interface ShallowLead { id: number; pipeline_id: number; status_id: number; price: number; closed_at?: number; updated_at?: number; }

async function findLeadsByPhone(client: TenantAmoClient, phone: string): Promise<ShallowLead[]> {
  // Amo "query" сам нормализует поиск телефона (+7.../8.../с пробелами).
  const data = await client.fetch<any>(`/api/v4/contacts?query=${encodeURIComponent(phone)}&with=leads&limit=10`).catch(() => null);
  const contacts: any[] = data?._embedded?.contacts || [];
  const leadIds = new Set<number>();
  for (const c of contacts) for (const l of (c?._embedded?.leads || [])) if (l?.id) leadIds.add(Number(l.id));
  const leads: ShallowLead[] = [];
  for (const id of leadIds) {
    const ld = await client.fetch<any>(`/api/v4/leads/${id}`).catch(() => null);
    if (ld?.id) leads.push({
      id: Number(ld.id), pipeline_id: Number(ld.pipeline_id), status_id: Number(ld.status_id),
      price: Number(ld.price) || 0, closed_at: ld.closed_at, updated_at: ld.updated_at,
    });
    await new Promise(r => setTimeout(r, 50));
  }
  return leads;
}

export async function runTenantReconcile(tenantId: string): Promise<{ ok: boolean; reason?: string; phones?: number; events?: number; matched?: number }> {
  // 1. Конфиг этапов (квал/won/loss) — без него нечего считать.
  const cfgs = await prisma.amoPipelineConfig.findMany({ where: { tenantId } });
  if (!cfgs.length) return { ok: false, reason: 'no_pipeline_config' };
  const byPipeline = new Map<number, { qual: Set<number>; won: number | null; loss: number | null }>();
  for (const c of cfgs) byPipeline.set(c.pipelineId, {
    qual: new Set((c.qualifiedStatusIds as number[]) || []),
    won: c.wonStatusId, loss: c.lossStatusId,
  });

  // 2. Телефоны разговоров tenant'а (последние 180 дней).
  const since = new Date(Date.now() - 180 * 24 * 3600 * 1000);
  const convs = await prisma.conversation.findMany({
    where: { tenantId, contactPhone: { not: null }, OR: [{ firstMessageAt: { gte: since } }, { lastMessageAt: { gte: since } }] },
    select: { contactPhone: true },
  });
  const phones = [...new Set(convs.map(c => c.contactPhone).filter(Boolean) as string[])];
  if (!phones.length) return { ok: true, phones: 0, events: 0, matched: 0 };

  // 3. Amo-клиент tenant'а (его токен/subdomain, авто-refresh).
  const client = await getTenantAmoClient(tenantId);

  // 4. По каждому телефону тянем сделки → строим события по конфигу этапов.
  const events: any[] = [];
  for (const phone of phones) {
    const leads = await findLeadsByPhone(client, phone);
    for (const lead of leads) {
      const pc = byPipeline.get(lead.pipeline_id);
      if (!pc) continue;
      const isWon = pc.won != null && lead.status_id === pc.won;
      const isLost = pc.loss != null && lead.status_id === pc.loss;
      const isQual = pc.qual.has(lead.status_id) || isWon; // won ⇒ прошёл квал
      if (!isWon && !isLost && !isQual) continue;
      const occMs = (lead.closed_at || lead.updated_at || 0) * 1000;
      events.push({
        amo_lead_id: String(lead.id),
        amo_pipeline_id: lead.pipeline_id,
        amo_status_id: lead.status_id,
        is_won: isWon, is_lost: isLost, is_qualified: isQual,
        qualified_status_id: isQual ? lead.status_id : undefined,
        amount: lead.price || 0, currency: 'KZT',
        phone,
        occurred_at: occMs ? new Date(occMs).toISOString() : undefined,
      });
    }
  }
  if (!events.length) return { ok: true, phones: phones.length, events: 0, matched: 0 };

  // 5. Применяем батчами через внутренний endpoint (tenant-aware applyLeadEvent).
  let matched = 0;
  for (let i = 0; i < events.length; i += 500) {
    const batch = events.slice(i, i + 500);
    try {
      const res = await fetch(`http://127.0.0.1:${config.PORT}/api/external/amo/lead-events-for-tenant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': config.APPS_SCRIPT_API_KEY },
        body: JSON.stringify({ tenant_id: tenantId, events: batch }),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) { const j: any = await res.json(); matched += j.matched || 0; }
    } catch (e) { log.warn({ tenantId, err: (e as Error).message }, 'lead-events push failed'); }
  }
  log.info({ tenantId, phones: phones.length, events: events.length, matched }, 'tenant amo reconcile done');
  return { ok: true, phones: phones.length, events: events.length, matched };
}

// --- WhatsApp-атрибуция обратно в сделку Amo ---------------------------------
// Отдельный WhatsApp-pipeline (НЕ UTM/tracking_data, которые читает квиз-воронка):
// дописываем в сделку 5 текстовых полей, чтобы менеджер видел, с какого объявления
// пришёл CTWA-лид. Имена кампании/группы/объявления резолвим по source_ad_id из FB-кеша.
const WA_FIELDS = ['WA: Источник', 'WA: Кампания', 'WA: Группа', 'WA: Объявление', 'WA: Ad ID'] as const;

/** id WA-полей сделок; недостающие создаём (self-provision при онбординге нового тенанта). */
async function ensureWaFieldIds(client: TenantAmoClient): Promise<Record<string, number>> {
  const data = await client.fetch<any>('/api/v4/leads/custom_fields?limit=250');
  const map: Record<string, number> = {};
  for (const f of (data?._embedded?.custom_fields || [])) if ((WA_FIELDS as readonly string[]).includes(f.name)) map[f.name] = f.id;
  const missing = WA_FIELDS.filter(n => !(n in map)).map(n => ({ name: n, type: 'text' }));
  if (missing.length) {
    const created = await client.fetch<any>('/api/v4/leads/custom_fields', { method: 'POST', body: JSON.stringify(missing) });
    for (const f of (created?._embedded?.custom_fields || [])) map[f.name] = f.id;
  }
  return map;
}

/** Дописать WA-атрибуцию в сделки CTWA-переписок tenant'а. Идемпотентно: пишем, только если
 *  WA-поля сделки пусты (не перетираем ручные правки, не спамим Amo повторной записью). */
export async function runWaWriteback(tenantId: string): Promise<{ written: number; skipped: number }> {
  // Переключатель «Запись в amoCRM» (§10 п.1): выключено → в amo не пишем ничего (ни поля, ни сделки),
  // чтение остальных шагов цикла идёт как обычно. Страховка на уровне клиента — services/tenant-amo.ts.
  if (!(await amoWritesEnabled(tenantId))) {
    log.info({ tenantId }, 'wa writeback: запись в amoCRM выключена у проекта — пропускаю');
    return { written: 0, skipped: 0 };
  }
  // Из referral_data нужен только sourceApp — берём его SQL-ом, а не весь JSON: там ~30 КБ
  // base64-миниатюры на переписку, на тысячах переписок это сотни МБ (OOM прода 27–28.10, capi-dispatch).
  const convs = await prisma.$queryRaw<{ sourceAdId: string; amoLeadId: string; sourceApp: string | null }[]>`
    SELECT source_ad_id AS "sourceAdId", amo_lead_id AS "amoLeadId", referral_data->>'sourceApp' AS "sourceApp"
    FROM conversations
    WHERE tenant_id = ${tenantId} AND source_ad_id IS NOT NULL AND amo_lead_id IS NOT NULL`;
  if (!convs.length) return { written: 0, skipped: 0 };

  const client = await getTenantAmoClient(tenantId);
  const fields = await ensureWaFieldIds(client);
  if (Object.keys(fields).length < WA_FIELDS.length) { log.warn({ tenantId }, 'WA-поля не заведены — пропускаю write-back'); return { written: 0, skipped: 0 }; }

  // Имена по ad_id из FB-кеша (один запрос).
  const adIds = [...new Set(convs.map(c => c.sourceAdId!).filter(Boolean))];
  const fbRows = await prisma.dailyMetric.findMany({ where: { tenantId, source: 'fb', adId: { in: adIds } } });
  const nameByAd = new Map<string, any>();
  for (const r of fbRows) if (!nameByAd.has(r.adId)) nameByAd.set(r.adId, r.metricsJson);

  let written = 0, skipped = 0;
  for (const c of convs) {
    const m: any = nameByAd.get(c.sourceAdId!) || {};
    const values: Record<string, string> = {
      'WA: Источник': c.sourceApp ? `WhatsApp / ${c.sourceApp}` : 'WhatsApp',
      'WA: Кампания': m.campaign_name || '',
      'WA: Группа': m.adset_name || '',
      'WA: Объявление': m.ad_name || '',
      'WA: Ad ID': c.sourceAdId!,
    };
    const lead: any = await client.fetch(`/api/v4/leads/${c.amoLeadId}`).catch(() => null);
    if (!lead) { skipped++; continue; }
    const already = (lead.custom_fields_values || []).some((f: any) => String(f.field_name || '').startsWith('WA: ') && (f.values || []).some((v: any) => v.value));
    if (already) { skipped++; continue; }
    const cfv = WA_FIELDS.filter(n => values[n]).map(n => ({ field_id: fields[n], values: [{ value: values[n] }] }));
    await client.fetch(`/api/v4/leads/${c.amoLeadId}`, { method: 'PATCH', body: JSON.stringify({ custom_fields_values: cfv }) })
      .then(() => { written++; })
      .catch((e) => log.warn({ tenantId, lead: c.amoLeadId, err: (e as Error).message }, 'wa writeback patch failed'));
    await new Promise(r => setTimeout(r, 80)); // мягкий троттл Amo
  }
  return { written, skipped };
}

/** СТРАХОВОЧНЫЙ свип CTWA-атрибуции: переписки с рекламной меткой (source_ad_id), но ещё НЕ
 *  привязанные к сделке Amo, склеиваем с их сделкой по телефону — НЕ дожидаясь квала. Дублирует
 *  realtime-склейку из upsertCrmLead как сеть безопасности (пропущенный вебхук/гонка) и служит
 *  бэкфиллом для уже накопившихся «без метки» WhatsApp-лидов. Идемпотентно: линкуем только
 *  amoLeadId=null; конфликт по UNIQUE(tenant, amoLeadId) ловим и пропускаем. */
export async function linkCtwaConversations(tenantId: string): Promise<{ checked: number; linked: number }> {
  const convs = await prisma.conversation.findMany({
    where: { tenantId, sourceAdId: { not: null }, amoLeadId: null, contactPhone: { not: null } },
    select: { id: true, contactPhone: true },
  });
  if (!convs.length) return { checked: 0, linked: 0 };
  const client = await getTenantAmoClient(tenantId);
  let linked = 0;
  for (const c of convs) {
    const leads = await findLeadsByPhone(client, c.contactPhone!).catch(() => [] as ShallowLead[]);
    if (!leads.length) continue;
    const newest = leads.slice().sort((a, b) => b.id - a.id)[0]; // самая свежая сделка по телефону
    const ok = await prisma.conversation
      .update({ where: { id: c.id }, data: { amoLeadId: String(newest.id) } })
      .then(() => true)
      .catch((e) => {
        if (!String(e?.message ?? '').includes('Unique constraint')) log.warn({ tenantId, conv: c.id, err: (e as Error).message }, 'ctwa link failed');
        return false;
      });
    if (ok) linked++;
    await new Promise(r => setTimeout(r, 60)); // бережём Amo rate-limit
  }
  if (linked) log.info({ tenantId, checked: convs.length, linked }, 'ctwa: привязано WhatsApp-переписок к сделкам (свип)');
  return { checked: convs.length, linked };
}

/** Прогон по всем tenant'ам с Amo + конфигом этапов. Связывает WhatsApp-переписки со сделками
 *  Amo и подтягивает квал/продажи (без этого WhatsApp-квалы копятся невидимо в дашборде).
 *  Затем дописывает WA-атрибуцию в сделки CTWA-лидов (отдельный pipeline, не UTM). */
let reconcileCycleRunning = false; // overlap-guard: не запускать новый цикл поверх идущего
export async function runAllTenantsReconcile(): Promise<void> {
  // Тяжёлый проход (телефоны × Amo API × тенанты) может превысить часовой интервал. Без гарда
  // следующий tick стартовал бы поверх → удвоенная нагрузка на Amo (риск rate-limit/бана токена) + гонки.
  if (reconcileCycleRunning) { log.warn('tenant-reconcile: предыдущий цикл ещё идёт — пропускаю tick'); return; }
  reconcileCycleRunning = true;
  try {
  const tenants = await prisma.tenant.findMany({
    where: { active: true, deletedAt: null, amoSubdomain: { not: null }, amoAccessTokenEnc: { not: null } },
    select: { id: true, slug: true },
  });
  for (const t of tenants) {
    // Статус интеграции amocrm (ТЗ §3): первая ошибка цикла тенанта → error, все блоки чисты → ok.
    let cycleError: string | undefined;
    let ran = false; // no_pipeline_config = amo у тенанта не настроен → отчёта нет (не ошибка)
    try {
      const r = await runTenantReconcile(t.id);
      if (r.ok) ran = true;
      log.info({ slug: t.slug, ...r }, 'tenant reconcile');
    } catch (e) { cycleError ??= (e as Error).message; log.warn({ slug: t.slug, err: (e as Error).message }, 'tenant reconcile failed'); }
    // Склейка CTWA-переписок с их сделками (не дожидаясь квала) — сеть безопасности + бэкфилл,
    // ДО writeback/sync, чтобы новые привязки в этом же цикле получили WA-поля и метку whatsapp.
    try { const l = await linkCtwaConversations(t.id); if (l.linked) log.info({ slug: t.slug, ...l }, 'ctwa conversations linked'); }
    catch (e) { cycleError ??= (e as Error).message; log.warn({ slug: t.slug, err: (e as Error).message }, 'ctwa link sweep failed'); }
    try { const w = await runWaWriteback(t.id); if (w.written || w.skipped) log.info({ slug: t.slug, ...w }, 'wa writeback'); ran = true; }
    catch (e) { cycleError ??= (e as Error).message; log.warn({ slug: t.slug, err: (e as Error).message }, 'wa writeback failed'); }
    // CRM-заявки: зеркалим сделки Amo в crm_leads (скользящее окно 92 дня — покрывает
    // прогретое окно дашборда и пересчитывает мутирующие статусы). Первый прогон = бэкфилл.
    try {
      const to = new Date().toISOString().slice(0, 10);
      const from = new Date(Date.now() - 92 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const c = await syncCrmLeads(t.id, from, to);
      log.info({ slug: t.slug, ...c }, 'crm leads sync');
      ran = true;
    } catch (e) { cycleError ??= (e as Error).message; log.warn({ slug: t.slug, err: (e as Error).message }, 'crm leads sync failed'); }
    if (cycleError) void reportIntegration(t.id, 'amocrm', { ok: false, error: cycleError });
    else if (ran) void reportIntegration(t.id, 'amocrm', { ok: true });
  }
  beat('tenant-reconcile');
  } finally { reconcileCycleRunning = false; }
}

// Крон: раз в час связываем переписки↔сделки по всем тенантам. Тяжёлый (телефоны × Amo API),
// поэтому не чаще. Первый прогон — через 4 мин после старта. Отключается TENANT_RECONCILE_CRON_ENABLED=false.
const CRON_ENABLED = (process.env.TENANT_RECONCILE_CRON_ENABLED || 'true') !== 'false';
const CRON_INTERVAL_MS = 60 * 60 * 1000;
let cronTimer: NodeJS.Timeout | null = null;

export function startTenantReconcileCron(): void {
  if (!CRON_ENABLED) { log.info('tenant-reconcile cron disabled by env'); return; }
  if (cronTimer) return;
  setTimeout(() => runAllTenantsReconcile().catch(e => log.warn({ err: (e as Error).message }, 'tenant reconcile first-run failed')), 4 * 60_000);
  cronTimer = setInterval(() => runAllTenantsReconcile().catch(e => log.warn({ err: (e as Error).message }, 'tenant reconcile tick failed')), CRON_INTERVAL_MS);
  if (typeof cronTimer.unref === 'function') cronTimer.unref();
  log.info({ intervalMin: CRON_INTERVAL_MS / 60000 }, 'tenant-reconcile cron started');
}

export function stopTenantReconcileCron(): void {
  if (cronTimer) { clearInterval(cronTimer); cronTimer = null; }
}
