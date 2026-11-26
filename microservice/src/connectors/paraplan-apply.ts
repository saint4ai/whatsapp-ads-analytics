// Факты Параплана → WhatsApp-переписка. Как altegio-apply.ts: вердикт даёт одна чистая функция
// (decideParaplanApply в paraplan-adapter.ts), здесь только запись в НАШУ БД.
//
// Правила (решение по умолчанию, подтвердить у владельца):
//  - квал = ученик заведён не раньше первого сообщения переписки;
//  - продажа = первая покупка абонемента такого ученика, ставится один раз и не снимается;
//  - квал и первая продажа пишутся first-time only (условие в where повторяет решение), поэтому
//    повторная обработка тех же фактов ничего не меняет;
//  - всё до первого сообщения постоянный клиент, реклама его не приводила.
// Параплан не пишем никогда: протокол documents/paraplan-readonly-protocol.md.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { dispatchWebhook } from '../services/webhook-dispatcher.ts';
import { decideParaplanApply, type ParaplanStudentFact, type ParaplanVerdict, type ParaplanPhoneHistory } from './paraplan-adapter.ts';

const log = logger.child({ component: 'paraplan-apply' });

/** Момент из будущего (дата без времени = конец дня) на переписку не ставим. */
const notFuture = (d: Date): Date => (d.getTime() > Date.now() ? new Date() : d);

/** Копия записей для сводки: ученики, покупка-продажа, оплаты подходящих учеников после первого сообщения.
 *  Только записи, сшитые с перепиской; ФИО, даты рождения и комментарии не храним.
 *  had: уже записанная продажа этой переписки (если есть). */
async function mirrorRecords(
  tenantId: string, companyId: string, conversationId: string, firstMessageAt: Date, v: ParaplanVerdict,
  had: { recordId: string } | null,
): Promise<void> {
  const put = (recordKind: string, recordId: string, data: {
    bitrixDealId?: string | null; amount?: number | null; category?: string | null; occurredAt: Date;
  }) => {
    const row = {
      companyId, conversationId,
      bitrixDealId: data.bitrixDealId ?? null, amount: data.amount ?? null,
      category: data.category ?? null, occurredAt: data.occurredAt,
    };
    return prisma.paraplanRecord.upsert({
      where: { tenantId_recordKind_recordId: { tenantId, recordKind, recordId } },
      create: { tenantId, recordKind, recordId, ...row },
      update: row,
    });
  };

  for (const s of v.students) {
    await put('student', s.studentId, { bitrixDealId: s.bitrixDealId, occurredAt: s.createdAt! });
    for (const p of s.payments) {
      if (p.paidAt.getTime() < firstMessageAt.getTime()) continue;
      await put('payment', p.id, { amount: p.amount, category: p.category, occurredAt: p.paidAt });
    }
  }

  // Продажа одна на переписку: когда окно синка уехало вперёд и «первой» в нём стало продление,
  // уже записанную продажу не дублируем.
  if (v.sale && (!had || had.recordId === v.sale.saleId)) {
    const dealId = v.students.find((s) => s.studentId === v.sale!.studentId)?.bitrixDealId ?? null;
    await put('subscription', v.sale.saleId, { bitrixDealId: dealId, amount: v.sale.amount, occurredAt: v.sale.at });
  }
}

/** Применить факты одного телефона (все ученики с этим номером) к его переписке. Пишет ТОЛЬКО в нашу БД.
 *  windowStart: начало окна синка, history: ученики номера по сети филиалов (см. decideParaplanApply). */
export async function applyParaplanPhone(
  tenantId: string,
  companyId: string,
  phone: string,
  students: ParaplanStudentFact[],
  windowStart: Date,
  history?: ParaplanPhoneHistory,
): Promise<{ matched: boolean; action: string }> {
  // Переписок у телефона бывает несколько (история под lid и живая под номером): рекламная в приоритете,
  // из них новее первой. Берём первую, для которой факты в окне (ученик заведён после её первого сообщения).
  const convs = await prisma.conversation.findMany({
    where: { tenantId, contactPhone: phone, firstMessageAt: { not: null } },
    orderBy: { firstMessageAt: 'desc' },
    select: { id: true, sourceAdId: true, firstMessageAt: true, qualifiedAt: true, saleCompleted: true },
    take: 10,
  });
  if (!convs.length) return { matched: false, action: 'no_match' };
  const ordered = [...convs.filter((c) => c.sourceAdId), ...convs.filter((c) => !c.sourceAdId)];

  const facts = { students, windowStart, history };
  let conv = ordered[0];
  let v = decideParaplanApply(conv, facts);
  for (const c of ordered) {
    const cv = decideParaplanApply(c, facts);
    if (cv.reason === 'in_window') { conv = c; v = cv; break; }
  }
  if (v.reason !== 'in_window') return { matched: true, action: v.reason };

  // РЕШЕНИЕ ПО УМОЛЧАНИЮ, подтвердить у владельца: продажу Параплан ставит на переписку ОДИН раз.
  // Признак: своя запись subscription в paraplan_records. Если другая CRM (Битрикс) потом сняла
  // saleCompleted, мы его не возвращаем и lead.sale повторно не шлём: молча перебивать чужое решение нельзя.
  const had = await prisma.paraplanRecord.findFirst({
    where: { tenantId, conversationId: conv.id, recordKind: 'subscription' },
    select: { recordId: true },
  });
  let sell = v.sell;
  if (sell && had) {
    sell = false;
    log.info({ tenantId, conversationId: conv.id }, 'paraplan: продажа уже ставилась, повторно не возвращаем');
  }

  // Условия в where повторяют решение: параллельный проход не перезапишет уже стоящее. Сначала переписка,
  // потом зеркало: если процесс упадёт между ними, следующий тик допишет зеркало, а продажа не потеряется.
  let qualified = false, sold = false;
  if (v.qualify && v.qualifiedAt) {
    const r = await prisma.conversation.updateMany({
      where: { id: conv.id, qualifiedAt: null },
      data: { qualifiedAt: notFuture(v.qualifiedAt), qualifiedBy: 'paraplan' },
    });
    qualified = r.count > 0;
  }
  if (sell && v.sale) {
    const r = await prisma.conversation.updateMany({
      where: { id: conv.id, saleCompleted: false },
      data: {
        saleCompleted: true,
        saleAmount: v.sale.amount,
        saleCurrency: 'KZT',
        saleRecordedAt: notFuture(v.sale.at),
      },
    });
    sold = r.count > 0;
  }
  await mirrorRecords(tenantId, companyId, conv.id, conv.firstMessageAt!, v, had);

  if (qualified) {
    dispatchWebhook(tenantId, 'lead.qualified', { phone, dealId: v.students[0]?.studentId, crm: 'paraplan' }).catch(() => {});
  }
  if (sold && v.sale) {
    dispatchWebhook(tenantId, 'lead.sale', { phone, dealId: v.sale.saleId, amount: v.sale.amount, crm: 'paraplan' }).catch(() => {});
  }
  // Телефон в лог не пишем: только идентификаторы нашей стороны.
  log.debug({ tenantId, conversationId: conv.id, qualified, sold }, 'paraplan facts applied');
  return { matched: true, action: sold ? 'sale' : qualified ? 'qualified' : 'unchanged' };
}
