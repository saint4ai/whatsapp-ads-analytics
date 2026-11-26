// Матчинг регистраций воркшопа из Supabase (таблица workshop_leads).
//
// Лиды с лендинга onai.academy/workshop пишутся в Supabase `workshop_leads`
// (см. landing/lib/supabase-rest.ts). Здесь — read-only доступ для:
//   · join-nudge (кто зарегался, но не вступил в группу);
//   · webhook GROUP_PARTICIPANTS_UPDATE (нашёлся ли вступивший среди регистраций).
//
// Минимальный PostgREST через fetch, без SDK. Контракт never-throw: при отсутствии
// конфига/сети возвращаем «не найдено» / пустой список, не кидаем.
//
// ENV:
//   SUPABASE_URL=https://dglgsasylctdighwuoib.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY=...  (service_role — обходит RLS на PII-таблице)

import { logger } from '../lib/logger.ts';
import { last10 } from '../lib/phone.ts';

const log = logger.child({ component: 'registrations' });

const SUPA_URL = process.env.SUPABASE_URL || '';
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const TABLE = 'workshop_leads';

function configured(): boolean {
  return Boolean(SUPA_URL && SUPA_KEY);
}

function headers(): Record<string, string> {
  return {
    apikey: SUPA_KEY,
    Authorization: `Bearer ${SUPA_KEY}`,
    'Content-Type': 'application/json',
  };
}

interface LeadRow {
  name?: string | null;
  phone?: string | null;
  amocrm_lead_id?: number | null;
  created_at?: string | null;
}

/**
 * Найти регистрацию по телефону. Матч по последним 10 цифрам — в Supabase телефон
 * лежит в E.164 (`+7...`), а на вход может прийти WhatsApp-JID-номер без `+`.
 */
export async function findRegistrationByPhone(
  phone: string,
): Promise<{ found: boolean; name?: string; amocrmLeadId?: number }> {
  if (!configured()) return { found: false };
  const tail = last10(phone);
  if (tail.length < 10) return { found: false };
  try {
    // PostgREST `like` с шаблоном `*<последние 10 цифр>` ловит и `+7...`, и `8...`.
    const q = `phone=like.*${tail}&select=name,phone,amocrm_lead_id&order=created_at.desc&limit=1`;
    const res = await fetch(`${SUPA_URL}/rest/v1/${TABLE}?${q}`, { headers: headers(), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { found: false };
    const rows = (await res.json().catch(() => [])) as LeadRow[];
    const row = rows[0];
    if (!row) return { found: false };
    return {
      found: true,
      name: row.name ?? undefined,
      amocrmLeadId: row.amocrm_lead_id ?? undefined,
    };
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'findRegistrationByPhone failed');
    return { found: false };
  }
}

/** Регистрации за последние N минут — для join-nudge (кого догонять). */
export async function listRecentRegistrations(
  sinceMinutes: number,
): Promise<Array<{ phone: string; name?: string }>> {
  const rows = await fetchRecentRows(sinceMinutes);
  return rows
    .filter((r) => r.phone)
    .map((r) => ({ phone: String(r.phone), name: r.name ?? undefined }));
}

/**
 * Как listRecentRegistrations, но с createdAt — нужно join-nudge'у, чтобы
 * соблюсти «прошло >10 мин с регистрации». Не часть публичного контракта.
 */
export async function listRecentRegistrationsWithTime(
  sinceMinutes: number,
): Promise<Array<{ phone: string; name?: string; createdAt: number }>> {
  const rows = await fetchRecentRows(sinceMinutes);
  return rows
    .filter((r) => r.phone && r.created_at)
    .map((r) => ({
      phone: String(r.phone),
      name: r.name ?? undefined,
      createdAt: new Date(String(r.created_at)).getTime(),
    }));
}

async function fetchRecentRows(sinceMinutes: number): Promise<LeadRow[]> {
  if (!configured()) return [];
  const since = new Date(Date.now() - sinceMinutes * 60 * 1000).toISOString();
  try {
    const q = `created_at=gte.${since}&select=name,phone,created_at&order=created_at.desc&limit=500`;
    const res = await fetch(`${SUPA_URL}/rest/v1/${TABLE}?${q}`, { headers: headers(), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    return (await res.json().catch(() => [])) as LeadRow[];
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'listRecentRegistrations failed');
    return [];
  }
}
