// Авто-маппинг этапов воронки (эвристика) + классификатор сделки относительно маппинга.
// Работает на нормализованном CrmPipeline (CRM-агностично), поэтому годится и для Amo, и для Bitrix.

import type { CrmPipeline, StageMapping, SavedStageConfig, StageVerdict } from './types.ts';

// Имена этапов, которые обычно означают «лид квалифицирован» (порог воронки).
const QUAL_NAME_RE = /квалифиц|qualif|встреч|meeting|показ|демо|demo|презентац|отправлен|оффер|offer|счёт|счет|invoice|оплат/i;

/**
 * Подсказать маппинг: won/loss — по семантике (kind), qualified — по имени-эвристике,
 * И всё, что по sort дальше самого раннего qual-этапа (порог «этап и дальше»).
 * Оператор в UI подтверждает/правит.
 */
export function suggestMapping(pipeline: CrmPipeline): StageMapping {
  const won = pipeline.statuses.find((s) => s.kind === 'won') || null;
  const loss = pipeline.statuses.find((s) => s.kind === 'loss') || null;

  const open = pipeline.statuses.filter((s) => s.kind === 'open').sort((a, b) => a.sort - b.sort);
  const firstQual = open.find((s) => QUAL_NAME_RE.test(s.name));
  let qualifiedStatusIds: string[] = [];
  if (firstQual) {
    // порог: сам квал-этап и все открытые статусы дальше по sort
    qualifiedStatusIds = open.filter((s) => s.sort >= firstQual.sort).map((s) => s.id);
  }
  return {
    qualifiedStatusIds,
    wonStatusId: won ? won.id : null,
    lossStatusId: loss ? loss.id : null,
  };
}

/** sort этапа по id; null — если этапа нет в воронке (переименован/удалён/из чужой воронки).
 *  null → порог не применяется: лучше вернуться к семантике CRM, чем посчитать «всё подряд». */
function sortOf(pipeline: CrmPipeline, id: string | null): number | null {
  const s = id ? pipeline.statuses.find((x) => x.id === id) : undefined;
  return s ? s.sort : null;
}

/** Порог квала = самый ранний по sort из отмеченных этапов. null — если не отмечено ничего
 *  (или отмеченные этапы уже не существуют в воронке — например, их переименовали/удалили). */
function qualSortOf(pipeline: CrmPipeline, cfg: SavedStageConfig): number | null {
  const sorts = cfg.qualifiedStatusIds
    .map((id) => pipeline.statuses.find((s) => s.id === id)?.sort)
    .filter((s): s is number => typeof s === 'number');
  return sorts.length ? Math.min(...sorts) : null;
}

/**
 * Вердикт по сделке: qualified/won/loss относительно сохранённого маппинга и семантики воронки.
 * won ⊂ qualified (продал → точно прошёл квал). loss исключает qualified.
 *
 * Квал — «этап И ВСЁ ДАЛЬШЕ по sort», а не точное совпадение со списком. Это и правило заказчика
 * (amo-qual.ts:2-4: «дошедшая до квал-этапа ИЛИ ДАЛЬШЕ ПО SORT — квал»), и то, что дословно обещает
 * админка («отметьте стадии, НАЧИНАЯ С КОТОРЫХ лид считается квалифицированным», tenants.html:715).
 *
 * Было includes(statusId) — точное совпадение. Разворачивал список только автоподсказка
 * (suggestMapping выше), а ручная галочка сохраняла ОДИН этап: сделка, ушедшая дальше по воронке,
 * молча выпадала из квала. У Радара отмечена «Назначена встреча» → сделки на «Отправлено КП» и
 * «Договор подписан» считались НЕ квалом. Порог по минимальному sort совместим со старыми
 * развёрнутыми списками: минимум = тот же самый ранний этап, ответ не меняется.
 */
export function classifyDeal(pipeline: CrmPipeline, cfg: SavedStageConfig, statusId: string, everQual = false): StageVerdict {
  const st = pipeline.statuses.find((s) => s.id === statusId);
  const isLoss = statusId === cfg.lossStatusId || st?.kind === 'loss';

  // Порог продажи (cfg.saleStatusId) — «выбранный этап И ВСЁ ДАЛЬШЕ по sort», как у квала. Нужен
  // потому, что семантика CRM ловит только финальную стадию: у Радара это C3:WON, куда сделки
  // почти не переводят — 233 заявки и РОВНО 0 продаж за 1–17 июля, при живых деньгах на «Оплачено».
  // Порог ДОПОЛНЯЕТ семантику (через ||), а не заменяет: продажу, которую CRM и так признала, мы
  // потерять не имеем права. Не выбран → остаётся ровно прежнее выражение, диффа поведения ноль.
  //
  // !isLoss вынесен ВНЕШНИМ множителем и обязателен: в Bitrix провал лежит ПОЗЖЕ денег по sort
  // (замер воронки Радара: «Оплачено» 200, WON 220, «Сделка провалена» 230, «Обработано» 240).
  // Без него порог «Оплачено и дальше» засчитал бы провал продажей, а через isQual = isWon || …
  // ещё и квалом.
  const saleSort = sortOf(pipeline, cfg.saleStatusId ?? null);
  const isWon = !isLoss && (
    statusId === cfg.wonStatusId
    || st?.kind === 'won'
    || (saleSort != null && st != null && st.sort >= saleSort)
  );

  const qualSort = qualSortOf(pipeline, cfg);
  const inQual = st != null && qualSort != null && st.sort >= qualSort;
  // everQual — лид ДОХОДИЛ до квал-этапа по истории переходов. Правило заказчика «был квал —
  // значит квал» (amo-qual.ts:2-4) действует и здесь: реклама привела качественный лид, и то, что
  // менеджер потом закрыл сделку отказом, качества лида не отменяет. Замер по Радару: из 330
  // отказов 14 доходили до встречи → 20 квалов на экране против 34 фактических.
  const isQual = isWon || everQual || (!isLoss && inQual);
  return { qualified: isQual, won: isWon, loss: isLoss };
}
