// Клиент Параплана: белый список (ничего вне него не уходит в сеть), вход с XSRF, капча, 401,
// компания не та, форма ответа. Сеть подменена: к paraplancrm.ru тесты не ходят, только фикстуры.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import loginOk from '../__fixtures__/paraplan/login-ok.json';
import loginCaptcha from '../__fixtures__/paraplan/login-captcha.json';
import userFixture from '../__fixtures__/paraplan/user.json';
import incomeFixture from '../__fixtures__/paraplan/income.json';
import categoriesFixture from '../__fixtures__/paraplan/categories-income.json';
import salesFixture from '../__fixtures__/paraplan/sales-quantity.json';
import salesEmpty from '../__fixtures__/paraplan/sales-time-empty.json';
import leadDetailFixture from '../__fixtures__/paraplan/lead-detail.json';
import studentFixture from '../__fixtures__/paraplan/student-detail.json';
import {
  ParaplanSession, ParaplanCaptchaError, ParaplanShapeError, ParaplanAuthError, ParaplanNotAllowedError, ParaplanHttpError,
  ParaplanThrottledError, ParaplanBudgetError, PARAPLAN_MAX_REQUESTS_PER_TICK,
  assertAllowed, decryptParaplanAccounts, getParaplanSession, resetParaplanAccount,
  ParaplanPaymentOverdueError, probeParaplanAccount, clearParaplanHostPause, hostThrottledUntil, listLeads, listIncome, listIncomeCategories, listSubscriptionSales, getLead, getStudent,
  type ParaplanAccount,
} from './paraplan-client.ts';
import { encrypt } from '../lib/crypto.ts';

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const COMPANY = '00000000-0000-4000-8000-00000000c0a1';
const STUDENT = '00000000-0000-4000-8000-0000000000a1';
const LEAD = '00000000-0000-4000-8000-0000000000b1';
const account: ParaplanAccount = { companyId: COMPANY, branch: 'Филиал 1', username: 'viewer-1', password: 'pw-not-real' };
const fast = { minIntervalMs: 0, retryBaseMs: 1 };

interface Call { method: string; path: string; href: string; redirect?: string; query: URLSearchParams; headers: Record<string, string>; body: any }
type Handler = (c: Call) => Response | undefined;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Поддельный paraplancrm.ru: куки XSRF и сессии, вход, user и то, что вернёт handler. Запросы пишутся в calls. */
function fakeServer(handler: Handler, over: { login?: () => Response; user?: unknown; userResponse?: () => Response; ping?: () => Response } = {}) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init.method ?? 'GET', path: url.pathname, href: url.href, redirect: init.redirect, query: url.searchParams,
      headers: Object.fromEntries(Object.entries(init.headers ?? {})),
      body: init.body ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    if (call.method === 'GET' && call.path === '/api/public/ping') {
      if (over.ping) return over.ping();
      const h = new Headers();
      h.append('Set-Cookie', 'XSRF-TOKEN=tok%2B1; Path=/');
      h.append('Set-Cookie', 'SESSION=sess1; Path=/; HttpOnly');
      return new Response('<html></html>', { status: 200, headers: h });
    }
    if (call.path === '/api/public/login') return over.login ? over.login() : json(loginOk);
    if (call.path === '/api/open/user') return over.userResponse ? over.userResponse() : json(over.user ?? userFixture);
    return handler(call) ?? json({ success: false }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

beforeEach(() => { vi.unstubAllGlobals(); clearParaplanHostPause(); });
afterEach(() => { vi.unstubAllGlobals(); clearParaplanHostPause(); });

describe('белый список: ничего вне него не уходит в сеть', () => {
  const forbidden: [string, string][] = [
    ['PATCH', '/api/open/user/company'],                         // без тела: смена филиала разрешена только с телом {companyId}
    ['DELETE', `/api/open/students/${STUDENT}`],
    ['DELETE', `/api/open/leads/${LEAD}`],
    ['POST', '/api/open/subscriptions'],                         // создание абонемента
    ['POST', `/api/open/leads/convertToStudent/${LEAD}`],        // перевод заявки в ученики
    ['PUT', `/api/open/students/${STUDENT}`],
    ['POST', `/api/open/students/${STUDENT}`],                   // верный путь, неверный метод
    ['GET', '/api/open/students/paginated'],                     // список ищется POST-ом
    ['GET', '/api/open/leads/not-a-uuid'],
    ['GET', `/api/open/leads/${LEAD}/history`],
    ['GET', '/api/open/company/finances/outcome/paginated'],
    ['GET', '/api/open/anything'],
    ['patch', '/api/open/user/company'],
    ['GET', '/crm/'],                                            // раньше входили через него, кук он не ставит
    ['GET', '/api/public/ping/'],
    ['POST', '/api/public/ping'],
    ['GET', '/api/public/languages'],                            // публичный, но нам не нужен
    ['GET', '/crm/../api/open/user/company'],
  ];

  it.each(forbidden)('%s %s отвергается ДО сети', async (method, path) => {
    const { fetchMock } = fakeServer(() => json({ success: true }));
    const s = new ParaplanSession(account, fast);
    expect(() => assertAllowed(method, path)).toThrow(ParaplanNotAllowedError);
    await expect(s.request(method as any, path)).rejects.toBeInstanceOf(ParaplanNotAllowedError);
    expect(fetchMock).not.toHaveBeenCalled(); // даже вход не начинался
  });

  it('все разрешённые пары проходят проверку', () => {
    const allowed: [string, string][] = [
      ['GET', '/api/public/ping'], ['POST', '/api/public/login'], ['GET', '/api/open/user'],
      ['GET', '/api/open/company/finances/income/paginated'],
      ['GET', '/api/open/company/finances/incomeFromSubscriptions'],
      ['GET', '/api/open/company/finances/categories/income'],
      ['GET', '/api/open/company/finances/sources'],
      ['GET', '/api/open/leads/statuses'], ['GET', '/api/open/students/statuses'],
      ['GET', `/api/open/leads/${LEAD}`], ['GET', `/api/open/students/${STUDENT}`],
      ['POST', '/api/open/leads/paginated'], ['POST', '/api/open/students/paginated'],
      ['POST', '/api/open/reports/subscriptions/sales'],
    ];
    for (const [m, p] of allowed) expect(() => assertAllowed(m, p), `${m} ${p}`).not.toThrow();
  });
});

describe('вход', () => {
  it('XSRF из куки (URL-декодированный) уходит заголовком, куки идут обратно, тело входа как у кабинета', async () => {
    const { calls } = fakeServer((c) => (c.path === '/api/open/company/finances/categories/income' ? json(categoriesFixture) : undefined));
    const s = new ParaplanSession(account, fast);
    await listIncomeCategories(s);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/public/ping', 'POST /api/public/login', 'GET /api/open/user', 'GET /api/open/company/finances/categories/income',
    ]);
    const login = calls[1];
    expect(login.headers['X-XSRF-TOKEN']).toBe('tok+1'); // декодировано из tok%2B1
    expect(login.headers.Cookie).toContain('XSRF-TOKEN=tok%2B1');
    expect(login.body).toEqual({ username: 'viewer-1', password: 'pw-not-real', rememberMe: true, captcha: '', loginType: 'KIDS_APP', locale: '' });
    const data = calls[3];
    expect(data.headers['X-XSRF-TOKEN']).toBe('tok+1');
    expect(data.headers.Cookie).toContain('SESSION=sess1');
  });

  it('вход один на аккаунт: следующие запросы идут по той же сессии', async () => {
    const { calls } = fakeServer((c) => (c.path.endsWith('/categories/income') ? json(categoriesFixture) : undefined));
    const s = new ParaplanSession(account, fast);
    await listIncomeCategories(s);
    await listIncomeCategories(s);
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1);
  });

  it('ответ входа с captcha → ParaplanCaptchaError, аккаунт остановлен, повторных входов нет', async () => {
    const { calls } = fakeServer(() => json({ success: true }), { login: () => json(loginCaptcha, 422) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanCaptchaError);
    expect(s.blocked).toBe('captcha');

    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'captcha' });
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'captcha' });
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1); // ровно один вход за всё время
    expect(calls.filter((c) => c.path === '/api/public/ping')).toHaveLength(1);
  });

  it('неверный логин или пароль (401, globalErrorCode wrongCredentials) → остановка login_failed, без повторов', async () => {
    // пять неудач подряд включают капчу на учётку (счётчик сбрасывается через 5 минут): повторять вход нельзя
    const { calls } = fakeServer(() => json({ success: true }), { login: () => json({ success: false, globalErrorCode: 'wrongCredentials' }, 401) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toThrow(/wrongCredentials/);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'login_failed' });
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1);
    expect(s.blocked).toBe('login_failed');
  });

  it('сбой Параплана при входе (502) не останавливает аккаунт навсегда', async () => {
    fakeServer(() => json({ success: true }), { login: () => json({}, 502) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanHttpError);
    expect(s.blocked).toBeNull();
  });

  it('текущая компания не совпала с настроенной, а настроенной нет в companyList → company_mismatch, данные не читаются, PATCH не уходит', async () => {
    const other = { ...userFixture, user: { ...userFixture.user, currentCompanyId: '00000000-0000-4000-8000-00000000c0a2',
      companyList: [{ id: '00000000-0000-4000-8000-00000000c0a2', name: 'Филиал 2', active: true, userRole: 'CUSTOM' }] } };
    const { calls } = fakeServer(() => json(categoriesFixture), { user: other });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanAuthError);
    expect(s.blocked).toBe('company_mismatch');
    expect(calls.some((c) => c.path.includes('/categories/'))).toBe(false);
    // у сотрудника нет роли в настроенной компании: переключать некуда, PATCH не отправлялся
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });
});

describe('401 / 403 на чтении', () => {
  it('один повторный вход и успех', async () => {
    let first = true;
    const { calls } = fakeServer((c) => {
      if (!c.path.endsWith('/categories/income')) return undefined;
      if (first) { first = false; return json({ success: false }, 401); }
      return json(categoriesFixture);
    });
    const s = new ParaplanSession(account, fast);
    const cats = await listIncomeCategories(s);
    expect(cats).toHaveLength(3);
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(2);
  });

  it('снова 403 после входа → остановка unauthorized, больше входов нет', async () => {
    const { calls } = fakeServer((c) => (c.path.endsWith('/categories/income') ? json({ success: false }, 403) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'unauthorized' });
    expect(s.blocked).toBe('unauthorized');
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'unauthorized' });
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(2); // вход + один повторный, дальше ни одного
  });
});

describe('форма ответа', () => {
  it('нет totalCount → ParaplanShapeError и остановка shape_changed', async () => {
    fakeServer((c) => (c.path.endsWith('/income/paginated') ? json({ success: true, itemList: [] }) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncome(s, '2026-10-01', '2026-10-23')).rejects.toBeInstanceOf(ParaplanShapeError);
    expect(s.blocked).toBe('shape_changed');
  });

  it('в записи нет обязательного поля → ParaplanShapeError', async () => {
    const broken = { ...incomeFixture, totalCount: 1, itemList: [{ id: 'x', sum: 1, paymentDate: { year: 2026, month: 10, day: 1 } }] }; // нет fromToFinancialOperationType
    fakeServer((c) => (c.path.endsWith('/income/paginated') ? json(broken) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncome(s, '2026-10-01', '2026-10-23')).rejects.toThrow(/fromToFinancialOperationType/);
    expect(s.blocked).toBe('shape_changed');
  });

  it('ответ не JSON → ParaplanShapeError', async () => {
    fakeServer((c) => (c.path.endsWith('/categories/income') ? new Response('<html>обслуживание</html>', { status: 200 }) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanShapeError);
  });

  it('прочий 4xx (422) это ParaplanHttpError без остановки аккаунта', async () => {
    fakeServer((c) => (c.path.endsWith('/categories/income') ? json({ success: false }, 422) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanHttpError);
    expect(s.blocked).toBeNull();
  });
});

describe('запросы чтения', () => {
  it('оплаты: даты объектом в адресе, page с 1, size 100, обход страниц по totalCount', async () => {
    const page = (n: number, count: number) => ({
      success: true, totalCount: 150, sum: 0,
      itemList: Array.from({ length: count }, (_, i) => ({
        id: `p${n}-${i}`, sum: 1, paymentDate: { year: 2026, month: 10, day: 20 }, fromToFinancialOperationType: 'WORLD_TO_STUDENT',
      })),
    });
    const { calls } = fakeServer((c) => (c.path.endsWith('/income/paginated') ? json(c.query.get('page') === '1' ? page(1, 100) : page(2, 50)) : undefined));
    const s = new ParaplanSession(account, fast);
    const items = await listIncome(s, '2026-09-18', '2026-10-23');

    expect(items).toHaveLength(150);
    const reads = calls.filter((c) => c.path.endsWith('/income/paginated'));
    expect(reads.map((c) => c.query.get('page'))).toEqual(['1', '2']);
    expect(reads[0].query.get('size')).toBe('100');
    expect(Object.fromEntries(reads[0].query)).toMatchObject({
      'from.year': '2026', 'from.month': '9', 'from.day': '18', 'to.year': '2026', 'to.month': '10', 'to.day': '23',
    });
  });

  it('продажи абонементов: PURCHASE_DATE и тип QUANTITY или TIME отдельными запросами, даты в теле', async () => {
    const { calls } = fakeServer((c) => (c.path.endsWith('/subscriptions/sales') ? json(c.body.subscriptionType === 'QUANTITY' ? salesFixture : salesEmpty) : undefined));
    const s = new ParaplanSession(account, fast);
    const q = await listSubscriptionSales(s, '2026-09-18', '2026-10-23', 'QUANTITY');
    const t = await listSubscriptionSales(s, '2026-09-18', '2026-10-23', 'TIME');

    expect(q).toHaveLength(2);
    expect(t).toHaveLength(0);
    const bodies = calls.filter((c) => c.path.endsWith('/subscriptions/sales')).map((c) => c.body);
    expect(bodies[0]).toEqual({
      page: 1, size: 100, from: { year: 2026, month: 9, day: 18 }, to: { year: 2026, month: 10, day: 23 },
      subscriptionDateFilterType: 'PURCHASE_DATE', subscriptionType: 'QUANTITY',
    });
    expect(bodies[1].subscriptionType).toBe('TIME');
  });

  it('заявки и карточки по спецификации: список POST, карточка в конверте lead, ученик в конверте student', async () => {
    fakeServer((c) => {
      if (c.path === '/api/open/leads/paginated') return json({ success: true, totalCount: 1, itemList: [{ id: LEAD, creationDate: { year: 2026, month: 10, day: 19, hour: 10, minute: 15 } }] });
      if (c.path === `/api/open/leads/${LEAD}`) return json(leadDetailFixture);
      if (c.path === `/api/open/students/${STUDENT}`) return json(studentFixture);
      return undefined;
    });
    const s = new ParaplanSession(account, fast);
    expect(await listLeads(s, '2026-09-18', '2026-10-23')).toHaveLength(1);
    const lead = await getLead(s, LEAD);
    expect(lead.leadHistoryList).toHaveLength(2);
    expect((await getStudent(s, STUDENT)).id).toBeTruthy();
  });

  it('карточка заявки без leadHistoryList → ParaplanShapeError', async () => {
    fakeServer((c) => (c.path === `/api/open/leads/${LEAD}` ? json({ success: true, lead: { id: LEAD, creationDate: { year: 2026, month: 10, day: 19, hour: 10, minute: 15 } } }) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(getLead(s, LEAD)).rejects.toThrow(/leadHistoryList/);
  });

  // Форма по спецификации 1.54.1 без «терпимости»: чужая форма это остановка shape_changed, а не догадки.
  it('карточки без конверта (lead / student на верхнем уровне) → ParaplanShapeError', async () => {
    fakeServer((c) => {
      if (c.path === `/api/open/leads/${LEAD}`) return json(leadDetailFixture.lead);
      if (c.path === `/api/open/students/${STUDENT}`) return json(studentFixture.student);
      return undefined;
    });
    const s1 = new ParaplanSession(account, fast);
    await expect(getLead(s1, LEAD)).rejects.toBeInstanceOf(ParaplanShapeError);
    expect(s1.blocked).toBe('shape_changed');
    const s2 = new ParaplanSession(account, fast);
    await expect(getStudent(s2, STUDENT)).rejects.toBeInstanceOf(ParaplanShapeError);
    expect(s2.blocked).toBe('shape_changed');
  });

  it('даты не того вида (строка вместо DateDto / DateTimeDto) → ParaplanShapeError', async () => {
    const strIncome = { ...incomeFixture, itemList: incomeFixture.itemList.map((i) => ({ ...i, paymentDate: '2026-10-20' })) };
    fakeServer((c) => (c.path.endsWith('/income/paginated') ? json(strIncome) : undefined));
    await expect(listIncome(new ParaplanSession(account, fast), '2026-10-01', '2026-10-23')).rejects.toThrow(/paymentDate не DateDto/);

    fakeServer((c) => (c.path === '/api/open/leads/paginated' ? json({ success: true, totalCount: 1, itemList: [{ id: LEAD, creationDate: '2026-10-19T10:15:00' }] }) : undefined));
    await expect(listLeads(new ParaplanSession(account, fast), '2026-09-18', '2026-10-23')).rejects.toThrow(/creationDate не DateTimeDto/);

    fakeServer((c) => (c.path === `/api/open/students/${STUDENT}` ? json({ success: true, student: { id: STUDENT, creationDate: { year: 2026, month: 10 } } }) : undefined));
    await expect(getStudent(new ParaplanSession(account, fast), STUDENT)).rejects.toThrow(/creationDate не DateDto/);

    fakeServer((c) => (c.path === `/api/open/leads/${LEAD}` ? json({ success: true, lead: { ...leadDetailFixture.lead, leadHistoryList: [{ type: 'CREATION', creationDate: '2026-10-19' }] } }) : undefined));
    await expect(getLead(new ParaplanSession(account, fast), LEAD)).rejects.toThrow(/creationDate не DateTimeDto/);
  });

  // 402 по спецификации: у компании просрочена оплата Параплана
  it('402 (просрочена оплата Параплана): ParaplanPaymentOverdueError, аккаунт не остановлен, без повторов', async () => {
    const SALES = '/api/open/reports/subscriptions/sales';
    const { calls } = fakeServer((c) => (c.path === SALES ? json({ success: false }, 402) : catsHandler(c)));
    const s = new ParaplanSession(account, fast);
    await expect(listSubscriptionSales(s, '2026-09-18', '2026-10-23', 'QUANTITY')).rejects.toBeInstanceOf(ParaplanPaymentOverdueError);
    expect(s.blocked).toBeNull();
    expect(calls.filter((c) => c.path === SALES)).toHaveLength(1);
    // остальное читается как обычно
    await expect(listIncomeCategories(s)).resolves.toHaveLength(3);
  });
});

describe('аккаунты тенанта', () => {
  it('шифрованный список разбирается; пустое поле даёт []', () => {
    expect(decryptParaplanAccounts(encrypt(JSON.stringify([account])))).toEqual([account]);
    expect(decryptParaplanAccounts(null)).toEqual([]);
  });

  it('битые данные бросают ошибку без содержимого (в нём пароли)', () => {
    const bad = encrypt(JSON.stringify([{ companyId: 'c', branch: 'b', username: 'u', password: 'SECRET-PW' }, { oops: 1 }]));
    try {
      decryptParaplanAccounts(bad);
      throw new Error('должно было бросить');
    } catch (e) {
      expect((e as Error).message).not.toContain('SECRET-PW');
    }
    expect(() => decryptParaplanAccounts('не-шифр')).toThrow();
  });

  it('смена пароля даёт новую сессию без остановки; ручной сброс убирает остановку', () => {
    const s1 = getParaplanSession('t1', account);
    s1.stop('captcha');
    expect(getParaplanSession('t1', account)).toBe(s1); // те же креды: остановка держится
    const s2 = getParaplanSession('t1', { ...account, password: 'другой-пароль' });
    expect(s2).not.toBe(s1);
    expect(s2.blocked).toBeNull();
    s2.stop('captcha');
    resetParaplanAccount('t1', account.companyId);
    expect(getParaplanSession('t1', { ...account, password: 'другой-пароль' }).blocked).toBeNull();
  });
});

// ─── Правки по ревью ─────────────────────────────────────────────────────────

const CATS = '/api/open/company/finances/categories/income';
const catsHandler = (c: Call) => (c.path === CATS ? json(categoriesFixture) : undefined);

describe('шлюз 1 запрос в секунду: один на хост для всех аккаунтов', () => {
  it('одновременные запросы разных сессий выстраиваются в очередь с интервалом', async () => {
    // Время поддельное (setTimeout и Date): проверка не зависит от нагрузки машины
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const stamps: number[] = [];
      const { fetchMock } = fakeServer(catsHandler);
      const inner = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input: any, init: any) => { stamps.push(Date.now()); return inner(input, init); });
      // интервал 40 мс вместо 1000: две сессии (два аккаунта или тенанта) шлют запросы одновременно
      const a = new ParaplanSession(account, { minIntervalMs: 40, retryBaseMs: 1 });
      const b = new ParaplanSession(account, { minIntervalMs: 40, retryBaseMs: 1 });
      const logins = Promise.all([listIncomeCategories(a), listIncomeCategories(b)]);
      await vi.advanceTimersByTimeAsync(1000);
      await logins;
      stamps.length = 0;
      const batch = Promise.all([a, b, a, b].map((x) => listIncomeCategories(x)));
      await vi.advanceTimersByTimeAsync(1000);
      await batch;
      const sorted = [...stamps].sort((x, y) => x - y);
      expect(sorted).toHaveLength(4);
      for (let k = 1; k < sorted.length; k++) expect(sorted[k] - sorted[k - 1]).toBeGreaterThanOrEqual(40);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('429 и 503: пауза аккаунта, не остановка (rate limiting)', () => {
  beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0.5); }); // джиттер ×1.0
  afterEach(() => { vi.restoreAllMocks(); });

  const throttled = (status: number, retryAfter?: string) => () =>
    new Response('{}', { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });

  it('429 с Retry-After в секундах: пауза ровно столько, один запрос без повторов, аккаунт не остановлен', async () => {
    const { calls } = fakeServer((c) => (c.path === CATS ? throttled(429, '120')() : undefined));
    const s = new ParaplanSession(account, fast);
    const before = Date.now();
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(s.blocked).toBeNull();
    expect(calls.filter((c) => c.path === CATS)).toHaveLength(1); // без внутренних повторов
    expect(s.throttledUntil!.getTime() - before).toBeGreaterThanOrEqual(119_000);
    expect(s.throttledUntil!.getTime() - before).toBeLessThanOrEqual(121_000);
  });

  it('Retry-After датой, слишком длинный Retry-After режется часом, мусор уходит в лесенку', async () => {
    const date = new Date(Date.now() + 90_000).toUTCString();
    fakeServer((c) => (c.path === CATS ? throttled(429, date)() : undefined));
    const s1 = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s1)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(Math.abs(s1.throttledUntil!.getTime() - Date.now() - 90_000)).toBeLessThan(2_500);

    clearParaplanHostPause();
    fakeServer((c) => (c.path === CATS ? throttled(429, '99999999')() : undefined));
    const s2 = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s2)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(s2.throttledUntil!.getTime() - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    expect(s2.throttledUntil!.getTime() - Date.now()).toBeGreaterThan(59 * 60_000);

    clearParaplanHostPause();
    fakeServer((c) => (c.path === CATS ? throttled(429, 'soon')() : undefined));
    const s3 = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s3)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(Math.round((s3.throttledUntil!.getTime() - Date.now()) / 60_000)).toBe(1); // первая ступень лесенки
  });

  it('503 без Retry-After: пауза растёт 1, 2, 4, 8, 16, 30, 30 минут', async () => {
    fakeServer((c) => (c.path === CATS ? throttled(503)() : undefined));
    const s = new ParaplanSession(account, fast);
    const minutes: number[] = [];
    for (let i = 0; i < 7; i++) {
      clearParaplanHostPause(); // общая пауза хоста мешала бы следующему запросу, ступени проверяем по одной
      await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError);
      minutes.push(Math.round((s.throttledUntil!.getTime() - Date.now()) / 60_000));
    }
    expect(minutes).toEqual([1, 2, 4, 8, 16, 30, 30]);
    expect(s.blocked).toBeNull();
  });

  it('джиттер ±20%', async () => {
    fakeServer((c) => (c.path === CATS ? throttled(503)() : undefined));
    const lows: number[] = [];
    for (const r of [0, 0.9999]) {
      clearParaplanHostPause();
      vi.spyOn(Math, 'random').mockReturnValue(r);
      const s = new ParaplanSession(account, fast);
      await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError);
      lows.push((s.throttledUntil!.getTime() - Date.now()) / 1000);
    }
    expect(lows[0]).toBeGreaterThan(47); // 60 с × 0.8 = 48
    expect(lows[0]).toBeLessThan(49);
    expect(lows[1]).toBeGreaterThan(71); // 60 с × 1.2 = 72
    expect(lows[1]).toBeLessThan(73);
  });

  it('clearThrottle (успешный тик) сбрасывает паузу и лесенку', async () => {
    fakeServer((c) => (c.path === CATS ? throttled(503)() : undefined));
    const s = new ParaplanSession(account, fast);
    for (let i = 0; i < 3; i++) { clearParaplanHostPause(); await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError); }
    expect(Math.round((s.throttledUntil!.getTime() - Date.now()) / 60_000)).toBe(4);
    s.clearThrottle();
    clearParaplanHostPause();
    expect(s.throttledUntil).toBeNull();
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(Math.round((s.throttledUntil!.getTime() - Date.now()) / 60_000)).toBe(1); // снова первая ступень
  });

  it('429 на входе (GET /api/public/ping) тоже пауза, а не остановка', async () => {
    fakeServer(catsHandler, { ping: throttled(429, '30') });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(s.blocked).toBeNull();
  });

  it('счётчики тика: запросы, 429 и 503', async () => {
    fakeServer((c) => (c.path === CATS ? throttled(429, '5')() : undefined));
    const s = new ParaplanSession(account, fast);
    s.beginTick();
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(s.tickRequests).toBe(4); // GET ping, вход, GET user, сам запрос
    expect(s.tickHttp429).toBe(1);
    expect(s.tickHttp503).toBe(0);
    s.beginTick();
    expect(s.tickRequests).toBe(0);
    clearParaplanHostPause();
    fakeServer((c) => (c.path === CATS ? throttled(503)() : undefined));
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanThrottledError);
    expect(s.tickHttp503).toBe(1);
  });
});

describe('потолок запросов на тик', () => {
  it(`после ${PARAPLAN_MAX_REQUESTS_PER_TICK} запросов тик получает ParaplanBudgetError без обращения в сеть`, async () => {
    const { fetchMock } = fakeServer(catsHandler);
    const s = new ParaplanSession(account, fast);
    s.beginTick();
    let ok = 0;
    for (let i = 0; i < PARAPLAN_MAX_REQUESTS_PER_TICK + 5; i++) {
      try { await listIncomeCategories(s); ok++; } catch (e) {
        expect(e).toBeInstanceOf(ParaplanBudgetError);
        break;
      }
    }
    expect(fetchMock).toHaveBeenCalledTimes(PARAPLAN_MAX_REQUESTS_PER_TICK); // вход (3) тоже считается
    expect(ok).toBe(PARAPLAN_MAX_REQUESTS_PER_TICK - 3);
    expect(s.blocked).toBeNull();
    // следующий тик начинает с нуля
    s.beginTick();
    await expect(listIncomeCategories(s)).resolves.toHaveLength(3);
    s.endTick();
  });

  it('потолок и пауза из параметров тика вместо констант; без параметров прежние значения', async () => {
    const stamps: number[] = [];
    const { fetchMock } = fakeServer(catsHandler);
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: any, init: any) => { stamps.push(Date.now()); return inner(input, init); });
    const s = new ParaplanSession(account, fast);
    s.beginTick({ maxRequests: 6, pauseMs: 40 });
    let err: unknown = null;
    for (let i = 0; i < 10 && !err; i++) { try { await listIncomeCategories(s); } catch (e) { err = e; } }
    expect(err).toBeInstanceOf(ParaplanBudgetError);
    expect((err as Error).message).toContain('потолок 6 запросов');
    expect(fetchMock).toHaveBeenCalledTimes(6); // вход (3) тоже считается
    for (let i = 1; i < stamps.length; i++) expect(stamps[i] - stamps[i - 1]).toBeGreaterThanOrEqual(30); // пауза 40 мс вместо 0 у fast
    s.endTick();

    // следующий тик без параметров: потолок снова PARAPLAN_MAX_REQUESTS_PER_TICK
    s.beginTick();
    for (let i = 0; i < 10; i++) await listIncomeCategories(s);
    expect(fetchMock.mock.calls.length).toBe(6 + 10);
    s.endTick();
  });

  it('вне тика потолок не действует', async () => {
    const { fetchMock } = fakeServer(catsHandler);
    const s = new ParaplanSession(account, fast);
    for (let i = 0; i < PARAPLAN_MAX_REQUESTS_PER_TICK + 10; i++) await listIncomeCategories(s);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(PARAPLAN_MAX_REQUESTS_PER_TICK);
  });
});

describe('редиректы (I3)', () => {
  const EVIL = 'https://evil.example/steal';
  const redirect = (status: number) => () => new Response(null, { status, headers: { Location: EVIL } });

  it('302 на запросе = отказ в доступе: один повторный вход, снова 302 → остановка unauthorized, на Location не ходим', async () => {
    const { calls } = fakeServer((c) => (c.path === CATS ? redirect(302)() : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'unauthorized' });
    expect(s.blocked).toBe('unauthorized');
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(2);
    expect(calls.some((c) => c.href.startsWith(EVIL))).toBe(false);
    expect(calls.every((c) => c.redirect === 'manual')).toBe(true);
  });

  it('307 на входе = login_failed без повторов, на Location не ходим', async () => {
    const { calls } = fakeServer(catsHandler, { login: redirect(307) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'login_failed' });
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1);
    expect(calls.some((c) => c.href.startsWith(EVIL))).toBe(false);
    expect(calls.some((c) => c.path === CATS)).toBe(false);
  });

  it('302 на GET user после входа тоже отказ входа', async () => {
    const { calls } = fakeServer(catsHandler, { userResponse: redirect(302) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'login_failed' });
    expect(calls.some((c) => c.href.startsWith(EVIL))).toBe(false);
  });
});

describe('куки', () => {
  it('Set-Cookie с Expires в прошлом (и с Max-Age=0) удаляет куку', async () => {
    let n = 0;
    const { calls } = fakeServer((c) => {
      if (c.path !== CATS) return undefined;
      n++;
      const h = new Headers({ 'Content-Type': 'application/json' });
      if (n === 1) {
        h.append('Set-Cookie', 'SESSION=sess1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/');
        h.append('Set-Cookie', 'EXTRA=1; Path=/');
      }
      if (n === 2) h.append('Set-Cookie', 'EXTRA=; Max-Age=0; Path=/');
      return new Response(JSON.stringify(categoriesFixture), { status: 200, headers: h });
    });
    const s = new ParaplanSession(account, fast);
    await listIncomeCategories(s);
    await listIncomeCategories(s);
    await listIncomeCategories(s);
    const data = calls.filter((c) => c.path === CATS);
    expect(data[0].headers.Cookie).toContain('SESSION=sess1');
    expect(data[1].headers.Cookie).not.toContain('SESSION');
    expect(data[1].headers.Cookie).toContain('EXTRA=1');
    expect(data[2].headers.Cookie).not.toContain('EXTRA');
  });
});

describe('403/404 на одной карточке (post-launch)', () => {
  it('заявка: 403 и 404 дают null, без повторного входа и без остановки', async () => {
    const { calls } = fakeServer((c) => (c.path === `/api/open/leads/${LEAD}` ? json({ success: false }, 403) : undefined));
    const s = new ParaplanSession(account, fast);
    expect(await getLead(s, LEAD)).toBeNull();
    expect(s.blocked).toBeNull();
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1);
  });

  it('ученик: 404 даёт null', async () => {
    const { calls } = fakeServer((c) => (c.path === `/api/open/students/${STUDENT}` ? json({ success: false }, 404) : undefined));
    const s = new ParaplanSession(account, fast);
    expect(await getStudent(s, STUDENT)).toBeNull();
    expect(s.blocked).toBeNull();
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1);
  });

  it('а 403 на списке по-прежнему отказ доступа: один повторный вход, потом остановка', async () => {
    fakeServer((c) => (c.path === CATS ? json({ success: false }, 403) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'unauthorized' });
  });
});

describe('обход страниц (I1)', () => {
  const INCOME = '/api/open/company/finances/income/paginated';
  const row = (id: string) => ({ id, sum: 1, paymentDate: { year: 2026, month: 10, day: 20 }, fromToFinancialOperationType: 'WORLD_TO_STUDENT' });

  it('страницы короче 100 не останавливают обход: идём до totalCount, дубли убираем по id', async () => {
    const pages: Record<string, string[]> = { '1': ['a', 'b', 'c'], '2': ['c', 'd', 'e'], '3': ['f'] }; // c задвоилась при сдвиге списка
    fakeServer((c) => (c.path === INCOME ? json({ success: true, totalCount: 6, itemList: (pages[c.query.get('page')!] ?? []).map(row) }) : undefined));
    const s = new ParaplanSession(account, fast);
    const items = await listIncome(s, '2026-10-01', '2026-10-23');
    expect(items.map((i) => i.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('пустая страница при недоборе: один повторный обход, потом ParaplanShapeError и остановка', async () => {
    const { calls } = fakeServer((c) => (c.path === INCOME ? json({ success: true, totalCount: 5, itemList: c.query.get('page') === '1' ? ['a', 'b', 'c'].map(row) : [] }) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncome(s, '2026-10-01', '2026-10-23')).rejects.toThrow(/неполный.*3 из 5/);
    expect(s.blocked).toBe('shape_changed');
    expect(calls.filter((c) => c.path === INCOME)).toHaveLength(4); // 2 обхода по 2 страницы
  });

  it('недобор из-за гонки лечится повторным обходом', async () => {
    let pass = 0;
    fakeServer((c) => {
      if (c.path !== INCOME) return undefined;
      if (c.query.get('page') === '1') pass++;
      const all = pass === 1 ? ['a', 'b'] : ['a', 'b', 'c'];
      return json({ success: true, totalCount: 3, itemList: c.query.get('page') === '1' ? all.map(row) : [] });
    });
    const s = new ParaplanSession(account, fast);
    expect(await listIncome(s, '2026-10-01', '2026-10-23')).toHaveLength(3);
    expect(s.blocked).toBeNull();
  });

  it('упёрлись в MAX_PAGES: не молчаливый обрыв, а ParaplanShapeError', async () => {
    let n = 0;
    const { calls } = fakeServer((c) => (c.path === INCOME ? json({ success: true, totalCount: 1_000_000, itemList: [row(`x${n++}`)] }) : undefined));
    const s = new ParaplanSession(account, fast);
    await expect(listIncome(s, '2026-10-01', '2026-10-23')).rejects.toThrow(/больше 100 страниц/);
    expect(s.blocked).toBe('shape_changed');
    expect(calls.filter((c) => c.path === INCOME)).toHaveLength(100);
  });
});

describe('вход и часовой пояс компании (I5)', () => {
  it('пояс берётся из user.companySettings.timeZone.id; нет или неизвестен: Asia/Almaty', async () => {
    const withTz = (tz: unknown) => ({ ...userFixture, user: { ...userFixture.user, companySettings: { timeZone: tz } } });
    fakeServer(catsHandler, { user: withTz({ id: 'Europe/Moscow', name: 'Europe/Moscow' }) });
    const msk = new ParaplanSession(account, fast);
    await listIncomeCategories(msk);
    expect(msk.timeZone).toBe('Europe/Moscow');

    fakeServer(catsHandler, { user: withTz({ id: 'Mars/Olympus' }) });
    const bad = new ParaplanSession(account, fast);
    await listIncomeCategories(bad);
    expect(bad.timeZone).toBe('Asia/Almaty');

    fakeServer(catsHandler);
    const none = new ParaplanSession(account, fast);
    await listIncomeCategories(none);
    expect(none.timeZone).toBe('Asia/Almaty');
  });

  it('сбой GET user (500) не открывает сессию мимо проверки компании: следующий запрос входит заново', async () => {
    let userCalls = 0;
    const { calls } = fakeServer(catsHandler, {
      userResponse: () => (++userCalls === 1 ? json({}, 500) : json(userFixture)),
    });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanHttpError);
    await expect(listIncomeCategories(s)).resolves.toHaveLength(3);
    expect(calls.filter((c) => c.path === '/api/public/login')).toHaveLength(2);
    expect(calls.filter((c) => c.path === '/api/open/user')).toHaveLength(2);
  });
});

describe('проверка подключения без известного companyId (кнопка «Проверить»)', () => {
  const creds = { username: 'viewer-1', password: 'pw-not-real' };

  it('вход + GET user: определяет филиал и его название, ничего не пишет', async () => {
    const { calls } = fakeServer(() => json({ success: true }));
    const r = await probeParaplanAccount(creds, fast);
    expect(r).toEqual({
      ok: true, reason: null, companyId: COMPANY, companyName: 'Филиал 1',
      companies: [{ companyId: COMPANY, name: 'Филиал 1' }, { companyId: '00000000-0000-4000-8000-00000000c0a2', name: 'Филиал 2' }],
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/public/ping', 'POST /api/public/login', 'GET /api/open/user']);
  });

  it('другая текущая компания сотрудника тоже определяется (сверять с настроенной будет админка)', async () => {
    const other = { ...userFixture, user: { ...userFixture.user, currentCompanyId: '00000000-0000-4000-8000-00000000c0a2' } };
    fakeServer(() => json({ success: true }), { user: other });
    expect(await probeParaplanAccount(creds, fast)).toMatchObject({ ok: true, companyId: '00000000-0000-4000-8000-00000000c0a2', companyName: 'Филиал 2' });
  });

  it('причины отказа: неверный пароль, капча, пауза Параплана', async () => {
    fakeServer(() => json({ success: true }), { login: () => json({ success: false }, 401) });
    expect(await probeParaplanAccount(creds, fast)).toEqual({ ok: false, reason: 'login_failed', companyId: null, companyName: null });
    fakeServer(() => json({ success: true }), { login: () => json(loginCaptcha, 422) });
    expect(await probeParaplanAccount(creds, fast)).toMatchObject({ ok: false, reason: 'captcha' });
    fakeServer(() => json({ success: true }), { ping: () => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } }) });
    expect(await probeParaplanAccount(creds, fast)).toMatchObject({ ok: false, reason: 'throttled' });
  });
});

// ─── Повторное ревью ─────────────────────────────────────────────────────────

const LEADS = '/api/open/leads/paginated';
/** Заявка n: создана на n часов раньше 23.10.2026 12:00 по Алматы (список по убыванию даты). */
const leadRow = (n: number, id = `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`) => {
  const t = new Date(Date.parse('2026-10-23T12:00:00+05:00') - n * 3_600_000);
  const a = new Date(t.getTime() + 5 * 3_600_000); // местное время Алматы
  return { id, creationDate: { year: a.getUTCFullYear(), month: a.getUTCMonth() + 1, day: a.getUTCDate(), hour: a.getUTCHours(), minute: a.getUTCMinutes() } };
};

describe('вход через ping (N4)', () => {
  it('куки XSRF и сессии берутся с GET /api/public/ping, /crm/ не запрашивается никогда', async () => {
    const { calls } = fakeServer(catsHandler);
    const s = new ParaplanSession(account, fast);
    await listIncomeCategories(s);
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/public/ping' });
    expect(calls.some((c) => c.path === '/crm/')).toBe(false);
    expect(calls[1].headers['X-XSRF-TOKEN']).toBe('tok+1'); // кука с ping ушла заголовком в логин
  });

  it('ping без куки XSRF: форма поменялась, остановка shape_changed', async () => {
    fakeServer(catsHandler, { ping: () => new Response('pong', { status: 200 }) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanShapeError);
    expect(s.blocked).toBe('shape_changed');
  });
});

describe('заявки: серверный фильтр по дате и сортировка', () => {
  it('запрос с leadCreationRange (окно ±1 сутки) и CREATION_DATE DESC; обход по totalCount', async () => {
    const { calls } = fakeServer((c) => {
      if (c.path !== LEADS) return undefined;
      const from = (Number(c.body.page) - 1) * 100;
      return json({ success: true, totalCount: 230, itemList: Array.from({ length: Math.min(100, 230 - from) }, (_, i) => leadRow(from + i)) });
    });
    const s = new ParaplanSession(account, fast);
    const items = await listLeads(s, '2026-09-18', '2026-10-23');
    const reqs = calls.filter((c) => c.path === LEADS);
    expect(reqs.map((c) => c.body.page)).toEqual([1, 2, 3]);
    expect(reqs[0].body).toEqual({
      page: 1, size: 100, orderField: 'CREATION_DATE', orderType: 'DESC',
      leadCreationRange: { from: { year: 2026, month: 9, day: 17 }, to: { year: 2026, month: 10, day: 24 } },
    });
    expect(items).toHaveLength(230);
    expect(s.blocked).toBeNull();
  });

  it('границы месяца и года в диапазоне считаются календарём', async () => {
    const { calls } = fakeServer((c) => (c.path === LEADS ? json({ success: true, totalCount: 0, itemList: [] }) : undefined));
    await listLeads(new ParaplanSession(account, fast), '2026-01-01', '2026-12-31');
    expect(calls.find((c) => c.path === LEADS)!.body.leadCreationRange).toEqual({
      from: { year: 2025, month: 12, day: 31 }, to: { year: 2027, month: 1, day: 1 },
    });
  });
});

describe('общая пауза хоста при 429/503 (N7)', () => {
  const throttled = (retryAfter: string) => () => new Response('{}', { status: 429, headers: { 'Retry-After': retryAfter } });

  it('429 у одного аккаунта останавливает запросы другого: в сеть не идёт, ошибка throttled с тем же сроком', async () => {
    const { calls } = fakeServer((c) => (c.path === CATS ? throttled('120')() : undefined));
    const a = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(a)).rejects.toBeInstanceOf(ParaplanThrottledError);
    const until = hostThrottledUntil()!;
    expect(until.getTime()).toBe(a.throttledUntil!.getTime());

    const before = calls.length;
    const b = new ParaplanSession({ ...account, username: 'viewer-2' }, fast);
    const err = await listIncomeCategories(b).catch((e) => e);
    expect(err).toBeInstanceOf(ParaplanThrottledError);
    expect(err.shared).toBe(true);
    expect(err.until.getTime()).toBe(until.getTime());
    expect(calls.length).toBe(before); // ни одного запроса
    expect(b.blocked).toBeNull();
    expect(b.tickHttp429).toBe(0); // чужую паузу себе в счётчик не пишем
  });

  it('пауза кончилась: запросы идут', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-23T08:00:00Z'));
      let n = 0;
      fakeServer((c) => (c.path === CATS ? (n++ === 0 ? throttled('60')() : json(categoriesFixture)) : undefined));
      const a = new ParaplanSession(account, fast);
      await expect(listIncomeCategories(a)).rejects.toBeInstanceOf(ParaplanThrottledError);
      await expect(listIncomeCategories(a)).rejects.toMatchObject({ shared: true });
      vi.setSystemTime(new Date('2026-10-23T08:01:01Z'));
      expect(hostThrottledUntil()).toBeNull();
      await expect(listIncomeCategories(a)).resolves.toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('проверка подключения во время паузы: reason throttled без единого запроса', async () => {
    const { calls } = fakeServer((c) => (c.path === CATS ? throttled('120')() : undefined));
    await expect(listIncomeCategories(new ParaplanSession(account, fast))).rejects.toBeInstanceOf(ParaplanThrottledError);
    const before = calls.length;
    const r = await probeParaplanAccount({ username: 'viewer-1', password: 'pw-not-real' }, fast);
    expect(r).toEqual({ ok: false, reason: 'throttled', companyId: null, companyName: null });
    expect(calls.length).toBe(before);
  });
});


// ─── Одна учётка на несколько филиалов (решение Александра 24.10.2026) ───────

const COMPANY_B = '00000000-0000-4000-8000-00000000c0a2';
const COMPANY_C = '00000000-0000-4000-8000-00000000c0a3';
const USER_COMPANY = '/api/open/user/company';
/** Тот же служебный пользователь (логин и пароль), вторая строка-филиал. */
const accountB: ParaplanAccount = { companyId: COMPANY_B, branch: 'Филиал 2', username: 'viewer-1', password: 'pw-not-real' };
const sig = (calls: Call[]) => calls.map((c) => `${c.method} ${c.path}`);

interface Role { id: string; name: string; active: boolean }
/** Поддельный Параплан с ОДНИМ служебным пользователем в нескольких компаниях. Текущая компания хранится на
 *  пользователе (а не на сессии): PATCH её меняет, GET user и данные отвечают текущей компанией. Справочник
 *  категорий отличает компании (id 'cat-<компания>'), чтобы было видно, чьи данные пришли. */
function sharedUserServer(init: {
  current?: string; roles?: Role[]; patch?: () => Response | undefined; stuck?: boolean; login?: () => Response;
} = {}) {
  let current = init.current ?? COMPANY;
  const roles: Role[] = init.roles ?? [
    { id: COMPANY, name: 'Филиал 1', active: true },
    { id: COMPANY_B, name: 'Филиал 2', active: true },
  ];
  const reads: string[] = []; // чьей компанией отвечал сервер на каждое чтение справочника
  const userBody = () => ({
    ...userFixture,
    user: { ...userFixture.user, currentCompanyId: current, companyList: roles.map((r) => ({ ...r, userRole: 'CUSTOM' })) },
  });
  const srv = fakeServer((c) => {
    if (c.method === 'PATCH' && c.path === USER_COMPANY) {
      const forced = init.patch?.();
      if (forced) return forced;
      const role = roles.find((r) => r.id === c.body?.companyId);
      if (!role) return json({ success: false }, 404);
      if (!role.active) return json({ success: false }, 403);
      if (!init.stuck) current = role.id;
      return json(userBody());
    }
    if (c.path === CATS) {
      reads.push(current);
      return json({ success: true, categoryList: [{ id: `cat-${current}`, name: `Категория ${current}` }] });
    }
    return undefined;
  }, { userResponse: () => json(userBody()), login: init.login });
  return { ...srv, reads, currentCompany: () => current, patches: () => srv.calls.filter((c) => c.method === 'PATCH') };
}

describe('PATCH user/company: белый список и тело', () => {
  it('разрешён только PATCH с телом ровно {companyId: uuid}', () => {
    expect(() => assertAllowed('PATCH', USER_COMPANY, { companyId: COMPANY })).not.toThrow();
    expect(() => assertAllowed('PATCH', USER_COMPANY, { companyId: COMPANY.toUpperCase() })).not.toThrow(); // регистр uuid не важен
  });

  const badBodies: [string, unknown][] = [
    ['нет тела', undefined],
    ['null', null],
    ['пустой объект', {}],
    ['лишнее поле', { companyId: COMPANY, role: 'OWNER' }],
    ['другое имя поля', { company: COMPANY }],
    ['не uuid', { companyId: 'не-uuid' }],
    ['число вместо uuid', { companyId: 123 }],
    ['массив', [COMPANY]],
    ['строка', COMPANY],
  ];
  it.each(badBodies)('PATCH user/company с телом «%s» отвергается ДО сети', async (_n, body) => {
    const { fetchMock } = fakeServer(() => json({ success: true }));
    expect(() => assertAllowed('PATCH', USER_COMPANY, body)).toThrow(ParaplanNotAllowedError);
    await expect(new ParaplanSession(account, fast).request('PATCH' as any, USER_COMPANY, { body })).rejects.toBeInstanceOf(ParaplanNotAllowedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const badPaths = ['/api/open/user', '/api/open/user/company/', `/api/open/user/company/${COMPANY}`, '/api/open/user/companies',
    `/api/open/students/${STUDENT}`, `/api/open/leads/${LEAD}`, '/api/open/company'];
  it.each(badPaths)('PATCH на другой путь %s отвергается ДО сети, даже с верным телом', async (path) => {
    const { fetchMock } = fakeServer(() => json({ success: true }));
    expect(() => assertAllowed('PATCH', path, { companyId: COMPANY })).toThrow(ParaplanNotAllowedError);
    await expect(new ParaplanSession(account, fast).request('PATCH' as any, path, { body: { companyId: COMPANY } })).rejects.toBeInstanceOf(ParaplanNotAllowedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('другие методы на этом пути (PUT, POST, DELETE, GET) по-прежнему вне списка', () => {
    for (const m of ['PUT', 'POST', 'DELETE', 'GET']) expect(() => assertAllowed(m, USER_COMPANY, { companyId: COMPANY })).toThrow(ParaplanNotAllowedError);
  });

  it('снаружи, через request(), сменить филиал нельзя даже верным телом: PATCH делает только сама сессия для своего аккаунта', async () => {
    const { fetchMock } = fakeServer(() => json({ success: true }));
    await expect(new ParaplanSession(account, fast).request('PATCH' as any, USER_COMPANY, { body: { companyId: COMPANY_B } }))
      .rejects.toBeInstanceOf(ParaplanNotAllowedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('переключение филиала своего аккаунта', () => {
  it('при входе пользователь в другом филиале: PATCH {companyId свой}, затем GET user, потом данные своей компании', async () => {
    const srv = sharedUserServer({ current: COMPANY_B });
    const s = new ParaplanSession(account, fast);
    s.beginTick();
    const cats = await listIncomeCategories(s);

    expect(cats[0].id).toBe(`cat-${COMPANY}`);
    expect(sig(srv.calls)).toEqual([
      'GET /api/public/ping', 'POST /api/public/login', 'GET /api/open/user',
      `PATCH ${USER_COMPANY}`, 'GET /api/open/user', `GET ${CATS}`,
    ]);
    const patch = srv.patches()[0];
    expect(patch.body).toEqual({ companyId: COMPANY }); // строго одно поле
    expect(patch.headers['X-XSRF-TOKEN']).toBe('tok+1');
    expect(patch.headers['Content-Type']).toBe('application/json');
    expect(patch.redirect).toBe('manual');
    expect(s.company).toEqual({ id: COMPANY, name: 'Филиал 1' });
    expect(s.blocked).toBeNull();
    // переключение входит в потолок запросов тика и считается отдельно
    expect(s.tickRequests).toBe(6);
    expect(s.tickSwitches).toBe(1);
    expect(srv.reads).toEqual([COMPANY]);
  });

  it('«одна компания»: пользователь уже в своей, за весь тик ни одного PATCH', async () => {
    const srv = sharedUserServer({ current: COMPANY });
    const s = new ParaplanSession(account, fast);
    s.beginTick();
    for (let i = 0; i < 5; i++) await listIncomeCategories(s);
    expect(srv.patches()).toHaveLength(0);
    expect(s.tickSwitches).toBe(0);
    expect(sig(srv.calls).filter((x) => x === 'GET /api/open/user')).toHaveLength(1); // один GET user, при входе
  });

  it('настроенной компании нет в companyList: company_mismatch, PATCH не уходит, данные не читаются', async () => {
    const srv = sharedUserServer({ current: COMPANY_B, roles: [{ id: COMPANY_B, name: 'Филиал 2', active: true }] });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'company_mismatch' });
    expect(s.blocked).toBe('company_mismatch');
    expect(srv.patches()).toHaveLength(0);
    expect(srv.reads).toEqual([]);
  });

  it('роль в настроенной компании неактивна: тоже company_mismatch без PATCH', async () => {
    const srv = sharedUserServer({
      current: COMPANY_B,
      roles: [{ id: COMPANY, name: 'Филиал 1', active: false }, { id: COMPANY_B, name: 'Филиал 2', active: true }],
    });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'company_mismatch' });
    expect(srv.patches()).toHaveLength(0);
    expect(srv.reads).toEqual([]);
  });

  it('PATCH прошёл (200), а GET user показывает другую компанию: company_mismatch, данные не читаются', async () => {
    const srv = sharedUserServer({ current: COMPANY_B, stuck: true });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanAuthError);
    expect(s.blocked).toBe('company_mismatch');
    expect(srv.patches()).toHaveLength(1);
    expect(srv.reads).toEqual([]);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'company_mismatch' });
    expect(srv.patches()).toHaveLength(1); // остановленный аккаунт больше не пробует
  });

  it.each([403, 404])('PATCH отвечает %i: company_mismatch, без повторов', async (status) => {
    const srv = sharedUserServer({ current: COMPANY_B, patch: () => json({ success: false }, status) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'company_mismatch' });
    expect(srv.patches()).toHaveLength(1);
    expect(srv.reads).toEqual([]);
  });

  it('сбой Параплана на PATCH (500): ошибка http без остановки, следующий запрос пробует снова', async () => {
    let fail = true;
    const srv = sharedUserServer({ current: COMPANY_B, patch: () => (fail ? json({}, 500) : undefined) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toBeInstanceOf(ParaplanHttpError);
    expect(s.blocked).toBeNull();
    fail = false;
    const cats = await listIncomeCategories(s);
    expect(cats[0].id).toBe(`cat-${COMPANY}`);
    expect(srv.patches()).toHaveLength(2);
  });

  it('401 на PATCH сразу после входа: отказ входа login_failed, без повторов', async () => {
    const srv = sharedUserServer({ current: COMPANY_B, patch: () => json({ success: false }, 401) });
    const s = new ParaplanSession(account, fast);
    await expect(listIncomeCategories(s)).rejects.toMatchObject({ reason: 'login_failed' });
    expect(s.blocked).toBe('login_failed');
    expect(srv.calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1);
  });

  it('401 на PATCH посреди сессии (куки протухли): один повторный вход и работа дальше', async () => {
    let n = 0;
    const srv = sharedUserServer({ current: COMPANY });
    const inner = srv.fetchMock.getMockImplementation()!;
    // первый PATCH после входа отвечает 401: сессия протухла (а не «вход не удался»)
    srv.fetchMock.mockImplementation(async (input: any, init: any) => {
      if (init?.method === 'PATCH' && n++ === 0) return json({ success: false }, 401);
      return inner(input, init);
    });
    const a = getParaplanSession('t-expire', account, fast);
    const b = getParaplanSession('t-expire', accountB, fast);
    await listIncomeCategories(a);
    const cats = await listIncomeCategories(b);
    expect(cats[0].id).toBe(`cat-${COMPANY_B}`);
    expect(srv.calls.filter((c) => c.path === '/api/public/login')).toHaveLength(2);
    expect(b.blocked).toBeNull();
    resetParaplanAccount('t-expire', COMPANY);
    resetParaplanAccount('t-expire', COMPANY_B);
  });
});

describe('одна учётка на несколько строк-филиалов: общий вход и общий «текущий филиал»', () => {
  const T = 't-share';
  beforeEach(() => { resetParaplanAccount(T, COMPANY); resetParaplanAccount(T, COMPANY_B); resetParaplanAccount(T, COMPANY_C); });
  afterEach(() => { resetParaplanAccount(T, COMPANY); resetParaplanAccount(T, COMPANY_B); resetParaplanAccount(T, COMPANY_C); });

  it('ключ реестра tenantId + логин: строки одного логина делят вход, разные тенанты и логины нет', () => {
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);
    expect(b).not.toBe(a); // своя сессия на филиал: свои счётчики, пояс, остановка по компании
    expect(b.shared).toBe(a.shared); // но один вход и одни куки
    expect(getParaplanSession(T, accountB, fast)).toBe(b);
    const other = getParaplanSession('t-other', { ...accountB, companyId: COMPANY_C }, fast);
    expect(other.shared).not.toBe(a.shared); // тот же логин в другом тенанте: другой вход
    const another = getParaplanSession(T, { ...accountB, companyId: COMPANY_C, username: 'viewer-2' }, fast);
    expect(another.shared).not.toBe(a.shared); // другой логин
    resetParaplanAccount('t-other', COMPANY_C);
    resetParaplanAccount(T, COMPANY_C);
    // логин без учёта регистра и пробелов по краям
    expect(getParaplanSession(T, { ...accountB, companyId: COMPANY_C, username: ' VIEWER-1 ' }, fast).shared).toBe(a.shared);
  });

  it('смена пароля даёт новый общий вход для всех строк логина', () => {
    const a = getParaplanSession(T, account, fast);
    const a2 = getParaplanSession(T, { ...account, password: 'новый' }, fast);
    const b2 = getParaplanSession(T, { ...accountB, password: 'новый' }, fast);
    expect(a2.shared).not.toBe(a.shared);
    expect(b2.shared).toBe(a2.shared);
  });

  it('два филиала: один вход, у каждого запроса выставлен свой филиал, данные не путаются', async () => {
    const srv = sharedUserServer({ current: COMPANY });
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);

    expect((await listIncomeCategories(a))[0].id).toBe(`cat-${COMPANY}`);
    expect(sig(srv.calls)).toEqual(['GET /api/public/ping', 'POST /api/public/login', 'GET /api/open/user', `GET ${CATS}`]);

    srv.calls.length = 0;
    expect((await listIncomeCategories(b))[0].id).toBe(`cat-${COMPANY_B}`);
    // память «последний выставленный филиал»: GET user перед PATCH не нужен, вход не повторяется
    expect(sig(srv.calls)).toEqual([`PATCH ${USER_COMPANY}`, 'GET /api/open/user', `GET ${CATS}`]);
    expect(srv.patches()[0].body).toEqual({ companyId: COMPANY_B });

    srv.calls.length = 0;
    expect((await listIncomeCategories(b))[0].id).toBe(`cat-${COMPANY_B}`);
    expect(sig(srv.calls)).toEqual([`GET ${CATS}`]); // тот же филиал: ничего лишнего

    srv.calls.length = 0;
    expect((await listIncomeCategories(a))[0].id).toBe(`cat-${COMPANY}`); // обратно
    expect(sig(srv.calls)).toEqual([`PATCH ${USER_COMPANY}`, 'GET /api/open/user', `GET ${CATS}`]);
    expect(srv.patches()[0].body).toEqual({ companyId: COMPANY });
    expect(srv.reads).toEqual([COMPANY, COMPANY_B, COMPANY_B, COMPANY]);
    expect(a.company).toEqual({ id: COMPANY, name: 'Филиал 1' });
    expect(b.company).toEqual({ id: COMPANY_B, name: 'Филиал 2' });
  });

  it('одновременные запросы двух строк выстраиваются в очередь: чтение всегда в своём филиале', async () => {
    const srv = sharedUserServer({ current: COMPANY });
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);
    const got = await Promise.all([a, b, a, b, b, a].map((x) => listIncomeCategories(x)));
    expect(got.map((g) => g[0].id)).toEqual([COMPANY, COMPANY_B, COMPANY, COMPANY_B, COMPANY_B, COMPANY].map((c) => `cat-${c}`));
    expect(srv.calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1);
  });

  it('первый запрос второй строки, когда пользователь уже в её филиале: данные компании читаются без PATCH', async () => {
    // первая строка видит чужой филиал и не имеет там активной роли (mismatch); пользователь остаётся в филиале второй
    const srv = sharedUserServer({ current: COMPANY_B, roles: [{ id: COMPANY, name: 'Филиал 1', active: false }, { id: COMPANY_B, name: 'Филиал 2', active: true }] });
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);
    await expect(listIncomeCategories(a)).rejects.toMatchObject({ reason: 'company_mismatch' });
    expect((await listIncomeCategories(b))[0].id).toBe(`cat-${COMPANY_B}`);
    expect(srv.patches()).toHaveLength(0);
    expect(b.company).toEqual({ id: COMPANY_B, name: 'Филиал 2' }); // название и пояс прочитаны из GET user
    expect(a.blocked).toBe('company_mismatch');
    expect(b.blocked).toBeNull(); // company_mismatch касается только своей строки
  });

  it.each([
    ['captcha', () => json(loginCaptcha, 422), ParaplanCaptchaError],
    ['login_failed', () => json({ success: false, globalErrorCode: 'wrongCredentials' }, 401), ParaplanAuthError],
  ] as const)('остановка входа (%s) касается всех строк логина: соседний филиал не делает ещё одну попытку', async (reason, login, errType) => {
    const srv = sharedUserServer({ login });
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);
    await expect(listIncomeCategories(a)).rejects.toBeInstanceOf(errType);
    await expect(listIncomeCategories(b)).rejects.toMatchObject({ reason });
    expect(b.blocked).toBe(reason);
    expect(srv.calls.filter((c) => c.path === '/api/public/login')).toHaveLength(1); // вторая попытка входа привела бы к капче

    // ручной сброс остановки (человек вошёл сам) снимает её у логина целиком
    resetParaplanAccount(T, COMPANY);
    expect(getParaplanSession(T, accountB, fast).blocked).toBeNull();
    expect(getParaplanSession(T, account, fast).blocked).toBeNull();
  });

  it('переключение на чужой сессии того же логина засчитывается в потолок и счётчик тика того, чей идёт тик', async () => {
    const srv = sharedUserServer({ current: COMPANY });
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);
    a.beginTick();
    await listIncomeCategories(a); // вход 3 + чтение 1
    expect(a.tickRequests).toBe(4);

    await listIncomeCategories(b); // b вне тика, но PATCH и проверка уходят в счёт a
    expect(a.tickRequests).toBe(4 + 2);
    expect(a.tickSwitches).toBe(1);
    expect(b.tickSwitches).toBe(0);
    expect(srv.patches()).toHaveLength(1);

    await listIncomeCategories(a); // свой следующий запрос переключает обратно: PATCH, проверка и само чтение
    expect(a.tickRequests).toBe(4 + 2 + 3);
    expect(a.tickSwitches).toBe(2);
    a.endTick();
  });

  it('потолок запросов тика исчерпан до PATCH: чужая сессия не переключает филиал и бросает ParaplanBudgetError', async () => {
    const srv = sharedUserServer({ current: COMPANY });
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);
    a.beginTick({ maxRequests: 4 });
    await listIncomeCategories(a); // ровно 4
    await expect(listIncomeCategories(b)).rejects.toBeInstanceOf(ParaplanBudgetError);
    expect(srv.patches()).toHaveLength(0);
    expect(srv.currentCompany()).toBe(COMPANY);
    a.endTick();
  });

  it('потолок кончился между PATCH и проверкой: следующий запрос сначала выясняет, где пользователь, и данные не путаются', async () => {
    const srv = sharedUserServer({ current: COMPANY });
    const a = getParaplanSession(T, account, fast);
    const b = getParaplanSession(T, accountB, fast);
    a.beginTick({ maxRequests: 5 });
    await listIncomeCategories(a); // 4
    await expect(listIncomeCategories(b)).rejects.toBeInstanceOf(ParaplanBudgetError); // PATCH ушёл (5), проверке не хватило
    expect(srv.patches()).toHaveLength(1);
    expect(srv.currentCompany()).toBe(COMPANY_B); // на сервере уже второй филиал
    a.endTick();

    a.beginTick();
    expect((await listIncomeCategories(a))[0].id).toBe(`cat-${COMPANY}`); // а не данные второго филиала
    expect(srv.reads).toEqual([COMPANY, COMPANY]);
    a.endTick();
  });
});

describe('проверка подключения возвращает все компании пользователя', () => {
  const creds = { username: 'viewer-1', password: 'pw-not-real' };

  it('companies: только компании с активной ролью, по порядку companyList; ничего не переключает', async () => {
    const srv = sharedUserServer({
      current: COMPANY_B,
      roles: [
        { id: COMPANY, name: 'Филиал 1', active: true },
        { id: COMPANY_B, name: 'Филиал 2', active: true },
        { id: COMPANY_C, name: 'Закрытый филиал', active: false },
      ],
    });
    const r = await probeParaplanAccount(creds, fast);
    expect(r).toEqual({
      ok: true, reason: null, companyId: COMPANY_B, companyName: 'Филиал 2',
      companies: [{ companyId: COMPANY, name: 'Филиал 1' }, { companyId: COMPANY_B, name: 'Филиал 2' }],
    });
    expect(sig(srv.calls)).toEqual(['GET /api/public/ping', 'POST /api/public/login', 'GET /api/open/user']);
    expect(srv.patches()).toHaveLength(0);
  });

  it('отказ проверки не несёт companies', async () => {
    fakeServer(() => json({ success: true }), { login: () => json({ success: false }, 401) });
    expect(await probeParaplanAccount(creds, fast)).toEqual({ ok: false, reason: 'login_failed', companyId: null, companyName: null });
  });

  it('вход проверки не попадает в реестр: боевая строка того же логина входит сама', async () => {
    const srv = sharedUserServer({ current: COMPANY });
    await probeParaplanAccount(creds, fast);
    resetParaplanAccount('t-probe', COMPANY);
    const s = getParaplanSession('t-probe', account, fast);
    await listIncomeCategories(s);
    expect(srv.calls.filter((c) => c.path === '/api/public/login')).toHaveLength(2);
    resetParaplanAccount('t-probe', COMPANY);
  });
});
