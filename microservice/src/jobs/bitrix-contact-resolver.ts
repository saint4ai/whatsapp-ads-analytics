// Фоновый резолв: WhatsApp-переписка с рекламной меткой → контакт Bitrix (по телефону, findbycomm).
// Пишет conversations.bitrix_contact_id. Дашборд потом СТРОИТ атрибуцию сделок к рекламе из этого
// готового поля (bitrix-funnel), без живых запросов в Bitrix на горячем пути.
//
// ЗАЧЕМ фоном. Резолв телефон→контакт дорогой (crm.duplicate.findbycomm, лимит 2 req/s). Считать его
// на КАЖДОЙ загрузке дашборда — тяжело и бессмысленно (одна связь пересчитывается снова и снова).
// Материализуем один раз и достраиваем инкрементально: свежие/непривязанные переписки за окно
// последних дней; ретраим ненайденные (лид мог написать раньше, чем завели контакт), пока не
// появится или не выйдет из окна свежести.
//
// Идемпотентно: резолвим только bitrix_contact_id IS NULL; проставленное не трогаем → повтор не двоит.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { createBitrixAdapter } from '../connectors/bitrix-adapter.ts';
import { phoneDigits } from '../services/bitrix-phone-attr.ts';

const log = logger.child({ component: 'bitrix-contact-resolver' });

const CRON_INTERVAL_MS = 7 * 60 * 1000;    // каждые 7 минут (свежий лид привяжется за минуты)
const FIRST_DELAY_MS = 90 * 1000;          // первый прогон через 1.5 мин после старта
const FRESH_DAYS = 14;                     // окно свежести (решение владельца: «свежие»)
const RETRY_AFTER_MS = 60 * 60 * 1000;     // ненайденные ретраим не чаще раза в час
const MAX_PER_TENANT = 500;                // лимит на прогон на тенанта — не грузим портал

let timer: NodeJS.Timeout | null = null;

export interface ResolveResult { tenants: number; scanned: number; resolved: number; notFound: number }

/** backfill=true — без окна свежести и ретрай-кутоффа: разово прогнать всю историю. */
export async function runBitrixContactResolve(opts: { backfill?: boolean; tenantSlug?: string } = {}): Promise<ResolveResult> {
  const tenants = await prisma.tenant.findMany({
    where: { crmType: 'bitrix24', deletedAt: null, ...(opts.tenantSlug ? { slug: opts.tenantSlug } : {}) },
    select: { id: true, slug: true },
  });
  let scanned = 0, resolved = 0, notFound = 0, tenantsHit = 0;
  const freshCut = new Date(Date.now() - FRESH_DAYS * 86400_000);
  const retryCut = new Date(Date.now() - RETRY_AFTER_MS);

  for (const t of tenants) {
    const where: Record<string, unknown> = {
      tenantId: t.id, sourceAdId: { not: null }, contactPhone: { not: null }, bitrixContactId: null,
    };
    if (!opts.backfill) {
      where.firstMessageAt = { gte: freshCut };
      where.OR = [{ bitrixMatchedAt: null }, { bitrixMatchedAt: { lt: retryCut } }];
    }
    const convs = await prisma.conversation.findMany({
      where, select: { id: true, contactPhone: true },
      orderBy: { firstMessageAt: 'desc' }, take: opts.backfill ? 5000 : MAX_PER_TENANT,
    });
    if (!convs.length) continue;

    let adapter;
    try { adapter = await createBitrixAdapter(t.id); }
    catch (e) {
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'resolver: адаптер Bitrix недоступен');
      void reportIntegration(t.id, 'bitrix24', { ok: false, error: (e as Error).message });
      continue;
    }
    if (!adapter.findContactIdsByPhone) continue;

    tenantsHit++;
    scanned += convs.length;
    // телефон (цифры) → id переписок с этим телефоном
    const byPhone = new Map<string, string[]>();
    for (const c of convs) {
      const k = phoneDigits(c.contactPhone);
      if (!k) continue;
      const arr = byPhone.get(k);
      if (arr) arr.push(c.id); else byPhone.set(k, [c.id]);
    }

    let contactIdsByPhone: Map<string, string[]>;
    try { contactIdsByPhone = await adapter.findContactIdsByPhone([...byPhone.keys()]); }
    catch (e) {
      log.warn({ tenantId: t.id, err: (e as Error).message }, 'resolver: findbycomm упал');
      void reportIntegration(t.id, 'bitrix24', { ok: false, error: (e as Error).message });
      continue;
    }

    const now = new Date();
    for (const [phone, convIds] of byPhone) {
      const contactId = (contactIdsByPhone.get(phone) ?? [])[0] ?? null;
      // matchedAt ставим ВСЕГДА (и при notFound) — иначе ненайденные ретраились бы каждый прогон.
      await prisma.conversation.updateMany({ where: { id: { in: convIds } }, data: { bitrixContactId: contactId, bitrixMatchedAt: now } });
      if (contactId) resolved += convIds.length; else notFound += convIds.length;
    }
    // Статус интеграции (ТЗ §3): живой запрос к Bitrix прошёл — ok. В тиках без переписок
    // отчёта нет: к Bitrix джоба не ходила, признака живости у неё нет.
    void reportIntegration(t.id, 'bitrix24', { ok: true });
  }
  return { tenants: tenantsHit, scanned, resolved, notFound };
}

export function startBitrixContactResolverCron(): void {
  if (timer) return;
  log.info({ intervalMin: CRON_INTERVAL_MS / 60000, freshDays: FRESH_DAYS }, 'bitrix-contact-resolver cron started');
  setTimeout(() => {
    runBitrixContactResolve().then((r) => { beat('bitrix-contact-resolver', CRON_INTERVAL_MS); log.info(r, 'bitrix-contact-resolver first run'); })
      .catch((e) => { beatFail('bitrix-contact-resolver', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'bitrix-contact-resolver first run failed'); });
  }, FIRST_DELAY_MS);
  timer = setInterval(() => {
    // Пульс для сторожа (ревью DevOps В3): 3 ошибки подряд или молчание дольше 2 интервалов → TG-алерт.
    runBitrixContactResolve().then((r) => { beat('bitrix-contact-resolver', CRON_INTERVAL_MS); if (r.resolved > 0) log.info(r, 'bitrix-contact-resolver tick'); })
      .catch((e) => { beatFail('bitrix-contact-resolver', CRON_INTERVAL_MS); log.warn({ err: (e as Error).message }, 'bitrix-contact-resolver tick failed'); });
  }, CRON_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopBitrixContactResolverCron(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('bitrix-contact-resolver cron stopped');
}
