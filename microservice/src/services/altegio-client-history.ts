// История «клиент салона впервые появился в Altegio» (миграция 038) — основа строки
// «новые клиенты салона за период» дашборда. Повод (27.10, Luma): «за неделю 87 записей,
// на дашборде 10 — абсурд»: дашборд видел только записи, сшитые с рекламной перепиской.
// Отличить нового клиента от постоянного можно только по ВСЕМ записям Altegio, включая
// удалённые и не имеющие переписки.
//
// Приватность: телефонов, имён и самих записей не храним — только HMAC последних 10 цифр
// телефона и дата первого появления. Телефон нигде не сохраняется и не логируется.

import { createHmac } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { config } from '../lib/config.ts';
import { listAppointments, type AltegioAppointment } from './altegio-client.ts';

const log = logger.child({ component: 'altegio-client-history' });

// altegioFetchAll режется на 50 страницах по 100 записей — выборка месяца больше 5000 обрезана.
const MONTH_FETCH_CAP = 5000;

const parseDate = (s: string | undefined | null): Date | null => {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Стабильный ключ клиента: HMAC-SHA256(SESSION_SECRET, 'altegio-client:' + последние 10 цифр).
 *  Сверка по последним 10 цифрам, как в ручной проверке Luma: формат (+7/8, пробелы) не важен.
 *  Пустой телефон (нет цифр) → null. */
export function phoneKey(phone: string | undefined | null): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  if (!digits) return null;
  return createHmac('sha256', config.SESSION_SECRET).update('altegio-client:' + digits.slice(-10)).digest('hex');
}

/** Самое раннее появление клиента в ЗАПИСИ: min(create_date, datetime, date). Нет дат → null.
 *  Удалённая запись тоже доказывает, что клиент был. */
export function recordFirstAt(rec: AltegioAppointment): Date | null {
  const dates = [parseDate(rec.create_date), parseDate(rec.datetime), parseDate(rec.date)]
    .filter((d): d is Date => d !== null)
    .map((d) => d.getTime());
  return dates.length ? new Date(Math.min(...dates)) : null;
}

/** Отметить первое появление клиентов по пачке записей. Один запрос на пачку: first_at =
 *  LEAST(старое, новое) — более ранняя дата не перезаписывается поздней; location_id — филиал
 *  самой ранней. Удалённые записи учитываем (клиент был). Возвращает число уникальных клиентов. */
export async function noteAltegioClients(tenantId: string, recs: AltegioAppointment[]): Promise<number> {
  const batch = new Map<string, { firstAt: Date; locationId: string | null }>();
  for (const rec of recs) {
    const key = phoneKey(rec.client?.phone);
    const firstAt = recordFirstAt(rec);
    if (!key || !firstAt) continue;
    const prev = batch.get(key);
    if (!prev || firstAt.getTime() < prev.firstAt.getTime()) {
      batch.set(key, { firstAt, locationId: String(rec.company_id) });
    }
  }
  if (!batch.size) return 0;
  const values = Prisma.join(
    [...batch].map(([key, v]) => Prisma.sql`(${tenantId}, ${key}, ${v.firstAt}, ${v.locationId})`),
  );
  await prisma.$executeRaw`
    INSERT INTO altegio_client_first_seen (tenant_id, phone_key, first_at, location_id)
    VALUES ${values}
    ON CONFLICT (tenant_id, phone_key) DO UPDATE SET
      first_at = LEAST(altegio_client_first_seen.first_at, EXCLUDED.first_at),
      location_id = CASE WHEN EXCLUDED.first_at < altegio_client_first_seen.first_at
                         THEN EXCLUDED.location_id ELSE altegio_client_first_seen.location_id END`;
  return batch.size;
}

// [fromYmd, toYmd] → куски по календарным месяцам. altegioFetchAll обрезает на 50 страницах
// по 100, поэтому историю тянуть ПО МЕСЯЦАМ, а не одним окном за годы.
function monthChunks(fromYmd: string, toYmd: string): { from: string; to: string }[] {
  const chunks: { from: string; to: string }[] = [];
  let cur = fromYmd;
  while (cur <= toYmd) {
    const [y, m] = cur.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const monthEnd = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    chunks.push({ from: cur, to: monthEnd < toYmd ? monthEnd : toYmd });
    cur = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  }
  return chunks;
}

/** Ретро-наполнение истории за [fromYmd, toYmd]: по филиалам тенанта, ПО МЕСЯЦАМ, обе выборки —
 *  по дате создания и по дате визита (записи, созданные раньше периода, визит в котором в нём),
 *  удалённые включены. Битый филиал не валит остальные. */
export async function backfillAltegioClients(
  tenantId: string, fromYmd: string, toYmd: string,
): Promise<{ records: number; clients: number; capped: boolean }> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { altegioLocationIds: true } });
  const locs = Array.isArray(t?.altegioLocationIds) ? (t!.altegioLocationIds as unknown[]).map(Number).filter(Number.isFinite) : [];
  let records = 0;
  let capped = false;
  const clients = new Set<string>();
  for (const loc of locs) {
    let branchRecords = 0;
    const branchKeys = new Set<string>();
    try {
      for (const chunk of monthChunks(fromYmd, toYmd)) {
        const created = await listAppointments(loc, { c_start_date: chunk.from, c_end_date: chunk.to, with_deleted: 1 });
        const visited = await listAppointments(loc, { start_date: chunk.from, end_date: chunk.to, with_deleted: 1 });
        if (created.length >= MONTH_FETCH_CAP || visited.length >= MONTH_FETCH_CAP) {
          capped = true;
          log.warn({ tenantId, loc, month: chunk.from, cap: MONTH_FETCH_CAP },
            'altegio client history: выборка месяца обрезана лимитом 5000, часть клиентов могла не попасть');
        }
        const recs = [...created, ...visited];
        await noteAltegioClients(tenantId, recs);
        branchRecords += recs.length;
        for (const r of recs) {
          const key = phoneKey(r.client?.phone);
          if (key && recordFirstAt(r)) branchKeys.add(key);
        }
      }
    } catch (e) {
      log.warn({ tenantId, loc, err: (e as Error).message }, 'altegio client history: филиал скипнут (подписка/доступ)');
    }
    log.info({ tenantId, loc, records: branchRecords, clients: branchKeys.size }, 'altegio client history: филиал отмечен');
    records += branchRecords;
    for (const key of branchKeys) clients.add(key);
  }
  return { records, clients: clients.size, capped };
}
