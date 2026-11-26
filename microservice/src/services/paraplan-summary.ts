// Сводка Параплана для дашборда: по каждому филиалу (компании) заявки, новые ученики, продажи
// абонементов, оплаты с разбивкой по категориям и срез «с рекламы» (по записям, сшитым с рекламной
// перепиской). Числа берутся из дневных итогов paraplan_daily и копии записей paraplan_records.
//
// ГЛАВНОЕ ПРАВИЛО: нет данных значит null, а не ноль (AGENTS.md §4, подпись должна говорить то же,
// что расчёт). Числа null, если синк филиала остановлен или упал (капча, не та форма ответа, другая
// компания, сбой сети), ещё не отработал, или период не покрыт дневными итогами целиком.

import { prisma } from '../lib/prisma.ts';
import { almatyDayRange, almatyDayString } from '../lib/date-window.ts';
import {
  decryptParaplanAccounts, getParaplanStatus, type ParaplanStatus,
} from './paraplan-client.ts';

/** Данные старше двух тиков синка (2 × 30 мин) считаем несвежими. */
const FRESH_MS = 90 * 60_000;

export interface ParaplanBranchSummary {
  companyId: string;
  branch: string;
  status: ParaplanStatus;
  leads: number | null;
  newStudents: number | null;
  subscriptionSales: number | null;
  subscriptionSalesSum: number | null;
  payments: number | null;
  paymentsSum: number | null;
  paymentsByCategory: Record<string, { count: number; sum: number }> | null;
  fromAds: { students: number; sales: number; salesSum: number } | null;
}

/** Календарные дни дашборда (Asia/Almaty) от from до to включительно ('YYYY-MM-DD'). */
function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const noData = (companyId: string, branch: string, status: ParaplanStatus): ParaplanBranchSummary => ({
  companyId, branch, status,
  leads: null, newStudents: null, subscriptionSales: null, subscriptionSalesSum: null,
  payments: null, paymentsSum: null, paymentsByCategory: null, fromAds: null,
});

/** Статус филиала. Живая запись процесса, но ok с давним lastSyncAt (синк завис, тики неполные)
 *  свежим не показываем: stale. Реестр пуст (рестарт) или первый тик был неполным (partial): смотрим
 *  свежесть записанных итогов в БД. */
async function statusOf(tenantId: string, companyId: string): Promise<ParaplanStatus> {
  const live = getParaplanStatus(tenantId, companyId);
  if (live && live.reason !== 'partial') {
    const age = live.lastSyncAt ? Date.now() - Date.parse(live.lastSyncAt) : Infinity;
    return live.ok && !(age <= FRESH_MS) ? { ...live, ok: false, reason: 'stale' } : live;
  }
  const last = (await prisma.paraplanDaily.aggregate({
    where: { tenantId, companyId }, _max: { updatedAt: true },
  }))._max.updatedAt;
  if (last && Date.now() - last.getTime() <= FRESH_MS) {
    return { ok: true, reason: null, lastSyncAt: last.toISOString(), throttledUntil: live?.throttledUntil ?? null, lastTick: live?.lastTick ?? null };
  }
  return live ?? { ok: false, reason: 'not_synced', lastSyncAt: last ? last.toISOString() : null, throttledUntil: null, lastTick: null };
}

export async function paraplanSummary(tenantId: string, from: string, to: string): Promise<ParaplanBranchSummary[]> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { paraplanAccountsEnc: true } });
  // Логины и пароли дальше этой функции не уходят: наружу только companyId и название филиала.
  const accounts = decryptParaplanAccounts(t?.paraplanAccountsEnc);

  const today = almatyDayString(Math.floor(Date.now() / 1000));
  const need = daysBetween(from, to < today ? to : today);
  const { fromD, toD } = almatyDayRange(from, to);

  const out: ParaplanBranchSummary[] = [];
  for (const { companyId, branch } of accounts) {
    const status = await statusOf(tenantId, companyId);
    if (!status.ok) { out.push(noData(companyId, branch, status)); continue; }

    const rows = await prisma.paraplanDaily.findMany({
      where: { tenantId, companyId, day: { gte: new Date(`${from}T00:00:00.000Z`), lte: new Date(`${to}T00:00:00.000Z`) } },
    });
    // Период длиннее окна синка или раньше подключения модуля: часть дней неизвестна. Нули туда не ставим.
    if (!need.length || new Set(rows.map((r) => r.day.toISOString().slice(0, 10))).size < need.length) {
      out.push(noData(companyId, branch, { ...status, ok: false, reason: 'period_not_covered' }));
      continue;
    }

    const byCategory: Record<string, { count: number; sum: number }> = {};
    const total = { leads: 0, newStudents: 0, subscriptionSales: 0, subscriptionSalesSum: 0, payments: 0, paymentsSum: 0 };
    for (const r of rows) {
      total.leads += r.leads;
      total.newStudents += r.newStudents;
      total.subscriptionSales += r.subscriptionSales;
      total.subscriptionSalesSum += Number(r.subscriptionSalesSum);
      total.payments += r.payments;
      total.paymentsSum += Number(r.paymentsSum);
      for (const [name, v] of Object.entries((r.paymentsByCategory ?? {}) as Record<string, { count: number; sum: number }>)) {
        const c = (byCategory[name] ||= { count: 0, sum: 0 });
        c.count += v.count;
        c.sum += v.sum;
      }
    }

    // С рекламы: ученики и первая покупка по записям, сшитым с переписками, у которых есть рекламная метка.
    const recs = await prisma.paraplanRecord.findMany({
      where: {
        tenantId, companyId,
        recordKind: { in: ['student', 'subscription'] },
        occurredAt: { gte: fromD, lte: toD },
        conversation: { sourceAdId: { not: null } },
      },
      select: { recordKind: true, amount: true },
    });
    const fromAds = { students: 0, sales: 0, salesSum: 0 };
    for (const r of recs) {
      if (r.recordKind === 'student') fromAds.students++;
      else { fromAds.sales++; fromAds.salesSum += Number(r.amount ?? 0); }
    }

    out.push({
      companyId, branch, status,
      ...total,
      subscriptionSalesSum: Math.round(total.subscriptionSalesSum * 100) / 100,
      paymentsSum: Math.round(total.paymentsSum * 100) / 100,
      paymentsByCategory: byCategory,
      fromAds: { ...fromAds, salesSum: Math.round(fromAds.salesSum * 100) / 100 },
    });
  }
  return out;
}
