// Рендер ежедневного отчёта РОПу в HTML для Telegram + оркестратор buildReport.
// Формат: фиксированный шаблон, в который подставляются переменные из report-data (никакого LLM).

import { collectReport, resolveWindow, type ReportData, type ReportWindow, type ReportKind } from './report-data.ts';

const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MONTHS_NOM = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]!));
}
function fmtMoney(kzt: number): string {
  return Math.round(kzt).toLocaleString('ru-RU') + ' ₸';
}

/** Заголовок периода: daily → «8 июля»; weekly → «1 — 7 июля»; monthly → «июль 2026». */
function fmtDate(win: ReportWindow): string {
  const [fy, fm, fd] = win.fromStr.split('-').map(Number);
  if (win.kind === 'daily') return `${fd} ${MONTHS_GEN[fm - 1]}`;
  if (win.kind === 'monthly') return `${MONTHS_NOM[fm - 1]} ${fy}`;
  const [ty, tm, td] = win.toStr.split('-').map(Number);
  const left = fy === ty ? `${fd} ${MONTHS_GEN[fm - 1]}` : `${fd} ${MONTHS_GEN[fm - 1]} ${fy}`;
  return `${left} — ${td} ${MONTHS_GEN[tm - 1]} ${ty}`;
}
function trendLabel(kind: ReportKind): string {
  return kind === 'monthly' ? 'прошлым месяцем' : 'прошлой неделей';
}

/** Салон (Altegio): язык «записались / пришли», без amo-каналов — все заявки из WhatsApp. Числа —
 *  по заявкам периода («из них»), как на дашборде: запись и визит часто бывают позже. */
/** Период начался раньше «начала аналитики» — та же оговорка, что на дашборде. */
function sinceNote(win: ReportWindow, d: ReportData): string {
  if (!d.analyticsSince || win.fromStr >= d.analyticsSince) return '';
  const day = d.analyticsSince.split('-').reverse().join('.');
  return `\n⚠️ Аналитика с ${day}: данные до этой даты неполные.`;
}

/** Склонение по числу: plural(1,'заявка','заявки','заявок') → заявка; 2 → заявки; 5 → заявок. */
function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function renderSalon(tenantName: string, win: ReportWindow, d: ReportData): string {
  const s = d.salon!;
  const head = `📊 <b>${escapeHtml(tenantName)} · ${fmtDate(win)}</b>` + sinceNote(win, d);

  const verbIdx = (n: number) => (n % 10 === 1 && n % 100 !== 11 ? 0 : 1);
  const funnel = `💸 ${fmtMoney(d.spendKzt)} → ${d.total} ${plural(d.total, 'заявка', 'заявки', 'заявок')}`
    + ` → ${d.qualified} ${['записался', 'записались'][verbIdx(d.qualified)]}`
    + ` → ${d.sales} ${['пришёл', 'пришли'][verbIdx(d.sales)]}`;

  const money = `💰 Выручка ${fmtMoney(s.revenue)} · заявка ${fmtMoney(d.cplLead)}`
    + (d.cplQual > 0 ? ` · запись ${fmtMoney(d.cplQual)}` : '');

  const waiting = [
    s.awaiting > 0 ? `ждут визита ${s.awaiting}` : '',
    s.noShow > 0 ? `не пришли ${s.noShow}` : '',
    s.cancelled > 0 ? `отменили ${s.cancelled}` : '',
  ].filter(Boolean).join(' · ');
  const status = waiting ? `⏳ ${waiting[0].toUpperCase()}${waiting.slice(1)}` : '';

  const adLabel = (a: ReportData['topAds'][number]) =>
    a.url ? `<a href="${a.url}">${escapeHtml(a.name)}</a>` : escapeHtml(a.name);
  const adQuals = (a: ReportData['topAds'][number]) => `${a.quals} ${plural(a.quals, 'запись', 'записи', 'записей')}`;
  // Одинаковые названия у разных объявлений (копии) склеиваем: «Окрашивание 39 тыс 3» дважды в топе
  // клиент прочтёт как ошибку отчёта.
  const ads: ReportData['topAds'] = [];
  for (const a of d.topAds) { const m = ads.find((x) => x.name === a.name); if (m) m.quals += a.quals; else ads.push({ ...a }); }
  ads.sort((x, y) => y.quals - x.quals);
  let topAds = '';
  if (ads.length) {
    topAds = win.kind === 'daily'
      ? `🏆 ${adLabel(ads[0])} — ${adQuals(ads[0])}`
      : ['🏆 <b>Лучшие объявления</b>',
         ...ads.slice(0, 3).map((a, i) => `${i + 1}. ${adLabel(a)} — ${adQuals(a)}`)].join('\n');
  }

  let trend = '';
  if (d.trend) {
    const dl = d.trend.leadsDeltaPct;
    const delta = dl > 0 ? `+${dl}%` : dl < 0 ? `\u2212${Math.abs(dl)}%` : '0%';
    const to = win.kind === 'monthly' ? 'прошлому месяцу' : 'прошлой неделе';
    trend = `📈 К ${to}: заявки ${delta} · запись ${d.trend.qualPctPrev}% → ${d.trend.qualPctCur}%`;
  }

  const body = [funnel, money, status].filter(Boolean).join('\n');
  return [head + '\n' + body, topAds, trend].filter(Boolean).join('\n\n');
}

export function renderReport(tenantName: string, win: ReportWindow, d: ReportData): string {
  if (d.salon) return renderSalon(tenantName, win, d);
  const banner = d.crmStale
    ? '\n⚠️ <b>Синхронизация с amoCRM временно недоступна</b> — квалы не обновляются, досчитаем после восстановления. Расход и заявки актуальны.'
    : '';
  const head = `📊 <b>Лиды за ${fmtDate(win)}</b>` + banner + sinceNote(win, d);

  const summary = `Пришло ${d.total} · квал ${d.qualified} (${d.qualPct}%) · продаж ${d.sales}\n`
    + `В работе ${d.inWork} · не дошли до квала ${d.notReachedQual}`;

  const channels = ['📥 <b>По каналам</b> (заявки → квал → % квал)',
    ...d.channels.map((c) => `• ${c.label}: ${c.leads} → ${c.quals} → ${c.pct}%`)].join('\n');

  const topAds = d.topAds.length
    ? ['🏆 <b>Объявления, что дают квал</b>',
       ...d.topAds.map((a, i) => {
         const label = a.url ? `<a href="${a.url}">${escapeHtml(a.name)}</a>` : escapeHtml(a.name);
         return `${i + 1}. ${label} — ${a.quals} квал`;
       })].join('\n')
    : '';

  const trend = d.trend
    ? `📈 <b>По сравнению с ${trendLabel(win.kind)}</b>\n`
      + `Заявки ${d.trend.leadsDeltaPct >= 0 ? 'увеличились' : 'снизились'} на ${Math.abs(d.trend.leadsDeltaPct)}%`
      + ` · квалы ${d.trend.qualPctCur >= d.trend.qualPctPrev ? '↑' : '↓'} с ${d.trend.qualPctPrev}% до ${d.trend.qualPctCur}%`
    : '';

  const spravka = `💰 Справочно: расход ${fmtMoney(d.spendKzt)} · заявка ${fmtMoney(d.cplLead)} · квал ${fmtMoney(d.cplQual)}`;

  return [head, summary, channels, topAds, trend, spravka].filter(Boolean).join('\n\n');
}

/** Оркестратор: окно → сбор → рендер. */
export async function buildReport(tenantId: string, tenantName: string, kind: ReportKind): Promise<string> {
  const win = resolveWindow(kind);
  const data = await collectReport(tenantId, win);
  return renderReport(tenantName, win, data);
}
