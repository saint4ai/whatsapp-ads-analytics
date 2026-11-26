// Altegio-синк: поллинг записей (changed_after) → applyAltegioRecord — сквозная связка
// «запись в Altegio ↔ WhatsApp-переписка» по правилам салона (connectors/altegio-apply.ts).
// Дублирует вебхуки (kind='altegio') для надёжности: повторная обработка записи ничего не меняет.
//
// Водяная метка in-memory + перекрытие 2 ч: рестарт сервиса безопасен (холодный старт
// берёт с начала суток). Лимиты API позволяют: 3 филиала × страница за тик.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat, beatFail } from '../lib/heartbeat.ts';
import { reportIntegration } from '../integrations/status.ts';
import { listAppointments } from '../services/altegio-client.ts';
import { loadAltegioConfig } from '../services/altegio-funnel.ts';
import { applyAltegioRecord } from '../connectors/altegio-apply.ts';

const log = logger.child({ component: 'altegio-sync' });

const TICK_MS = 5 * 60_000;
// Фильтр changed_after у Altegio сдвинут примерно на час назад (замер 16.10.2026: порог 13:00Z
// отдаёт запись с last_change 14:16Z, порог 14:00Z — уже нет). С перекрытием 15 мин опрос после
// старта не видел НИ ОДНОЙ правки: 34 тика подряд scanned=0 при 81 вебхуке. 2 ч — с запасом;
// повторная обработка записи ничего не меняет (altegio-apply), так что лишний захват безвреден.
const OVERLAP_MS = 2 * 60 * 60_000;

const watermarks = new Map<string, string>(); // tenantId → ISO changed_after

function coldStartWatermark(): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

/** Порог changed_after для тика: водяная метка минус перекрытие. Без зажима к началу суток —
 *  иначе после полуночи перекрытие обрезалось бы и правки последнего часа суток терялись. */
export function pollFrom(watermark: string | undefined): string {
  return new Date(Date.parse(watermark ?? coldStartWatermark()) - OVERLAP_MS).toISOString();
}

async function syncTenant(tenantId: string, locationIds: number[]): Promise<string[]> {
  const from = pollFrom(watermarks.get(tenantId));
  const { stage, extra } = await loadAltegioConfig(tenantId);

  let applied = 0;
  const newest = new Map<string, number>(); // recordId → last_change ts, дубль-фильтр внутри тика
  const failed: string[] = [];
  for (const loc of locationIds) {
    // Филиал с истёкшей подпиской Altegio (403) не должен валить синк остальных.
    let recs;
    try {
      recs = await listAppointments(loc, { changed_after: from });
    } catch (e) {
      failed.push(String(loc));
      log.warn({ tenantId, loc, err: (e as Error).message }, 'altegio sync location failed — пропускаю филиал');
      continue;
    }
    for (const rec of recs) {
      const changed = rec.last_change_date ? Date.parse(rec.last_change_date) : (rec.create_date ? Date.parse(rec.create_date) : 0);
      const seen = newest.get(String(rec.id)) ?? -1;
      if (changed <= seen) continue; // вебхук уже принёс более свежую версию — не перезатираем
      newest.set(String(rec.id), changed);

      const res = await applyAltegioRecord(tenantId, rec, stage, extra);
      if (res.action === 'qualified' || res.action === 'sale') applied++;
    }
  }
  watermarks.set(tenantId, new Date().toISOString());
  log.info({ tenantId, from, applied, scanned: newest.size, failed }, 'altegio sync tick done');
  return failed; // сторожу пульса: непустой список — тик с недоступными филиалами, не успех
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

// export: юнит-тест статуса интеграций зовёт один тик без таймера
export async function tick(): Promise<void> {
  if (running) return;
  running = true;
  let ok = true;
  try {
    const tenants = await prisma.tenant.findMany({
      where: { active: true, deletedAt: null, crmType: 'altegio' },
      select: { id: true, slug: true, altegioLocationIds: true },
    });
    for (const t of tenants) {
      const locs = Array.isArray(t.altegioLocationIds)
        ? (t.altegioLocationIds as unknown[]).map(Number).filter(Number.isFinite)
        : [];
      if (!locs.length) continue;
      try {
        const failed = await syncTenant(t.id, locs);
        if (failed.length) {
          ok = false;
          // Статус интеграции (ТЗ §3): недоступные филиалы — ошибка Altegio у проекта.
          void reportIntegration(t.id, 'altegio', { ok: false, error: `нет доступа к филиалам: ${failed.join(', ')}` });
        } else {
          void reportIntegration(t.id, 'altegio', { ok: true });
        }
      } catch (e) {
        ok = false;
        log.warn({ tenantId: t.id, err: (e as Error).message }, 'altegio sync tenant failed');
        void reportIntegration(t.id, 'altegio', { ok: false, error: (e as Error).message });
      }
    }
  } catch (e) {
    ok = false;
    log.warn({ err: (e as Error).message }, 'altegio sync cycle failed');
  } finally {
    running = false;
  }
  // Пульс для сторожа (ревью DevOps В3): чистый тик — beat, тик с ошибкой (филиал/тенант/цикл) —
  // beatFail. 3 неуспешных тика подряд или молчание дольше 2 интервалов → Telegram-алерт.
  if (ok) beat('altegio-sync', TICK_MS); else beatFail('altegio-sync', TICK_MS);
}

export function startAltegioSync(): void {
  if (timer) return;
  timer = setInterval(() => { void tick(); }, TICK_MS);
  setTimeout(() => { void tick(); }, 10_000); // первый тик скоро после старта
  log.info({ tickMs: TICK_MS }, 'altegio-sync запущен');
}

export function stopAltegioSync(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
