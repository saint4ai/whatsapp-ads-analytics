// Bitrix24-адаптер: REST через ВХОДЯЩИЙ вебхук (base-URL с токеном:
//   https://<domain>/rest/<user_id>/<token>/ ). Клиент даёт этот URL в админке, мы дёргаем REST.
// Реализует CrmAdapter (нормализует категории/стадии/сделки под общий вид).

import { prisma } from '../lib/prisma.ts';
import { decrypt } from '../lib/crypto.ts';
import { logger } from '../lib/logger.ts';
import { assertPublicUrl } from '../lib/net-guard.ts';
import { bitrixGate, retryDelayMs } from '../lib/bitrix-throttle.ts';
import type { CrmAdapter, CrmPipeline, CrmDeal, CrmStatus, CrmStageEvent } from './types.ts';

const log = logger.child({ component: 'bitrix-adapter' });

/** Плоские Bitrix-параметры: filter[K]=v, select[]=v, id=v. */
function toQuery(params: Record<string, any>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v == null) continue;
    if (Array.isArray(v)) { for (const item of v) q.append(`${k}[]`, String(item)); }
    else if (typeof v === 'object') {
      // Значение-массив внутри объекта → filter[@STAGE_ID][]=A&…[]=B (IN-семантика Bitrix). Без этого
      // String([...]) склеивал бы в "A,B" одним значением. Скаляры — как раньше.
      for (const [ik, iv] of Object.entries(v)) {
        if (Array.isArray(iv)) { for (const it of iv) q.append(`${k}[${ik}][]`, String(it)); }
        else q.append(`${k}[${ik}]`, String(iv));
      }
    }
    else q.append(k, String(v));
  }
  return q.toString();
}

// STATUS_ID стадии → семантика. Bitrix: SEMANTICS 'S'=won,'F'=loss; суффиксы WON/LOSE/APOLOGY надёжны.
function bitrixKind(statusId: string, semantics: string | null | undefined): CrmStatus['kind'] {
  if (semantics === 'S' || /WON/i.test(statusId)) return 'won';
  if (semantics === 'F' || /(LOSE|APOLOG|FAIL)/i.test(statusId)) return 'loss';
  return 'open';
}

export async function createBitrixAdapter(tenantId: string): Promise<CrmAdapter> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!t?.bitrixWebhookUrlEnc) throw new Error(`tenant ${tenantId}: Bitrix webhook не задан`);
  const base = decrypt(t.bitrixWebhookUrlEnc).replace(/\/?$/, '/'); // гарантируем финальный /
  await assertPublicUrl(base, { httpsOnly: true }); // SSRF-guard: base мог быть сохранён до появления проверки

  // Троттл + ретрай на лимитах. Bitrix считает интенсивность на ПОРТАЛ (ведро 50, слив 2/сек) и при
  // превышении отдаёт 503 QUERY_LIMIT_EXCEEDED; при выборке времени метода — 429 OPERATION_TIME_LIMIT.
  // Раньше здесь не было ни того, ни другого: превышение = мгновенная ошибка наружу (а на пути
  // fetchDeals она ещё и глушилась в .catch → неполные данные молча).
  /** Полный конверт ответа: { result, total, next, ... }. total лежит РЯДОМ с result, а не внутри —
   *  постраничке он нужен, поэтому call() (который отдаёт только result) для неё не годится. */
  async function callRaw(method: string, params: Record<string, any> = {}): Promise<any> {
    const qs = toQuery(params);
    // Длинный запрос уходит POST'ом, а не GET'ом. Прод отдавал HTTP 414 (URI Too Long) на batch:
    // 50 команд, каждая со своим select/filter/order, после ДВОЙНОГО url-кодирования (batch кодирует
    // подзапросы внутри уже закодированной строки) легко дают 15-20 КБ — выше лимита строки запроса.
    // Порог 4000 с запасом: типичный лимит nginx/Bitrix — 8 КБ на всю строку вместе с base-URL.
    // Bitrix REST принимает те же параметры в теле формы, семантика идентична.
    const usePost = qs.length > 4000;
    const url = `${base}${method}.json${!usePost && qs ? '?' + qs : ''}`;
    const init: RequestInit = usePost
      ? { method: 'POST', body: qs, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      : {};
    for (let attempt = 0; ; attempt++) {
      await bitrixGate(tenantId);
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
      const json: any = await res.json().catch(() => ({}));
      if (res.ok && !json.error) return json;

      const code = String(json.error || '');
      const msg = json.error_description || json.error || `HTTP ${res.status}`;
      const delay = retryDelayMs(res.status, code, json, attempt);
      if (delay == null) {
        log.warn({ tenantId, method, status: res.status, err: String(msg).slice(0, 200) }, 'bitrix api error');
        throw new Error(`Bitrix ${method}: ${String(msg).slice(0, 200)}`);
      }
      log.warn({ tenantId, method, status: res.status, code, attempt, delay }, 'bitrix лимит — ждём и повторяем');
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  const call = async <T = any>(method: string, params: Record<string, any> = {}): Promise<T> =>
    (await callRaw(method, params)).result as T;

  // Пагинация через batch. Дока (apidocs.bitrix24.com/settings/how-to-call-rest-api/batch.html):
  // до 50 команд за раз, и счётчик интенсивности растёт на ЕДИНИЦУ — «the application effectively
  // performs 50 different REST requests». Для нас это решающе: история стадий за 30 дней у Радара
  // это 1916 записей = 39 страниц, плюс сделки; постранично при лимите 2 запроса/сек рендер уехал бы
  // за 15 секунд. Батчем — один поход.
  //
  // Границу выборки берём ИЗ total, а не «пока страница не придёт неполной». Это P0: при start
  // ЗА пределами выборки Bitrix НЕ отдаёт пустую страницу — он МОЛЧА ОТКАТЫВАЕТСЯ НА ПЕРВУЮ.
  // Замер на портале Радара (total=400): start=350 → 50 строк (последняя страница), start=400 →
  // снова 50 строк с id[0]=60023 и next=50, start=450/500/1000 — та же первая страница.
  // Поэтому цикл «крутить, пока не придёт < 50» не завершается НИКОГДА, если число записей кратно
  // 50. Вчера у Радара было 407 сделок (последняя страница 7 → выход), сегодня ровно 400 —
  // дашборд встал намертво. Ловушка срабатывает на любом кратном 50 числе, то есть примерно раз
  // на 50 окон. Считаем страницы от total — портал его и так присылает.
  //   pick — как достать записи из result метода: у crm.deal.list result=массив, у
  //   crm.stagehistory.list result={items:[...]}. total у обоих лежит в конверте рядом с result.
  async function callPaged(
    method: string,
    params: Record<string, any>,
    pick: (result: any) => any[],
    pageSize = 50,
  ): Promise<any[]> {
    const first = await callRaw(method, { ...params, start: 0 });
    const out: any[] = [...pick(first.result)];
    const total = Number(first.total ?? out.length);
    if (out.length >= total) return out;

    const starts: number[] = [];
    for (let s = pageSize; s < total; s += pageSize) starts.push(s);

    for (let i = 0; i < starts.length; i += 50) {
      const chunk = starts.slice(i, i + 50);
      const cmd: Record<string, string> = {};
      chunk.forEach((s, idx) => { cmd[`c${idx}`] = `${method}?${toQuery({ ...params, start: s })}`; });
      const env = await callRaw('batch', { halt: 0, cmd });
      const b = env.result ?? {}; // { result: {c0:…}, result_error: {…}, result_total: {…} }
      // Ошибку ВНУТРИ пачки не глотаем: молча потерянная страница = заниженные метрики (та же
      // грабля, что была в fetchDeals с .catch(() => null)).
      const errs = Object.values(b.result_error ?? {}).filter(Boolean);
      if (errs.length) throw new Error(`Bitrix batch(${method}): ${JSON.stringify(errs[0]).slice(0, 200)}`);
      for (const key of Object.keys(cmd)) {
        const part = b.result?.[key];
        if (part == null) throw new Error(`Bitrix batch(${method}): страница ${key} не вернулась — выборка была бы усечённой`);
        out.push(...pick(part));
      }
    }
    if (out.length < total) {
      throw new Error(`Bitrix ${method}: собрано ${out.length} из ${total} — выборка усечена`);
    }
    return out;
  }

  return {
    type: 'bitrix24',

    async testConnection() {
      try {
        const deals = await call<any[]>('crm.deal.list', { select: ['ID'], start: 0 });
        return { ok: true, info: `сделок доступно: ${Array.isArray(deals) ? deals.length : 0}+` };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },

    // Воронки со стадиями. Ошибки НЕ глушим: раньше .catch(() => []) на списке категорий отдавал
    // одну воронку «Общее» (сделки чужих воронок брали чужой конфиг → неверные вердикты), а
    // .catch(() => []) на стадиях — воронку БЕЗ стадий, из-за чего classifyDeal не находил статус
    // и молча выдавал «ни квала, ни продажи» по всей воронке. Обе деградации были невидимы.
    async fetchPipelines(): Promise<CrmPipeline[]> {
      // Категории сделок = воронки. Дефолтная категория 0 отдельно + доп. категории.
      const extra = await call<any[]>('crm.dealcategory.list', { order: { SORT: 'ASC' } });
      const categories = [{ ID: '0', NAME: 'Общее' }, ...(Array.isArray(extra) ? extra : [])];
      const out: CrmPipeline[] = [];
      for (const cat of categories) {
        const catId = String(cat.ID);
        const entityId = catId === '0' ? 'DEAL_STAGE' : `DEAL_STAGE_${catId}`;
        const stages = await call<any[]>('crm.status.list', { filter: { ENTITY_ID: entityId }, order: { SORT: 'ASC' } });
        if (!Array.isArray(stages) || !stages.length) {
          throw new Error(`Bitrix crm.status.list: воронка ${catId} (${cat.NAME || ''}) вернулась без стадий — вердикты были бы пустыми`);
        }
        out.push({
          id: catId,
          name: cat.NAME || `Воронка ${catId}`,
          statuses: stages.map((s: any) => ({
            id: String(s.STATUS_ID),
            name: s.NAME || String(s.STATUS_ID),
            sort: Number(s.SORT) || 0,
            kind: bitrixKind(String(s.STATUS_ID), s.SEMANTICS),
          })),
        });
      }
      return out;
    },

    async fetchDeal(id: string): Promise<CrmDeal | null> {
      const d = await call<any>('crm.deal.get', { id }).catch(() => null);
      if (!d || !d.ID) return null;
      let phone: string | null = null;
      const contactId = d.CONTACT_ID;
      if (contactId) {
        const c = await call<any>('crm.contact.get', { id: contactId }).catch(() => null);
        const ph = c?.PHONE?.[0]?.VALUE;
        if (ph) phone = String(ph);
      }
      const utm: Record<string, string> = {};
      for (const k of ['UTM_SOURCE', 'UTM_MEDIUM', 'UTM_CAMPAIGN', 'UTM_CONTENT', 'UTM_TERM']) {
        if (d[k]) utm[k.toLowerCase()] = String(d[k]);
      }
      const catId = String(d.CATEGORY_ID ?? '0');
      return {
        id: String(d.ID),
        pipelineId: catId,
        statusId: String(d.STAGE_ID ?? ''),
        phone,
        price: Number(d.OPPORTUNITY) || 0,
        createdAt: d.DATE_CREATE ? Math.floor(new Date(d.DATE_CREATE).getTime() / 1000) : 0,
        utm,
      };
    },

    // Все сделки за период (по DATE_CREATE). Телефон не тянем (funnel матчит по UTM, не по phone).
    //
    // КРИТично: при сбое страницы или переполнении лимита страниц — БРОСАЕМ, а не обрываем молча.
    // Было .catch(() => null) → list=[] → break → функция возвращала НЕПОЛНЫЙ список как полный:
    // упавшая на 3-й странице выборка молча занижала заявки/квалы/продажи, без ошибки в логах.
    // Ту же грабку amo-путь уже проходил — forEachAmoLead (amo-qual.ts:24-26) бросает по той же
    // причине: усечённая выборка через deleteMany+insert обнуляла бы свежие дни в кеше.
    // Вызывающий (warm — сохраняет старый кеш; live — отдаёт 502) лучше покажет ошибку, чем ложь.
    async fetchDeals(from: string, to: string, reasonField?: string): Promise<CrmDeal[]> {
      const select = ['ID', 'CATEGORY_ID', 'STAGE_ID', 'OPPORTUNITY', 'CURRENCY_ID', 'DATE_CREATE', 'CONTACT_ID', 'SOURCE_ID', 'UTM_SOURCE', 'UTM_MEDIUM', 'UTM_CAMPAIGN', 'UTM_CONTENT', 'UTM_TERM'];
      // Поле причины отказа тянем только если настроено (id валидируем: UF_CRM_… или буквы/цифры/_,
      // чтобы не подставить в select произвольную строку из БД).
      const reasonKey = reasonField && /^[A-Za-z0-9_]+$/.test(reasonField) ? reasonField : null;
      if (reasonKey) select.push(reasonKey);
      // Смещение ОБЯЗАТЕЛЬНО указывать явно. Без него портал читает дату в СВОЁМ часовом поясе:
      // у Радара REST отвечает в UTC+3, хотя profile.TIME_ZONE = Asia/Almaty, и окно уезжало на
      // [02:00 текущего дня … 01:59 следующего]. Замер: без смещения 384 сделки, с +03:00 те же 384
      // (то есть по умолчанию портал и есть UTC+3), с +05:00 — 386. Две сделки теряются, одна из
      // них доходила до экрана: «Заявки CRM» показывали 150 вместо 151. Сейчас правый край не течёт
      // только потому, что `to` = сегодня; на любом ЗАКРЫТОМ историческом окне он затянул бы чужой
      // день. В полосе 00:00–02:00 Almaty создаётся 6.5% сделок.
      // +05:00 — та же Almaty без DST, что и во всём проекте (lib/date-window.ts almatyDayRange).
      const filter = { '>=DATE_CREATE': `${from}T00:00:00+05:00`, '<=DATE_CREATE': `${to}T23:59:59+05:00` };
      // order по ID: без явного порядка страницы могут «поехать», когда в портале создают сделки
      // прямо во время выборки (окно почти всегда включает сегодня) — получили бы дубли и пропуски.
      const rows = await callPaged('crm.deal.list', { select, filter, order: { ID: 'ASC' } },
        (result: any) => (Array.isArray(result) ? result : (result?.items ?? [])));
      const out: CrmDeal[] = [];
      const seen = new Set<string>();
      for (const d of rows) {
        const id = String(d.ID);
        if (seen.has(id)) continue; // страховка от дублей на границе страниц
        seen.add(id);
        const utm: Record<string, string> = {};
        for (const k of ['UTM_SOURCE', 'UTM_MEDIUM', 'UTM_CAMPAIGN', 'UTM_CONTENT', 'UTM_TERM']) {
          if (d[k]) utm[k.toLowerCase()] = String(d[k]);
        }
        // Причина отказа: enum single → строка ('103'), enum multi → массив (['103','45']) — берём
        // первый непустой, дашборду нужен один ярлык на сделку.
        let lossReason: string | undefined;
        if (reasonKey && d[reasonKey] != null && d[reasonKey] !== '') {
          const raw = d[reasonKey];
          lossReason = String(Array.isArray(raw) ? raw.find((x) => x != null && x !== '') ?? '' : raw) || undefined;
        }
        out.push({
          id,
          pipelineId: String(d.CATEGORY_ID ?? '0'),
          statusId: String(d.STAGE_ID ?? ''),
          phone: null,
          price: Number(d.OPPORTUNITY) || 0,
          createdAt: d.DATE_CREATE ? Math.floor(new Date(d.DATE_CREATE).getTime() / 1000) : 0,
          utm,
          currency: d.CURRENCY_ID ? String(d.CURRENCY_ID) : undefined,
          lossReason,
          contactId: d.CONTACT_ID ? String(d.CONTACT_ID) : undefined,
          sourceId: d.SOURCE_ID ? String(d.SOURCE_ID) : undefined,
        });
      }
      return out;
    },

    // Метаданные полей сделки — для резолва enum-причин отказа в текст и для выбора поля в админке.
    // crm.deal.fields отдаёт МАП id→описание; enum-поля несут items:[{ID,VALUE}].
    async fetchDealFields() {
      return await call('crm.deal.fields');
    },

    // Контакты Bitrix по телефонам — для привязки сделки к рекламе по телефону из WhatsApp-переписки.
    // Резолвим телефоны ПЕРЕПИСОК (сотни), а не сделок (тысячи): у сделки уже есть CONTACT_ID, дальше
    // сшиваем по нему. Батчами по 50 (batch = 1 запрос интенсивности, лимит 2 req/s). Ошибки НЕ
    // роняют дашборд: привязка — дополнение, при сбое просто нет её (сделка уйдёт в остаток).
    async findContactIdsByPhone(phones: string[]): Promise<Map<string, string[]>> {
      const out = new Map<string, string[]>();
      const uniq = [...new Set(phones.filter(Boolean).map(String))];
      for (let i = 0; i < uniq.length; i += 50) {
        const chunk = uniq.slice(i, i + 50);
        const cmd: Record<string, string> = {};
        chunk.forEach((ph, j) => {
          const q = new URLSearchParams();
          q.set('type', 'PHONE'); q.set('entity_type', 'CONTACT'); q.set('values[0]', ph);
          cmd[`c${j}`] = `crm.duplicate.findbycomm?${q.toString()}`;
        });
        const env = await callRaw('batch', { halt: 0, cmd });
        const result = env?.result?.result ?? {};
        chunk.forEach((ph, j) => {
          const r = result[`c${j}`];
          const ids: string[] = Array.isArray(r?.CONTACT) ? r.CONTACT.map(String)
            : (Array.isArray(r) ? r.map(String) : []);
          if (ids.length) out.set(ph, ids);
        });
      }
      return out;
    },

    // Запись полей в сделку (crm.deal.update). Для обратной атрибуции: помечаем сделку названиями
    // кампании/группы/объявления в стандартных UTM-полях. scope=['crm'] это позволяет (проверено).
    async updateDeal(id: string, fields: Record<string, string>): Promise<void> {
      await call('crm.deal.update', { id, fields });
    },

    // Сделки контактов (батч-фильтр CONTACT_ID) + их текущий UTM_SOURCE — чтобы НЕ перезатирать уже
    // размеченные (Google/ручные). Плоский список: одному контакту может отвечать несколько сделок.
    // DATE_CREATE/UTM_CAMPAIGN/SOURCE_ID — для метки «Сайт» (site-attribution): заявка с сайта
    // клиента, заведённая в окне переписки, с UTM не-Meta или с SOURCE_ID=WEB.
    async findDealsByContact(contactIds: string[]): Promise<{ id: string; contactId: string; utmSource: string; statusId: string; pipelineId: string; price: number; createdAt: Date | null; utmCampaign: string; sourceId: string }[]> {
      const uniq = [...new Set(contactIds.filter(Boolean).map(String))];
      if (!uniq.length) return [];
      const rows = await callPaged('crm.deal.list', {
        select: ['ID', 'CONTACT_ID', 'UTM_SOURCE', 'STAGE_ID', 'CATEGORY_ID', 'OPPORTUNITY', 'DATE_CREATE', 'UTM_CAMPAIGN', 'SOURCE_ID'],
        filter: { CONTACT_ID: uniq },
        order: { ID: 'ASC' },
      }, (result: any) => (Array.isArray(result) ? result : (result?.items ?? [])));
      return rows.map((d: any) => ({
        id: String(d.ID), contactId: String(d.CONTACT_ID ?? ''), utmSource: String(d.UTM_SOURCE ?? ''),
        statusId: String(d.STAGE_ID ?? ''), pipelineId: String(d.CATEGORY_ID ?? '0'), price: Number(d.OPPORTUNITY ?? 0),
        createdAt: d.DATE_CREATE ? new Date(d.DATE_CREATE) : null,
        utmCampaign: String(d.UTM_CAMPAIGN ?? ''), sourceId: String(d.SOURCE_ID ?? ''),
      }));
    },

    // Названия источников сделок (crm.status.list ENTITY_ID=SOURCE): id → NAME. Только чтение. Для метки
    // «Сайт»: клиенты переименовывают стандартные коды (WEB у Финконсалта — «Электронная почта»).
    async fetchSourceNames(): Promise<Map<string, string>> {
      const rows = await call<any[]>('crm.status.list', { filter: { ENTITY_ID: 'SOURCE' } });
      return new Map((Array.isArray(rows) ? rows : []).map((r: any) => [String(r.STATUS_ID), String(r.NAME ?? '')]));
    },

    // Телефоны контактов по их id (батч-фильтр ID) — для phone-match CAPI сайтовых клиентов без
    // ctwa_clid: у сделки есть CONTACT_ID, но fetchDeals телефон не тянет (funnel матчит по UTM).
    // Берём ПЕРВЫЙ телефон контакта. contactId → phone(как есть); нет телефона — просто нет в мапе.
    async fetchContactPhones(contactIds: string[]): Promise<Map<string, string>> {
      const out = new Map<string, string>();
      const uniq = [...new Set(contactIds.filter(Boolean).map(String))];
      if (!uniq.length) return out;
      const rows = await callPaged('crm.contact.list', {
        select: ['ID', 'PHONE'],
        filter: { ID: uniq },
        order: { ID: 'ASC' },
      }, (result: any) => (Array.isArray(result) ? result : (result?.items ?? [])));
      for (const c of rows) {
        const id = String(c.ID ?? '');
        const ph = c?.PHONE?.[0]?.VALUE;
        if (id && ph) out.set(id, String(ph));
      }
      return out;
    },

    // История переходов по стадиям — для правила «был квал — квал навсегда». Без неё сделка,
    // дошедшая до встречи и потом закрытая как отказ, считалась НЕ квалом: реклама привела
    // качественный лид, а в отчёте его нет. Замер по Радару: из 330 отказов 14 доходили до
    // квал-этапа → истинный квал 34 против 20 на экране.
    //
    // Фильтруем по CREATED_TIME самого ПЕРЕХОДА, а не сделки: нас интересует «дошёл ли лид до
    // квала», а история переходов сделки, созданной в окне, вся лежит в этом же окне и позже.
    // entityTypeId=2 — сделки (crm.stagehistory.list общий для сущностей CRM).
    // Формат ответа — {items:[…]}, callPaged к нему уже готов; объём у Радара ~1916 записей
    // за 30 дней = 39 страниц, поэтому batch тут не роскошь, а необходимость (лимит 2 запроса/сек).
    async fetchStageHistory(from: string, to: string, stageIds?: string[]): Promise<CrmStageEvent[]> {
      // Фильтр по НУЖНЫМ стадиям (квал-порог и дальше + отслеживаемые) режет объём кардинально:
      // замер Карго — 23 560 переходов без фильтра против 2 146 с ним (×11), и мельче offset при
      // пагинации (глубокий start в Bitrix медленный). loadHistory всё равно учитывает только эти
      // стадии, так что фильтр — чистая оптимизация без изменения результата. Пусто → тянем всё.
      const filter: Record<string, any> = { '>=CREATED_TIME': `${from}T00:00:00`, '<=CREATED_TIME': `${to}T23:59:59` };
      if (stageIds && stageIds.length) filter['@STAGE_ID'] = stageIds; // IN-семантика (префикс @)
      const rows = await callPaged('crm.stagehistory.list', {
        entityTypeId: 2,
        order: { ID: 'ASC' },
        filter,
        select: ['ID', 'OWNER_ID', 'CREATED_TIME', 'STAGE_ID', 'CATEGORY_ID'],
      }, (result: any) => (Array.isArray(result) ? result : (result?.items ?? [])));
      return rows.map((r: any) => ({
        dealId: String(r.OWNER_ID),
        pipelineId: String(r.CATEGORY_ID ?? '0'),
        statusId: String(r.STAGE_ID ?? ''),
      }));
    },
  };
}
