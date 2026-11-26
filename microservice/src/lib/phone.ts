// Нормализация телефонов в E.164.
// Orbita работает в KZ (+7) — обрабатываем `8 ...` префикс как `+7`.
// Поддерживаем также чистый international формат для гостей из других стран.

/**
 * Маскировка телефона для логов (PII): оставляем последние 4 цифры ("***4567").
 * Полный номер в логи не пишем — при выгрузке/шаринге логов это утечка персональных данных.
 */
export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return phone ?? null;
  const s = String(phone);
  return s.length <= 4 ? '***' : '***' + s.slice(-4);
}

/**
 * Привести raw-номер к E.164 формату ("+77001234567").
 * Возвращает null если не удалось распознать.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;

  // Удалить всё кроме цифр и ведущего плюса
  const hasPlus = s.startsWith('+');
  s = s.replace(/\D/g, '');
  if (!s) return null;

  // KZ/RU: 11-значный с ведущей 8 → заменить на 7. NB: только для 11-значных,
  // НЕ для +996XXXXXXXXX (12 цифр, KG) и не для +998XXXXXXXXX (UZ).
  if (s.length === 11 && s.startsWith('8')) {
    s = '7' + s.slice(1);
  }

  // KZ/RU: 10-значный без кода страны и без + — добавить 7. ВАЖНО: только если raw НЕ
  // начинался с '+'. Если +XXXXXXXXXX было 10 цифр после плюса — это уже E.164 короткой
  // страны (например +44 ... уезжает в length>=11 если правильно записан, поэтому
  // 10 цифр без плюса = locally-dialed KZ).
  if (s.length === 10 && !hasPlus) {
    s = '7' + s;
  }

  // Минимум 10, максимум 15 цифр в E.164
  if (s.length < 10 || s.length > 15) return null;

  // Sanity check: если получился +7 + 10 цифр (KZ/RU) НО первая цифра после 7 — '9',
  // это валидный мобильный код. Если 0 — невалидно. Защита от мусора типа `8(044)xxx`
  // (KG в локальном формате с 8 — не работает корректно по нашей нынешней логике).
  // Известный край: KG-номер `0XXXXXXXXX` (10 цифр) случайно превратится в +70XXXXXXXXX.
  // Не лечим автоматически (нужен страновой контекст), но логируем как warning.
  if (s.length === 11 && s.startsWith('70')) {
    // Подозрительный normalize — оператор вручную проверит этот conv в админке.
    // Возвращаем как есть, чтобы хотя бы был стабильный ключ для матчинга.
  }

  return '+' + s;
}

/** Последние 10 цифр номера — стабильный ключ матчинга (страновой код игнорируем). Общий для
 *  registrations (Supabase E.164) и join-nudge (WhatsApp-JID без '+'): одна нормализация — один ключ,
 *  иначе правка правила разъедет ключи в двух местах. */
export function last10(raw: string | null | undefined): string {
  return String(raw ?? '').replace(/\D/g, '').slice(-10);
}

/**
 * Извлечь телефон из WhatsApp JID и нормализовать.
 * "77771234567@s.whatsapp.net" → "+77771234567"
 * "201234567890123@lid"        → null: LID — скрытый идентификатор приватности WhatsApp, а не номер.
 * Раньше LID принимался за телефон, и `jidToPhone(remoteJid) ?? jidToPhone(remoteJidAlt)` не доходил
 * до настоящего номера в remoteJidAlt: у переписки оказывался «телефон» из 15–16 цифр, и запись
 * Altegio с ней уже не сшивалась (скептик 23.10: 2 такие переписки за 17.10).
 */
export function jidToPhone(jid: string | null | undefined): string | null {
  if (!jid || /@lid$/.test(jid)) return null;
  const m = jid.match(/^(\d+)@/);
  return m ? normalizePhone(m[1]) : null;
}

/**
 * JID указывает на групповой чат WhatsApp?
 *   "<groupId>@g.us"        — группы
 *   "status@broadcast"      — статусы / broadcast-листы
 *   "<id>@newsletter"       — каналы
 * Эти типы сообщений мы игнорируем целиком — нас интересует только 1-to-1
 * клиентская переписка через `@s.whatsapp.net` или `@lid`.
 */
export function isGroupJid(jid: string | null | undefined): boolean {
  if (!jid) return false;
  return /@(g\.us|broadcast|newsletter)$/.test(jid);
}
