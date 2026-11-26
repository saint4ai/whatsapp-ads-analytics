// Параплан CRM: открытое API https://paraplancrm.ru (/api/open/*, /api/public/*). СТРОГО ТОЛЬКО ЧТЕНИЕ.
// Форма ответов по официальной спецификации Swagger 2.0 версии 1.54.1 (получена от поддержки Параплана
// 23.10.2026, лежит у нас вне репозитория, см. протокол). Версии API могут меняться, поэтому форма каждого
// ответа проверяется. Протокол: documents/paraplan-readonly-protocol.md.
//
// ПРОТОКОЛ ЗАЩИТЫ ДАННЫХ КЛИЕНТА:
//  1. Белый список «метод + путь» (ALLOWED). Всё остальное assertAllowed отвергает ДО сетевого
//     вызова: создать, изменить или удалить что-либо в Параплане наш код не может. POST в списке это
//     вход и поиск списков с фильтрами (так запрашивает списки сам кабинет), не запись.
//  2. PATCH user/company (смена текущего филиала) разрешён ТОЛЬКО как настройка нашего собственного служебного
//     пользователя «только просмотр» (решение Александра 24.10.2026): тело строго {companyId}, и только
//     компания своего аккаунта. Данные клиента переключение не меняет. Филиал общий на пользователя, поэтому
//     под этим пользователем никто из людей не работает, а учётки сотрудников клиента в дашборд не подключают.
//     Один пользователь может обслуживать несколько филиалов (строки с одним логином): перед КАЖДЫМ запросом
//     аккаунта alignCompany убеждается, что выставлен его филиал, иначе переключает и проверяет GET user.
//     Нет компании в companyList (активная роль) или не переключилось: стоп company_mismatch.
//  3. Капчу не решаем и не обходим: ответ входа с captcha останавливает аккаунт (ParaplanCaptchaError).
//     Повторные входы не крутим: частые неудачные входы и вызывают капчу.
//  4. Нагрузка: запросы по одному, не чаще 1 в секунду на весь процесс (один шлюз на все аккаунты и
//     тенанты: к Параплану мы ходим с одного IP), не больше PARAPLAN_MAX_REQUESTS_PER_TICK за тик на
//     аккаунт. Официальных лимитов у Параплана нет (нет X-RateLimit-*), стресс-тесты по кабинетам клиентов
//     запрещены. 429 и 503 = пауза аккаунта (Retry-After или 1, 2, 4, 8, 16, 30 минут с джиттером), без остановки.
//  5. Пароли только шифрованным полем Tenant.paraplanAccountsEnc (AES-GCM), в логи не пишутся.

import { z } from 'zod';
import { decrypt } from '../lib/crypto.ts';
import { logger } from '../lib/logger.ts';
import { DEFAULT_TIME_ZONE, normalizeTimeZone } from '../connectors/paraplan-adapter.ts';

const log = logger.child({ component: 'paraplan-client' });

export const PARAPLAN_BASE = 'https://paraplancrm.ru';
const MIN_INTERVAL_MS = 1000; // 1 запрос в секунду на весь процесс
/** Потолок запросов к Параплану за один тик на один аккаунт (вход тоже считается). Не хватило: тик
 *  дописывает то, что успел прочитать полностью, остальное уходит в следующий тик. */
export const PARAPLAN_MAX_REQUESTS_PER_TICK = 60;
/** Пауза аккаунта при 429/503 без Retry-After: 1, 2, 4, 8, 16, 30 минут (дальше 30), с джиттером ±20%. */
const THROTTLE_LADDER_MIN = [1, 2, 4, 8, 16, 30];
const MAX_PAUSE_MS = 60 * 60_000; // Retry-After длиннее часа не слушаем
const TIMEOUT_MS = 20_000;
export const PAGE_SIZE = 100; // size > 100 сервер отвергает (422)
const MAX_PAGES = 100;
const USER_AGENT = 'orbita-dashboard/paraplan-sync (read-only)';

// ─── Аккаунты тенанта ────────────────────────────────────────────────────────

/** Один аккаунт = один филиал (компания Параплана) и свой сотрудник «только просмотр». */
export interface ParaplanAccount {
  companyId: string;
  branch: string;
  username: string;
  password: string;
}

const accountsSchema = z.array(z.object({
  companyId: z.string().min(1),
  branch: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
}));

/** Расшифровать список аккаунтов тенанта (Tenant.paraplanAccountsEnc). Пусто → []. Битый JSON или
 *  не та форма бросают ошибку БЕЗ содержимого (в нём пароли). */
export function decryptParaplanAccounts(enc: string | null | undefined): ParaplanAccount[] {
  if (!enc) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(decrypt(enc));
  } catch {
    throw new Error('paraplanAccountsEnc: не удалось расшифровать или разобрать');
  }
  const r = accountsSchema.safeParse(parsed);
  if (!r.success) throw new Error('paraplanAccountsEnc: неверная форма списка аккаунтов');
  return r.data;
}

// ─── Ошибки ──────────────────────────────────────────────────────────────────

/** Причины остановки аккаунта: синк его не трогает до перезапуска или ручного сброса. */
export type ParaplanBlockReason = 'captcha' | 'login_failed' | 'unauthorized' | 'company_mismatch' | 'shape_changed';

export class ParaplanError extends Error {
  constructor(public reason: ParaplanBlockReason | 'http' | 'not_allowed' | 'throttled' | 'budget' | 'paraplan_payment_overdue', message: string) {
    super(message);
  }
}
export class ParaplanCaptchaError extends ParaplanError {
  constructor() { super('captcha', 'Параплан просит капчу: войти вручную, синк аккаунта остановлен'); }
}
export class ParaplanShapeError extends ParaplanError {
  constructor(message: string) { super('shape_changed', message); }
}
export class ParaplanAuthError extends ParaplanError {
  constructor(reason: 'login_failed' | 'unauthorized' | 'company_mismatch', message: string) { super(reason, message); }
}
export class ParaplanHttpError extends ParaplanError {
  constructor(public status: number, path: string) { super('http', `Параплан ${path}: HTTP ${status}`); }
}
/** 429 или 503: Параплан просит не частить. Аккаунт НЕ останавливается, он на паузе до until.
 *  shared: запрос не ушёл, потому что пауза объявлена другим аккаунтом (она общая на хост). */
export class ParaplanThrottledError extends ParaplanError {
  constructor(public status: number, public until: Date, path: string, public shared = false) {
    super('throttled', shared
      ? `Параплан ${path}: общая пауза хоста до ${until.toISOString()}`
      : `Параплан ${path}: HTTP ${status}, пауза до ${until.toISOString()}`);
  }
}
/** 402: у компании просрочена оплата самого Параплана. По спецификации такие методы недоступны, у отчёта
 *  по продажам абонементов это прямо указано. Аккаунт не останавливается: остальное читается. */
export class ParaplanPaymentOverdueError extends ParaplanError {
  constructor(path: string) { super('paraplan_payment_overdue', `Параплан ${path}: HTTP 402, у компании просрочена оплата Параплана`); }
}
/** Исчерпан потолок запросов за тик. */
export class ParaplanBudgetError extends ParaplanError {
  constructor(max: number = PARAPLAN_MAX_REQUESTS_PER_TICK) { super('budget', `Параплан: исчерпан потолок ${max} запросов за тик`); }
}
export class ParaplanNotAllowedError extends ParaplanError {
  constructor(method: string, path: string) { super('not_allowed', `Параплан: запрос ${method} ${path} вне белого списка (клиент только для чтения)`); }
}

// ─── Белый список ────────────────────────────────────────────────────────────

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const USER_COMPANY_PATH = '/api/open/user/company';
/** Тело смены филиала: ровно одно поле companyId (uuid), больше ничего. */
function isCompanySwitchBody(b: unknown): boolean {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) return false;
  const keys = Object.keys(b);
  const id = (b as Record<string, unknown>).companyId;
  return keys.length === 1 && keys[0] === 'companyId' && typeof id === 'string' && new RegExp(`^${UUID}$`, 'i').test(id);
}
const ALLOWED: ReadonlyArray<{ method: 'GET' | 'POST' | 'PATCH'; path: RegExp; body?: (b: unknown) => boolean }> = [
  { method: 'GET', path: /^\/api\/public\/ping$/ }, // публичный: отдаёт куки XSRF-TOKEN и JSESSIONID (GET /crm/ кук не ставит)
  { method: 'POST', path: /^\/api\/public\/login$/ },
  { method: 'GET', path: /^\/api\/open\/user$/ },
  // единственная запись: текущий филиал нашего служебного пользователя; тело проверяется, а companyId дополнительно
  // сверяется с аккаунтом сессии в send (чужую компанию переключить нельзя)
  { method: 'PATCH', path: /^\/api\/open\/user\/company$/, body: isCompanySwitchBody },
  { method: 'GET', path: /^\/api\/open\/company\/finances\/income\/paginated$/ },
  { method: 'GET', path: /^\/api\/open\/company\/finances\/incomeFromSubscriptions$/ },
  { method: 'GET', path: /^\/api\/open\/company\/finances\/categories\/income$/ },
  { method: 'GET', path: /^\/api\/open\/company\/finances\/sources$/ },
  { method: 'GET', path: /^\/api\/open\/leads\/statuses$/ },
  { method: 'GET', path: /^\/api\/open\/students\/statuses$/ },
  { method: 'GET', path: new RegExp(`^/api/open/leads/${UUID}$`, 'i') },
  { method: 'GET', path: new RegExp(`^/api/open/students/${UUID}$`, 'i') },
  { method: 'POST', path: /^\/api\/open\/leads\/paginated$/ },
  { method: 'POST', path: /^\/api\/open\/students\/paginated$/ },
  { method: 'POST', path: /^\/api\/open\/reports\/subscriptions\/sales$/ },
];

/** Бросает ParaplanNotAllowedError, если «метод + путь (+ тело там, где оно ограничено)» нет в белом списке.
 *  Вызывается до сети. */
export function assertAllowed(method: string, path: string, body?: unknown): void {
  const hit = ALLOWED.find((a) => a.method === method && a.path.test(path));
  if (!hit || (hit.body && !hit.body(body))) throw new ParaplanNotAllowedError(method, path);
}

// ─── Сессия аккаунта ─────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Один шлюз на хост paraplancrm.ru для ВСЕХ аккаунтов и тенантов процесса. Слот занимается синхронно,
 *  поэтому даже одновременные вызовы выстраиваются в очередь с интервалом не меньше minIntervalMs. */
let nextSlotAt = 0;
async function gate(minIntervalMs: number): Promise<void> {
  if (minIntervalMs <= 0) return; // тесты: без шлюза
  const now = Date.now();
  if (nextSlotAt - now > 5 * 60_000) nextSlotAt = now; // часы ушли назад: очередь не должна застрять в будущем
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + minIntervalMs;
  if (at > now) await sleep(at - now);
}

/** Общая пауза хоста paraplancrm.ru: любой 429/503 останавливает запросы ВСЕХ аккаунтов процесса до этого
 *  момента (мы ходим с одного IP, лимит Параплана один на всех). Запросы в паузу не уходят, а сразу
 *  получают ParaplanThrottledError. */
let hostPausedUntil = 0;
export function hostThrottledUntil(): Date | null {
  return hostPausedUntil > Date.now() ? new Date(hostPausedUntil) : null;
}
/** Ручной сброс общей паузы хоста (после проверки, что Параплан снова отвечает). */
export function clearParaplanHostPause(): void {
  hostPausedUntil = 0;
  nextSlotAt = 0; // и сдвиг общего шлюза, который вместе с паузой был выставлен вперёд
}

/** Retry-After: секунды или HTTP-дата. Не разобрали или не в будущем: null. */
function parseRetryAfter(v: string | null, now: number): number | null {
  if (!v) return null;
  const t = v.trim();
  const ms = /^\d+$/.test(t) ? Number(t) * 1000 : Date.parse(t) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Отказ в доступе: 401, 403 и любой 3xx. Редирект значит «сессия не принята» (обычно на страницу входа).
 *  За Location мы не ходим никогда: fetch с redirect:'manual'. */
const isAuthFail = (status: number) => status === 401 || status === 403 || (status >= 300 && status < 400);

interface SendOpts {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Эти статусы вернуть как null, без повторного входа и без остановки аккаунта (одна недоступная карточка). */
  nullOn?: number[];
  /** Чей тик платит за этот запрос (потолок и счётчик). По умолчанию сама сессия; переключение филиала на
   *  чужой сессии того же логина платит тот, у кого сейчас идёт тик (ParaplanLogin.tickOwner). */
  payer?: ParaplanSession;
}

/** Лимиты одного тика аккаунта (настройки частоты синка): потолок запросов и пауза между запросами в мс. */
export interface ParaplanTickLimits { maxRequests?: number; pauseMs?: number }

/** Компания пользователя Параплана с активной ролью (по user.companyList). */
export interface ParaplanCompany { companyId: string; name: string | null }

/** Вход служебного пользователя Параплана в процессе. Текущий филиал хранится в Параплане на пользователе, а не на
 *  сессии, поэтому строки-филиалы с одним логином (ключ tenantId + логин, см. getParaplanSession) делят один такой
 *  объект: одни куки и один вход (меньше входов, меньше риск капчи) и общая память о том, какой филиал выставлен
 *  сейчас. Здесь только то, что общее на пользователя; всё, что зависит от компании (счётчики тика, пояс,
 *  остановка company_mismatch), живёт в ParaplanSession своего аккаунта. */
export class ParaplanLogin {
  cookies = new Map<string, string>();
  loggedIn = false;
  /** Остановка уровня входа (captcha, login_failed): повторная попытка входа за соседний филиал привела бы к
   *  новой неудаче, поэтому она одна на всех. Снимается ручным сбросом (resetParaplanAccount). */
  blocked: ParaplanBlockReason | null = null;
  /** Какой филиал выставлен пользователю в Параплане по нашим данным (последний GET user или проверенный PATCH).
   *  null: неизвестно (не входили, или PATCH ушёл, а проверить не успели): тогда сначала читаем GET user. */
  currentCompanyId: string | null = null;
  /** Компании пользователя с активной ролью по последнему GET user. */
  companies: ParaplanCompany[] = [];
  /** Сессия, у которой сейчас идёт тик: переключения филиала на сессии соседнего филиала того же логина идут в её
   *  потолок запросов и счётчик (запрос в чужой филиал для склейки по телефону переключает и потом возвращает). */
  tickOwner: ParaplanSession | null = null;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(readonly password: string) {}

  /** Забыть вход: куки, память о филиале и остановку уровня входа (после ручного входа человека в кабинет). */
  reset(): void {
    this.cookies.clear();
    this.loggedIn = false;
    this.blocked = null;
    this.currentCompanyId = null;
    this.companies = [];
  }

  /** Один пользователь Параплана = одна очередь: проверка филиала и сам запрос соседних строк не перемешиваются,
   *  иначе между «филиал выставлен» и запросом другая строка успела бы переключить его. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

export class ParaplanSession {
  /** Остановка этой строки (по её компании или данным); остановка уровня входа лежит в shared. */
  private ownBlocked: ParaplanBlockReason | null = null;
  /** Причина остановки: пока стоит, ни входов, ни запросов этот аккаунт не делает. */
  get blocked(): ParaplanBlockReason | null { return this.ownBlocked ?? this.shared.blocked; }
  set blocked(v: ParaplanBlockReason | null) { this.ownBlocked = v; }
  /** Пояс компании по ответу Параплана (GET user, user.companySettings.timeZone.id); пока не вошли, Asia/Almaty. */
  timeZone: string = DEFAULT_TIME_ZONE;
  /** Пауза после 429/503: до этого момента аккаунт не трогаем. Сбрасывается успешным тиком. */
  throttledUntil: Date | null = null;
  private throttleCount = 0;
  /** Счётчики текущего (или последнего) тика: запросы, ответы 429/503 и переключения филиала. */
  tickRequests = 0;
  tickHttp429 = 0;
  tickHttp503 = 0;
  tickSwitches = 0;
  private inTick = false;
  /** Потолок запросов и пауза между ними на текущий тик; по умолчанию прежние константы (настройки частоты
   *  в админке передаёт синк через beginTick). Пауза null: берём minIntervalMs сессии или MIN_INTERVAL_MS. */
  private tickMaxRequests = PARAPLAN_MAX_REQUESTS_PER_TICK;
  private tickPauseMs: number | null = null;

  constructor(
    readonly account: ParaplanAccount,
    private opts: { minIntervalMs?: number; retryBaseMs?: number; acceptAnyCompany?: boolean } = {},
    /** Общий вход логина. Без него сессия живёт одна (проверка подключения, тесты). */
    readonly shared: ParaplanLogin = new ParaplanLogin(account.password),
  ) {}

  /** Компания, в которую смотрит сессия (по GET user после входа). */
  company: { id: string; name: string | null } | null = null;

  /** Начало тика аккаунта: счётчики с нуля, действует потолок запросов (по умолчанию
   *  PARAPLAN_MAX_REQUESTS_PER_TICK) и, если задана, пауза между запросами на время тика. */
  beginTick(limits: ParaplanTickLimits = {}): void {
    this.inTick = true;
    this.shared.tickOwner = this;
    this.tickMaxRequests = limits.maxRequests ?? PARAPLAN_MAX_REQUESTS_PER_TICK;
    this.tickPauseMs = limits.pauseMs ?? null;
    this.tickRequests = 0;
    this.tickHttp429 = 0;
    this.tickHttp503 = 0;
    this.tickSwitches = 0;
  }

  endTick(): void {
    this.inTick = false;
    if (this.shared.tickOwner === this) this.shared.tickOwner = null;
    this.tickPauseMs = null; // запросы вне тика (проверка аккаунта) идут с обычной паузой
  }

  /** Засчитать в потолок тика этого аккаунта запрос, который пойдёт через сессию ДРУГОГО аккаунта (проверка
   *  номера по сети филиалов). Потолок исчерпан: ParaplanBudgetError, запрос не делаем. Переключение филиала на
   *  той сессии, если оно понадобится, засчитывается отдельно (tickOwner). */
  reserveRequest(): void {
    if (this.inTick && this.tickRequests >= this.tickMaxRequests) throw new ParaplanBudgetError(this.tickMaxRequests);
    this.tickRequests++;
  }

  /** Тик прошёл без 429/503: паузу и ступень лесенки сбрасываем. */
  clearThrottle(): void {
    this.throttledUntil = null;
    this.throttleCount = 0;
  }

  /** 429/503: поставить аккаунт на паузу. Retry-After, если есть, иначе лесенка 1, 2, 4, 8, 16, 30 минут
   *  (джиттер ±20%). Аккаунт не останавливаем, тик прекращаем. */
  private throttle(status: number, retryAfter: string | null, path: string): ParaplanThrottledError {
    this.throttleCount++;
    const asked = parseRetryAfter(retryAfter, Date.now());
    const step = THROTTLE_LADDER_MIN[Math.min(this.throttleCount, THROTTLE_LADDER_MIN.length) - 1] * 60_000;
    const ms = Math.min(asked ?? step * (0.8 + Math.random() * 0.4), MAX_PAUSE_MS);
    this.throttledUntil = new Date(Date.now() + ms);
    hostPausedUntil = Math.max(hostPausedUntil, this.throttledUntil.getTime()); // пауза на все аккаунты процесса
    nextSlotAt = Math.max(nextSlotAt, this.throttledUntil.getTime()); // и общий шлюз не выдаёт слотов раньше
    log.warn(
      { companyId: this.account.companyId, branch: this.account.branch, status, pauseMs: Math.round(ms), step: this.throttleCount, retryAfter: asked !== null },
      'paraplan: лимит запросов, аккаунт на паузе',
    );
    return new ParaplanThrottledError(status, this.throttledUntil, path);
  }

  /** Остановить аккаунт: ни входов, ни запросов, пока не перезапустят сервис или не сбросят вручную.
   *  Капча и неверный пароль останавливают вход целиком: он один на все строки этого логина. */
  stop(reason: ParaplanBlockReason): void {
    this.ownBlocked = reason;
    if (reason === 'captcha' || reason === 'login_failed') this.shared.blocked = reason;
    // Без логина и пароля: только какой филиал встал и почему.
    log.error({ companyId: this.account.companyId, branch: this.account.branch, reason }, 'paraplan: аккаунт остановлен');
  }

  private xsrf(): string | null {
    const v = this.shared.cookies.get('XSRF-TOKEN');
    if (!v) return null;
    try { return decodeURIComponent(v); } catch { return v; }
  }

  private storeCookies(res: Response): void {
    const jar = this.shared.cookies;
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => {
        if (/^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a)) return true;
        const m = /^\s*expires\s*=\s*(.+?)\s*$/i.exec(a);
        return !!m && Date.parse(m[1]) < Date.now(); // Expires в прошлом = «удали куку»
      });
      if (!value || expired) jar.delete(name); else jar.set(name, value);
    }
  }

  /** Один сетевой вызов без повторов и без логики входа. Белый список проверяется ДО fetch. */
  private async send(method: 'GET' | 'POST' | 'PATCH', path: string, opts: SendOpts = {}): Promise<{ status: number; json: any }> {
    assertAllowed(method, path, opts.body);
    // Смена филиала: только компания собственного аккаунта сессии, больше никакая.
    if (method === 'PATCH' && (opts.body as { companyId?: string }).companyId !== this.account.companyId) {
      throw new ParaplanNotAllowedError(method, path);
    }
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v != null) qs.set(k, String(v));
    const url = `${PARAPLAN_BASE}${path}${qs.toString() ? '?' + qs : ''}`;

    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': USER_AGENT };
    const jar = this.shared.cookies;
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const xsrf = this.xsrf();
    if (xsrf && path.startsWith('/api/')) headers['X-XSRF-TOKEN'] = xsrf;
    if (method !== 'GET') headers['Content-Type'] = 'application/json';

    const hostUntil = hostThrottledUntil();
    if (hostUntil) throw new ParaplanThrottledError(0, hostUntil, path, true); // общая пауза хоста: в сеть не идём
    const payer = opts.payer ?? this;
    if (payer.inTick && payer.tickRequests >= payer.tickMaxRequests) throw new ParaplanBudgetError(payer.tickMaxRequests);
    payer.tickRequests++;
    await gate(this.tickPauseMs ?? this.opts.minIntervalMs ?? MIN_INTERVAL_MS);
    const res = await fetch(url, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(opts.body ?? {}),
      redirect: 'manual', // 3xx отдаём как есть, за Location не ходим
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    this.storeCookies(res);
    const text = await res.text().catch(() => '');
    if (res.status === 429) this.tickHttp429++;
    if (res.status === 503) this.tickHttp503++;
    if (res.status === 429 || res.status === 503) throw this.throttle(res.status, res.headers.get('retry-after'), path);
    let json: any = null;
    if (path.startsWith('/api/')) { try { json = JSON.parse(text); } catch { json = null; } }
    return { status: res.status, json };
  }

  /** GET user: кто сейчас текущий и какие компании доступны. Обновляет память входа. Название и пояс компании
   *  запоминает, когда текущая компания это компания аккаунта (для проверки подключения любая). 'auth': сессию
   *  не приняли (401, 403, 3xx). Ответ не той формы: стоп shape_changed. */
  private async readUser(payer: ParaplanSession): Promise<'ok' | 'auth'> {
    const u = await this.send('GET', '/api/open/user', { payer });
    if (isAuthFail(u.status)) return 'auth';
    if (u.status >= 500) throw new ParaplanHttpError(u.status, '/api/open/user');
    const current = u.json?.user?.currentCompanyId;
    if (u.status < 200 || u.status >= 300 || typeof current !== 'string') {
      this.stop('shape_changed');
      throw new ParaplanShapeError('Параплан: GET user не вернул user.currentCompanyId');
    }
    const list: any[] = Array.isArray(u.json.user.companyList) ? u.json.user.companyList : [];
    this.shared.currentCompanyId = current;
    this.shared.companies = list
      .filter((c) => c?.active === true && typeof c?.id === 'string')
      .map((c) => ({ companyId: c.id as string, name: typeof c.name === 'string' ? c.name : null }));
    if (this.opts.acceptAnyCompany || current === this.account.companyId) {
      const named = list.find((c) => c?.id === current);
      this.company = { id: current, name: typeof named?.name === 'string' ? named.name : null };
      this.timeZone = normalizeTimeZone(u.json?.user?.companySettings?.timeZone?.id);
    }
    return 'ok';
  }

  private mismatch(why: string): never {
    this.stop('company_mismatch');
    throw new ParaplanAuthError('company_mismatch', `Параплан: ${why}`);
  }

  /** Убедиться, что у служебного пользователя выставлен филиал ЭТОГО аккаунта; при необходимости переключить.
   *  Единственное место, где выставляется филиал; зовётся при входе и перед каждым запросом аккаунта.
   *  Переключение меняет только настройку нашего служебного пользователя, данные клиента не меняются
   *  (под этим пользователем люди не работают). 'auth': сессию не приняли, нужен вход.
   *  company_mismatch: компании нет среди активных ролей пользователя (PATCH не отправляется) или после PATCH
   *  GET user показал другую. Проверка подключения (acceptAnyCompany) ничего не переключает. */
  private async alignCompany(): Promise<'ok' | 'auth'> {
    if (this.opts.acceptAnyCompany) return 'ok';
    const sh = this.shared;
    const want = this.account.companyId;
    if (sh.currentCompanyId === want && this.company?.id === want) return 'ok'; // память: уже выставлен

    const payer = sh.tickOwner ?? this; // переключение платит тот, у кого идёт тик
    if (sh.currentCompanyId === null || sh.currentCompanyId === want) {
      // неизвестно, где пользователь, или он уже в нашей компании, но данных компании (название, пояс) ещё не читали
      if (await this.readUser(payer) === 'auth') return 'auth';
      if (sh.currentCompanyId === want) return 'ok';
    }
    if (!sh.companies.some((c) => c.companyId === want)) {
      this.mismatch('текущая компания сотрудника не совпадает с настроенной');
    }

    sh.currentCompanyId = null; // PATCH уйдёт: пока не проверили, не знаем, где пользователь
    const p = await this.send('PATCH', USER_COMPANY_PATH, { body: { companyId: want }, payer });
    if (p.status === 401 || (p.status >= 300 && p.status < 400)) return 'auth';
    if (p.status >= 500) throw new ParaplanHttpError(p.status, USER_COMPANY_PATH);
    if (p.status < 200 || p.status >= 300) this.mismatch(`переключить сотрудника на настроенную компанию не удалось (HTTP ${p.status})`);
    payer.tickSwitches++;
    if (await this.readUser(payer) === 'auth') return 'auth';
    if (sh.currentCompanyId !== want) this.mismatch('после переключения текущая компания сотрудника не совпала с настроенной');
    return 'ok';
  }

  /** Вход: публичный GET /api/public/ping ради куки XSRF-TOKEN, затем POST логина, затем GET user (сессия
   *  рабочая, кто текущий) и выставление филиала аккаунта. */
  private async login(): Promise<void> {
    const sh = this.shared;
    sh.cookies.clear();
    sh.loggedIn = false;
    sh.currentCompanyId = null;

    const page = await this.send('GET', '/api/public/ping');
    if (page.status >= 500) throw new ParaplanHttpError(page.status, '/api/public/ping'); // сбой Параплана, не причина остановки
    if (!this.xsrf()) {
      this.stop('shape_changed');
      throw new ParaplanShapeError('Параплан: после GET /api/public/ping нет куки XSRF-TOKEN');
    }

    const { status, json } = await this.send('POST', '/api/public/login', {
      body: {
        username: this.account.username,
        password: this.account.password,
        rememberMe: true,
        captcha: '',
        loginType: 'KIDS_APP',
        locale: '',
      },
    });
    const captcha = json?.fieldErrorCodeList?.captcha;
    if (captcha !== undefined && captcha !== null) {
      this.stop('captcha');
      throw new ParaplanCaptchaError();
    }
    if (status >= 500) throw new ParaplanHttpError(status, '/api/public/login'); // сбой Параплана, не причина остановки
    // 401 (globalErrorCode wrongCredentials) = неверный логин или пароль. Пять и больше неудач подряд
    // включают капчу на учётку (счётчик сбрасывается через 5 минут), поэтому после первой стоп и без повторов.
    if (status < 200 || status >= 300 || json?.success === false) {
      this.stop('login_failed');
      throw new ParaplanAuthError('login_failed', `Параплан: вход не удался (HTTP ${status}${json?.globalErrorCode === 'wrongCredentials' ? ', wrongCredentials' : ''})`);
    }

    // Сессия действительно рабочая? Для этого GET user, он же говорит, в каком филиале пользователь.
    if (await this.readUser(this) === 'auth') {
      this.stop('login_failed');
      throw new ParaplanAuthError('login_failed', 'Параплан: после входа GET user вернул отказ');
    }
    sh.loggedIn = true; // только после GET user: иначе сбой на нём открыл бы сессию, которую никто не проверил
    if (await this.alignCompany() === 'auth') {
      sh.loggedIn = false;
      this.stop('login_failed');
      throw new ParaplanAuthError('login_failed', 'Параплан: после входа смена филиала вернула отказ');
    }
  }

  /** Войти (если ещё не вошли) и вернуть компанию сессии. Для проверки подключения. */
  connect(): Promise<{ id: string; name: string | null }> {
    return this.shared.exclusive(async () => {
      if (this.blocked) throw new ParaplanError(this.blocked, `Параплан: аккаунт остановлен (${this.blocked})`);
      if (!this.shared.loggedIn) await this.login();
      else if (await this.alignCompany() === 'auth') await this.login();
      return this.company!;
    });
  }

  /** Запрос с входом при необходимости и с проверкой филиала аккаунта (alignCompany) перед каждой отправкой.
   *  401, 403 и 3xx: ровно один повторный вход, потом стоп аккаунта.
   *  5xx (кроме 503) и сетевые сбои: до 3 попыток с паузой. 429 и 503: ParaplanThrottledError (пауза аккаунта).
   *  Прочие 4xx: ParaplanHttpError без остановки.
   *  opts.nullOn: эти статусы (403/404 на карточке) отдаём как null, без повторного входа.
   *  Строки одного логина идут по очереди (ParaplanLogin.exclusive). */
  async request<T = any>(method: 'GET' | 'POST', path: string, opts: SendOpts = {}): Promise<T> {
    assertAllowed(method, path, opts.body);
    // PATCH доступен только внутри alignCompany: снаружи сменить филиал нельзя даже верным телом
    if (method !== 'GET' && method !== 'POST') throw new ParaplanNotAllowedError(method, path);
    return this.shared.exclusive(() => this.requestLocked<T>(method, path, opts));
  }

  private async requestLocked<T>(method: 'GET' | 'POST', path: string, opts: SendOpts): Promise<T> {
    if (this.blocked) throw new ParaplanError(this.blocked, `Параплан: аккаунт остановлен (${this.blocked})`);
    if (!this.shared.loggedIn) await this.login();

    let relogged = false;
    let netAttempt = 0;
    for (;;) {
      let r: { status: number; json: any };
      try {
        // сначала филиал: пользователь общий, его мог переключить соседний филиал или чтение номера в другом филиале
        r = await this.alignCompany() === 'auth'
          ? { status: 401, json: null } // сессию не приняли на смене филиала: как отказ на запросе, ниже один повторный вход
          : await this.send(method, path, opts);
      } catch (e) {
        if (e instanceof ParaplanError) throw e;
        if (++netAttempt >= 3) throw e;
        await sleep(Math.pow(4, netAttempt - 1) * (this.opts.retryBaseMs ?? 1000));
        continue;
      }
      if (opts.nullOn?.includes(r.status)) return null as T;
      if (isAuthFail(r.status)) {
        if (relogged) {
          this.stop('unauthorized');
          throw new ParaplanAuthError('unauthorized', `Параплан ${path}: отказ доступа после повторного входа`);
        }
        relogged = true;
        await this.login();
        continue;
      }
      if (r.status >= 500) { // 500, 502, 504: короткий повтор; 429 и 503 send уже превратил в паузу аккаунта
        if (++netAttempt >= 3) throw new ParaplanHttpError(r.status, path);
        log.warn({ status: r.status, path, attempt: netAttempt }, 'paraplan: повтор после паузы');
        await sleep(Math.pow(4, netAttempt - 1) * (this.opts.retryBaseMs ?? 1000));
        continue;
      }
      if (r.status === 402) throw new ParaplanPaymentOverdueError(path);
      if (r.status < 200 || r.status >= 300) throw new ParaplanHttpError(r.status, path);
      if (r.json === null || typeof r.json !== 'object') throw new ParaplanShapeError(`Параплан ${path}: ответ не JSON`);
      if (r.json.success === false) throw new ParaplanShapeError(`Параплан ${path}: success=false`);
      return r.json as T;
    }
  }
}

// ─── Реестры в памяти: сессии и статус аккаунтов ─────────────────────────────

/** Итоги последнего тика аккаунта (для владельца дашборда: нагрузка на Параплан и лимиты).
 *  companySwitches: сколько раз за тик пришлось переключать филиал служебного пользователя (PATCH user/company);
 *  эти запросы уже входят в requests и в потолок тика. */
export interface ParaplanTickStats { requests: number; http429: number; http503: number; companySwitches: number; durationMs: number; at: string }

export interface ParaplanStatus {
  ok: boolean;
  reason: string | null;
  lastSyncAt: string | null;
  /** Аккаунт на паузе после 429/503 до этого момента (ISO), иначе null. */
  throttledUntil: string | null;
  lastTick: ParaplanTickStats | null;
}

const sessions = new Map<string, ParaplanSession>();
const logins = new Map<string, ParaplanLogin>();
const statuses = new Map<string, ParaplanStatus>();
const keyOf = (tenantId: string, companyId: string) => `${tenantId}:${companyId}`;
/** Вход общий для строк одного логина в одном тенанте (логин без учёта регистра и пробелов по краям). */
const loginKeyOf = (tenantId: string, username: string) => `${tenantId}:${username.trim().toLowerCase()}`;

/** Вход логина из реестра; сменился пароль: новый вход (старый вместе с остановкой забываем). */
function loginFor(tenantId: string, account: ParaplanAccount): ParaplanLogin {
  const k = loginKeyOf(tenantId, account.username);
  const hit = logins.get(k);
  if (hit && hit.password === account.password) return hit;
  const l = new ParaplanLogin(account.password);
  logins.set(k, l);
  return l;
}

/** Сессия аккаунта (филиала) живёт между тиками (куки переиспользуются, входов мало). Строки с одним логином
 *  в тенанте делят один вход (ParaplanLogin: куки, остановка входа, память о текущем филиале), но у каждой своя
 *  сессия: счётчики тика, пояс, остановка по компании. Сменились логин или пароль в настройках тенанта: новая
 *  сессия, остановка снимается. */
export function getParaplanSession(
  tenantId: string, account: ParaplanAccount, opts?: { minIntervalMs?: number; retryBaseMs?: number },
): ParaplanSession {
  const k = keyOf(tenantId, account.companyId);
  const login = loginFor(tenantId, account);
  const hit = sessions.get(k);
  if (hit && hit.account.username === account.username && hit.account.password === account.password && hit.shared === login) return hit;
  const s = new ParaplanSession(account, opts, login);
  sessions.set(k, s);
  return s;
}

/** Ручной сброс остановки аккаунта (после того как человек вошёл в кабинет сам и капча ушла). Вход общий для
 *  строк логина, поэтому сбрасывается и у соседних филиалов: остановка капчи и неверного пароля снимается у всех
 *  (их остановки по компании остаются). Убрали филиал из настроек: соседи просто войдут заново. */
export function resetParaplanAccount(tenantId: string, companyId: string): void {
  sessions.get(keyOf(tenantId, companyId))?.shared.reset();
  sessions.delete(keyOf(tenantId, companyId));
  statuses.delete(keyOf(tenantId, companyId));
}

export function setParaplanStatus(tenantId: string, companyId: string, st: ParaplanStatus): void {
  statuses.set(keyOf(tenantId, companyId), st);
}

export function getParaplanStatus(tenantId: string, companyId: string): ParaplanStatus | null {
  return statuses.get(keyOf(tenantId, companyId)) ?? null;
}

// ─── Проверка формы ответа ───────────────────────────────────────────────────

const has = (o: any, path: string): boolean => {
  let cur = o;
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !(p in cur)) return false;
    cur = cur[p];
  }
  return cur !== undefined && cur !== null;
};

const valueAt = (o: any, path: string): any => path.split('.').reduce((cur, p) => (cur === null || typeof cur !== 'object' ? undefined : cur[p]), o);

/** Обязательные поля записи: нет хотя бы одного → ParaplanShapeError (аккаунт останавливаем, нули не подставляем). */
function requireFields(item: any, fields: string[], where: string): void {
  for (const f of fields) {
    if (!has(item, f)) throw new ParaplanShapeError(`Параплан ${where}: в записи нет поля ${f}`);
  }
}

/** Поля-даты по спецификации: 'date' это DateDto {year,month,day}, 'datetime' это DateTimeDto {+hour,minute}. */
function requireDates(item: any, fields: [string, 'date' | 'datetime'][], where: string): void {
  for (const [f, kind] of fields) {
    const v = valueAt(item, f);
    const keys = kind === 'datetime' ? ['year', 'month', 'day', 'hour', 'minute'] : ['year', 'month', 'day'];
    if (v === null || typeof v !== 'object' || !keys.every((k) => Number.isInteger(v[k]))) {
      throw new ParaplanShapeError(`Параплан ${where}: поле ${f} не ${kind === 'datetime' ? 'DateTimeDto' : 'DateDto'}`);
    }
  }
}

function expectPage(json: any, where: string): { itemList: any[]; totalCount: number } {
  if (!Array.isArray(json?.itemList) || typeof json?.totalCount !== 'number') {
    throw new ParaplanShapeError(`Параплан ${where}: нет itemList или totalCount`);
  }
  return json;
}

// ─── Доменные обёртки (только чтение) ────────────────────────────────────────

/** Ответ не той формы: Параплан поменял API. Аккаунт останавливаем (нули вместо данных не подставляем). */
async function guarded<T>(s: ParaplanSession, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ParaplanShapeError && !s.blocked) s.stop('shape_changed');
    throw e;
  }
}

export interface YMD { year: number; month: number; day: number }

/** 'YYYY-MM-DD' → объект даты Параплана. Месяц с 1. */
export function toYMD(date: string): YMD {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`неверная дата ${date}`);
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

/** 'YYYY-MM-DD' плюс n суток. */
export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

const dateQuery = (from: string, to: string) => {
  const f = toYMD(from), t = toYMD(to);
  return {
    'from.year': f.year, 'from.month': f.month, 'from.day': f.day,
    'to.year': t.year, 'to.month': t.month, 'to.day': t.day,
  };
};

/** Обход страниц: page с 1, size ≤ 100. Останов ТОЛЬКО когда набрано totalCount записей или пришла пустая
 *  страница. Упёрлись в MAX_PAGES или после обхода записей меньше totalCount: ParaplanShapeError (молча
 *  отдать неполный список нельзя, из него считаются деньги). Дубли (список сдвинулся между страницами)
 *  убираем по id. Недобор может быть и гонкой с правкой в кабинете: один раз обходим заново. */
async function fetchAllPages(
  getPage: (page: number) => Promise<{ itemList: any[]; totalCount: number }>,
  where: string,
): Promise<any[]> {
  let lastShort = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const byId = new Map<string, any>();
    let total = 0;
    let done = false;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const p = await getPage(page);
      total = p.totalCount;
      for (const it of p.itemList) byId.set(String(it?.id ?? `#${byId.size}`), it);
      if (p.itemList.length === 0 || byId.size >= total) { done = true; break; }
    }
    if (!done) throw new ParaplanShapeError(`Параплан ${where}: больше ${MAX_PAGES} страниц, список не дочитан`);
    if (byId.size >= total) return [...byId.values()];
    lastShort = `получено ${byId.size} из ${total}`;
  }
  throw new ParaplanShapeError(`Параплан ${where}: список неполный (${lastShort})`);
}

/** Оплаты и прочие приходы компании за период (деньги от клиентов: WORLD_TO_STUDENT). */
export function listIncome(s: ParaplanSession, from: string, to: string): Promise<any[]> {
  const path = '/api/open/company/finances/income/paginated';
  return guarded(s, async () => {
    const items = await fetchAllPages(async (page) => {
      const json = await s.request('GET', path, { query: { page, size: PAGE_SIZE, ...dateQuery(from, to) } });
      return expectPage(json, path);
    }, path);
    for (const it of items) {
      requireFields(it, ['id', 'sum', 'fromToFinancialOperationType'], path);
      requireDates(it, [['paymentDate', 'date']], path);
    }
    return items;
  });
}

/** Списания с баланса учеников за абонементы (STUDENT_TO_COMPANY). Нужны ради телефона ученика. */
export function listSubscriptionCharges(s: ParaplanSession, from: string, to: string): Promise<any[]> {
  const path = '/api/open/company/finances/incomeFromSubscriptions';
  return guarded(s, async () => {
    const items = await fetchAllPages(async (page) => {
      const json = await s.request('GET', path, { query: { page, size: PAGE_SIZE, ...dateQuery(from, to) } });
      return expectPage(json, path);
    }, path);
    for (const it of items) requireFields(it, ['id', 'from.student.id', 'subscription.id'], path);
    return items;
  });
}

/** Справочник категорий прихода этой компании (у филиалов разные, читаем по каждой отдельно). */
export function listIncomeCategories(s: ParaplanSession): Promise<{ id: string; name: string }[]> {
  const path = '/api/open/company/finances/categories/income';
  return guarded(s, async () => {
    const json = await s.request('GET', path);
    if (!Array.isArray(json?.categoryList)) throw new ParaplanShapeError(`Параплан ${path}: нет categoryList`);
    for (const c of json.categoryList) requireFields(c, ['id', 'name'], path);
    return json.categoryList.map((c: any) => ({ id: String(c.id), name: String(c.name) }));
  });
}

/** Заявки компании страницами с серверным фильтром по дате создания (leadCreationRange, DateRangeDto) и сортировкой
 *  от новых к старым (orderField CREATION_DATE, orderType DESC; проверено 23.10.2026: 'creationDate' даёт 400).
 *  Диапазон передаётся с запасом в сутки в обе стороны: пояс, в котором Параплан режет сутки, нам не известен,
 *  а лишнее отсекает синк по своему окну. Останов обхода по totalCount или пустой странице. */
export function listLeads(s: ParaplanSession, from: string, to: string): Promise<any[]> {
  const path = '/api/open/leads/paginated';
  return guarded(s, async () => {
    const items = await fetchAllPages(async (page) => {
      const json = await s.request('POST', path, {
        body: {
          page, size: PAGE_SIZE, orderField: 'CREATION_DATE', orderType: 'DESC',
          leadCreationRange: { from: toYMD(addDays(from, -1)), to: toYMD(addDays(to, 1)) },
        },
      });
      return expectPage(json, path);
    }, path);
    for (const it of items) {
      requireFields(it, ['id'], path);
      requireDates(it, [['creationDate', 'datetime']], path);
    }
    return items;
  });
}

/** Карточка заявки (LeadResponse { lead }): comment, phoneList, leadHistoryList. 403/404 на одной карточке:
 *  null (запись пропускаем, аккаунт не останавливаем, без повторного входа). */
export function getLead(s: ParaplanSession, leadId: string): Promise<any | null> {
  const path = `/api/open/leads/${leadId}`;
  return guarded(s, async () => {
    const json = await s.request('GET', path, { nullOn: [403, 404] });
    if (json === null) return null; // карточка недоступна или удалена: запись пропускаем
    const lead = json.lead;
    requireFields(lead, ['id'], path);
    requireDates(lead, [['creationDate', 'datetime']], path);
    if (!Array.isArray(lead.leadHistoryList)) throw new ParaplanShapeError(`Параплан ${path}: нет leadHistoryList`);
    for (const h of lead.leadHistoryList) {
      requireFields(h, ['type'], path);
      requireDates(h, [['creationDate', 'datetime']], path);
    }
    return lead;
  });
}

/** Карточка ученика (StudentDetailsResponse { student }): телефон и дата заведения (DateDto, без времени).
 *  403/404 на одной карточке: null, как у заявки. */
export function getStudent(s: ParaplanSession, studentId: string): Promise<any | null> {
  const path = `/api/open/students/${studentId}`;
  return guarded(s, async () => {
    const json = await s.request('GET', path, { nullOn: [403, 404] });
    if (json === null) return null; // карточка недоступна или удалена: запись пропускаем
    const st = json.student;
    requireFields(st, ['id'], path);
    requireDates(st, [['creationDate', 'date']], path);
    return st;
  });
}

/** Ученики с этим телефоном (StudentPageRequest.phone = НАЧАЛО номера): одна страница, size 100. Номер без «+»,
 *  как в Параплане. Совпадение точным делает вызывающий (сверка нормализованных номеров), потому что на
 *  префикс откликаются и более длинные номера. Дата заведения ученика в списке это DateDto. */
export function listStudentsByPhone(s: ParaplanSession, phoneDigits: string): Promise<{ itemList: any[]; totalCount: number }> {
  const path = '/api/open/students/paginated';
  return guarded(s, async () => {
    const json = await s.request('POST', path, { body: { page: 1, size: PAGE_SIZE, phone: phoneDigits } });
    const page = expectPage(json, path);
    for (const it of page.itemList) {
      requireFields(it, ['id'], path);
      requireDates(it, [['creationDate', 'date']], path);
    }
    return page;
  });
}

/** Продажи абонементов за период по дате покупки. Параплан требует оба фильтра, поэтому
 *  QUANTITY и TIME приходят отдельными запросами. 402 (просрочена оплата Параплана): ParaplanPaymentOverdueError. */
export function listSubscriptionSales(
  s: ParaplanSession, from: string, to: string, subscriptionType: 'QUANTITY' | 'TIME',
): Promise<any[]> {
  const path = '/api/open/reports/subscriptions/sales';
  return guarded(s, async () => {
    const items = await fetchAllPages(async (page) => {
      const json = await s.request('POST', path, {
        body: {
          page, size: PAGE_SIZE, from: toYMD(from), to: toYMD(to),
          subscriptionDateFilterType: 'PURCHASE_DATE', subscriptionType,
        },
      });
      return expectPage(json, path);
    }, path);
    for (const it of items) {
      requireFields(it, ['id', 'totalPrice', 'student.id'], path);
      requireDates(it, [['purchaseDate', 'date']], path);
    }
    return items;
  });
}

// ─── Проверка подключения (кнопка «Проверить» в админке) ─────────────────────

export type ParaplanProbeResult =
  | { ok: true; reason: null; companyId: string; companyName: string | null; companies: ParaplanCompany[] }
  | { ok: false; reason: ParaplanBlockReason | 'http_error' | 'throttled' | 'paraplan_payment_overdue' | 'error'; companyId: null; companyName: null };

/** Проверка логина и пароля сотрудника ДО сохранения аккаунта: вход, GET user, определение филиала
 *  (user.currentCompanyId и его название из user.companyList) и всех компаний, где у пользователя активная
 *  роль (companies: админка заводит по строке на каждый филиал с тем же логином). Ничего не пишет и филиал
 *  не переключает. Сессия одноразовая и в реестр не попадает; потолок тика на неё не действует. */
export async function probeParaplanAccount(
  creds: { username: string; password: string },
  opts: { minIntervalMs?: number; retryBaseMs?: number } = {},
): Promise<ParaplanProbeResult> {
  const s = new ParaplanSession({ companyId: '', branch: '', ...creds }, { ...opts, acceptAnyCompany: true });
  try {
    const c = await s.connect();
    return { ok: true, reason: null, companyId: c.id, companyName: c.name, companies: [...s.shared.companies] };
  } catch (e) {
    const reason = !(e instanceof ParaplanError) ? 'error'
      : e.reason === 'http' ? 'http_error'
      : e.reason === 'throttled' ? 'throttled'
      : e.reason === 'not_allowed' || e.reason === 'budget' ? 'error'
      : e.reason;
    return { ok: false, reason, companyId: null, companyName: null };
  }
}
