// Запись Altegio → WhatsApp-переписка по правилам САЛОНА. Общий applyCrmEvent (Bitrix) сюда не
// годится: у Bitrix одна сделка на лида, у салона у клиента десятки записей (повторные визиты).
// Замер Luma за 30 дней: 851 запись, 688 клиентов, у 130 — по 2+ записи.
//
// Правила (решение владельца 16.10.2026):
//  - квал = «записался»: запись создана НЕ РАНЬШЕ первого сообщения переписки. Запись, сделанная
//    до того, как человек написал, — это постоянный клиент, реклама его не приводила;
//  - продажа = «пришёл» по такой записи. Ставится один раз и не снимается: неявка или отмена
//    СЛЕДУЮЩЕЙ записи не отменяет состоявшийся визит;
//  - даты берутся из записи (квал — создание записи, продажа — время визита), поэтому повторная
//    обработка той же записи (вебхук + опрос + пересчёт) ничего не сдвигает между днями.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { dispatchWebhook } from '../services/webhook-dispatcher.ts';
import { appointmentToDeal, classifyAltegioRecord, type AltegioExtra } from './altegio-adapter.ts';
import type { AltegioAppointment } from '../services/altegio-client.ts';
import { fetchAltegioRecords, loadAltegioConfig } from '../services/altegio-funnel.ts';
import { noteAltegioClients } from '../services/altegio-client-history.ts';
import type { SavedStageConfig, StageVerdict } from './types.ts';

const log = logger.child({ component: 'altegio-apply' });

export interface AltegioConvState {
  firstMessageAt: Date | null;
  qualifiedAt: Date | null;
  saleCompleted: boolean;
}

/** Что сделать с перепиской по записи. Чистая функция — ядро правил, покрыта тестами. */
export function decideAltegioApply(
  conv: AltegioConvState,
  bookedAt: Date | null,
  verdict: StageVerdict,
): { qualify: boolean; sell: boolean; reason: string } {
  if (!conv.firstMessageAt || !bookedAt || bookedAt.getTime() < conv.firstMessageAt.getTime()) {
    return { qualify: false, sell: false, reason: 'booked_before_conversation' };
  }
  return {
    qualify: verdict.qualified && !conv.qualifiedAt,
    sell: verdict.won && !conv.saleCompleted,
    reason: 'in_window',
  };
}

const parseDate = (s: string | undefined | null): Date | null => {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Копия записи для воронки салона на дашборде (altegio_records): пришёл / не пришёл / отменил /
 *  ждёт визита, визиты и выручка по объявлению. Только записи, сшитые с перепиской. На самой переписке
 *  лежат лишь квал и первая продажа — из них «не пришли» и «отменили» не посчитать. */
async function mirrorRecord(
  tenantId: string, rec: AltegioAppointment, conversationId: string, won: boolean, price: number, bookedAt: Date | null,
): Promise<void> {
  const data = {
    locationId: String(rec.company_id),
    conversationId,
    attendance: rec.attendance ?? 0,
    deleted: rec.deleted === true || rec.deleted === 1,
    won,
    price: price || null,
    bookedAt,
    visitAt: parseDate(rec.datetime) ?? parseDate(rec.date),
  };
  await prisma.altegioRecord.upsert({
    where: { tenantId_recordId: { tenantId, recordId: String(rec.id) } },
    create: { tenantId, recordId: String(rec.id), ...data },
    update: data,
  });
}

/** Применить запись к переписке того же телефона. Пишет ТОЛЬКО в нашу БД (read-only протокол). */
export async function applyAltegioRecord(
  tenantId: string,
  rec: AltegioAppointment,
  stage: SavedStageConfig,
  extra: AltegioExtra | null,
): Promise<{ matched: boolean; action: string }> {
  // «Клиент впервые появился в Altegio» — для «новых клиентов салона за период». Отмечаем каждую
  // запись (включая удалённые и без переписки). Ошибка пометки не валит обработку записи.
  try {
    await noteAltegioClients(tenantId, [rec]);
  } catch (e) {
    log.warn({ tenantId, recordId: rec.id, err: (e as Error).message }, 'altegio client first-seen: не отметили');
  }
  const deal = appointmentToDeal(rec);
  if (!deal.phone) return { matched: false, action: 'no_phone' };
  const bookedAt = parseDate(rec.create_date);

  // Переписок у телефона бывает несколько (история под lid и живая под номером). Берём начатые до
  // записи, рекламную — в приоритете: заявкой на дашборде считается именно она.
  const convs = await prisma.conversation.findMany({
    where: { tenantId, contactPhone: deal.phone, ...(bookedAt ? { firstMessageAt: { lte: bookedAt } } : {}) },
    orderBy: { firstMessageAt: 'desc' },
    select: { id: true, sourceAdId: true, firstMessageAt: true, qualifiedAt: true, saleCompleted: true },
    take: 10,
  });
  const conv = convs.find((c) => c.sourceAdId) ?? convs[0];
  if (!conv) return { matched: false, action: 'no_match' };

  const verdict = classifyAltegioRecord(rec, stage, extra);
  const d = decideAltegioApply(conv, bookedAt, verdict);
  if (d.reason === 'in_window') await mirrorRecord(tenantId, rec, conv.id, verdict.won, deal.price, bookedAt);
  if (!d.qualify && !d.sell) return { matched: true, action: d.reason === 'in_window' ? 'unchanged' : d.reason };

  // Условия в where повторяют решение: параллельные вебхук и опрос не перезапишут друг друга.
  let qualified = false, sold = false;
  if (d.qualify) {
    const r = await prisma.conversation.updateMany({
      where: { id: conv.id, qualifiedAt: null },
      data: { qualifiedAt: bookedAt!, qualifiedBy: 'phone' },
    });
    qualified = r.count > 0;
  }
  if (d.sell) {
    const r = await prisma.conversation.updateMany({
      where: { id: conv.id, saleCompleted: false },
      data: {
        saleCompleted: true,
        saleAmount: deal.price || null,
        saleCurrency: 'KZT',
        saleRecordedAt: parseDate(rec.datetime) ?? parseDate(rec.date) ?? new Date(),
      },
    });
    sold = r.count > 0;
  }

  if (qualified) {
    dispatchWebhook(tenantId, 'lead.qualified', { phone: deal.phone, dealId: deal.id, crm: 'altegio' }).catch(() => {});
  }
  if (sold) {
    dispatchWebhook(tenantId, 'lead.sale', { phone: deal.phone, dealId: deal.id, amount: deal.price, crm: 'altegio' }).catch(() => {});
  }
  log.debug({ tenantId, recordId: deal.id, qualified, sold }, 'altegio record applied');
  return { matched: true, action: sold ? 'sale' : qualified ? 'qualified' : 'unchanged' };
}

/** Ретро-пересчёт: записи филиалов за N дней (по дате создания) заново через applyAltegioRecord.
 *  Проставляет пропущенные квалы/продажи, уже выставленные не снимает. */
export async function recalcAltegioTenant(tenantId: string, days: number): Promise<{ scanned: number; applied: number }> {
  const to = new Date();
  const from = new Date(to.getTime() - days * 86_400_000);
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const [records, { stage, extra }] = await Promise.all([
    fetchAltegioRecords(tenantId, ymd(from), ymd(to)),
    loadAltegioConfig(tenantId),
  ]);
  let applied = 0;
  for (const rec of records) {
    const res = await applyAltegioRecord(tenantId, rec, stage, extra);
    if (res.action === 'qualified' || res.action === 'sale') applied++;
  }
  log.info({ tenantId, days, scanned: records.length, applied }, 'altegio recalc done');
  return { scanned: records.length, applied };
}
