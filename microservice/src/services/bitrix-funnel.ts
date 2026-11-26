// Funnel для Bitrix-тенантов (аналог tenant-quiz + tenant-tiktok-funnel, но сделки из Bitrix).
// Матч атрибуции — по UTM (как у Amo): site → ad_id по FB-карте имён; tiktok → по utm_campaign.
// Квал/продажа — через classifyDeal (семантика стадий Bitrix + сохранённый маппинг).

import { prisma } from '../lib/prisma.ts';
import { logger } from '../lib/logger.ts';
import { createBitrixAdapter } from '../connectors/bitrix-adapter.ts';
import { classifyDeal } from '../connectors/stage-suggest.ts';
import { fetchAdNameMap } from './tenant-fb.ts';
import { contactAdMapFromConversations, attachAdByPhone } from './bitrix-phone-attr.ts';
import { almatyDayString } from '../lib/date-window.ts';
import { getFxRates } from '../jobs/fx-rate.ts';
import { isSiteSourceName } from './site-attribution.ts';
import { emptySummary, finishSummary, kztRate, lostReasonsOf, pipelineCutOf, tilesOf } from './crm-parity.ts';
import type { QuizAgg } from './tenant-quiz.ts';
import type { TtAgg } from './tenant-tiktok-funnel.ts';
import type { CrmDeal, CrmPipeline, SavedStageConfig } from '../connectors/types.ts';

const log = logger.child({ component: 'bitrix-funnel' });
const norm = (s: any) => String(s ?? '').trim().toLowerCase();

/** Источник заявки — ПО МЕТКЕ, а не по тому, нашлось ли объявление. Сделка с utm_source=fb, чьё
 *  объявление лежит в нерасшаренном кабинете, — это лид с Facebook без привязки к объявлению, а не
 *  «без метки»: метка на месте, нет доступа к кабинету. Свалить такую в untagged — значит отправить
 *  чинить несуществующую проблему с UTM. «Без метки» — только когда utm_source реально пуст. */
export function sourceBucket(utmSource: unknown): 'facebook' | 'tiktok' | 'untagged' {
  const s = norm(utmSource);
  if (/tiktok/.test(s)) return 'tiktok';
  return s ? 'facebook' : 'untagged';
}

/** UTM-метка несёт сам ad_id ({{ad.id}} в шаблоне) → матчим по нему: id надёжнее имени (не ломается
 *  переименованием объявления и не требует, чтобы текст метки совпал с названием в кабинете).
 *  Берём только id, реально существующие в кабинетах тенанта — чужой/мусорный id не притянет сделку. */
export function adIdFromUtm(maps: { ids: Set<string> }, utm: Record<string, any>): string | null {
  for (const v of [utm.utm_term, utm.utm_content, utm.utm_campaign]) {
    const s = String(v ?? '').trim();
    if (/^\d{6,}$/.test(s) && maps.ids.has(s)) return s;
  }
  return null;
}

/** Общий контекст: адаптер, воронки, сохранённый маппинг этапов (строковые id), сделки за период. */
async function loadContextUncached(tenantId: string, from: string, to: string) {
  const adapter = await createBitrixAdapter(tenantId);
  // Поле причины отказа (per-tenant): если задано — тянем его в сделки и резолвим enum→текст.
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { bitrixLossReasonField: true } });
  const reasonField = tenant?.bitrixLossReasonField || null;
  const pipelines = await adapter.fetchPipelines();
  const pipeById = new Map<string, CrmPipeline>(pipelines.map((p) => [p.id, p]));
  const cfgs = await prisma.amoPipelineConfig.findMany({ where: { tenantId } });
  const cfgById = new Map<string, SavedStageConfig>();
  for (const c of cfgs) cfgById.set(String(c.pipelineId), {
    pipelineId: String(c.pipelineId),
    qualifiedStatusIds: ((c.qualifiedStatusIds as any[]) || []).map(String),
    wonStatusId: c.wonStatusId != null ? String(c.wonStatusId) : null,
    lossStatusId: c.lossStatusId != null ? String(c.lossStatusId) : null,
    saleStatusId: c.saleStatusId ?? null,
    trackedStageIds: ((c.trackedStageIds as any[]) || []).map(String),
  });

  // Считаем ТОЛЬКО продажные воронки. Маркер «воронка считается» = в ней выбран квал-этап: у
  // Радара из 9 воронок продажные две, а HR / подрядчики / НПС к рекламе отношения не имеют и в
  // «Заявки CRM» попадать не должны. Фильтруем ЗДЕСЬ, потому что loadContext — единственный вход для
  // всех четырёх потребителей (site funnel, crm leads, untagged, tiktok). Отфильтруй мы только в
  // countBitrixLeads — site funnel увидел бы больше сделок, чем crm.byAd, остаток в crm-rows.js ушёл
  // бы в минус и сверка заорала бы про «над-атрибуцию» с ложным диагнозом.
  const counted = countedPipelines(cfgById);
  const all = await adapter.fetchDeals(from, to, reasonField ?? undefined);
  let deals = counted.size ? all.filter((d) => counted.has(d.pipelineId)) : all;
  if (counted.size && deals.length !== all.length) {
    // Молчать нельзя: снятие последней галки выкидывает целую воронку из дашборда, и «Заявки CRM»
    // падают без объяснения на экране — клиент прочитает это как потерю данных.
    log.info({ tenantId, from, to, counted: [...counted], skippedDeals: all.length - deals.length },
      'bitrix: считаем только размеченные воронки');
  }

  // ТОЛЬКО СВОЙ КАБИНЕТ. Сделка с рекламной меткой, чьё объявление не найдено ни в одном из
  // подключённых кабинетов тенанта, — это чужая реклама (у Радара кабинет забанили в июле, метки
  // на его объявления остались). Показывать её в дашборде своего кабинета бессмысленно: расхода по
  // ней нет, управлять ею нельзя, а строка «объявление не определено» на 221 заявку перетягивала
  // на себя внимание и ломала восприятие цифр.
  // Пустая карта — НЕ повод фильтровать. Она бывает пустой штатно и БЕЗ ошибки: у тенанта ещё не
  // задан ни один ad-кабинет (tenant-fb.ts getFbAdAccounts вернёт [], цикл не выполнится). Тогда
  // «своих» объявлений мы не знаем ВООБЩЕ, и фильтр выкинул бы ВСЕ заявки с метками — дашборд
  // молча показал бы ноль заявок с рекламы. Не знаем своих объявлений → не судим, чьи чужие.
  // Дефолт пустой структурой, а не null: maps теперь ВОЗВРАЩАЕТСЯ потребителям (byAd), а они читают
  // maps.triple/.single без null-гарда. Пустая карта (fetch упал / нет кабинета) = ids.size 0 →
  // keepOwnAccountDeals не фильтрует (как при null), атрибуции нет — поведение прежнее.
  let maps = await fetchAdNameMap(tenantId).catch(() => null)
    ?? { ids: new Set<string>(), triple: {} as Record<string, string>, pair: {} as Record<string, string>, single: {} as Record<string, string>, byId: {} as Record<string, { campaign: string; adset: string; ad: string }> };

  // ПРИВЯЗКА ПО ТЕЛЕФОНУ (материализованная). Сделки БЕЗ UTM-метки сшиваем с FB-объявлением через
  // WhatsApp-переписку. Дорогой резолв телефон→контакт делает ФОНОМ jobs/bitrix-contact-resolver и
  // пишет conversations.bitrixContactId. Здесь только ЧИТАЕМ готовое: строим contactId→ad_id и
  // обогащаем без-меточные сделки по CONTACT_ID. Живых запросов в Bitrix на горячем пути НЕТ.
  // Дополнение, не замена: сделки С меткой не трогаем; matched-объявления — свои (переписка с нашей
  // FB-рекламы), добавляем в maps.ids для keepOwnAccountDeals. Гейт maps.ids.size: без реальной
  // FB-карты augment включил бы фильтрацию и уронил легит FB-сделки при транзиентном сбое карты.
  // Кто был без метки ДО привязки: после неё у совпавших появится utm_source=facebook, и отличить
  // «рекламу из WhatsApp» от «сайта» можно будет только по этому снимку (сверка с CRM, crmSummary).
  const untaggedBefore = new Set(deals.filter((d) => !norm(d.utm.utm_source)).map((d) => d.id));
  try {
    if (maps.ids.size && deals.some((d) => !norm(d.utm.utm_source) && d.contactId)) {
      const convs = await prisma.conversation.findMany({
        where: { tenantId, bitrixContactId: { not: null }, sourceAdId: { not: null } },
        select: { bitrixContactId: true, sourceAdId: true },
        orderBy: { firstMessageAt: 'desc' },
      });
      const contactAdMap = contactAdMapFromConversations(convs);
      if (contactAdMap.size) {
        const matched = attachAdByPhone(deals, contactAdMap);
        if (matched.size) maps = { ...maps, ids: new Set([...maps.ids, ...matched]) };
        if (matched.size) log.info({ tenantId, from, to, phoneMatched: matched.size, links: contactAdMap.size },
          'bitrix: сделки привязаны к рекламе по сохранённой связи (телефон→контакт)');
      }
    }
  } catch (e) {
    log.warn({ tenantId, err: (e as Error).message }, 'bitrix: привязка по телефону не применилась — сделки без UTM в остаток, как раньше');
  }

  // «Сверка с CRM» берёт ВСЕ сделки считаемых воронок, ещё до фильтров «свой кабинет» и «только
  // реклама»: по решению владельца 23.10 это отдельный взгляд «что вообще есть в CRM», с «без метки».
  // Остальные метрики дашборда по-прежнему считаются по deals ниже.
  const pool = deals;
  // siteDealIds — сделки корзины «Сайт» в crmSummary: источник называется как сайт («Форма на
  // сайте…»). По НАЗВАНИЮ, а не по коду SOURCE_ID: у Финконсалта код WEB называется «Электронная
  // почта». Сбой чтения названий — пустая карта, метки «Сайт» по источнику просто нет, не падаем.
  let sourceNames = new Map<string, string>();
  if (adapter.fetchSourceNames) {
    try { sourceNames = await adapter.fetchSourceNames(); }
    catch (e) { log.warn({ tenantId, err: (e as Error).message }, 'bitrix: названия источников недоступны — метка «Сайт» по источнику не применяется'); }
  }
  const siteDealIds = new Set(pool.filter((d) => d.sourceId != null && isSiteSourceName(sourceNames.get(d.sourceId))).map((d) => d.id));
  // waDealIds — сделки корзины «WhatsApp» в crmSummary. Одного untaggedBefore мало: фоновая
  // jobs/bitrix-utm-writeback сама ставит utm_source=facebook в привязанные по телефону сделки,
  // и при следующей загрузке они уже с меткой — уезжали бы в «Сайт».
  const waDealIds = new Set(pool.filter((d) => untaggedBefore.has(d.id) && norm(d.utm.utm_source)).map((d) => d.id));
  // Добираем сделки контакта из рекламной переписки: siteSource IS NULL (переписки с меткой сайта —
  // настоящие сайтовые лиды), а сделка создана не раньше первого сообщения −10 минут (сделка,
  // заведённая до рекламной переписки, к этой рекламе не относится). Сбой запроса не роняет загрузку.
  try {
    const convs = await prisma.conversation.findMany({
      where: { tenantId, bitrixContactId: { not: null }, sourceAdId: { not: null }, siteSource: null },
      select: { bitrixContactId: true, firstMessageAt: true },
    });
    const firstByContact = new Map<string, number>(); // контакт → самое раннее firstMessageAt, сек
    for (const c of convs) {
      if (!c.bitrixContactId || !c.firstMessageAt) continue;
      const t = +c.firstMessageAt / 1000;
      const prev = firstByContact.get(c.bitrixContactId);
      if (prev == null || t < prev) firstByContact.set(c.bitrixContactId, t);
    }
    for (const d of pool) {
      const first = d.contactId ? firstByContact.get(d.contactId) : undefined;
      if (d.createdAt != null && first != null && d.createdAt >= first - 600) waDealIds.add(d.id);
    }
  } catch (e) {
    log.warn({ tenantId, err: (e as Error).message },
      'bitrix: рекламные переписки недоступны — WhatsApp в сверке считаем только по untagged-снимку, как раньше');
  }

  // Выручка в тенге. OPPORTUNITY лежит в валюте САМОЙ сделки (CURRENCY_ID), не портала: сделка в USD
  // без конвертации ложилась бы в тенговую сумму как «100 ₸». Курс — на день СОЗДАНИЯ сделки (вся
  // Bitrix-выручка считается когортой по дате создания). Курсы читаем только если есть не-тенговая
  // сделка: у тенгового портала (Радар, Карго) лишних запросов в БД нет и цифры не меняются.
  const foreign = pool.some((d) => d.currency && d.currency.toUpperCase() !== 'KZT');
  const fx = foreign ? await getFxRates(from, to) : new Map<string, Map<string, number>>();
  const rateOf = (d: CrmDeal) => kztRate(fx, d.createdAt ? almatyDayString(d.createdAt) : to, d.currency);
  const noRate = new Set(pool.filter((d) => rateOf(d) === null).map((d) => String(d.currency)));
  if (noRate.size) {
    log.warn({ tenantId, from, to, currencies: [...noRate] },
      'bitrix: нет курса валюты сделок в fx_rate — считаю 1:1, выручка по ним неточна');
  }
  const kztOf = (d: CrmDeal): number => (Number(d.price) || 0) * (rateOf(d) ?? 1);

  const before = deals.length;
  deals = keepOwnAccountDeals(deals, maps);
  if (before !== deals.length) {
    log.info({ tenantId, from, to, foreignDeals: before - deals.length },
      'bitrix: заявки с рекламой ЧУЖИХ кабинетов исключены (показываем только свои)');
  }

  // ТОЛЬКО РЕКЛАМНЫЕ ЗАЯВКИ. Решение владельца: строка «Без метки (не привязано к рекламе)» в
  // дашборде не нужна. Это органика, прямые обращения и звонки — трафик реальный, но к рекламе
  // отношения не имеет и управлять им из рекламного кабинета нельзя, а строка на сотню заявок
  // перетягивала внимание в отчёте, который читают ради решений по объявлениям.
  // Убираем НА СЕРВЕРЕ, а не прячем строку на фронте: иначе KPI («Заявки CRM») считал бы их,
  // а сумма строк — нет, и сверка Σ строк === CRM развалилась бы с ложным «над-атрибуция».
  const withTag = deals.filter((d) => !!norm(d.utm.utm_source));
  if (withTag.length !== deals.length) {
    log.info({ tenantId, from, to, untaggedDeals: deals.length - withTag.length },
      'bitrix: заявки БЕЗ рекламной метки исключены (органика/прямые — по решению владельца)');
  }
  deals = withTag;

  // Исторический квал: лиды, ДОХОДИВШИЕ до квал-этапа, даже если сейчас лежат в отказе.
  // История не критична для работы дашборда — если портал её не отдал, считаем по текущему этапу
  // (как раньше) и говорим об этом в логе, а не роняем весь запрос ради «приятного дополнения».
  const { everQual, reached } = await loadHistory(adapter, pipeById, cfgById, from, to)
    .catch((e) => {
      log.warn({ tenantId, from, to, err: (e as Error).message },
        'bitrix: история стадий недоступна — квал считаем по текущему этапу (занижение возможно)');
      return { everQual: new Set<string>(), reached: new Map<string, Set<string>>() };
    });
  // Карта enum id → текст причины отказа для настроенного поля. Одна сделка = один поход в
  // crm.deal.fields; недоступно/поле не enum → пустая карта (разбивку не покажем, но не падаем).
  let reasonMap: Map<string, string> | null = null;
  if (reasonField && adapter.fetchDealFields) {
    try {
      const fields = await adapter.fetchDealFields();
      const items = fields?.[reasonField]?.items;
      if (Array.isArray(items)) reasonMap = new Map(items.map((i) => [String(i.ID), i.VALUE]));
    } catch (e) {
      log.warn({ tenantId, reasonField, err: (e as Error).message }, 'bitrix: справочник причин отказа недоступен');
    }
  }
  // maps ВОЗВРАЩАЕМ (augmented телефон-матчем): потребители берут его вместо повторного fetch, иначе
  // byAd не увидел бы телефон-привязанные adId — они augment'ятся только здесь.
  return { pipeById, cfgById, deals, pool, waDealIds, siteDealIds, kztOf, everQual, reached, reasonField, reasonMap, maps };
}

/** Один проход по истории переходов даёт СРАЗУ две вещи (второй поход в портал не нужен):
 *  everQual — сделки, побывавшие на квал-этапе или дальше (правило «был квал — квал навсегда»);
 *  reached  — по каждому ОТСЛЕЖИВАЕМОМУ этапу набор сделок, которые до него дошли (колонки дашборда).
 *
 *  «Дошло до этапа», а не «стоит на нём сейчас»: сделка, ушедшая дальше, этап всё равно проходила,
 *  и для оценки креатива важна именно конверсия по воронке (10 заявок → 5 встреч → 2 КП).
 *  Отказ квалом не делает (kind==='loss' пропускаем) — иначе любая закрытая сделка считалась бы
 *  качественной. Зеркалит amo-qual.ts:102-104. Но САМ отказ как отслеживаемый этап считается: клиент
 *  вправе вывести колонку «Сделка провалена» и смотреть, какой креатив льёт мусор. */
async function loadHistory(
  adapter: Awaited<ReturnType<typeof createBitrixAdapter>>,
  pipeById: Map<string, CrmPipeline>,
  cfgById: Map<string, SavedStageConfig>,
  from: string,
  to: string,
): Promise<{ everQual: Set<string>; reached: Map<string, Set<string>> }> {
  const everQual = new Set<string>();
  const reached = new Map<string, Set<string>>();
  if (!adapter.fetchStageHistory) return { everQual, reached };

  const tracked = new Set<string>();
  for (const c of cfgById.values()) for (const id of trackedOf(c)) tracked.add(id);

  // Тянем историю ТОЛЬКО по нужным стадиям: квал-порог и дальше (не отказ) + отслеживаемые. Цикл
  // ниже всё равно учитывает лишь их, так что это чистая оптимизация — у Карго режет 23 560 → 2 146.
  const relevant = new Set<string>(tracked);
  for (const [pid, cfg] of cfgById) {
    const pipe = pipeById.get(pid);
    if (!pipe) continue;
    const qualSort = qualThreshold(pipe, cfg);
    if (qualSort != null) for (const s of pipe.statuses) if (s.kind !== 'loss' && s.sort >= qualSort) relevant.add(s.id);
  }

  const events = await adapter.fetchStageHistory(from, to, relevant.size ? [...relevant] : undefined);
  for (const e of events) {
    const pipe = pipeById.get(e.pipelineId);
    const cfg = cfgById.get(e.pipelineId);
    if (!pipe || !cfg) continue;                       // воронка не размечена — не считаем
    if (tracked.has(e.statusId)) {
      let set = reached.get(e.statusId);
      if (!set) reached.set(e.statusId, set = new Set());
      set.add(e.dealId);
    }
    const st = pipe.statuses.find((s) => s.id === e.statusId);
    if (!st || st.kind === 'loss') continue;
    const qualSort = qualThreshold(pipe, cfg);
    if (qualSort != null && st.sort >= qualSort) everQual.add(e.dealId);
  }
  return { everQual, reached };
}

/** Метка Facebook/Meta. Тот же набор, что у amo-пути (crm-leads.ts FB_UTM), чтобы обе CRM
 *  одинаково понимали, какая заявка «фейсбучная». Instagram — тоже Meta-реклама. */
function isFbSource(src: string): boolean {
  return ['facebook', 'fb', 'ig', 'instagram', 'meta', 'an', 'msg'].includes(src);
}

/** Оставить только сделки СВОЕГО рекламного кабинета.
 *
 *  Сделка с рекламной меткой, чьё объявление не найдено ни в одном подключённом кабинете, — чужая
 *  реклама (у Радара кабинет забанили, метки на его объявления остались в сделках). Расхода по ней
 *  нет, управлять нельзя — в дашборде своего кабинета ей не место.
 *
 *  БЕЗ КАРТЫ НЕ ФИЛЬТРУЕМ. Карта бывает пустой ШТАТНО и без ошибки: у тенанта ещё не задан ни один
 *  ad-кабинет (getFbAdAccounts вернёт [], цикл в fetchAdNameMap не выполнится). Не зная СВОИХ
 *  объявлений, отфильтровать «чужие» невозможно — иначе выкинем ВСЕ заявки с метками и молча
 *  обнулим дашборд клиенту, который просто ещё не добавил кабинет.
 *
 *  Сделки БЕЗ метки и tiktok не трогаем: это не чужой кабинет, а органика и другой канал. */
export function keepOwnAccountDeals<T extends { utm: Record<string, any> }>(
  deals: T[],
  maps: { ids: Set<string>; triple: Record<string, string>; pair: Record<string, string>; single: Record<string, string> } | null,
): T[] {
  if (!maps || !maps.ids.size) return deals;
  return deals.filter((d) => {
    const src = norm(d.utm.utm_source);
    // Судим ТОЛЬКО Facebook-метки: карта объявлений у нас именно facebook'овая, и «не нашлось в
    // карте» означает «чужой FB-кабинет» лишь для fb/ig. Заявка с google/yandex/vk/email в карте
    // не найдётся НИКОГДА — под старым условием весь не-FB платный трафик молча исчезал бы из
    // «Заявок CRM» у клиента, который крутит не только Facebook.
    if (!isFbSource(src)) return true;
    return !!adIdFromUtm(maps, d.utm)
      || !!maps.triple[`${norm(d.utm.utm_campaign)}||${norm(d.utm.utm_term)}||${norm(d.utm.utm_content)}`]
      || !!maps.pair[`${norm(d.utm.utm_campaign)}||${norm(d.utm.utm_content)}`]
      || !!maps.single[norm(d.utm.utm_content)];
  });
}

/** Отслеживаемые этапы воронки (те, что клиент вывел колонками). */
export function trackedOf(cfg: SavedStageConfig): string[] {
  return (cfg.trackedStageIds || []).map(String).filter(Boolean);
}

/** Порог квала воронки = минимальный sort среди отмеченных этапов (те же правила, что в classifyDeal). */
function qualThreshold(pipe: CrmPipeline, cfg: SavedStageConfig): number | null {
  const sorts = cfg.qualifiedStatusIds
    .map((id) => pipe.statuses.find((s) => s.id === id)?.sort)
    .filter((s): s is number => typeof s === 'number');
  return sorts.length ? Math.min(...sorts) : null;
}

/** Воронки, которые участвуют в метриках: те, где выбран квал-этап. Пусто (никто ничего не выбрал)
 *  → считаем ВСЕ: иначе новый клиент до первой настройки видел бы пустой дашборд вместо данных. */
export function countedPipelines(cfgById: Map<string, SavedStageConfig>): Set<string> {
  return new Set([...cfgById].filter(([, c]) => c.qualifiedStatusIds.length > 0).map(([id]) => id));
}

// Схлопывание одинаковых запросов. Один рендер дашборда бьёт по ТРЁМ эндпоинтам (crm-leads,
// quiz-funnel, tiktok-funnel), и каждый независимо тянул из Bitrix весь период заново: ~30 запросов
// в портал вместо ~10, при том что у Bitrix-адаптера нет ни троттла, ни ретраев (у amo — есть,
// написаны после реального бана). Ключ — (тенант, период): три параллельных вызова разделят ОДИН
// поход в Bitrix (промис кладём в кеш ДО await), повторный рендер в пределах TTL сходит бесплатно.
// Ошибку не кешируем — иначе одна сетевая икота залипла бы на всё окно.
type Ctx = Awaited<ReturnType<typeof loadContextUncached>>;
// 35 минут, с запасом перекрывают 30-минутный интервал cache-refresh: крон прогревает контекст под
// дефолтное окно дашборда, и заход пользователя попадает в ТЁПЛЫЙ кэш вместо живого pull.
// Зачем: у крупного клиента (Финконсалт, 3300+ сделок за 30 дней) живой расчёт занимает 20-45с, и
// дашборд выглядит зависшим — пользователь закрывает вкладку, не дождавшись. Прежние 60с не
// переживали даже одного цикла крона, поэтому почти каждый заход был холодным.
// Побочно чинит рассинхрон: четыре эндпоинта одного рендера (crm-leads/site/untagged/tiktok) теперь
// гарантированно видят ОДИН снимок, а не разные (при 60с TTL он мог протухнуть посреди отрисовки).
const CTX_TTL_MS = 35 * 60_000;
const ctxCache = new Map<string, { at: number; p: Promise<Ctx> }>();

async function loadContext(tenantId: string, from: string, to: string): Promise<Ctx> {
  const key = `${tenantId}|${from}|${to}`;
  const hit = ctxCache.get(key);
  if (hit && Date.now() - hit.at < CTX_TTL_MS) return hit.p;
  const p = loadContextUncached(tenantId, from, to);
  ctxCache.set(key, { at: Date.now(), p });
  p.catch(() => ctxCache.delete(key)); // сбой не залипает в кеше
  if (ctxCache.size > 200) {           // страховка от роста при многих тенантах/окнах
    for (const [k, v] of ctxCache) if (Date.now() - v.at >= CTX_TTL_MS) ctxCache.delete(k);
  }
  return p;
}

/** Прогреть тяжёлый Bitrix-контекст (сделки + история этапов + карта объявлений) под окно дашборда.
 *  Зовёт крон cache-refresh раз в цикл; TTL кэша перекрывает интервал, поэтому пользовательский заход
 *  не ждёт живой pull. Возвращает число сделок в прогретом окне — чтобы крон мог залогировать факт. */
export async function warmBitrixContext(tenantId: string, from: string, to: string): Promise<number> {
  const ctx = await loadContext(tenantId, from, to);
  return ctx.deals.length;
}

function verdictOf(pipeById: Map<string, CrmPipeline>, cfgById: Map<string, SavedStageConfig>, d: { pipelineId: string; statusId: string; id?: string }, everQual?: Set<string>) {
  // Фолбэка `|| pipeById.get('0')` тут больше нет: он молча судил сделку неизвестной воронки по
  // стадиям воронки «Общее». Дать ничего, кроме {false,false,false}, он не мог (id стадий Bitrix
  // префиксованы воронкой — 'C3:NEW' против 'C7:NEW', совпасть не могут), зато глушил сигнал
  // «пришла сделка из воронки, которой мы не знаем» — а он нужен, чтобы доверять фильтру воронок.
  const pipe = pipeById.get(d.pipelineId);
  const cfg = cfgById.get(d.pipelineId) || { pipelineId: d.pipelineId, qualifiedStatusIds: [], wonStatusId: null, lossStatusId: null, saleStatusId: null };
  if (!pipe) return { qualified: false, won: false, loss: false };
  return classifyDeal(pipe, cfg, d.statusId, !!(d.id && everQual?.has(d.id)));
}

/** FB→сайт: агрегируем по ad_id (матч UTM против FB-карты имён). Исключаем tiktok-source. */
export async function runBitrixSiteFunnel(tenantId: string, from: string, to: string): Promise<Record<string, QuizAgg>> {
  const { pipeById, cfgById, deals, kztOf, everQual, maps } = await loadContext(tenantId, from, to);
  const acc: Record<string, QuizAgg> = {};
  let matched = 0;
  for (const d of deals) {
    const source = norm(d.utm.utm_source);
    if (/tiktok/.test(source)) continue; // tiktok — отдельный funnel
    const campaign = norm(d.utm.utm_campaign), term = norm(d.utm.utm_term), content = norm(d.utm.utm_content);
    if (!content && !campaign) continue;
    const adId = adIdFromUtm(maps, d.utm)
      || maps.triple[`${campaign}||${term}||${content}`] || maps.pair[`${campaign}||${content}`] || maps.single[content];
    if (!adId) continue;
    matched++;
    const v = verdictOf(pipeById, cfgById, d, everQual);
    const a = (acc[adId] ||= { leads: 0, qualified: 0, sales: 0, revenue: 0 });
    a.leads++;
    if (v.qualified) a.qualified++;
    if (v.won) { a.sales++; a.revenue += kztOf(d); }
  }
  log.info({ tenantId, from, to, deals: deals.length, matched, ads: Object.keys(acc).length }, 'bitrix site funnel');
  return acc;
}

/** Заявки CRM для Bitrix-тенанта — в контракте countCrmLeads (amo-путь), чтобы дашборд считал их
 *  тем же кодом. Без этого метрика у Bitrix-клиента не имела источника вообще: crm_leads наполняет
 *  только amo-конвейер (для Bitrix туда никто не пишет), /api/tenant/funnel считает по WhatsApp-
 *  перепискам, а leads из quiz-funnel мердж отбрасывает (у amo лиды уже в crm-leads → двойной счёт).
 *  Итог: у Радара 403 сделки в Bitrix и «Заявки CRM 0» на экране.
 *
 *  total — ВСЕ сделки периода (не только привязанные): расхождение с Σ по объявлениям дашборд сам
 *  покажет строкой-остатком, и это честно — видно, сколько заявок пришло без пригодной метки. */
export async function countBitrixLeads(tenantId: string, from: string, to: string) {
  const { pipeById, cfgById, deals, pool, waDealIds, siteDealIds, kztOf, everQual, reached, reasonField, reasonMap, maps } = await loadContext(tenantId, from, to);
  // Разбивка провалов по причинам отказа. Копим ТОЛЬКО по тем сделкам, что реально легли в
  // notReachedQual (ветка else-if ниже) — тогда Σ причин === «Не квал», без рассинхрона.
  const lostByReason: Record<string, number> = {};
  // notQual — лид ОЦЕНЁН и не дошёл до квала (закрыт как отказ); inWork — ещё не оценён.
  // Разделять обязательно: заказчик прямым текстом — «лид упал сегодня, ещё в работу не взят,
  // а уже не квал, и общий % квала снижает по объявлению». Необработанный лид не провал.
  const mk = () => ({ leads: 0, qualified: 0, notQual: 0, inWork: 0, won: 0, revenue: 0 });
  const bySource: Record<string, ReturnType<typeof mk>> = { facebook: mk(), tiktok: mk(), whatsapp: mk(), untagged: mk() };
  const byAd: Record<string, { leads: number; qualified: number; notQual: number; inWork: number; won: number; revenue: number; source?: string; stages?: Record<string, number>; lostReasons?: Record<string, number> }> = {};
  // Разрез заявок/квалов ПО ДНЮ когорты (та же дата createdAt, по которой сделка попала в окно,
  // календарный день Almaty) — данные для графика «по дням». Только leads/qualified.
  // Инвариант: Σ по дням byAdDay[ad] === byAd[ad], bySourceDay[src] === bySource[src] (тест есть).
  const byAdDay: Record<string, Record<string, { leads: number; qualified: number }>> = {};
  const bySourceDay: Record<string, Record<string, { leads: number; qualified: number }>> = {};
  const ad = (id: string) => byAd[id] || (byAd[id] = mk());
  // Разрез по воронкам: тем же вердиктом и по тем же сделкам, что итоги выше (Σ leads === total).
  const byPipe: Record<string, { leads: number; qualified: number; won: number; revenue: number }> = {};
  let total = 0, qualified = 0, won = 0, revenue = 0, inWork = 0, notReachedQual = 0;

  // Отслеживаемые этапы → колонки дашборда. Метка (id → человекочитаемое имя из воронки) нужна,
  // потому что на экране 'C3:EXECUTING' не значит ничего, а «Отправлено КП» — значит.
  const stageMeta: { id: string; name: string; pipeline: string; total: number; revenue: number }[] = [];
  for (const [pid, cfg] of cfgById) {
    const pipe = pipeById.get(pid);
    if (!pipe) continue;
    for (const sid of trackedOf(cfg)) {
      const st = pipe.statuses.find((s) => s.id === sid);
      if (st) stageMeta.push({ id: sid, name: st.name, pipeline: pipe.name, total: 0, revenue: 0 });
    }
  }
  const stageById = new Map(stageMeta.map((s) => [s.id, s]));

  for (const d of deals) {
    const src = norm(d.utm.utm_source);
    const v = verdictOf(pipeById, cfgById, d, everQual);
    const bucket = sourceBucket(d.utm.utm_source);
    const price = kztOf(d); // сумма сделки в тенге (валюта сделки × курс дня создания)
    const adId = /tiktok/.test(src) ? null
      : adIdFromUtm(maps, d.utm)
        || maps.triple[`${norm(d.utm.utm_campaign)}||${norm(d.utm.utm_term)}||${norm(d.utm.utm_content)}`]
        || maps.pair[`${norm(d.utm.utm_campaign)}||${norm(d.utm.utm_content)}`]
        || maps.single[norm(d.utm.utm_content)];

    total++;
    // Причина отказа для проваленной сделки. Два случая:
    //   1) настроено поле причины (UF, как у Радара) → берём текст из справочника;
    //   2) поля нет, но каждая причина — ОТДЕЛЬНЫЙ этап-отказ воронки (как у Карго: 15 F-этапов
    //      «Не вышел на связь», «Ошибочно», «Передумали»…) → причина = ИМЯ этапа.
    // Считаем только для v.loss, чтобы Σ причин === «Не квал».
    let lossReasonName: string | null = null;
    if (v.loss) {
      lossReasonName = reasonField
        ? ((d.lossReason && reasonMap?.get(d.lossReason)) || (d.lossReason ? `#${d.lossReason}` : 'Без причины'))
        : (pipeById.get(d.pipelineId)?.statuses.find((s) => s.id === d.statusId)?.name || 'Отказ');
    }
    const pa = byPipe[d.pipelineId] || (byPipe[d.pipelineId] = { leads: 0, qualified: 0, won: 0, revenue: 0 });
    pa.leads++;
    if (v.qualified) { pa.qualified++; qualified++; }
    else if (v.loss) {
      notReachedQual++;
      lostByReason[lossReasonName!] = (lostByReason[lossReasonName!] || 0) + 1;
    }
    else inWork++;

    const b = bySource[bucket];
    // Разбивку считаем ТЕМ ЖЕ правилом, что глобальные счётчики выше и byAd ниже. Пока здесь стояло
    // только leads/qualified, фронт достраивал notQual/inWork глобальной ПРОПОРЦИЕЙ — и делал это в
    // двух местах по-разному: под одной подписью «Не квал» на экране жили 72 (KPI и ИТОГО), 26
    // (Facebook в сверке) и 91 (серверный итог там же), из которых верны были 7 и 91.
    b.leads++;
    if (v.qualified) b.qualified++; else if (v.loss) b.notQual++; else b.inWork++;
    if (adId) {
      const a = ad(adId); a.leads++; a.source = 'facebook';
      if (v.qualified) a.qualified++;
      else if (v.loss) {
        a.notQual++;
        // Причины отказа ПО КРЕАТИВУ — чтобы видеть, какая причина по какому объявлению.
        (a.lostReasons ||= {});
        a.lostReasons[lossReasonName!] = (a.lostReasons[lossReasonName!] || 0) + 1;
      }
      else a.inWork++;
    }

    // День когорты — d.createdAt, тот же, по которому сделка попала в окно fetchDeals; вердикт тот
    // же (v.qualified, одна функция). Сделка без даты в разрез дней не попадает (в итогах остаётся).
    const day = d.createdAt ? almatyDayString(d.createdAt) : null;
    if (day) {
      const sd = bySourceDay[bucket]?.[day] || ((bySourceDay[bucket] ||= {})[day] = { leads: 0, qualified: 0 });
      sd.leads++;
      if (v.qualified) sd.qualified++;
      if (adId) {
        const dd = byAdDay[adId]?.[day] || ((byAdDay[adId] ||= {})[day] = { leads: 0, qualified: 0 });
        dd.leads++;
        if (v.qualified) dd.qualified++;
      }
    }

    // Этапы: считаем «дошло до этапа» по истории, плюс текущий этап (сделка, стоящая на этапе прямо
    // сейчас, до него очевидно дошла — а её переход мог случиться ДО начала окна и в историю не попасть).
    for (const s of stageMeta) {
      const hit = d.statusId === s.id || reached.get(s.id)?.has(d.id);
      if (!hit) continue;
      s.total++;
      s.revenue += price;
      if (adId) {
        const a = ad(adId);
        (a.stages ||= {});
        a.stages[s.id] = (a.stages[s.id] || 0) + 1;
      }
    }

    if (v.won) {
      won++; revenue += price;
      pa.won++; pa.revenue += price;
      b.won++; b.revenue += price;
      if (adId) { const a = ad(adId); a.won++; a.revenue += price; }
    }
  }
  log.info({ tenantId, from, to, total, attributed: Object.keys(byAd).length, qualified, won, stages: stageMeta.length }, 'bitrix crm leads');
  // Причины провала, по убыванию, с долей. Σ count === notReachedQual (копили в той же ветке). Причина —
  // значение настроенного поля (UF) либо, если поля нет, имя этапа-отказа (см. lossReasonName выше).
  const lostReasons = lostReasonsOf(lostByReason);
  // «Сверка с CRM»: ВСЕ сделки считаемых воронок (pool) по источникам, тем же вердиктом verdictOf.
  // В отличие от итогов выше, сюда входят и «без метки», и реклама чужих кабинетов (она с меткой —
  // уходит в «сайт»). Корзина в порядке приоритета, как у меток переписок: источник сайта («Форма
  // на сайте…») → рекламная переписка WhatsApp → UTM. WhatsApp = сделки, привязанные к рекламе
  // через переписку по телефону (untaggedBefore или контакт рекламной переписки — writeback уже
  // успел поставить метку).
  const crmSummary = emptySummary();
  const SRC = { facebook: 'site', tiktok: 'tiktok', untagged: 'untagged' } as const;
  for (const d of pool) {
    const v = verdictOf(pipeById, cfgById, d, everQual);
    const s = crmSummary.sources[siteDealIds.has(d.id) ? 'site' : waDealIds.has(d.id) ? 'whatsapp' : SRC[sourceBucket(d.utm.utm_source)]];
    s.deals++;
    if (v.qualified) s.qualified++;
    if (v.won) { s.won++; s.revenue += kztOf(d); }
  }
  finishSummary(crmSummary);
  const byPipeline = pipelineCutOf(byPipe, (id) => pipeById.get(id)?.name);
  // Плитка «Доля рекламы»: рекламная сделка = есть рекламная привязка (переписка WhatsApp) ИЛИ
  // непустой utm_source — независимо от корзины сверки. Заявки с форм сайта без UTM лежат в
  // корзине «site», но рекламой не считаются (иначе доля завышается: у Финконсалта 47% → 51%).
  const adDeals = pool.filter((d) => waDealIds.has(d.id) || sourceBucket(d.utm.utm_source) !== 'untagged').length;
  const tiles = tilesOf({ total, qualified, won, revenue, inWork, notReachedQual }, crmSummary, adDeals);
  return {
    total, qualified, won, revenue, bySource, byAccount: {}, byAd, byAdDay, bySourceDay, inWork, notReachedQual,
    // Список этапов-колонок: дашборд рисует по нему заголовки, а числа берёт из byAd[..].stages.
    stages: stageMeta.map((s) => ({ id: s.id, name: s.name, pipeline: s.pipeline, total: s.total, revenue: s.revenue })),
    lostReasons, crmSummary, byPipeline, tiles,
  };
}

/** Сделки без метки — в контракте listUntaggedCrmLeads (amo-путь). Без этого дашборд Bitrix-клиента
 *  ПРОТИВОРЕЧИЛ САМ СЕБЕ на одном экране: строка «Без метки» показывала 127 заявок и ссылку
 *  «Показать сделки без метки», а по клику открывался пустой список — эндпоинт читал crm_leads,
 *  где у Bitrix-тенанта 0 строк. Единственный из четырёх, кому не сделали bitrix-ветку. */
export async function listUntaggedBitrixDeals(tenantId: string, from: string, to: string, limit = 500) {
  const { pipeById, cfgById, deals, everQual } = await loadContext(tenantId, from, to);
  return deals
    .filter((d) => sourceBucket(d.utm.utm_source) === 'untagged')
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, limit)
    .map((d) => {
      const v = verdictOf(pipeById, cfgById, d, everQual);
      return {
        amoLeadId: d.id, // ключ контракта общий для CRM: тут это ID сделки Bitrix
        name: pipeById.get(d.pipelineId)?.statuses.find((s) => s.id === d.statusId)?.name ?? null,
        day: d.createdAt ? new Date(d.createdAt * 1000).toISOString().slice(0, 10) : null,
        qualified: v.qualified,
        won: v.won,
      };
    });
}

/** Сделки С РЕКЛАМЫ Facebook (свой кабинет, с меткой) за период — сид для phone-match CAPI сайтовых
 *  клиентов, у которых нет WhatsApp-переписок с ctwa_clid. Переиспользует loadContext: тот же фильтр
 *  считаемых воронок / своего кабинета / рекламной метки, что и дашборд, — значит в пиксель уйдут
 *  ровно те сделки, что клиент видит в отчёте. Только FB-source и только с contactId (нужен телефон
 *  для матча). TikTok и не-FB платка сюда НЕ идут: пиксель — Meta. */
export async function adSourcedBitrixDeals(tenantId: string, from: string, to: string): Promise<CrmDeal[]> {
  const { deals } = await loadContext(tenantId, from, to);
  return deals.filter((d) => isFbSource(norm(d.utm.utm_source)) && !!d.contactId);
}

/** TikTok→кампания: utm_source=tiktok, агрегируем по utm_campaign. */
export async function runBitrixTiktokFunnel(tenantId: string, from: string, to: string): Promise<Record<string, TtAgg>> {
  const { pipeById, cfgById, deals, kztOf, everQual } = await loadContext(tenantId, from, to);
  const acc: Record<string, TtAgg> = {};
  for (const d of deals) {
    if (!/tiktok/.test(norm(d.utm.utm_source))) continue;
    const campaign = norm(d.utm.utm_campaign);
    if (!campaign) continue;
    const v = verdictOf(pipeById, cfgById, d, everQual);
    const a = (acc[campaign] ||= { leads: 0, qualified: 0, sales: 0, revenue: 0 });
    a.leads++;
    if (v.qualified) a.qualified++;
    if (v.won) { a.sales++; a.revenue += kztOf(d); }
  }
  log.info({ tenantId, from, to, campaigns: Object.keys(acc).length }, 'bitrix tiktok funnel');
  return acc;
}
