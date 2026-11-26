// Привязка Bitrix-сделки к FB-объявлению через WhatsApp-переписку.
//
// Зачем. Клиент кликает FB-рекламу с кнопкой WhatsApp → у нас в conversations есть переписка с
// объявлением (ctwa_clid → source_ad_id). Лид становится сделкой Bitrix, НО метку объявления в
// сделку не проставляют (замер Карго: сделок с utm — все Google; телефонное пересечение = 100%).
// Сшиваем: телефон переписки → контакт Bitrix → сделки контакта (у сделки есть CONTACT_ID).
//
// РЕЗОЛВ телефон→контакт (crm.duplicate.findbycomm) дорогой, поэтому НЕ на лету: его делает фоном
// jobs/bitrix-contact-resolver и пишет conversations.bitrix_contact_id. Здесь — только сборка карты
// из уже сохранённого и обогащение сделок. phoneDigits нужен резолверу для группировки телефонов.

/** Только цифры номера; null если меньше 10 (мусор). Телефоны переписок из одного источника
 *  (WhatsApp), формат стабильный — берём все цифры, их же шлём в findbycomm. */
export function phoneDigits(raw: string | null | undefined): string | null {
  const d = String(raw ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d : null;
}

/** Карта «id контакта Bitrix → id объявления» из переписок с УЖЕ проставленным bitrix_contact_id.
 *  Вход отсортирован по времени убыв. — на один контакт берём объявление СВЕЖЕЙ переписки. */
export function contactAdMapFromConversations(
  convs: { bitrixContactId: string | null; sourceAdId: string | null }[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const c of convs) {
    if (!c.bitrixContactId || !c.sourceAdId) continue;
    if (!map.has(c.bitrixContactId)) map.set(c.bitrixContactId, String(c.sourceAdId));
  }
  return map;
}

/** Обогатить БЕЗ-МЕТОЧНЫЕ сделки объявлением по контакту. Мутирует d.utm у совпавших (ставит
 *  utm_source=facebook + utm_content=<adId>, чтобы дальше сработала штатная цепочка атрибуции),
 *  возвращает множество проставленных adId — их добавляем в maps.ids как «свои».
 *  Трогаем ТОЛЬКО сделки без utm_source: у кого метка есть — атрибуцию по UTM не ломаем. */
export function attachAdByPhone<T extends { utm: Record<string, any>; contactId?: string }>(
  deals: T[],
  contactAdMap: Map<string, string>,
): Set<string> {
  const matched = new Set<string>();
  for (const d of deals) {
    if (String(d.utm?.utm_source ?? '').trim()) continue; // метка уже есть — не трогаем
    if (!d.contactId) continue;
    const adId = contactAdMap.get(d.contactId);
    if (adId) {
      d.utm = { ...d.utm, utm_source: 'facebook', utm_content: adId };
      matched.add(adId);
    }
  }
  return matched;
}
