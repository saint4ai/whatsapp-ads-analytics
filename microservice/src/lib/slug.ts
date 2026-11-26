// Ссылка проекта (slug) из названия: русские и казахские буквы переводим в латиницу, остальное в дефис.
// «Мир детства» → mir-detstva. Казахские: ә→a, ғ→g, қ→k, ң→n, ө→o, ұ→u, ү→u, һ→h, і→i (ASCII, чтобы ссылка
// читалась и набиралась с любой клавиатуры).

const MAP: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l',
  м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  ә: 'a', ғ: 'g', қ: 'k', ң: 'n', ө: 'o', ұ: 'u', ү: 'u', һ: 'h', і: 'i',
};

export const SLUG_MAX = 40;

/** Адреса, которые на dash.example.kz заняты самим сервисом (Caddyfile ловит их раньше ссылки проекта):
 *  проект с такой ссылкой открывал бы «Центр знаний», вебхук или 404 вместо своего дашборда. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set(['help', 'health', 'd', 'wa', 'amo', 'telegram', 'webhook', 'api', 'admin', 'brand', 'demo', 'r']);

/** Название → ссылка: латиница a-z, цифры, дефисы без повторов и по краям, не длиннее 40 символов.
 *  Пусто, если в названии не нашлось ни одной буквы или цифры (только символы и эмодзи). */
export function slugFromName(name: string, max: number = SLUG_MAX): string {
  let out = '';
  for (const ch of String(name).normalize('NFC').toLowerCase()) out += MAP[ch] ?? ch;
  return out.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
}
