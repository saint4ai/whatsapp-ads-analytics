// Общая квал-логика Amo-воронок (tenant-quiz.ts + tenant-tiktok-funnel.ts).
// Правило заказчика («был квал — значит квал»): сделка, ХОТЯ БЫ РАЗ дошедшая до квал-этапа
// (или дальше по sort, или успешно закрытая), считается квалом навсегда — даже если потом
// закрыта как отказ. Текущий статус — быстрый путь; история — события lead_status_changed.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'amo-qual' });

export interface PipeCfg { won: number | null; loss: number | null; qualSort: number }
export interface QualCtx {
  sortById: Record<number, number>;
  pcfg: Record<number, PipeCfg>;
  everQual: Set<number>; // lead_id, хотя бы раз дошедшие до квал-этапа
}

/**
 * Пройти ВСЕ лиды Amo за период постранично, вызывая onLead на каждый.
 * КРИТично: при сбое страницы или переполнении лимита страниц — БРОСАЕТ исключение
 * (а не молча обрывает). Иначе усечённая выборка через deleteMany+insert обнулила бы
 * свежие дни в кеше (finding DevOps-ревью). Вызывающий (warmTenant) ловит и оставляет старый кеш.
 */
export async function forEachAmoLead(
  client: { fetch: (p: string) => Promise<any> },
  fromTs: number,
  toTs: number,
  onLead: (l: any) => void,
  maxPages = 60,
): Promise<void> {
  for (let page = 1; page <= maxPages; page++) {
    const data: any = await client
      .fetch(`/api/v4/leads?filter[created_at][from]=${fromTs}&filter[created_at][to]=${toTs}&limit=250&page=${page}`)
      .catch((e: unknown) => { throw new Error(`amo leads page ${page}: ${(e as Error).message}`); });
    const leads = data?._embedded?.leads ?? [];
    for (const l of leads) onLead(l);
    if (!leads.length || !data?._links?.next) return; // дошли до конца выборки
  }
  throw new Error(`amo leads: пагинация обрезана на ${maxPages} стр (>${maxPages * 250} лидов) — прерываю, чтобы не перезаписать кеш усечёнными данными`);
}

/** Конфиг квал-этапов тенанта + sort-карта статусов из Amo (общая для обеих воронок). */
export async function loadPipeCfg(
  tenantId: string,
  client: { fetchPipelines: () => Promise<any[]> },
): Promise<Pick<QualCtx, 'sortById' | 'pcfg'>> {
  const cfgs = await prisma.amoPipelineConfig.findMany({ where: { tenantId } });
  // БРОСАЕМ при сбое/пустоте: без воронок sortById пуст → qualSort=1e9 → judgeLead
  // почти никогда не даёт «текущий этап ≥ квала» → квалы схлопнутся до won+everQual
  // и перезапишут кеш заниженным числом. Пусть warmTenant поймает и оставит старый кеш.
  const pipes: any[] = await client.fetchPipelines();
  if (!pipes.length) throw new Error('amo pipelines пусты — не строю qual-конфиг (иначе квалы схлопнутся)');
  const sortById: Record<number, number> = {};
  for (const p of pipes) for (const st of (p.statuses ?? p._embedded?.statuses ?? [])) sortById[st.id] = st.sort;
  const pcfg: Record<number, PipeCfg> = {};
  for (const c of cfgs) {
    const qids = (c.qualifiedStatusIds as number[]) ?? [];
    const qualSort = qids.length ? Math.min(...qids.map((id: number) => sortById[id] ?? 1e9)) : 1e9;
    pcfg[c.pipelineId] = { won: c.wonStatusId, loss: c.lossStatusId, qualSort };
  }
  return { sortById, pcfg };
}

// Memo на короткое окно: quiz- и tiktok-воронки греются подряд в одном warm-цикле —
// не тянуть одну и ту же историю событий из Amo дважды (лимиты Amo).
const everMemo = new Map<string, { at: number; p: Promise<Set<number>> }>();
const EVER_MEMO_MS = 120_000;

const reachedMemo = new Map<string, { at: number; p: Promise<Map<string, Set<string>>> }>();

/**
 * По каждому ОТСЛЕЖИВАЕМОМУ этапу — сделки, которые до него дошли (колонки дашборда).
 * Зеркалит Bitrix-путь (bitrix-funnel.ts loadHistory), чтобы у обеих CRM метрика значила ОДНО И ТО ЖЕ:
 * «дошло до этапа», а не «стоит на нём сейчас».
 *
 * Вызывается ТОЛЬКО когда клиент отметил хотя бы один этап: у тенанта без отметок (Orb Academy на
 * сегодня) ни одного лишнего запроса в amo не уходит и поведение не меняется вообще.
 * Ошибка событий не критична — вернём пустое, дашборд посчитает по текущему этапу.
 */
export function fetchStageReached(
  tenantId: string,
  client: { fetch: (p: string) => Promise<any> },
  fromTs: number,
  trackedIds: Set<string>,
): Promise<Map<string, Set<string>>> {
  if (!trackedIds.size) return Promise.resolve(new Map());
  const key = `${tenantId}:${fromTs}:${[...trackedIds].sort().join(',')}`;
  const hit = reachedMemo.get(key);
  if (hit && Date.now() - hit.at < EVER_MEMO_MS) return hit.p;
  const p = (async () => {
    const reached = new Map<string, Set<string>>();
    for (let page = 1; page <= 100; page++) {
      const data: any = await client
        .fetch(`/api/v4/events?filter[type]=lead_status_changed&filter[created_at][from]=${fromTs}&limit=100&page=${page}`)
        .catch((e: unknown) => { throw new Error(`stage-reached events page ${page}: ${(e as Error).message}`); });
      const events = data?._embedded?.events ?? [];
      if (!events.length) break;
      for (const ev of events) {
        const leadId = String(ev.entity_id || '');
        if (!leadId) continue;
        for (const va of (ev.value_after ?? [])) {
          const sid = String(va?.lead_status?.id ?? '');
          if (!sid || !trackedIds.has(sid)) continue;
          let set = reached.get(sid);
          if (!set) reached.set(sid, set = new Set());
          set.add(leadId);
        }
      }
      if (!data?._links?.next) break;
    }
    return reached;
  })();
  reachedMemo.set(key, { at: Date.now(), p });
  p.catch(() => reachedMemo.delete(key));
  for (const [k, v] of reachedMemo) if (Date.now() - v.at > EVER_MEMO_MS) reachedMemo.delete(k);
  return p;
}

/**
 * Множество lead_id, хотя бы раз входивших в квал-этап (и дальше) — по событиям
 * lead_status_changed от начала периода (сделка не квалифицируется до своего создания).
 * При недоступности событий возвращает пустое множество — деградация к правилу «текущий этап».
 */
export function fetchEverQual(
  tenantId: string,
  client: { fetch: (p: string) => Promise<any> },
  fromTs: number,
  cfg: Pick<QualCtx, 'sortById' | 'pcfg'>,
): Promise<Set<number>> {
  const key = `${tenantId}:${fromTs}`;
  const hit = everMemo.get(key);
  if (hit && Date.now() - hit.at < EVER_MEMO_MS) return hit.p;
  const p = (async () => {
    const ever = new Set<number>();
    let pages = 0;
    for (let page = 1; page <= 100; page++) {
      pages = page;
      const data: any = await client
        .fetch(`/api/v4/events?filter[type]=lead_status_changed&filter[created_at][from]=${fromTs}&limit=100&page=${page}`)
        .catch((e: unknown) => { throw new Error(`ever-qual events page ${page}: ${(e as Error).message}`); });
      const events = data?._embedded?.events ?? [];
      if (!events.length) break;
      for (const ev of events) {
        const leadId = Number(ev.entity_id);
        if (!leadId) continue;
        for (const va of (ev.value_after ?? [])) {
          const st = va?.lead_status;
          if (!st) continue;
          const pc = cfg.pcfg[Number(st.pipeline_id)];
          if (!pc) continue;
          const sid = Number(st.id);
          if (pc.loss && sid === pc.loss) continue; // попадание в отказ — само по себе не квал
          const sort = cfg.sortById[sid] ?? -1;
          if ((pc.won && sid === pc.won) || (sort >= 0 && sort >= pc.qualSort)) ever.add(leadId);
        }
      }
      if (!data?._links?.next) break;
    }
    if (pages >= 100) log.warn({ tenantId, fromTs }, 'ever-qual: лимит страниц событий (10k) — возможен недоучёт истории');
    return ever;
  })();
  everMemo.set(key, { at: Date.now(), p });
  p.catch(() => everMemo.delete(key)); // сбой не кешируем — следующий вызов повторит, а не отдаст reject
  for (const [k, v] of everMemo) if (Date.now() - v.at > EVER_MEMO_MS) everMemo.delete(k);
  return p;
}

/** Вердикт по сделке: won | текущий этап ≥ квал-порога (не отказ) | был квал (история событий). */
export function judgeLead(l: any, ctx: QualCtx): { isQual: boolean; isWon: boolean } {
  const pc = ctx.pcfg[l.pipeline_id];
  const isWon = !!(pc && pc.won && l.status_id === pc.won);
  const isLoss = !!(pc && pc.loss && l.status_id === pc.loss);
  const sort = ctx.sortById[l.status_id] ?? -1;
  const cur = isWon || !!(pc && !isLoss && sort >= 0 && sort >= pc.qualSort);
  return { isQual: cur || ctx.everQual.has(Number(l.id)), isWon };
}
