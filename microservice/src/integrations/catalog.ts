// Реестр интеграций (ТЗ этап 3, §2) — единый источник правды для сервера и админки.
// GET /admin/integrations/catalog отдаёт каталог без функций и без секретов; экран
// интеграции в tenants.html рисуется по записи. Существующие эндпоинты подключения
// (/admin/tenants/:id/secrets/*, /altegio, /capi, /whatsapp/*) НЕ переписываются —
// test()/status() вызывают уже готовую логику сервисов.
//
// Новая CRM = запись здесь + адаптер по CrmAdapter + ветка в connectors/registry.ts.
// UI-правок под конкретную CRM не нужно: тест «новая CRM-заглушка» это проверяет.

import { z } from 'zod';

export type IntegrationCategory = 'messenger' | 'ads' | 'crm' | 'booking' | 'pixel' | 'notify' | 'dev';

export type IntegrationGives = 'leads' | 'stages' | 'records' | 'visits' | 'revenue' | 'managers' | 'spend' | 'events_out' | 'reports';

export type IntegrationAuth = 'qr' | 'platform_token' | 'own_token' | 'webhook_url' | 'oauth' | 'code';

export type FieldDef = {
  key: string;
  label: { ru: string; kk: string };
  type: 'text' | 'secret' | 'select' | 'multiselect' | 'list';
  required: boolean;
  hint?: { ru: string; kk: string };
  /** Откуда UI берёт варианты для select/multiselect. 'platform_altegio_locations' —
   *  GET /admin/platform/altegio (филиалы, видимые платформенному токену). */
  optionsFrom?: 'platform_altegio_locations';
  /** 'platform' — поле общее для всей платформы, а не для проекта (токены Altegio):
   *  смена влияет на все проекты, UI предупреждает. */
  scope?: 'platform';
  /** type 'list': повторяемая строка из подполей (Параплан: на каждый филиал название, логин, пароль). */
  item?: FieldDef[];
};

export type TestResult = { ok: boolean; summary: { ru: string; kk: string }; error?: string };

// 'unknown' — заглушка до коммита 2 (таблица IntegrationStatus и правила ok/stale/error/off).
export type IntegrationState = {
  state: 'ok' | 'stale' | 'error' | 'off' | 'unknown';
  summary?: { ru: string; kk: string } | null;
  lastSuccessAt?: string | null;
  lastError?: string | null;
};

export type IntegrationDef = {
  // id из §2: whatsapp | meta_ads | meta_capi | altegio | amocrm | bitrix24 |
  // telegram_reports | telegram_alerts | tiktok_ads | google_ads.
  // string, а не union — тест «новая CRM-заглушка» регистрирует запись без правки типа.
  id: string;
  category: IntegrationCategory;
  name: { ru: string; kk: string };
  logo: string | null; // путь в /brand/integrations/, null = нейтральная иконка (ТЗ §7)
  available: boolean;  // false = в коде нет: UI честно пишет «скоро», форму не рисует
  gives: IntegrationGives[];
  auth: IntegrationAuth;
  fields: FieldDef[];
  steps: { ru: string[]; kk: string[] }; // «Как подключить», ровно 3 шага
  // Что мы пишем в систему клиента; null = только чтение (ТЗ §6 п.6).
  // amoCRM — решение владельца §10 п.1 (вариант б): у новых проектов запись выключена до согласия.
  // note — пояснение под переключателем (честно о том, что он сейчас делает).
  writes: { what: { ru: string; kk: string }[]; optIn: boolean; note?: { ru: string; kk: string } } | null;
  exclusiveGroup?: 'records_source'; // altegio | amocrm | bitrix24 — один источник записей на проект
  // Вкладка прежней админки, где интеграция настраивается, пока экран по шаблону §6 для неё
  // не готов (коммит 4b+). Нет legacyTab = экран рисуется шаблоном из этой записи.
  legacyTab?: string;
  test(tenantId: string): Promise<TestResult>;        // «Проверить подключение» ДО сохранения
  status(tenantId: string): Promise<IntegrationState>; // коммит 2; сейчас — заглушка
};

/** Допустимые источники записей: crmType тенанта пишется ТОЛЬКО через подключение
 *  интеграции группы records_source (ТЗ §2). Валидация при записи: кривое значение → 400. */
export const CRM_TYPES = ['amocrm', 'bitrix24', 'altegio'] as const;
export const crmTypeSchema = z.enum(CRM_TYPES);

// ---- Заглушки до соответствующих коммитов (не выдумываем проверок и статусов) ----

const testNotYet = async (): Promise<TestResult> => ({
  ok: false,
  summary: { ru: 'Проверка появится в следующем обновлении', kk: 'Тексеру келесі жаңартуда пайда болады' },
  error: 'not_implemented',
});

const statusNotYet = async (): Promise<IntegrationState> => ({
  state: 'unknown',
  summary: { ru: 'Статусы появятся в следующем обновлении', kk: 'Статустар келесі жаңартуда пайда болады' },
});

// Обёртка готовой проверки: сервисы отдают { ok, info?/error? } с русским текстом.
// kk-перевод готовых info-строк приходит вместе с коммитом 2 (статусы), здесь не выдумываем.
function mapReadyCheck(r: { ok: boolean; info?: string; error?: string; accounts?: unknown[] }): TestResult {
  if (!r.ok) {
    return { ok: false, summary: { ru: 'Проверка не прошла', kk: 'Тексеру сәтсіз аяқталды' }, error: r.error };
  }
  const ru = r.info ?? 'Подключение работает';
  return { ok: true, summary: { ru, kk: ru } };
}

export const INTEGRATIONS: IntegrationDef[] = [
  // ============ WhatsApp (Evolution API) ============
  {
    id: 'whatsapp',
    category: 'messenger',
    name: { ru: 'WhatsApp', kk: 'WhatsApp' },
    logo: '/brand/integrations/whatsapp.svg',
    available: true,
    legacyTab: 'whatsapp',
    gives: ['leads'],
    auth: 'qr',
    fields: [],
    steps: {
      ru: [
        'Откройте WhatsApp на телефоне и зайдите в «Связанные устройства»',
        'Нажмите «Подключить» — появится QR-код или ссылка для сотрудника',
        'Отсканируйте QR телефоном или отправьте ссылку сотруднику — номер появится в списке',
      ],
      kk: [
        'Телефонда WhatsApp-ты ашып, «Байланыстырылған құрылғылар» бетіне өтіңіз',
        '«Қосу» түймесін басыңыз — QR-код немесе қызметкерге сілтеме шығады',
        'QR-кодты телефспен сканерлеңіз немесе сілтемені қызметкерге жіберіңіз',
      ],
    },
    writes: null, // сообщения читаем из вебхука Evolution, в WhatsApp не пишем
    async test() { return testNotYet(); },
    async status() { return statusNotYet(); },
  },

  // ============ Реклама Meta (System User, spend) ============
  {
    id: 'meta_ads',
    category: 'ads',
    name: { ru: 'Реклама Meta', kk: 'Meta жарнама' },
    logo: '/brand/integrations/facebook.png',
    available: true,
    legacyTab: 'fb',
    gives: ['spend'],
    auth: 'platform_token',
    fields: [
      {
        key: 'token', type: 'secret', required: true,
        label: { ru: 'Токен System User', kk: 'System User токені' },
        hint: { ru: 'Начинается с EAAG…', kk: 'EAAG… деп басталады' },
      },
    ],
    steps: {
      ru: [
        'В Business Manager создайте системного пользователя (System User) с доступом к рекламным кабинетам',
        'Сгенерируйте токен: Business Settings → System Users → Generate token',
        'Вставьте токен ниже и нажмите «Проверить подключение» — увидите список кабинетов',
      ],
      kk: [
        'Business Manager-де жарнама кабинеттеріне қолжетімді жүйелік пайдаланушыны (System User) жасаңыз',
        'Токен жасаңыз: Business Settings → System Users → Generate token',
        'Токенді төменге қойып, «Қосылымды тексеру» түймесін басыңыз — кабинеттер тізімі көрінеді',
      ],
    },
    writes: null, // только чтение статистики
    async test(tenantId) {
      const { testFbToken } = await import('../services/tenant-fb.ts');
      const r = await testFbToken(tenantId);
      if (!r.ok) return mapReadyCheck(r);
      return {
        ok: true,
        summary: {
          ru: `Токен работает: рекламных кабинетов — ${r.accounts.length}`,
          kk: `Токен жұмыс істейді: жарнама кабинеттері — ${r.accounts.length}`,
        },
      };
    },
    async status() { return statusNotYet(); },
  },

  // ============ Пиксель Meta (Conversions API) ============
  {
    id: 'meta_capi',
    category: 'pixel',
    name: { ru: 'Пиксель Meta (CAPI)', kk: 'Meta пикселі (CAPI)' },
    logo: '/brand/integrations/facebook.png',
    available: true,
    legacyTab: 'capi',
    gives: ['events_out'],
    auth: 'platform_token',
    fields: [
      {
        key: 'pixelId', type: 'text', required: true,
        label: { ru: 'Номер пикселя', kk: 'Пиксель нөмірі' },
        hint: { ru: 'Только цифры, из Events Manager', kk: 'Тек сан, Events Manager-ден' },
      },
    ],
    steps: {
      ru: [
        'Сначала подключите рекламу Meta — пиксель берёт её токен',
        'В Events Manager выберите пиксель и скопируйте его номер',
        'Выберите пиксель и этапы воронки — квалы и продажи будут уходить в Meta',
      ],
      kk: [
        'Алдымен Meta жарнамасын қосыңыз — пиксель оның токенін алады',
        'Events Manager-де пиксельді таңдап, нөмірін көшіріңіз',
        'Пиксельді мен воронка кезеңдерін таңдаңыз — квалдар мен сатулар Meta-ға жіберіледі',
      ],
    },
    writes: null, // события уходят НАРУЖУ в Meta, в системы клиента не пишем
    async test() { return testNotYet(); },
    async status() { return statusNotYet(); },
  },

  // ============ Altegio (записи/визиты/выручка, read-only) ============
  {
    id: 'altegio',
    category: 'booking',
    name: { ru: 'Altegio', kk: 'Altegio' },
    logo: '/brand/integrations/altegio.svg',
    available: true,
    gives: ['records', 'visits', 'revenue', 'managers', 'stages'],
    auth: 'platform_token',
    fields: [
      {
        key: 'partnerToken', type: 'secret', required: false, scope: 'platform',
        label: { ru: 'Партнёрский токен Altegio', kk: 'Altegio серіктестік токені' },
        hint: { ru: 'Заполняйте, только если меняете', kk: 'Тек ауыстырғанда толтырыңыз' },
      },
      {
        key: 'userToken', type: 'secret', required: false, scope: 'platform',
        label: { ru: 'Токен системного пользователя', kk: 'Жүйелік пайдаланушы токені' },
        hint: { ru: 'Меняйте обе строки вместе', kk: 'Екі жолды бірге ауыстырыңыз' },
      },
      {
        key: 'locationIds', type: 'multiselect', required: true,
        label: { ru: 'Филиалы проекта', kk: 'Жобаның филиалдары' },
        hint: { ru: 'Список берётся из платформенного токена', kk: 'Тізім платформалық токеннен алынады' },
        optionsFrom: 'platform_altegio_locations',
      },
    ],
    steps: {
      ru: [
        'Токены Altegio общие для всех проектов: если они уже заданы, пропустите шаг. Иначе вставьте партнёрский токен и токен системного пользователя',
        'Нажмите «Проверить подключение» — увидите филиалы, видимые токену',
        'Отметьте филиалы этого проекта и сохраните — записи пойдут в дашборд',
      ],
      kk: [
        'Altegio токендері барлық жобаға ортақ: егер олар берілген болса, қадамды өткізіп жіберіңіз. Әйтпесе серіктестік токенін және жүйелік пайдаланушы токенін қойыңыз',
        '«Қосылымды тексеру» түймесін басыңыз — токенге көрінетін филиалдар шығады',
        'Осы жобаның филиалдарын белгілеп сақтаңыз — жазбалар дашбордқа түседі',
      ],
    },
    writes: null, // read-only протокол (documents/altegio-readonly-protocol.md)
    exclusiveGroup: 'records_source',
    async test(tenantId) {
      // Только чтение (GET): филиалы, видимые платформенному токену, + записи за 7 дней
      // по филиалам проекта (до привязки — по всем видимым).
      try {
        const { listLocations, listAppointments } = await import('../services/altegio-client.ts');
        const { prisma } = await import('../lib/prisma.ts');
        const locs = await listLocations();
        const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { altegioLocationIds: true } });
        const own = ((t?.altegioLocationIds as unknown[]) ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
        const targets = own.length ? locs.filter((l) => own.includes(l.id)) : locs;
        const fmt = (d: Date) => d.toISOString().slice(0, 10);
        const from = fmt(new Date(Date.now() - 7 * 86_400_000));
        let records = 0;
        for (const l of targets) {
          records += (await listAppointments(l.id, { c_start_date: from, c_end_date: fmt(new Date()) })).length;
        }
        return {
          ok: true,
          summary: {
            ru: `Нашли филиалов: ${targets.length}, записей за 7 дней: ${records}`,
            kk: `Табылды: филиалдар — ${targets.length}, 7 күндегі жазбалар — ${records}`,
          },
        };
      } catch (e) {
        return { ok: false, summary: { ru: 'Altegio не отвечает', kk: 'Altegio жауап бермейді' }, error: (e as Error).message };
      }
    },
    async status() { return statusNotYet(); },
  },

  // ============ amoCRM ============
  {
    id: 'amocrm',
    category: 'crm',
    name: { ru: 'amoCRM', kk: 'amoCRM' },
    logo: '/brand/integrations/amocrm-og.png',
    available: true,
    gives: ['leads', 'stages', 'managers', 'revenue'],
    auth: 'oauth',
    fields: [
      {
        key: 'subdomain', type: 'text', required: true,
        label: { ru: 'Адрес аккаунта', kk: 'Аккаунт мекенжайы' },
        hint: { ru: '<name>.amocrm.ru', kk: '<name>.amocrm.ru' },
      },
      {
        key: 'integrationId', type: 'text', required: true,
        label: { ru: 'ID интеграции', kk: 'Интеграция ID-сі' },
        hint: { ru: 'amoCRM → Настройки → Интеграции', kk: 'amoCRM → Параметрлер → Интеграциялар' },
      },
      {
        key: 'clientSecret', type: 'secret', required: true,
        label: { ru: 'Секретный ключ', kk: 'Құпия кілт' },
      },
      {
        key: 'token', type: 'secret', required: false,
        label: { ru: 'Долгосрочный токен', kk: 'Ұзақ мерзімді токен' },
        hint: { ru: 'Альтернатива OAuth: вместо ID и секрета', kk: 'OAuth орнына: ID мен кілттің орнына' },
      },
    ],
    steps: {
      ru: [
        'В amoCRM создайте интеграцию: Настройки → Интеграции → «+» — скопируйте адрес аккаунта, ID и секретный ключ',
        'Вставьте их в поля ниже и нажмите «Проверить подключение»',
        'Подтвердите доступ в открывшемся окне amoCRM — воронка появится в админке',
      ],
      kk: [
        'amoCRM-де интеграция жасаңыз: Параметрлер → Интеграциялар → «+» — аккаунт мекенжайын, ID және құпия кілтті көшіріңіз',
        'Оларды төмендегі өрістерге қойып, «Қосылымды тексеру» түймесін басыңыз',
        'Ашылған amoCRM терезесінде қолжетімділікті растаңыз — воронка әкімші панелінде пайда болады',
      ],
    },
    // Решение владельца §10 п.1 (вариант б): CRM клиентов — только чтение без согласования.
    // У существующих amo-проектов запись включена (поведение не меняется), у новых — выключена.
    writes: {
      optIn: true,
      note: {
        ru: 'Если выключить, в amoCRM ничего не пишем, только читаем сделки; квалы и продажи доезжают в дашборд раз в час. У новых проектов запись выключена до согласия клиента.',
        kk: 'Өшірсеңіз, amoCRM-ға ештеңе жазбаймыз, тек мәмілелерді оқимыз; квалдар мен сатулар дашбордқа сағатына бір рет жетеді. Жаңа жобаларда жазу клиент келіспейінше өшірулі.',
      },
      what: [
        { ru: 'Подписка на вебхуки amoCRM (события сделок)', kk: 'amoCRM вебхуктарына жазылу (мәміле оқиғалары)' },
        { ru: 'Создание полей «WA: Источник / Кампания / …» в сделках', kk: '«WA: Дереккөз / Науқан / …» өрістерін мәмілелерде жасау' },
        { ru: 'Обновление сделок каждый час (UTM-метки из WhatsApp)', kk: 'Мәмілелерді сағат сайын жаңарту (WhatsApp UTM-белгілері)' },
      ],
    },
    exclusiveGroup: 'records_source',
    async test(tenantId) {
      // Только чтение (GET): аккаунт + воронки.
      try {
        const { getTenantAmoClient } = await import('../services/tenant-amo.ts');
        const client = await getTenantAmoClient(tenantId);
        const r = await client.testConnection();
        if (!r.ok) return mapReadyCheck(r);
        const pipes = await client.fetchPipelines().catch(() => []);
        return {
          ok: true,
          summary: {
            ru: `Аккаунт «${r.account.name}» на связи, воронок: ${pipes.length}`,
            kk: `«${r.account.name}» аккаунты байланыста, воронкалар: ${pipes.length}`,
          },
        };
      } catch (e) {
        return { ok: false, summary: { ru: 'amoCRM не подключён', kk: 'amoCRM қосылмаған' }, error: (e as Error).message };
      }
    },
    async status() { return statusNotYet(); },
  },

  // ============ Bitrix24 ============
  {
    id: 'bitrix24',
    category: 'crm',
    name: { ru: 'Bitrix24', kk: 'Bitrix24' },
    logo: '/brand/integrations/bitrix24.svg',
    available: true,
    gives: ['leads', 'stages', 'managers', 'revenue'],
    auth: 'webhook_url',
    fields: [
      {
        // secret, а не text: в адресе вебхука токен. С text экран не показывал «задан», поле стояло пустым,
        // и «Сохранить» с пустым полем давал 400 при рабочем Bitrix (владелец, 27.10).
        key: 'webhookUrl', type: 'secret', required: true,
        label: { ru: 'Адрес входящего вебхука', kk: 'Кіріс вебхуктың мекенжайы' },
        hint: { ru: 'https://<домен>/rest/<id>/<токен>/', kk: 'https://<домен>/rest/<id>/<токен>/' },
      },
    ],
    steps: {
      ru: [
        'В Bitrix24 создайте входящий вебхук: Разработчикам → Другое → Входящий вебхук',
        'Дайте право CRM и скопируйте адрес вебхука',
        'Вставьте адрес ниже и нажмите «Проверить подключение» — увидите, сколько сделок доступно',
      ],
      kk: [
        'Bitrix24-те кіріс вебхук жасаңыз: Әзірлеушілерге → Басқа → Кіріс вебхук',
        'CRM құқығын беріп, вебхук мекенжайын көшіріңіз',
        'Мекенжайды төменге қойып, «Қосылымды тексеру» түймесін басыңыз — қолжетімді мәмілелер саны көрінеді',
      ],
    },
    // Запись UTM в сделки выключена по умолчанию, включается осознанно (PUT /bitrix/utm-writeback).
    writes: {
      optIn: true,
      what: [
        { ru: 'UTM-метки из WhatsApp записываются в сделки Bitrix', kk: 'WhatsApp UTM-белгілері Bitrix мәмілелеріне жазылады' },
      ],
    },
    exclusiveGroup: 'records_source',
    async test(tenantId) {
      // Только чтение (GET): сделки (лимит 1 страница) + воронки со стадиями.
      try {
        const { createBitrixAdapter } = await import('../connectors/bitrix-adapter.ts');
        const adapter = await createBitrixAdapter(tenantId);
        const r = await adapter.testConnection();
        if (!r.ok) return mapReadyCheck(r);
        const pipes = await adapter.fetchPipelines();
        return {
          ok: true,
          summary: {
            ru: `${r.info}; воронок: ${pipes.length}`,
            kk: `${r.info}; воронкалар: ${pipes.length}`,
          },
        };
      } catch (e) {
        return { ok: false, summary: { ru: 'Bitrix24 не подключён', kk: 'Bitrix24 қосылмаған' }, error: (e as Error).message };
      }
    },
    async status() { return statusNotYet(); },
  },

  // ============ Telegram-отчёты (бот для клиента) ============
  {
    id: 'telegram_reports',
    category: 'notify',
    name: { ru: 'Telegram-отчёты', kk: 'Telegram-есептер' },
    logo: '/brand/integrations/telegram.svg',
    available: true,
    legacyTab: 'dashboard',
    gives: ['reports'],
    auth: 'code', // онбординг по коду-паролю клиента (reportAccessCodeHash)
    fields: [], // подключается ботом, форма не нужна
    steps: {
      ru: [
        'Откройте бот отчётов и нажмите «Старт»',
        'Введите код-пароль клиента — он во вкладке «Доступ клиента»',
        'Готово: отчёт придёт по расписанию, кнопка «Отчёт сейчас» — в любое время',
      ],
      kk: [
        'Есеп ботын ашып, «Бастау» түймесін басыңыз',
        'Клиенттің код-құпиясөзін енгізіңіз — ол «Клиентке қолжетімділік» қойындысында',
        'Дайын: есеп кесте бойынша келеді, «Есеп қазір» түймесі — кез келген уақытта',
      ],
    },
    writes: null,
    async test() { return testNotYet(); },
    async status() { return statusNotYet(); },
  },

  // ============ Telegram-алёрты (чат команды клиента) ============
  {
    id: 'telegram_alerts',
    category: 'notify',
    name: { ru: 'Telegram-алёрты', kk: 'Telegram-дабылдары' },
    logo: '/brand/integrations/telegram.svg',
    available: true,
    legacyTab: 'tg',
    gives: ['reports'],
    auth: 'code',
    fields: [
      {
        key: 'tgAlertChatId', type: 'text', required: false,
        label: { ru: 'chat_id группы алёртов', kk: 'Дабылдар тобының chat_id' },
      },
    ],
    steps: {
      ru: [
        'Создайте группу для алёртов и добавьте туда бота администратором',
        'Узнайте chat_id группы (например, через @username_to_id_bot)',
        'Вставьте chat_id в поле ниже — критичные проблемы будут приходить в группу',
      ],
      kk: [
        'Дабылдар тобын құрып, ботты оған әкімші ретінде қосыңыз',
        'Топтың chat_id мәнін алыңыз (мысалы, @username_to_id_bot арқылы)',
        'chat_id мәнін төмендегі өріске қойыңыз — маңызды мәселелер топқа келеді',
      ],
    },
    writes: null,
    async test() { return testNotYet(); },
    async status() { return statusNotYet(); },
  },

  // ============ TikTok Ads (spend) ============
  {
    id: 'tiktok_ads',
    category: 'ads',
    name: { ru: 'TikTok Ads', kk: 'TikTok Ads' },
    logo: null, // логотип TikTok без письменного разрешения нельзя (ТЗ §7) — нейтральная иконка
    available: true,
    legacyTab: 'tiktok',
    gives: ['spend'],
    auth: 'code', // auth_code → access_token
    fields: [
      { key: 'appId', type: 'text', required: true, label: { ru: 'App ID', kk: 'App ID' } },
      { key: 'secret', type: 'secret', required: true, label: { ru: 'Secret', kk: 'Secret' } },
      {
        key: 'advertiserId', type: 'text', required: true,
        label: { ru: 'ID кабинета (advertiser_id)', kk: 'Кабинет ID-сі (advertiser_id)' },
        hint: { ru: 'Несколько кабинетов — через запятую', kk: 'Бірнеше кабинет — үтір арқылы' },
      },
      {
        key: 'authCode', type: 'secret', required: false,
        label: { ru: 'Код подтверждения (auth_code)', kk: 'Растау коды (auth_code)' },
        hint: { ru: 'Вместо готового access_token', kk: 'Дайын access_token орнына' },
      },
    ],
    steps: {
      ru: [
        'В TikTok Business Center создайте приложение — получите App ID и Secret',
        'Вставьте App ID, Secret и advertiser_id кабинета в поля ниже',
        'Пройдите подтверждение (auth_code) — кабинет появится в отчётах вместе с Meta',
      ],
      kk: [
        'TikTok Business Center-де қосымша жасаңыз — App ID пен Secret аласыз',
        'App ID, Secret және кабинеттің advertiser_id мәнін өрістерге қойыңыз',
        'Растаудан өтіңіз (auth_code) — кабинет Meta-мен бірге есептерде пайда болады',
      ],
    },
    writes: null, // только чтение статистики
    async test(tenantId) {
      const { fetchTiktokAccountHealth } = await import('../services/tenant-tiktok.ts');
      const h = await fetchTiktokAccountHealth(tenantId);
      if (!h) return { ok: false, summary: { ru: 'TikTok не подключён', kk: 'TikTok қосылмаған' }, error: 'not configured' };
      if (!h.ok) return { ok: false, summary: { ru: `Кабинет TikTok: статус ${h.status}`, kk: `TikTok кабинеты: күйі ${h.status}` }, error: h.status };
      return { ok: true, summary: { ru: 'Кабинет TikTok активен', kk: 'TikTok кабинеты белсенді' } };
    },
    async status() { return statusNotYet(); },
  },

  // ============ Google Ads (spend) ============
  {
    id: 'google_ads',
    category: 'ads',
    name: { ru: 'Google Ads', kk: 'Google Ads' },
    logo: null, // логотип Google Ads нельзя (ТЗ §7) — нейтральная иконка
    available: true,
    legacyTab: 'google-ads',
    gives: ['spend'],
    auth: 'code', // paste-паттерн: developer token + OAuth client + refresh token
    fields: [
      { key: 'customerId', type: 'text', required: true, label: { ru: 'ID кабинета', kk: 'Кабинет ID-сі' }, hint: { ru: 'Например, 123-456-7890', kk: 'Мысалы, 123-456-7890' } },
      { key: 'loginCustomerId', type: 'text', required: false, label: { ru: 'ID управляющего аккаунта', kk: 'Басқарушы аккаунт ID-сі' } },
      { key: 'developerToken', type: 'secret', required: true, label: { ru: 'Developer token', kk: 'Developer token' } },
      { key: 'clientId', type: 'text', required: true, label: { ru: 'OAuth client_id', kk: 'OAuth client_id' } },
      { key: 'clientSecret', type: 'secret', required: true, label: { ru: 'OAuth client_secret', kk: 'OAuth client_secret' } },
      { key: 'refreshToken', type: 'secret', required: true, label: { ru: 'Refresh token', kk: 'Refresh token' } },
    ],
    steps: {
      ru: [
        'Получите developer token (Google Ads API Center) и создайте OAuth-клиент',
        'Сделайте refresh token через OAuth Playground, подставив свой client_id и secret',
        'Вставьте креды и ID кабинета в поля ниже',
      ],
      kk: [
        'Developer token алыңыз (Google Ads API Center) және OAuth-клиент жасаңыз',
        'OAuth Playground арқылы өз client_id пен secretіңізді қойып, refresh token жасаңыз',
        'Кредтер мен кабинет ID-сін өрістерге қойыңыз',
      ],
    },
    writes: null, // только чтение статистики
    async test(tenantId) {
      const { testGoogleAds } = await import('../services/tenant-google-ads.ts');
      return mapReadyCheck(await testGoogleAds(tenantId));
    },
    async status() { return statusNotYet(); },
  },

  // ============ Параплан CRM (заявки, ученики, оплаты; строго чтение) ============
  // Протокол: documents/paraplan-readonly-protocol.md. Не источник воронки (exclusiveGroup нет):
  // переписки по-прежнему идут из Bitrix24, Параплан добавляет к ним квалы и продажи. Аккаунты проверяет
  // и сохраняет отдельный набор эндпоинтов (/admin/tenants/:id/paraplan/*, integrations/paraplan-admin.ts):
  // вход в Параплан нельзя крутить циклом (после 5 неудач он включает капчу), поэтому «Проверить»
  // у каждого аккаунта отдельная и с лимитом.
  {
    id: 'paraplan',
    category: 'crm',
    name: { ru: 'Параплан CRM', kk: 'Параплан CRM' },
    logo: '/brand/integrations/paraplan.svg', // знак с paraplancrm.ru (logo-mobile.svg), решение владельца 24.10
    available: true,
    gives: ['leads', 'revenue'],
    auth: 'own_token',
    fields: [
      {
        key: 'accounts', type: 'list', required: true,
        label: { ru: 'Аккаунты филиалов', kk: 'Филиалдар аккаунттары' },
        // companyId (и название филиала из Параплана) вводить не нужно: их подставляет кнопка «Проверить»
        // (вход + GET /api/open/user -> currentCompanyId и имя из user.companyList).
        item: [
          { key: 'branch', type: 'text', required: true, label: { ru: 'Название филиала', kk: 'Филиал атауы' } },
          { key: 'username', type: 'text', required: true, label: { ru: 'Логин сотрудника', kk: 'Қызметкердің логині' } },
          { key: 'password', type: 'secret', required: true, label: { ru: 'Пароль сотрудника', kk: 'Қызметкердің құпиясөзі' } },
        ],
      },
    ],
    steps: {
      ru: [
        'В Параплане создайте одного сотрудника и дайте ему роль «только просмотр» в каждом нужном филиале: доступ к заявкам, ученикам, телефонам учеников, абонементам, финансам и отчётам. Права на добавление, изменение и удаление не давайте.',
        'Впишите логин и пароль этого сотрудника один раз и нажмите «Проверить»: мы найдём филиалы, где у него есть роль, и заведём строку на каждый. Лишний филиал уберите кнопкой «Убрать» и нажмите «Сохранить».',
        'Если вход прошёл и филиал определился, данные начнут приходить в течение получаса. Если Параплан попросит капчу, войдите в кабинет вручную и сообщите нам.',
      ],
      kk: [
        'Параплан жүйесінде бір қызметкер жасап, оған қажет әр филиалда «тек қарау» рөлін беріңіз: өтінімдерге, оқушыларға, оқушылардың телефондарына, абонементтерге, қаржыға және есептерге қолжетімділік. Қосу, өзгерту және жою құқықтарын бермеңіз.',
        'Осы қызметкердің логині мен құпиясөзін бір рет енгізіп, «Тексеру» батырмасын басыңыз: рөлі бар филиалдарды біз өзіміз тауып, әрқайсысына жол қосамыз. Артық филиалды «Алып тастау» батырмасымен алып тастап, «Сақтау» батырмасын басыңыз.',
        'Кіру сәтті өтіп, филиал анықталса, деректер жарты сағат ішінде келе бастайды. Параплан капча сұраса, кабинетке қолмен кіріп, бізге хабарлаңыз.',
      ],
    },
    writes: null, // в данные клиента в Параплане ничего не пишет; единственный PATCH — текущий филиал своего служебного пользователя (протокол §1)
    async test(tenantId) {
      // Без запросов к Параплану: вход чаще раза в 30 секунд запрещён (капча после 5 неудач). Живая проверка
      // идёт кнопкой «Проверить» у каждого аккаунта; здесь только итог последнего прохода синка.
      const { prisma } = await import('../lib/prisma.ts');
      const { decryptParaplanAccounts, getParaplanStatus } = await import('../services/paraplan-client.ts');
      try {
        const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { paraplanAccountsEnc: true } });
        const accounts = decryptParaplanAccounts(t?.paraplanAccountsEnc);
        if (!accounts.length) {
          return { ok: false, summary: { ru: 'Параплан не подключён', kk: 'Параплан қосылмаған' }, error: 'не подключён: нет ни одного аккаунта' };
        }
        const bad = accounts.filter((a) => getParaplanStatus(tenantId, a.companyId)?.ok === false);
        if (bad.length) {
          return {
            ok: false,
            summary: { ru: 'Проверка не прошла', kk: 'Тексеру сәтсіз аяқталды' },
            error: `по филиалам нет данных: ${bad.map((a) => a.branch).join(', ')}`,
          };
        }
        return {
          ok: true,
          summary: { ru: `Филиалов: ${accounts.length}, данные идут`, kk: `Филиалдар: ${accounts.length}, деректер келіп жатыр` },
        };
      } catch (e) {
        return { ok: false, summary: { ru: 'Параплан не отвечает', kk: 'Параплан жауап бермейді' }, error: (e as Error).message };
      }
    },
    async status() { return statusNotYet(); },
  },
];

/** Тестам и будущим интеграциям: зарегистрировать запись в живой каталог.
 *  Экран в админке появится сам, без правок tenants.html. */
export function registerIntegration(def: IntegrationDef): void {
  if (INTEGRATIONS.some((i) => i.id === def.id)) {
    throw new Error(`integration '${def.id}' already registered`);
  }
  INTEGRATIONS.push(def);
}

/** Сериализация для GET /admin/integrations/catalog: без функций (test/status живут
 *  на сервере) и без секретов — FieldDef не содержит значений, только описание полей. */
export function catalogJson(): Array<Omit<IntegrationDef, 'test' | 'status'>> {
  return INTEGRATIONS.map(({ test: _test, status: _status, ...rest }) => rest);
}
