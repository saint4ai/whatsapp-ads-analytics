// Адаптер-слой CRM. Единый нормализованный интерфейс, чтобы новые CRM (Bitrix24, …)
// добавлялись по паттерну, а не хардкодом. Существующий Amo-код (services/tenant-amo.ts)
// НЕ меняется — amo-adapter.ts его оборачивает.

/** Стадия воронки в нормализованном виде. kind выводится из семантики CRM. */
export interface CrmStatus {
  id: string;   // Amo: строковый numeric ('142'); Bitrix: 'C1:NEW', 'C1:WON'
  name: string;
  sort: number; // порядок в воронке
  kind: 'open' | 'won' | 'loss';
}

export interface CrmPipeline {
  id: string;   // Amo: pipeline id; Bitrix: category id ('0' по умолчанию)
  name: string;
  statuses: CrmStatus[];
}

/** Сделка в нормализованном виде (для webhook-обработки и будущего funnel). */
export interface CrmDeal {
  id: string;
  pipelineId: string;
  statusId: string;
  phone: string | null;
  price: number;
  createdAt: number;            // unix seconds
  utm: Record<string, string>;  // utm_source/campaign/term/content — как есть
  currency?: string;            // валюта суммы сделки (Bitrix CURRENCY_ID); нет → валюта портала
  lossReason?: string;          // сырое значение поля причины отказа (enum id), если поле настроено
  contactId?: string;           // id контакта сделки (Bitrix) — для привязки к рекламе по телефону
  sourceId?: string;            // код источника сделки (Bitrix SOURCE_ID) — метка «Сайт» по названию источника
}

/** Подсказка авто-маппинга этапов (эвристика). Все id — строковые. */
export interface StageMapping {
  qualifiedStatusIds: string[];
  wonStatusId: string | null;
  lossStatusId: string | null;
}

/** Сохранённый маппинг этапов тенанта для одной воронки (строковые id, CRM-агностично). */
export interface SavedStageConfig {
  pipelineId: string;
  qualifiedStatusIds: string[];
  wonStatusId: string | null;
  lossStatusId: string | null;
  /** Этап-порог продажи, выбранный владельцем: этот этап и все следующие по sort = продажа.
   *  null → продажа по семантике CRM (kind==='won'), как было. */
  saleStatusId?: string | null;
  /** Этапы, выводимые отдельными колонками на дашборде. Метрика — «сколько сделок ДОШЛО до этапа». */
  trackedStageIds?: string[];
}

/** Вердикт по сделке относительно маппинга. */
export interface StageVerdict { qualified: boolean; won: boolean; loss: boolean; }

/** Один переход сделки по стадиям — для правила «был квал — квал навсегда». */
export interface CrmStageEvent {
  dealId: string;
  pipelineId: string;
  statusId: string;
}

/** Единый интерфейс CRM-коннектора. Реализации: amo-adapter, bitrix-adapter. */
export interface CrmAdapter {
  readonly type: string; // 'amocrm' | 'bitrix24'
  testConnection(): Promise<{ ok: boolean; info?: string; error?: string }>;
  fetchPipelines(): Promise<CrmPipeline[]>;
  /** Одна сделка по id (для входящего webhook об обновлении сделки). null если не найдена. */
  fetchDeal(id: string): Promise<CrmDeal | null>;
  /** Все сделки, СОЗДАННЫЕ в периоде [from,to] (YYYY-MM-DD) — для funnel на дашборде.
   *  reasonField — id userfield с причиной отказа (Bitrix): если задан, кладём его в CrmDeal.lossReason. */
  fetchDeals(from: string, to: string, reasonField?: string): Promise<CrmDeal[]>;
  /** Метаданные полей сделки (crm.deal.fields у Bitrix) — для резолва enum-причин в текст и для
   *  выбора поля причины в админке. Опционален: у адаптера без него разбивки по причинам нет. */
  fetchDealFields?(): Promise<Record<string, { title?: string; type?: string; items?: { ID: string; VALUE: string }[] }>>;
  /** Контакты по телефонам (батчами) — для привязки сделки к рекламе по телефону из
   *  WhatsApp-переписки. Возвращает phone(цифры) → id контактов. */
  findContactIdsByPhone?(phones: string[]): Promise<Map<string, string[]>>;
  /** Сделки контактов: UTM_SOURCE (для write-back) + текущий этап/воронка/сумма (для CAPI-диспетчера)
   *  + дата создания/UTM_CAMPAIGN/SOURCE_ID (для метки «Сайт», site-attribution.ts).
   *  Опционален: у адаптера без него write-back и CAPI не работают. */
  findDealsByContact?(contactIds: string[]): Promise<{ id: string; contactId: string; utmSource: string; statusId: string; pipelineId: string; price: number; createdAt: Date | null; utmCampaign: string; sourceId: string }[]>;
  /** Названия источников сделок CRM (id → название), для метки «Сайт». */
  fetchSourceNames?(): Promise<Map<string, string>>;
  /** Телефоны контактов по их id (Bitrix) — для phone-match CAPI сайтовых клиентов без ctwa_clid.
   *  contactId → phone(первый). Опционален: без него phone-путь догрузки не работает. */
  fetchContactPhones?(contactIds: string[]): Promise<Map<string, string>>;
  /** Запись полей в сделку (UTM-метки) — обратная атрибуция реклама→сделка в самой CRM. */
  updateDeal?(id: string, fields: Record<string, string>): Promise<void>;
  /** История переходов по стадиям за период — чтобы считать квалом лид, который ДОХОДИЛ до
   *  квал-этапа, даже если сейчас лежит в отказе. У amo это правило работает через события
   *  lead_status_changed (amo-qual.ts), у Bitrix — через crm.stagehistory.list.
   *  Опционален: адаптер без истории просто не даёт «исторический квал», текущий этап считается как раньше. */
  fetchStageHistory?(from: string, to: string, stageIds?: string[]): Promise<CrmStageEvent[]>;
}
