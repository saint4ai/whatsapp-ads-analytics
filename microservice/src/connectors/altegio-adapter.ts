// Altegio-адаптер: третья CRM (после amo/Bitrix) под общий контракт CrmAdapter.
// Модель отображения: запись (appointment) = сделка; attendance = стадия воронки;
//   '0' Записался → open (квал по дефолту), '2' Подтвердил → open, '1' Пришёл → won (продажа),
//   '-1' Не пришёл → loss. Удалённая запись (отмена) → loss.
// Креды платформенные (altegio-client), изоляция тенанта — списком его филиалов
// (tenants.altegio_location_ids), ровно как у FB-кабинетов.

import { prisma } from '../lib/prisma.ts';
import { normalizePhone } from '../lib/phone.ts';
import { classifyDeal } from './stage-suggest.ts';
import {
  listAppointments, listLocations, getAppointment, searchClientsByPhone,
  type AltegioAppointment,
} from '../services/altegio-client.ts';
import type { CrmAdapter, CrmDeal, CrmPipeline, CrmStatus, SavedStageConfig } from './types.ts';

export const ALTEGIO_PIPELINE_ID = 'visits';

/** Псевдо-воронка «Записи»: статусы фиксированы семантикой Altegio, id = attendance. */
export const ALTEGIO_STATUSES: CrmStatus[] = [
  { id: '0',  name: 'Записался — ожидание визита',      sort: 10, kind: 'open' },
  { id: '2',  name: 'Клиент подтвердил запись',          sort: 20, kind: 'open' },
  { id: '1',  name: 'Пришёл — услуга оказана (продажа)', sort: 30, kind: 'won' },
  { id: '-1', name: 'Не пришёл / отменена',             sort: 40, kind: 'loss' },
];

export function altegioPipeline(): CrmPipeline {
  return { id: ALTEGIO_PIPELINE_ID, name: 'Записи (визиты Altegio)', statuses: ALTEGIO_STATUSES };
}

/** Канонический дефолт маппинга Altegio (семантика фиксирована, эвристика имён не нужна):
 *  квал = «записался» ('0' и дальше по sort); продажа = клиент пришёл ('1'); провал = не пришёл
 *  ('-1'). Решение владельца 16.10.2026: статус «Подтвердил» у Luma не используется (0 записей
 *  за 30 дней), и квал с него всегда совпадал с продажей. Оператор переопределяет в админке. */
export const ALTEGIO_DEFAULT_STAGE_CONFIG: SavedStageConfig = {
  pipelineId: ALTEGIO_PIPELINE_ID,
  qualifiedStatusIds: ['0'],
  wonStatusId: '1',
  lossStatusId: '-1',
  saleStatusId: '1',
};

/** Доп. критерии продажи поверх статусов (конструктор в админке; см. tenants.altegio_extra). */
export interface AltegioExtra {
  /** Продажа требует оплату: paid_full=1 или есть finance_transactions с суммой. */
  saleRequiresPayment?: boolean;
  /** Продажа требует сумму записи (сумма услуг) не ниже порога, ₸. 0/отсутствие — выключено. */
  minSaleAmount?: number;
}

/** Итоговый вердикт по записи Altegio: статусы (конструктор этапов) + доп. критерии.
 *  Единая точка истины для синка, вебхуков, воронки и CAPI — все считают одинаково. */
export function classifyAltegioRecord(
  rec: AltegioAppointment,
  cfg: SavedStageConfig,
  extra?: AltegioExtra | null,
): { qualified: boolean; won: boolean; loss: boolean } {
  const deal = appointmentToDeal(rec);
  const v = classifyDeal(altegioPipeline(), cfg, deal.statusId);
  if (!v.won) return v;
  // Доп. критерии могут ТОЛЬКО снять продажу (не добавить): статус — необходимое условие.
  if (extra?.saleRequiresPayment) {
    const paid = rec.paid_full === 1 || (Array.isArray(rec.finance_transactions) && rec.finance_transactions.length > 0);
    if (!paid) return { ...v, won: false };
  }
  if (extra?.minSaleAmount && extra.minSaleAmount > 0 && appointmentPrice(rec) < extra.minSaleAmount) {
    return { ...v, won: false };
  }
  return v;
}

/** Сумма записи: cost (цена после скидки, сколько платит клиент) с fallback на first_cost (прайс);
 *  Altegio отдаёт копейки в float. До 27.10 брали first_cost: выручка у Luma выходила на 2% выше
 *  оплат в Altegio из-за акций (−30% и т.п.). Решение владельца: важно, на какие суммы продали. */
export function appointmentPrice(rec: AltegioAppointment): number {
  const sum = (rec.services ?? []).reduce((acc, s) => acc + (Number(s.cost ?? s.first_cost ?? 0) || 0), 0);
  return Math.round(sum);
}

/** Altegio-запись → нормализованная сделка. Чистая функция (тестируется без API). */
export function appointmentToDeal(rec: AltegioAppointment): CrmDeal {
  const attendance = rec.attendance ?? 0;
  const deleted = rec.deleted === true || rec.deleted === 1;
  return {
    id: String(rec.id),
    pipelineId: ALTEGIO_PIPELINE_ID,
    // Отменённая (удалённая) запись — провал, какой бы attendance ни стоял: визита не будет.
    statusId: deleted ? '-1' : String(attendance),
    phone: normalizePhone(rec.client?.phone ?? null),
    price: appointmentPrice(rec),
    createdAt: rec.create_date ? Math.floor(new Date(rec.create_date).getTime() / 1000) : 0,
    utm: {}, // UTM в Altegio нет — атрибуция телефонным мэтчем (WhatsApp/CTWA), как в bitrix-phone-attr
    contactId: rec.client?.id != null ? String(rec.client.id) : undefined,
  };
}

export async function createAltegioAdapter(tenantId: string): Promise<CrmAdapter> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t) throw new Error(`tenant ${tenantId} не найден`);
  const locationIds: number[] = Array.isArray(t.altegioLocationIds)
    ? (t.altegioLocationIds as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  if (!locationIds.length) throw new Error(`tenant ${tenantId}: Altegio-филиалы не заданы (altegio_location_ids пуст)`);

  return {
    type: 'altegio',

    async testConnection() {
      try {
        const locs = await listLocations();
        const accessible = locs.filter((l) => locationIds.includes(l.id));
        return {
          ok: true,
          info: `видно ${locs.length} филиалов сети; у тенанта ${accessible.length}: ${accessible.map((l) => l.id).join(', ') || '—'}`,
        };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },

    async fetchPipelines(): Promise<CrmPipeline[]> {
      return [altegioPipeline()];
    },

    async fetchDeal(id: string): Promise<CrmDeal | null> {
      // record id уникален в рамках филиала: перебираем филиалы тенанта до первого попадания.
      for (const loc of locationIds) {
        try {
          const rec = await getAppointment(loc, id);
          if (rec?.id) return appointmentToDeal(rec);
        } catch { /* не в этом филиале — идём дальше */ }
      }
      return null;
    },

    async fetchDeals(from: string, to: string): Promise<CrmDeal[]> {
      const out: CrmDeal[] = [];
      for (const loc of locationIds) {
        const recs = await listAppointments(loc, {
          c_start_date: from, c_end_date: to, with_deleted: 1,
        });
        out.push(...recs.map(appointmentToDeal));
      }
      return out;
    },

    // UTM write-back и поля причин отказа у Altegio отсутствуют — методы не реализуем (опциональны
    // в контракте). Телефонный мэтч для атрибуции — есть:
    async findContactIdsByPhone(phones: string[]): Promise<Map<string, string[]>> {
      const map = new Map<string, string[]>();
      for (const raw of phones) {
        const digits = normalizePhone(raw)?.replace(/\D/g, '');
        if (!digits) continue;
        for (const loc of locationIds) {
          try {
            const found = await searchClientsByPhone(loc, digits.slice(-10));
            for (const c of found) {
              const key = normalizePhone(c.phone ?? '')?.replace(/\D/g, '') ?? digits;
              const list = map.get(key) ?? [];
              if (c.id != null) list.push(String(c.id));
              map.set(key, list);
            }
          } catch { /* поиск по одному филиалу не должен валить остальные */ }
        }
      }
      return map;
    },
  } satisfies CrmAdapter;
}
