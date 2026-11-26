// Маскирование телефонов для ОТОБРАЖЕНИЯ (не для логов: для них есть maskPhone в phone.ts).
// Клиентский раздел «Продажи» отдаёт номера целиком (решение владельца 23.10), маска осталась для
// текстов, которые уходят нейросети (services/conversation-quality.ts).

/** +77001234567 → «+7 *** *** 45 67». Иностранные: «+996 *** *** 34 56». Короче 7 цифр → «***». */
export function maskPhoneDisplay(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let d = phone.replace(/\D/g, '');
  if (d.length < 7) return '***';
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1); // «8 777...» набирают как +7
  else if (d.length === 10) d = '7' + d;                          // без кода страны
  const cc = d.startsWith('7') ? '7' : d.slice(0, 3);
  const tail = d.slice(-4);
  return `+${cc} *** *** ${tail.slice(0, 2)} ${tail.slice(2)}`;
}

// Номера в свободном тексте: клиенты сами пишут «мой номер 8 777 123 45 67». Берём формы с «+» (любая
// страна) и казахстанские/российские 10–11 цифр с группами 3-3-2-2. Даты, суммы и ИИН под правило не
// попадают: иначе «запись на 20.10.2026 14:30» превратилась бы в номер.
const PHONE_IN_TEXT = /\+\d[\d\s\-()]{8,16}\d|(?<!\d)(?:[78][\s\-()]*)?[79]\d{2}[\s\-()]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}(?!\d)/g;

export function maskPhonesInText(text: string | null): string | null {
  return text === null ? null : text.replace(PHONE_IN_TEXT, (m) => maskPhoneDisplay(m) ?? '***');
}
