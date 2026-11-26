// Чистый отбор enum-полей сделки Bitrix для дропдауна «причина отказа» в админке.
// Вынесено из хендлера, чтобы тестировать без подъёма всего tenant-admin (у него тяжёлый импорт-хвост).

export interface DealFieldRaw { title?: string; listLabel?: string; formLabel?: string; type?: string; items?: { ID: string; VALUE: string }[] }
export interface EnumFieldOption { id: string; title: string; itemsCount: number }

/** Только enumeration-поля с непустым списком значений (причина отказа всегда список, не строка/число).
 *  Кандидаты в причину отказа (по названию: причина/отказ/reason/loss) поднимаем вверх.
 *  Название берём из listLabel/formLabel: у userfield'ов Bitrix `title` = сам id (UF_CRM_…), а
 *  человекочитаемое «Причина отказа» лежит в listLabel/formLabel. Иначе дропдаун показывал бы id. */
export function pickEnumDealFields(raw: Record<string, DealFieldRaw>): EnumFieldOption[] {
  const looksLikeReason = (title: string) => /причин|отказ|reason|loss/i.test(title);
  const labelOf = (id: string, f: DealFieldRaw) => f.listLabel || f.formLabel || (f.title && f.title !== id ? f.title : '') || id;
  return Object.entries(raw || {})
    .filter(([, f]) => f?.type === 'enumeration' && Array.isArray(f.items) && f.items.length > 0)
    .map(([id, f]) => ({ id, title: labelOf(id, f), itemsCount: f.items!.length }))
    .sort((a, b) => Number(looksLikeReason(b.title)) - Number(looksLikeReason(a.title)));
}
