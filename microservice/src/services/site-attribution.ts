// Правило «Сайт» для WhatsApp-переписок (метка источника, миграция 036). Переписка началась после
// заявки с сайта клиента → помечается source=site с кампанией из UTM, а не уходит в «Органику».
// ОДНА функция для обоих резолверов (bitrix-site-resolver, amo-site-resolver) — по AGENTS.md п.4:
// админка, «Продажи» и сводки обязаны сходиться в одни и те же цифры. ТОЛЬКО ЧТЕНИЕ источников.

export interface SiteLead {
  /** Когда заявку завели в CRM клиента. */
  createdAt: Date | null;
  /** UTM_SOURCE сделки/лида, как лежит в CRM (регистр и пробелы не важны). */
  utmSource: string | null;
  utmCampaign: string | null;
  /** Откуда заявка без UTM: Bitrix SOURCE_ID ('WEB'), amo source ('site'). */
  sourceId?: string | null;
  /** Название источника в CRM клиента (Bitrix crm.status SOURCE). Есть — решает оно, а не код: клиенты
   *  переименовывают стандартные источники (у Финконсалта WEB = «Электронная почта», а формы сайта —
   *  свои источники «Форма на сайте (…)»). */
  sourceName?: string | null;
}

export interface SiteMatch { siteSource: string; siteCampaign: string | null }

/** Окно: заявку завели не раньше чем за 14 дней до первого сообщения и не позже часа после него. */
const BEFORE_MS = 14 * 86_400_000;
const AFTER_MS = 3_600_000;

/** UTM-источники рекламы Meta/WhatsApp: это не сайт, метку не ставим. */
const META_SOURCES = new Set(['facebook', 'fb', 'instagram', 'ig', 'meta', 'whatsapp', 'wa']);
/** Заявка с сайта без UTM: источник «сайт» у Bitrix (SOURCE_ID) и amo. */
const SITE_SOURCE_IDS = new Set(['site', 'web']);

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

/** Название источника CRM означает сайт: «Форма на сайте», «Звонок с сайта», «Лендинг»… Мессенджеры и
 *  соцсети с похожими словами не считаются. */
export function isSiteSourceName(name: string | null | undefined): boolean {
  const n = norm(name);
  if (!n) return false;
  if (/whats|wapi|tgapi|telegram|instagram|insta\b|почт|e-?mail/.test(n)) return false;
  return /сайт|site|лендинг|landing|веб-?форм|web-?form/.test(n);
}

/**
 * Метка «Сайт» — единственное правило. Переписка подходит, только если она БЕЗ прямой рекламы
 * (sourceAdId) и без клика (ctwaClid): рекламные размечаются своим правилом и сюда не попадают.
 * Дальше: у номера есть заявка в CRM из окна (−14 дней … +1 час от первого сообщения), и в ней
 *   - utm_source непустой и не из Meta/WhatsApp → siteSource = utm_source;
 *   - utm_source пустой, но заявка заведена как «сайт» → siteSource = 'site'.
 * Из подходящих берётся САМАЯ РАННЯЯ заявка; её utm_campaign становится кампанией (или null).
 * Ничего не подошло → null (siteSource остаётся NULL = «не с сайта»).
 */
export function siteMatch(
  conv: { firstMessageAt: Date | null; sourceAdId: string | null; ctwaClid: string | null },
  leads: SiteLead[],
): SiteMatch | null {
  if (conv.sourceAdId || conv.ctwaClid || !conv.firstMessageAt) return null;
  const t0 = conv.firstMessageAt.getTime();
  const lo = t0 - BEFORE_MS;
  const hi = t0 + AFTER_MS;

  let best: { at: number; source: string; campaign: string | null } | null = null;
  for (const l of leads) {
    if (!l.createdAt) continue;
    const at = l.createdAt.getTime();
    if (at < lo || at > hi) continue;
    const utm = norm(l.utmSource);
    const named = l.sourceName != null && l.sourceName !== '';
    const bySource = named ? isSiteSourceName(l.sourceName) : SITE_SOURCE_IDS.has(norm(l.sourceId));
    const source = utm
      ? (META_SOURCES.has(utm) ? null : utm)
      : (bySource ? 'site' : null);
    if (!source) continue;
    // Кампания: utm_campaign; без него — название формы («Форма на сайте (курс …)»), оно и есть «откуда»
    const campaign = (l.utmCampaign ?? '').trim() || (named && bySource ? String(l.sourceName).trim() : '') || null;
    if (!best || at < best.at) best = { at, source, campaign };
  }
  return best ? { siteSource: best.source, siteCampaign: best.campaign } : null;
}
