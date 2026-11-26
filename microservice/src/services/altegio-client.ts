// Altegio (ex-YCLIENTS) REST-клиент: https://api.alteg.io/api/v1 — СТРОГО READ-ONLY.
//
// ПРОТОКОЛ ЗАЩИТЫ ДАННЫХ КЛИЕНТА (см. docs/altegio-readonly-protocol.md):
//  1. Клиент физически не умеет отправлять не-GET запросы: altegioFetch отвергает любой
//     POST/PUT/DELETE ДО сетевого вызова — изменить/удалить записи, клиентов, транзакции,
//     расписание и сотрудников через наш код невозможно в принципе, даже по ошибке.
//  2. Права системного юзера приложения в Altegio запрашиваются только на чтение
//     (Developer console → приложение → права): даже сторонний код с нашим токеном
//     получит «Insufficient rights» на любую запись.
//  3. События вебхуков включаются САМОЙ установкой приложения (флаги propagate на филиалы);
//     сервис никогда не меняет hooks_settings через API.
//  4. Все вызовы логируются (component=altegio-client), лимит 5 req/s — нагрузка на
//     живой аккаунт клиента пренебрежима.

import { prisma } from '../lib/prisma.ts';
import { decrypt } from '../lib/crypto.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'altegio-client' });

const API_BASE = 'https://api.alteg.io/api/v1';
const MIN_INTERVAL_MS = 250; // 5 req/sec — нижняя планка; минутный лимит (200/мин) даёт запас
const TIMEOUT_MS = 20_000;

export interface AltegioCreds {
  partnerToken: string;
  userToken: string;
}

let credsCache: { creds: AltegioCreds; at: number } | null = null;
const CREDS_TTL_MS = 60_000;

export function invalidateAltegioCreds(): void {
  credsCache = null;
}

/** Платформенные креды Altegio из platform_settings (шифрованные). null — не настроены. */
export async function getAltegioCreds(): Promise<AltegioCreds | null> {
  if (credsCache && Date.now() - credsCache.at < CREDS_TTL_MS) return credsCache.creds;
  const p = await prisma.platformSettings.findUnique({ where: { id: 'singleton' } }).catch(() => null);
  const partnerToken = p?.altegioPartnerTokenEnc ? decrypt(p.altegioPartnerTokenEnc) : null;
  const userToken = p?.altegioUserTokenEnc ? decrypt(p.altegioUserTokenEnc) : null;
  if (!partnerToken || !userToken) return null;
  credsCache = { creds: { partnerToken, userToken }, at: Date.now() };
  return credsCache.creds;
}

let lastCallAt = 0;
async function gate(): Promise<void> {
  const wait = lastCallAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallAt = Date.now();
}

export class AltegioApiError extends Error {
  constructor(
    public status: number,
    public metaMessage: string,
    path: string,
  ) {
    super(`Altegio ${path}: HTTP ${status} — ${metaMessage}`);
  }
}

/** Один вызов API с ретраями на 429/5xx (экспоненциальный бэкофф, 3 попытки).
 *  READ ONLY: любой метод кроме GET отвергается ДО отправки — пишущий вызов невозможен. */
export async function altegioFetch<T = any>(
  path: string,
  opts: { query?: Record<string, string | number | undefined> } = {},
): Promise<T> {
  const creds = await getAltegioCreds();
  if (!creds) throw new Error('Altegio: платформенные креды не настроены (platform_settings)');

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v != null) qs.set(k, String(v));
  const url = `${API_BASE}${path}${qs.toString() ? '?' + qs : ''}`;
  const auth = `Bearer ${creds.partnerToken}, User ${creds.userToken}`;

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await gate();
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: auth, Accept: 'application/vnd.api.v2+json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const json: any = await res.json().catch(() => ({}));
      if (res.ok && json.success !== false) return (json.data ?? json) as T;
      // 429/5xx — ретрай; «Insufficient rights» и прочие 4xx — сразу ошибка (не our problem).
      if (res.status === 429 || res.status >= 500) {
        const wait = Math.pow(4, attempt - 1) * 1000;
        log.warn({ status: res.status, path, attempt, wait }, 'altegio retry-able, backing off');
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      throw new AltegioApiError(res.status, json?.meta?.message || 'request failed', path);
    } catch (e) {
      if (e instanceof AltegioApiError) throw e;
      lastErr = e;
      if (attempt < 3) { await new Promise((r) => setTimeout(r, Math.pow(4, attempt - 1) * 1000)); continue; }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('altegio fetch failed');
}

/** Постраничный обход: Altegio отдаёт { data, meta: [{ total, page_count? }] }. */
export async function altegioFetchAll<T = any>(
  path: string,
  opts: { query?: Record<string, string | number | undefined> } = {},
  maxPages = 50,
): Promise<T[]> {
  const out: T[] = [];
  let page = 1;
  for (;;) {
    const batch = await altegioFetch<any>(path, { query: { ...opts.query, page } });
    const rows: T[] = Array.isArray(batch) ? batch : (batch?.data ?? []);
    const meta = Array.isArray(batch?.meta) ? batch.meta[0] : batch?.meta;
    out.push(...rows);
    const pageCount = Number(meta?.page_count ?? 0);
    const hasMore = pageCount ? page < pageCount : rows.length > 0;
    if (!hasMore || page >= maxPages) break;
    page++;
  }
  return out;
}

// ─── Доменные обёртки (read-only v1) ─────────────────────────────────────────

export interface AltegioLocation {
  id: number;
  title: string;
  public_title?: string;
  city?: string;
  active?: number;
}

/** Филиалы, доступные токену (после установки приложения становятся «читаемыми»). */
export function listLocations(): Promise<AltegioLocation[]> {
  return altegioFetch<AltegioLocation[]>('/locations');
}

export interface AltegioCompany {
  id: number;
  title?: string;
  address?: string;
}

/** Карточка филиала (название, адрес). /locations для этого не годится: пагинация, наших филиалов там нет. */
export function getCompany(id: number | string): Promise<AltegioCompany> {
  return altegioFetch<AltegioCompany>(`/company/${id}`);
}

export interface AltegioAppointment {
  id: number;
  company_id: number;
  staff_id?: number;
  services?: { id?: number; title?: string; cost?: number; first_cost?: number; discount?: number }[];
  /** attendance: -1 не пришёл, 0 ожидание, 2 подтверждён, 1 пришёл (услуга оказана). */
  attendance?: number;
  confirmed?: number;
  online?: boolean;
  deleted?: boolean | number;
  create_date?: string;
  datetime?: string;
  date?: string;
  visit_id?: number;
  prepaid?: boolean;
  prepaid_confirmed?: number;
  paid_full?: number;
  payment_status?: number;
  from_url?: string;
  record_from?: string;
  client?: { id?: number; name?: string; phone?: string; card?: string } | null;
  clients_count?: number;
  comment?: string;
  last_change_date?: string;
  finance_transactions?: unknown[];
}

/** Записи филиала. Фильтры: c_start_date/c_end_date (создание), changed_after (инкремент). */
export function listAppointments(
  locationId: number | string,
  query: {
    c_start_date?: string; // YYYY-MM-DD
    c_end_date?: string;
    start_date?: string; // по дате визита
    end_date?: string;
    changed_after?: string; // ISO 8601
    count?: number;
    include_finance_transactions?: number;
    with_deleted?: number;
  } = {},
): Promise<AltegioAppointment[]> {
  return altegioFetchAll<AltegioAppointment>(`/locations/${locationId}/appointments`, {
    query: { count: 100, include_finance_transactions: 1, ...query },
  });
}

export function getAppointment(locationId: number | string, recordId: number | string): Promise<AltegioAppointment> {
  return altegioFetch<AltegioAppointment>(`/locations/${locationId}/appointments/${recordId}`, {
    query: { include_finance_transactions: 1 },
  });
}

export interface AltegioClient {
  id: number;
  name?: string;
  phone?: string;
  card?: string;
}

export function searchClientsByPhone(
  locationId: number | string,
  phone: string,
): Promise<AltegioClient[]> {
  return altegioFetch<AltegioClient[]>(`/clients/${locationId}`, { query: { phone, count: 20 } });
}

/** Текущие настройки вебхуков филиала (read — контрольная проверка протокола). */
export function getHooksSettings(locationId: number | string): Promise<any> {
  return altegioFetch(`/hooks_settings/${locationId}`);
}
