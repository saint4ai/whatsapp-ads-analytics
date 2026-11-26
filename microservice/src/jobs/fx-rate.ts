// Ежедневный курс {валюта→KZT} в БД (таблица fx_rate). Траты/выручка конвертируются по курсу ДНЯ и
// валюте кабинета/сделки. Источник: Нацбанк РК (одна лента = ~47 валют →KZT). Fallback: er-api
// (кросс-курс) → carry-forward последнего известного per-currency. Крон: 01:00 Almaty (= 20:00 UTC).
// На старте — разовый бэкфилл истории за 90 дней. Отключается FX_RATE_CRON_ENABLED=false.

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { beat } from '../lib/heartbeat.ts';

const log = logger.child({ component: 'fx-rate' });

const ENABLED = (process.env.FX_RATE_CRON_ENABLED || 'true') !== 'false';
const BACKFILL_DAYS = 90;
const ALMATY_OFFSET_MS = 5 * 3600 * 1000; // UTC+5, без DST
const FX_HOUR_UTC = 20;                    // 20:00 UTC = 01:00 Almaty
// Валюты, которые обязаны быть покрыты er-api-фолбэком (НБК отдаёт ВСЕ ~47, здесь — «несущий» набор
// для дня, когда НБК недоступен). KZT синтетический (=1.0), в БД не хранится.
const FX_ERAPI_CURRENCIES = ['USD', 'EUR', 'RUB'];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function dayOf(ymd: string): Date { return new Date(`${ymd.slice(0, 10)}T00:00:00Z`); }
function isoDay(d: Date): string { return d.toISOString().slice(0, 10); }

/** Календарная дата Almaty (YYYY-MM-DD) со сдвигом на offsetDays дней. */
function almatyYmd(offsetDays = 0): string {
  const alm = new Date(Date.now() + ALMATY_OFFSET_MS);
  alm.setUTCDate(alm.getUTCDate() + offsetDays);
  return alm.toISOString().slice(0, 10);
}

/** Все курсы {ISO → KZT за 1 единицу} из XML-ленты НБК. Каждый <item>: <title>ISO</title>
 *  <description>rate</description><quant>N</quant> → KZT за 1 = description/quant (валюто-агностично). */
function parseNbkRates(xml: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const chunk of xml.split('<item>')) {
    const t = chunk.match(/<title>\s*([A-Z]{3})\s*<\/title>/i);
    const d = chunk.match(/<description>\s*([\d.,]+)\s*<\/description>/i);
    if (!t || !d) continue;
    const q = chunk.match(/<quant>\s*(\d+)\s*<\/quant>/i);
    const rate = parseFloat(d[1].replace(',', '.'));
    const quant = q ? parseInt(q[1], 10) : 1;
    if (rate > 0) out.set(t[1].toUpperCase(), rate / (quant || 1));
  }
  return out;
}

/** Официальные курсы НБК на дату (ymd=YYYY-MM-DD → fdate=DD.MM.YYYY) — карта {ISO→KZT}. */
async function fetchNbkRates(ymd: string): Promise<Map<string, number>> {
  const [Y, M, D] = ymd.split('-');
  const url = `https://nationalbank.kz/rss/get_rates.cfm?fdate=${D}.${M}.${Y}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`NBK HTTP ${res.status}`);
  const rates = parseNbkRates(await res.text());
  if (!rates.size) throw new Error('NBK: лента пуста');
  return rates;
}

/** Рыночные кросс-курсы (fallback только для сегодня — er-api не отдаёт историю). CUR→KZT = KZT/CUR. */
async function fetchErApiRates(): Promise<Map<string, number>> {
  const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(15000) });
  const j = (await res.json()) as { rates?: Record<string, number> };
  const rates = j?.rates || {};
  const kzt = Number(rates.KZT);
  if (!kzt) throw new Error('er-api: KZT отсутствует');
  const out = new Map<string, number>();
  for (const cur of FX_ERAPI_CURRENCIES) {
    const per = cur === 'USD' ? 1 : Number(rates[cur]); // сколько CUR за 1 USD
    if (per > 0) out.set(cur, kzt / per);               // KZT за 1 CUR
  }
  return out;
}

async function upsertFxRates(ymd: string, rates: Map<string, number>, source: string): Promise<void> {
  const date = dayOf(ymd);
  const now = new Date();
  await Promise.all([...rates].map(([currency, rate]) => prisma.fxRate.upsert({
    where: { currency_date: { currency, date } },
    update: { toKzt: rate, source, fetchedAt: now },
    create: { currency, date, toKzt: rate, source },
  })));
}

/** Карта {YYYY-MM-DD → {ISO → KZT}} за период — для конверсии трат/выручки по курсу дня и валюте.
 *  Каждый день окна получает курс каждой валюты (carry-forward последнего известного per-currency):
 *  без этого дыра в fx_rate роняла бы spend_kzt/выручку за день. KZT инжектится синтетически (=1.0),
 *  так read-path не зависит от наличия KZT в ленте. Пусто по валюте только если её истории вообще нет. */
export async function getFxRates(from: string, to: string): Promise<Map<string, Map<string, number>>> {
  const fromD = dayOf(from), toD = dayOf(to);
  const rows = await prisma.fxRate.findMany({ where: { date: { gte: fromD, lte: toD } }, orderBy: { date: 'asc' } });
  const currencies = new Set<string>();
  const exact = new Map<string, Map<string, number>>(); // date → (ISO → rate)
  for (const r of rows) {
    currencies.add(r.currency);
    let dm = exact.get(isoDay(r.date)); if (!dm) { dm = new Map(); exact.set(isoDay(r.date), dm); }
    dm.set(r.currency, r.toKzt);
  }
  // Сид carry-forward per-currency: последний курс ДО окна (закрывает дыры в начале периода).
  // Ограничиваем сид-историю 30 днями до окна (НБК публикует ~ежедневно, курс перед окном рядом) —
  // иначе на каждый рендер грузилась бы ВСЯ история fx_rate ×N валют. >30д-разрыв → фолбэк ниже
  // (первый курс валюты внутри окна), как в прежнем поведении при отсутствии prev.
  const seedFloor = new Date(fromD); seedFloor.setUTCDate(seedFloor.getUTCDate() - 30);
  const prevRows = await prisma.fxRate.findMany({ where: { date: { gte: seedFloor, lt: fromD } }, orderBy: { date: 'asc' } });
  const last = new Map<string, number>(); // ISO → последний известный курс
  for (const r of prevRows) { last.set(r.currency, r.toKzt); currencies.add(r.currency); }
  // Нет истории ДО окна для валюты → сид от первого её вхождения внутри окна (как старый rows[0]).
  for (const r of rows) if (!last.has(r.currency)) last.set(r.currency, r.toKzt);

  const out = new Map<string, Map<string, number>>();
  for (const d = new Date(fromD); d <= toD; d.setUTCDate(d.getUTCDate() + 1)) {
    const key = isoDay(d);
    const ex = exact.get(key);
    const dayMap = new Map<string, number>();
    for (const cur of currencies) {
      if (ex && ex.has(cur)) last.set(cur, ex.get(cur)!); // точный курс дня → обновляем last
      const v = last.get(cur);
      if (v != null) dayMap.set(cur, v);                  // carry-forward последнего известного
    }
    dayMap.set('KZT', 1); // синтетический: KZT→KZT = 1.0
    out.set(key, dayMap);
  }
  return out;
}

/** Разовый бэкфилл: заполнить пропуски за последние N дней (все валюты НБК). Пробелы — carry-forward per-currency. */
export async function backfillFxRates(days = BACKFILL_DAYS): Promise<{ filled: number; carried: number }> {
  let filled = 0, carried = 0;
  let lastRates: Map<string, number> | null = null;
  for (let i = days; i >= 0; i--) {          // от старых к новым — чтобы carry-forward работал
    const ymd = almatyYmd(-i);
    const existing = await prisma.fxRate.findFirst({ where: { date: dayOf(ymd) } });
    if (existing) { continue; }               // день уже покрыт (хотя бы одна валюта)
    try {
      const rates = await fetchNbkRates(ymd);
      await upsertFxRates(ymd, rates, 'nbk'); lastRates = rates; filled++;
    } catch (e) {
      if (lastRates) { await upsertFxRates(ymd, lastRates, 'fallback'); carried++; }
      else log.warn({ ymd, err: (e as Error).message }, 'fx backfill: нет курса и нет предыдущего — день пропущен');
    }
    await sleep(120);                         // не долбить сайт НБК
  }
  log.info({ days, filled, carried }, 'fx backfill done');
  return { filled, carried };
}

/** Ежедневный цикл: курсы НБК на сегодня (все валюты) → er-api (несущий набор) → carry-forward. */
async function runFxCycle(): Promise<void> {
  const ymd = almatyYmd(0);
  try {
    const rates = await fetchNbkRates(ymd);
    await upsertFxRates(ymd, rates, 'nbk');
    log.info({ ymd, currencies: rates.size, usd: rates.get('USD') }, 'fx: курсы НБК записаны');
  } catch (e1) {
    log.warn({ ymd, err: (e1 as Error).message }, 'fx: НБК недоступен, пробую er-api');
    try {
      const rates = await fetchErApiRates();
      await upsertFxRates(ymd, rates, 'er-api');
      log.info({ ymd, usd: rates.get('USD') }, 'fx: курсы er-api записаны (fallback)');
    } catch (e2) {
      // Перенос вчерашних курсов (все валюты последнего дня).
      const lastDay = await prisma.fxRate.findFirst({ orderBy: { date: 'desc' } });
      if (lastDay) {
        const prev = await prisma.fxRate.findMany({ where: { date: lastDay.date } });
        await upsertFxRates(ymd, new Map(prev.map((r) => [r.currency, r.toKzt])), 'fallback');
        log.warn({ ymd, currencies: prev.length }, 'fx: перенёс вчерашние курсы');
      } else log.error({ ymd, err: (e2 as Error).message }, 'fx: курс не записан — нет источника и нет истории');
    }
  }
  beat('fx-rate');
}

function msUntilNextUtcHour(hourUtc: number): number {
  const now = new Date();
  const next = new Date(now);
  next.setUTCHours(hourUtc, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

let fxTimer: NodeJS.Timeout | null = null;

export function startFxRate(): void {
  if (!ENABLED) { log.info('fx-rate disabled by env'); return; }
  // Разовый бэкфилл истории через 30с после старта (не мешаем listen).
  setTimeout(() => backfillFxRates().catch((e) => log.warn({ err: (e as Error).message }, 'fx backfill failed')), 30000);
  // Ежедневно в 01:00 Almaty (= 20:00 UTC).
  const schedule = () => {
    fxTimer = setTimeout(() => { runFxCycle().catch((e) => log.warn({ err: (e as Error).message }, 'fx cycle failed')).finally(schedule); }, msUntilNextUtcHour(FX_HOUR_UTC));
    if (fxTimer.unref) fxTimer.unref();
  };
  schedule();
  log.info('fx-rate cron scheduled (01:00 Almaty)');
}

export function stopFxRate(): void {
  if (fxTimer) { clearTimeout(fxTimer); fxTimer = null; }
}
