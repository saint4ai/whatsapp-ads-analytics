// Ночной ассистент, этап 2: реальные свободные окошки из Altegio (ТОЛЬКО GET — AGENTS.md §3, записи не создаём).
//
// Как работает:
//  - у проекта есть таблица соответствия (rop-playbooks/<slug>.slots.json): услуги плейбука → id услуг Altegio,
//    филиалы → location id, категории мастеров (мастер / топ / VIP) → специализации сотрудников в Altegio;
//  - модель, когда понятна услуга, вызывает инструмент free_slots (услуга, филиал, категория, день, время суток);
//    код спрашивает Altegio: /book_staff (кто делает услугу) → /book_times с service_ids (время с учётом
//    длительности услуги, у окрашивания 4–5 ч) на ближайшие 3 дня, кеш ≤5 мин, бюджет запросов на вызов;
//  - модель предлагает 2–3 варианта ТОЛЬКО из списка; любое время в ответе, которого нет в списке, → ответ
//    заменяется безопасным (проверка кодом, не промптом);
//  - клиент выбрал → код (не модель) пишет «Записала ваше пожелание…», выбор уходит в утреннюю сводку первым
//    (самый горячий), с проверкой «окошко ещё свободно» на момент сводки.
// Altegio недоступен / слотов нет → как в этапе 1: «утром администратор предложит время».

import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { altegioFetch } from './altegio-client.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'night-slots' });
const DAY = 86_400_000;
const ALMATY_MS = 5 * 3600_000;

export const CATEGORIES = ['master', 'top', 'vip'] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_RU: Record<Category, string> = { master: 'мастер', top: 'топ-мастер', vip: 'VIP-мастер' };
export const CATEGORY_KK: Record<Category, string> = { master: 'шебер', top: 'топ-шебер', vip: 'VIP-шебер' };

export const SlotsMap = z.object({
  /** Самое раннее время в первый день (утром администратор ещё должен подтвердить запись и взять предоплату). */
  firstDayFrom: z.string().regex(/^\d{2}:\d{2}$/).default('11:00'),
  locations: z.array(z.object({ key: z.string(), id: z.number().int(), name: z.string(), address: z.string().default('') })).min(1),
  categories: z.record(z.enum(CATEGORIES), z.array(z.string()).min(1)),
  services: z.array(z.object({ key: z.string(), title: z.string(), ids: z.array(z.number().int()).min(1) })).min(1),
});
export type SlotsMap = z.infer<typeof SlotsMap>;

const mapCache = new Map<string, SlotsMap | null>();
/** Таблица соответствия проекта (файл рядом с плейбуком). null — у проекта окошек нет. */
export function slotsMapFor(slug: string): SlotsMap | null {
  if (mapCache.has(slug)) return mapCache.get(slug)!;
  let m: SlotsMap | null = null;
  try {
    const raw = JSON.parse(readFileSync(new URL(`./rop-playbooks/${slug}.slots.json`, import.meta.url), 'utf8'));
    const r = SlotsMap.safeParse(raw);
    if (r.success) m = r.data; else log.warn({ slug, err: r.error.issues[0]?.message }, 'slots map invalid');
  } catch { m = null; }
  mapCache.set(slug, m);
  return m;
}

/** Специализация сотрудника Altegio → категория (регистр и пробелы не важны). */
export function categoryOf(map: SlotsMap, specialization: string | null | undefined): Category | null {
  const s = String(specialization ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  for (const c of CATEGORIES) if ((map.categories[c] ?? []).some((x) => x.trim().toLowerCase().replace(/\s+/g, ' ') === s)) return c;
  return null;
}

export interface SlotRequest { service: string; location: string; category: Category | 'any'; day: 'today' | 'tomorrow' | 'day_after' | 'any'; part: 'morning' | 'day' | 'evening' | 'any' }
export interface Offer { date: string; time: string; staffId: number; staff: string; category: Category; locId: number; location: string; service: string; serviceId: number; minutes: number }

/** Ввод free_slots для модели (строгая схема: только перечисления из таблицы проекта). */
export function slotsTool(map: SlotsMap) {
  return {
    name: 'free_slots',
    description: 'Свободное время записи в салоне на ближайшие 3 дня (из системы записи, с учётом длительности услуги). '
      + 'Вызывай, когда понятно, какая услуга нужна клиенту. Если клиент не назвал филиал, категорию мастера, день или время суток — ставь any. '
      + 'Предлагай клиенту только время из ответа этого инструмента.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        service: { type: 'string', enum: map.services.map((s) => s.key), description: map.services.map((s) => `${s.key} — ${s.title}`).join('; ') },
        location: { type: 'string', enum: [...map.locations.map((l) => l.key), 'any'], description: map.locations.map((l) => `${l.key} — ${l.name}${l.address ? ` (${l.address})` : ''}`).join('; ') },
        category: { type: 'string', enum: [...CATEGORIES, 'any'], description: 'master — мастер, top — топ-мастер, vip — VIP-мастер' },
        day: { type: 'string', enum: ['today', 'tomorrow', 'day_after', 'any'] },
        part: { type: 'string', enum: ['morning', 'day', 'evening', 'any'], description: 'morning до 12:00, day 12–17, evening с 17:00' },
      },
      required: ['service', 'location', 'category', 'day', 'part'],
      additionalProperties: false,
    },
  };
}

// ── Altegio (GET) с кешем ≤5 мин и бюджетом запросов на один вызов инструмента ──

export interface SlotsIo { get: <T = any>(path: string, query?: Record<string, string | number>) => Promise<T> }
let io: SlotsIo = { get: (path, query) => altegioFetch(path, { query }) };
export function setSlotsIo(x: SlotsIo): void { io = x; }

const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { at: number; v: unknown }>();
export function resetSlotsCache(): void { cache.clear(); }
async function cached<T>(key: string, now: number, fresh: boolean, fn: () => Promise<T>): Promise<T> {
  const c = cache.get(key);
  if (!fresh && c && now - c.at < CACHE_MS) return c.v as T;
  const v = await fn();
  cache.set(key, { at: now, v });
  if (cache.size > 2000) for (const k of [...cache.keys()].slice(0, 500)) cache.delete(k);
  return v;
}

const ymd = (d: Date) => new Date(d.getTime() + ALMATY_MS).toISOString().slice(0, 10);
const addDays = (key: string, n: number) => new Date(new Date(`${key}T00:00:00Z`).getTime() + n * DAY).toISOString().slice(0, 10);
const inPart = (time: string, part: SlotRequest['part']) => {
  const h = Number(time.slice(0, 2));
  return part === 'any' || (part === 'morning' ? h < 12 : part === 'day' ? h >= 12 && h < 17 : h >= 17);
};

/**
 * Свободные окошки: ближайшие 3 рабочих дня начиная с утра после ночи (первый день — не раньше firstDayFrom).
 * До 6 вариантов, разные мастера и время, ранние первыми. Altegio вернул ошибку — бросаем (вызывающий ответит как в этапе 1).
 */
export async function findSlots(map: SlotsMap, req: SlotRequest, now: Date, opts: { maxCalls?: number; fresh?: boolean } = {}): Promise<Offer[]> {
  const svc = map.services.find((s) => s.key === req.service);
  if (!svc) return [];
  const sid = svc.ids[0];
  const t0 = now.getTime();
  const today = ymd(now);
  // Утро после ночи: до 09:00 это «сегодня», вечером — «завтра».
  const morning = new Date(now.getTime() + ALMATY_MS).getUTCHours() < 12 ? today : addDays(today, 1);
  const allDays = [morning, addDays(morning, 1), addDays(morning, 2)];
  const want = req.day === 'today' ? today : req.day === 'tomorrow' ? addDays(today, 1) : req.day === 'day_after' ? addDays(today, 2) : null;
  const days = want && allDays.includes(want) ? [want, ...allDays.filter((d) => d !== want)] : allDays;
  const locs = req.location === 'any' ? map.locations : map.locations.filter((l) => l.key === req.location);
  let calls = 0;
  const maxCalls = opts.maxCalls ?? 14;
  const get = <T>(key: string, path: string, query: Record<string, string | number>) =>
    cached<T>(key, t0, !!opts.fresh, async () => { calls++; return io.get<T>(path, query); });

  const out: Offer[] = [];
  for (const loc of locs) {
    if (calls >= maxCalls) break;
    const staff = await get<any[]>(`staff|${loc.id}|${sid}`, `/book_staff/${loc.id}`, { 'service_ids[]': sid });
    const fit = (Array.isArray(staff) ? staff : [])
      .filter((s) => s && s.bookable !== false)
      .map((s) => ({ id: Number(s.id), name: String(s.name ?? '').trim(), cat: categoryOf(map, s.specialization) }))
      .filter((s): s is { id: number; name: string; cat: Category } => !!s.cat && (req.category === 'any' || s.cat === req.category));
    for (const day of days) {
      for (const s of fit) {
        if (calls >= maxCalls) break;
        const times = await get<any[]>(`times|${loc.id}|${s.id}|${day}|${sid}`, `/book_times/${loc.id}/${s.id}/${day}`, { 'service_ids[]': sid });
        for (const x of Array.isArray(times) ? times : []) {
          const time = String(x?.time ?? '');
          if (!/^\d{2}:\d{2}$/.test(time)) continue;
          if (day === morning && time < map.firstDayFrom) continue;
          if (!inPart(time, req.part)) continue;
          out.push({ date: day, time, staffId: s.id, staff: s.name, category: s.cat, locId: loc.id, location: loc.name, service: svc.title, serviceId: sid, minutes: Math.round(Number(x?.seance_length ?? 0) / 60) });
        }
      }
      if (want && day === want && out.length >= 2) break;   // нужный день нашёлся — дальше не ищем
    }
  }
  log.info({ service: req.service, location: req.location, category: req.category, day: req.day, calls, found: out.length }, 'night: free slots (GET)');
  return pickOffers(out, days);
}

/** До 6 вариантов: по дням в порядке приоритета, внутри — разные мастера и разнесённое время. */
export function pickOffers(all: Offer[], days: string[]): Offer[] {
  const res: Offer[] = [];
  for (const day of days) {
    const list = all.filter((o) => o.date === day).sort((a, b) => a.time.localeCompare(b.time) || a.staff.localeCompare(b.staff));
    const byStaff = new Map<number, Offer[]>();
    for (const o of list) byStaff.set(o.staffId, [...(byStaff.get(o.staffId) ?? []), o]);
    // По 2 времени на мастера: самое раннее и через ≥3 ч после него
    for (const offers of byStaff.values()) {
      res.push(offers[0]);
      const later = offers.find((o) => minutesOf(o.time) - minutesOf(offers[0].time) >= 180);
      if (later) res.push(later);
    }
    if (res.length >= 6) break;
  }
  return res.slice(0, 6);
}
const minutesOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Подпись дня относительно «сейчас»: «сегодня» / «завтра» / «послезавтра» + день недели и дата. */
export function dayLabel(date: string, now: Date, lang: 'ru' | 'kk' = 'ru'): string {
  const today = ymd(now);
  const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
  const dm = `${date.slice(8, 10)}.${date.slice(5, 7)}`;
  const WD = lang === 'kk' ? ['жс', 'дс', 'сс', 'ср', 'бс', 'жм', 'сн'] : ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
  const rel = date === today ? (lang === 'kk' ? 'бүгін' : 'сегодня') : date === addDays(today, 1) ? (lang === 'kk' ? 'ертең' : 'завтра') : date === addDays(today, 2) ? (lang === 'kk' ? 'бүрсігүні' : 'послезавтра') : '';
  return `${rel ? rel + ', ' : ''}${WD[wd]} ${dm}`;
}

/** Ответ инструмента для модели: нумерованный список, время — ровно как писать клиенту. */
export function toolResultText(offers: Offer[], now: Date): string {
  if (!offers.length) return 'Свободного времени по этому запросу на ближайшие 3 дня нет. Не называй время: скажи, что утром администратор подберёт ближайшее свободное.';
  return [
    'Свободно (бери 2–3 варианта, время пиши ровно как здесь, другое время не называй):',
    ...offers.map((o) => `- ${dayLabel(o.date, now)} ${o.time} · ${o.staff} (${CATEGORY_RU[o.category]}) · ${o.location} · ${o.service}${o.minutes ? `, ~${Math.round(o.minutes / 30) / 2} ч` : ''}`),
  ].join('\n');
}

/**
 * Время в ответе — только из предложенного списка. Возвращает времена, которых в списке нет (пусто — можно
 * отправлять). Время из плейбука («с 09:00», «до 21:00») — не окошко, допускается.
 */
export function strayTimes(text: string, offers: Offer[], playbook: string | null): string[] {
  const allowed = new Set(offers.map((o) => o.time));
  const pb = (playbook ?? '').toLowerCase();
  const out: string[] = [];
  for (const m of text.matchAll(/(?<!\d)(\d{1,2})[:.](\d{2})(?!\d)/g)) {
    const hhmm = `${m[1].padStart(2, '0')}:${m[2]}`;
    if (allowed.has(hhmm)) continue;
    if (pb.includes(hhmm) || pb.includes(`${Number(m[1])}:${m[2]}`)) continue;
    out.push(hhmm);
  }
  return out;
}

/** Ответ без времени, если модель назвала время не из списка или Altegio молчит. */
export const SAFE_SLOTS: Record<'ru' | 'kk', string> = {
  ru: 'Утром администратор подберёт ближайшее свободное время и подтвердит запись 🤍',
  kk: 'Таңертең әкімші ең жақын бос уақытты таңдап, жазылуды растайды 🤍',
};

/** Ответ клиенту на выбор (пишет код, не модель): пожелание записано, утром — подтверждение и предоплата. */
export function choiceReply(o: Offer, now: Date, lang: 'ru' | 'kk'): string {
  const who = o.staff;
  return lang === 'kk'
    ? `Тілегіңізді жазып алдым: ${dayLabel(o.date, now, 'kk')} ${o.time}, ${CATEGORY_KK[o.category]} ${who}, ${o.location}. Таңертең әкімші жазылуды растап, алдын ала төлем сілтемесін жібереді 🌷`
    : `Записала ваше пожелание: ${dayLabel(o.date, now)} ${o.time}, ${CATEGORY_RU[o.category]} ${who}, ${o.location}. Утром администратор подтвердит запись и пришлёт ссылку на предоплату 🌷`;
}
export const TAKEN: Record<'ru' | 'kk', string> = {
  ru: 'Ой, это время только что заняли 🙏 Утром администратор предложит ближайшее свободное.',
  kk: 'Бұл уақытты жаңа ғана алып қойды 🙏 Таңертең әкімші ең жақын бос уақытты ұсынады.',
};

/** Без повторов (одно и то же окошко из двух вызовов инструмента). */
export function uniqOffers(list: Offer[]): Offer[] {
  const seen = new Set<string>();
  return list.filter((o) => { const k = `${o.locId}|${o.staffId}|${o.date}|${o.time}`; if (seen.has(k)) return false; seen.add(k); return true; });
}
/** Какие из найденных окошек названы в ответе: время и имя мастера (основа имени — склонения «Нурии», «Даны»). */
export function mentionedOffers(text: string, found: Offer[]): Offer[] {
  const t = text.toLowerCase();
  const stem = (name: string) => { const w = name.trim().split(/\s+/)[0].toLowerCase(); return w.length > 3 ? w.slice(0, w.length - 1) : w; };
  return uniqOffers(found).filter((o) => t.includes(o.time) && t.includes(stem(o.staff)));
}

/** Окошко всё ещё свободно? (свежий GET, без кеша). null — Altegio не ответил. */
export async function stillFree(o: Offer, now: Date): Promise<boolean | null> {
  try {
    const times = await cached<any[]>(`times|${o.locId}|${o.staffId}|${o.date}|${o.serviceId}`, now.getTime(), true,
      () => io.get<any[]>(`/book_times/${o.locId}/${o.staffId}/${o.date}`, { 'service_ids[]': o.serviceId }));
    return (Array.isArray(times) ? times : []).some((x) => x?.time === o.time);
  } catch { return null; }
}
