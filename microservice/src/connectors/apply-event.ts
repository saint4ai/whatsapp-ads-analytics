// CRM-агностичное применение события сделки к WhatsApp-conversation.
// Отдельная функция (НЕ трогает legacy applyLeadEvent в handlers/external.ts, чтобы не задеть Orbita).
// Матч по телефону (единственный общий ключ для Bitrix); выставляет qualifiedAt (CAS) / продажу;
// эмитит исходящие вебхуки lead.qualified / lead.sale.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { normalizePhone } from '../lib/phone.ts';
import { dispatchWebhook } from '../services/webhook-dispatcher.ts';
import type { StageVerdict } from './types.ts';

const log = logger.child({ component: 'apply-crm-event' });

export interface CrmEventInput {
  tenantId: string;
  crmType: string;
  externalId: string;         // id сделки (для лога/вебхука)
  phone: string | null;
  verdict: StageVerdict;
  price: number;
  currency?: string;
  occurredAt?: Date;
}

export async function applyCrmEvent(ev: CrmEventInput): Promise<{ matched: boolean; action: string }> {
  const occurredAt = ev.occurredAt ?? new Date();
  const phoneE164 = ev.phone ? normalizePhone(ev.phone) : null;
  if (!phoneE164) return { matched: false, action: 'no_phone' };

  const conv = await prisma.conversation.findFirst({
    where: { tenantId: ev.tenantId, contactPhone: phoneE164 },
    orderBy: { firstMessageAt: 'desc' },
  });
  if (!conv) return { matched: false, action: 'no_match' };

  const updateData: Record<string, any> = {};
  if (ev.verdict.won) {
    updateData.saleCompleted = true;
    updateData.saleAmount = ev.price || null;
    updateData.saleCurrency = ev.currency || 'KZT';
    updateData.saleRecordedAt = occurredAt;
  } else if (ev.verdict.loss) {
    updateData.saleCompleted = false;
    updateData.saleRecordedAt = occurredAt;
  }

  // qualified — атомарный first-time (CAS): выигрывает первый, кто увидел qualifiedAt IS NULL.
  let newlyQualified = false;
  if (ev.verdict.qualified) {
    const r = await prisma.conversation.updateMany({
      where: { id: conv.id, qualifiedAt: null },
      data: { qualifiedAt: occurredAt, qualifiedBy: 'phone' },
    }).catch((e) => { log.warn({ err: (e as Error).message, convId: conv.id }, 'qualified CAS failed'); return { count: 0 }; });
    newlyQualified = r.count > 0;
  }

  if (Object.keys(updateData).length) {
    await prisma.conversation.update({ where: { id: conv.id }, data: updateData })
      .catch((e) => log.warn({ err: (e as Error).message, convId: conv.id }, 'conv update failed'));
  }

  // Исходящие вебхуки (fire-and-forget).
  if (newlyQualified) {
    dispatchWebhook(ev.tenantId, 'lead.qualified', { phone: phoneE164, dealId: ev.externalId, crm: ev.crmType }).catch(() => {});
  }
  if (ev.verdict.won) {
    dispatchWebhook(ev.tenantId, 'lead.sale', { phone: phoneE164, dealId: ev.externalId, amount: ev.price, crm: ev.crmType }).catch(() => {});
  }

  return { matched: true, action: ev.verdict.won ? 'sale' : (newlyQualified ? 'qualified' : 'updated') };
}
