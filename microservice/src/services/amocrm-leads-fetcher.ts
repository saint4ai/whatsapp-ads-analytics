// Тонкие хелперы для service-side reconcile: тащим leads из Amo /v4/leads
// с обновлённым статусом в окне, потом резолвим phones через batch-lookup contacts.
//
// Используется в microservice/src/jobs/amo-reconcile.ts. Аналог Apps Script
// fetchAmoLeads_ + fetchPhonesForLeads_, но без JS UrlFetchApp — нативный fetch.

import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { amoGate, amoRecord } from '../lib/amo-throttle.ts';

const log = logger.child({ component: 'amocrm-leads-fetcher' });

const AMO_PAGE_LIMIT = 250;
const AMO_MAX_PAGES = 20;
const AMO_TIMEOUT_MS = 20000;

// Все fetch этого модуля идут через amoGate()/amoRecord() (lib/amo-throttle) — глобальная
// сериализация + circuit-breaker. Раньше модуль долбил amo голым fetch (findAmoLeadsByPhone —
// sleep(50) = ~20 req/s), обходя троттл: при 403-бане продолжал долбить и ПРОДЛЕВАЛ бан. Ручные
// межзапросные sleep убраны — amoGate держит min-интервал 333мс (~3 req/s) на всю очередь amo.

export interface AmoLeadShallow {
  id: number;
  pipeline_id: number;
  status_id: number;
  price?: number;
  closed_at?: number;
  updated_at?: number;
  created_at?: number;
  custom_fields_values?: Array<{ field_id: number; field_code?: string; values?: Array<{ value: any }> }>;
  _embedded?: { contacts?: Array<{ id: number; is_main?: boolean }> };
}

/**
 * Тянет /api/v4/leads с filter[updated_at][from..to] и filter[pipeline_id]=pid.
 * Пагинация до AMO_MAX_PAGES страниц. with=contacts,custom_fields_values.
 *
 * Не бросает на 4xx/5xx — логирует и возвращает что успело собрать.
 */
export async function fetchAmoLeadsByUpdatedAt(
  pipelineId: number,
  fromTs: number,
  toTs: number,
): Promise<AmoLeadShallow[]> {
  if (!config.AMOCRM_ACCESS_TOKEN) {
    throw new Error('AMOCRM_ACCESS_TOKEN не задан');
  }
  const all: AmoLeadShallow[] = [];
  for (let page = 1; page <= AMO_MAX_PAGES; page++) {
    const url = `https://${config.AMOCRM_DOMAIN}/api/v4/leads?` +
      `filter[updated_at][from]=${fromTs}&filter[updated_at][to]=${toTs}` +
      `&filter[pipeline_id]=${pipelineId}` +
      `&with=contacts,custom_fields_values&limit=${AMO_PAGE_LIMIT}&page=${page}`;
    try {
      await amoGate();
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${config.AMOCRM_ACCESS_TOKEN}` },
        signal: AbortSignal.timeout(AMO_TIMEOUT_MS),
      });
      amoRecord(res.ok ? 'ok' : res.status);
      if (res.status === 204) break; // пустой
      if (!res.ok) {
        log.warn({ pipelineId, page, status: res.status }, 'amo /leads non-200');
        break;
      }
      const data = await res.json() as any;
      const leads: AmoLeadShallow[] = data?._embedded?.leads || [];
      if (!leads.length) break;
      all.push(...leads);
      if (!data?._links?.next) break;
    } catch (e: any) {
      log.warn({ pipelineId, page, err: e.message }, 'amo /leads fetch failed');
      break;
    }
  }
  return all;
}

/**
 * Резолв phone'ов для списка contact-ids. Batch-запрос по 50 через filter[id][].
 * Возвращает Map<contactId, phoneRaw>. Phone приходит как-есть из Amo (не нормализуем —
 * normalizePhone() делает applyLeadEvent на стороне приёма).
 */
export async function fetchPhonesByContactIds(contactIds: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!contactIds.length) return out;
  if (!config.AMOCRM_ACCESS_TOKEN) return out;

  for (let i = 0; i < contactIds.length; i += 50) {
    const batch = contactIds.slice(i, i + 50);
    const params = batch.map(id => `filter[id][]=${id}`).join('&');
    const url = `https://${config.AMOCRM_DOMAIN}/api/v4/contacts?${params}` +
      `&with=custom_fields_values&limit=250`;
    try {
      await amoGate();
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${config.AMOCRM_ACCESS_TOKEN}` },
        signal: AbortSignal.timeout(AMO_TIMEOUT_MS),
      });
      amoRecord(res.ok ? 'ok' : res.status);
      if (!res.ok) {
        log.warn({ batchSize: batch.length, status: res.status }, 'amo /contacts non-200');
        continue;
      }
      const data = await res.json() as any;
      for (const c of (data?._embedded?.contacts || [])) {
        const phoneField = (c.custom_fields_values || []).find(
          (f: any) => f.field_code === 'PHONE',
        );
        const phone = phoneField?.values?.[0]?.value;
        if (phone && c.id) out.set(c.id, String(phone));
      }
    } catch (e: any) {
      log.warn({ err: e.message }, 'amo /contacts fetch failed');
    }
  }
  return out;
}

/**
 * Утилита: вытащить main contact id из lead._embedded.contacts.
 * Возвращает первый is_main=true либо первый из массива, либо null.
 */
export function mainContactId(lead: AmoLeadShallow): number | null {
  const cs = lead._embedded?.contacts || [];
  const main = cs.find(c => c.is_main) || cs[0];
  return main?.id ?? null;
}

/**
 * Reverse-lookup: для одного phone находим в Amo все его leads (через contacts).
 * Возвращает массив "shallow" leads с pipeline_id, status_id, price, closed_at.
 * Phone должен быть в формате E.164 (+7XXXXXXXXXX). Внутри Amo phones хранятся
 * с разной нормализацией (с пробелами, скобками), поэтому используем `query`
 * чтобы Amo сам нормализовал поиск.
 *
 * Используется в reverse-reconcile: вместо сканирования всех Amo updates за час
 * мы смотрим только на phones наших WA-conv'ов (50 phones против 8000+ updates).
 */
export async function findAmoLeadsByPhone(phone: string): Promise<AmoLeadShallow[]> {
  if (!config.AMOCRM_ACCESS_TOKEN || !phone) return [];
  // Amo "query" ищет по text — встроенная нормализация (он сам найдёт
  // +77711234567 / 87711234567 / +7 (771) 123-45-67 и т.д.).
  const url = `https://${config.AMOCRM_DOMAIN}/api/v4/contacts?` +
    `query=${encodeURIComponent(phone)}&with=leads&limit=10`;
  try {
    await amoGate();
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${config.AMOCRM_ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(AMO_TIMEOUT_MS),
    });
    amoRecord(res.ok ? 'ok' : res.status);
    if (res.status === 204) return [];
    if (!res.ok) {
      log.warn({ phone, status: res.status }, 'amo contacts/query non-200');
      return [];
    }
    const data = await res.json() as any;
    const contacts: any[] = data?._embedded?.contacts || [];
    if (!contacts.length) return [];

    // Собираем уникальные lead-ids из всех contacts, затем тянем lead-данные.
    const leadIds = new Set<number>();
    for (const c of contacts) {
      const ls = c?._embedded?.leads || [];
      for (const l of ls) if (l?.id) leadIds.add(Number(l.id));
    }
    if (!leadIds.size) return [];

    const leads: AmoLeadShallow[] = [];
    for (const id of leadIds) {
      const u = `https://${config.AMOCRM_DOMAIN}/api/v4/leads/${id}`;
      try {
        await amoGate();
        const r = await fetch(u, {
          headers: { Authorization: `Bearer ${config.AMOCRM_ACCESS_TOKEN}` },
          signal: AbortSignal.timeout(AMO_TIMEOUT_MS),
        });
        amoRecord(r.ok ? 'ok' : r.status);
        if (!r.ok) continue;
        const ld = await r.json() as any;
        leads.push({
          id: Number(ld.id),
          pipeline_id: Number(ld.pipeline_id),
          status_id: Number(ld.status_id),
          price: Number(ld.price) || 0,
          closed_at: ld.closed_at,
          updated_at: ld.updated_at,
          created_at: ld.created_at,
        });
      } catch (e: any) {
        log.warn({ leadId: id, err: e.message }, 'amo lead fetch failed');
      }
    }
    return leads;
  } catch (e: any) {
    log.warn({ phone, err: e.message }, 'amo contacts/query failed');
    return [];
  }
}
