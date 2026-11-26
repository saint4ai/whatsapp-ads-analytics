// Параплан-синк: окно по дням компании и сквозной проход аккаунта на фикстурах (сеть и БД подменены):
// заявки, продажи, оплаты -> сшивка по телефону -> квал и первая продажа -> дневные итоги. Плюс потолок
// запросов за тик, пауза при 429/503, недоступные карточки и статус «нет данных».
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import loginOk from '../__fixtures__/paraplan/login-ok.json';
import userFixture from '../__fixtures__/paraplan/user.json';
import categoriesFixture from '../__fixtures__/paraplan/categories-income.json';
import incomeFixture from '../__fixtures__/paraplan/income.json';
import chargesFixture from '../__fixtures__/paraplan/income-from-subscriptions.json';
import salesFixture from '../__fixtures__/paraplan/sales-quantity.json';
import salesEmpty from '../__fixtures__/paraplan/sales-time-empty.json';
import leadsFixture from '../__fixtures__/paraplan/leads.json';
import leadDetailFixture from '../__fixtures__/paraplan/lead-detail.json';

const logs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../lib/logger.ts', () => ({ logger: { child: () => logs } }));
vi.mock('../lib/prisma.ts', () => ({ prisma: {
  conversation: { findMany: vi.fn(), updateMany: vi.fn(() => Promise.resolve({ count: 1 })) },
  paraplanRecord: { upsert: vi.fn(() => Promise.resolve({})), findFirst: vi.fn(() => Promise.resolve(null)) },
  paraplanDaily: { upsert: vi.fn(() => Promise.resolve({})) },
  tenant: { findMany: vi.fn() },
  integrationStatus: { findUnique: vi.fn(() => Promise.resolve(null)) },
} }));
// Настройки частоты из админки: по умолчанию в тестах без паузы между запросами (как сессия minIntervalMs: 0);
// real даёт настоящее чтение настроек для теста «настроек нет».
const admin = vi.hoisted(() => ({ get: vi.fn(), real: null as any }));
vi.mock('../integrations/paraplan-admin.ts', async (orig) => {
  const actual = await orig<typeof import('../integrations/paraplan-admin.ts')>();
  admin.real = actual.getParaplanSettings;
  return { ...actual, getParaplanSettings: admin.get };
});
vi.mock('../services/webhook-dispatcher.ts', () => ({ dispatchWebhook: vi.fn(() => Promise.resolve()) }));
vi.mock('../integrations/status.ts', () => ({ reportIntegration: vi.fn(async () => {}) }));

import { windowRange, syncAccount, paraplanTick, clearPhoneHistoryCache, NULL_CARD_TTL_MS, PHONE_HISTORY_TTL_MS } from './paraplan-sync.ts';
import { nextParaplanTickAt } from '../integrations/paraplan-admin.ts';
import { reportIntegration } from '../integrations/status.ts';
import { encrypt } from '../lib/crypto.ts';
import {
  getParaplanSession, getParaplanStatus, resetParaplanAccount, clearParaplanHostPause, PARAPLAN_MAX_REQUESTS_PER_TICK, type ParaplanAccount,
} from '../services/paraplan-client.ts';
import { prisma } from '../lib/prisma.ts';

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const COMPANY = '00000000-0000-4000-8000-00000000c0a1';
const A1 = '00000000-0000-4000-8000-0000000000a1';
const A2 = '00000000-0000-4000-8000-0000000000a2';
const A3 = '00000000-0000-4000-8000-0000000000a3';
const account: ParaplanAccount = { companyId: COMPANY, branch: 'Филиал 1', username: 'viewer-1', password: 'pw-not-real' };
const NOW = new Date('2026-10-23T08:00:00Z'); // 13:00 в Алматы

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Карточки учеников (StudentDetailsDto): creationDate это DateDto без времени. A1 заведён 19.10, A2 20.10, A3 18.10. */
const CARDS: Record<string, unknown> = {
  [A1]: { id: A1, phone: { phone: '77000000101' }, creationDate: { year: 2026, month: 10, day: 19 } },
  [A2]: { id: A2, phone: { phone: '77000000102' }, creationDate: { year: 2026, month: 10, day: 20 } },
  [A3]: { id: A3, phone: { phone: '77000000103' }, creationDate: { year: 2026, month: 10, day: 18 } },
};
/** Ученик в каталоге students/paginated: телефон без «+» и дата заведения (DateDto). */
interface DirEntry { id: string; phone: string; created: { year: number; month: number; day: number } }
const OLD_KID = '00000000-0000-4000-8000-0000000000ab';
const LONG_NUMBER_KID = '00000000-0000-4000-8000-0000000000ac';
/** Каталог по умолчанию: ученики фикстуры и один «длинный» номер, у которого номер A1 только начало (770000001011). */
const DIRECTORY: DirEntry[] = [
  { id: A1, phone: '77000000101', created: { year: 2026, month: 10, day: 19 } },
  { id: A2, phone: '77000000102', created: { year: 2026, month: 10, day: 20 } },
  { id: A3, phone: '77000000103', created: { year: 2026, month: 10, day: 18 } },
  { id: LONG_NUMBER_KID, phone: '770000001011', created: { year: 2024, month: 1, day: 10 } },
];
/** Ответ students/paginated: фильтр phone это НАЧАЛО номера, как в спецификации. */
function studentList(entries: DirEntry[], body: any, totalOverride?: number): Response {
  const items = entries.filter((e) => e.phone.startsWith(String(body.phone ?? ''))).map((e) => ({
    id: e.id, name: 'Ученик', owned: true, phone: { phone: e.phone, main: true, name: 'Мама' }, creationDate: e.created,
  }));
  return json({ success: true, totalCount: totalOverride ?? items.length, itemList: items });
}
/** Тело последнего запроса списка заявок (для проверки фильтра и сортировки). */
let lastLeadsBody: any = null;

/** Поддельный paraplancrm.ru на фикстурах. Запросы пишутся в calls как «МЕТОД путь».
 *  leads: свой список заявок вместо фикстуры; over: ответ на конкретный «МЕТОД путь». */
function fakeParaplan(opts: { over?: Record<string, (body: any, headers: Record<string, string>) => Response | undefined>; leads?: any[] } = {}) {
  const over = opts.over ?? {};
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const key = `${method} ${url.pathname}`;
    calls.push(key);
    const body = init.body ? JSON.parse(init.body) : null;
    const forced = over[key]?.(body, init.headers ?? {}); // undefined: ответ по умолчанию
    if (forced) return forced;
    switch (key) {
      case 'GET /api/public/ping': {
        const h = new Headers();
        h.append('Set-Cookie', 'XSRF-TOKEN=tok1; Path=/');
        return new Response('<html></html>', { status: 200, headers: h });
      }
      case 'POST /api/public/login': return json(loginOk);
      case 'GET /api/open/user': return json(userFixture);
      case 'GET /api/open/company/finances/categories/income': return json(categoriesFixture);
      case 'GET /api/open/company/finances/income/paginated': return json(incomeFixture);
      case 'GET /api/open/company/finances/incomeFromSubscriptions': return json(chargesFixture);
      case 'POST /api/open/reports/subscriptions/sales': return json(body.subscriptionType === 'QUANTITY' ? salesFixture : salesEmpty);
      case 'POST /api/open/students/paginated': return studentList(DIRECTORY, body);
      case 'POST /api/open/leads/paginated': {
        // список идёт от новых к старым: клиент просит именно так, без сортировки порядок произвольный
        if (body.orderField !== 'CREATION_DATE' || body.orderType !== 'DESC') return json({ success: false }, 400);
        lastLeadsBody = body;
        const list = opts.leads ?? leadsFixture.itemList;
        return json({ success: true, totalCount: list.length, itemList: list });
      }
    }
    const student = /^GET \/api\/open\/students\/([0-9a-f-]{36})$/.exec(key);
    if (student) return CARDS[student[1]] ? json({ success: true, student: CARDS[student[1]] }) : json({ success: false }, 404);
    const lead = /^GET \/api\/open\/leads\/([0-9a-f-]{36})$/.exec(key);
    if (lead) {
      const id = lead[1];
      const base = leadDetailFixture.lead;
      const list: any = (opts.leads ?? leadsFixture.itemList).find((l: any) => l.id === id) ?? leadsFixture.itemList[0];
      // b1: полная карточка из фикстуры; b2: переведена 20 октября; остальные не переведены
      if (id.endsWith('b1')) return json(leadDetailFixture);
      if (id.endsWith('b2')) {
        return json({ success: true, lead: { ...base, ...list, comment: null, phoneList: [list.phone],
          leadHistoryList: [{ ...base.leadHistoryList[1], creationDate: { year: 2026, month: 10, day: 20, hour: 10, minute: 0, second: 0 }, student: list.student }] } });
      }
      return json({ success: true, lead: { ...base, ...list, student: null, comment: null, phoneList: [list.phone], leadHistoryList: [base.leadHistoryList[0]] } });
    }
    return json({ success: false }, 404);
  }));
  return calls;
}

/** +n заявок за 22 октября, не переведённых в ученики (для холодного старта выше потолка запросов).
 *  Список по убыванию даты: новые впереди, фикстура (21 октября и старше) следом. */
function manyLeads(n: number, offset = 0x1000) {
  const extra = Array.from({ length: n }, (_, i) => {
    const minutes = 20 * 60 - i; // 22 октября, 20:00 и дальше назад по минуте
    return {
      id: `00000000-0000-4000-8000-${(offset + i).toString(16).padStart(12, '0')}`,
      phone: { phone: `7700000${String(2000 + i).padStart(4, '0')}`, main: true, name: 'Мама' },
      creationDate: { year: 2026, month: 10, day: 22, hour: Math.floor(minutes / 60), minute: minutes % 60, second: 0 },
      statusId: '00000000-0000-4000-8000-0000000000c1', sourceId: null, student: null,
    };
  });
  return [...extra, ...leadsFixture.itemList];
}

const A1_PHONE = '+77000000101';
const A2_PHONE = '+77000000102';

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  admin.get.mockResolvedValue({ intervalMin: 30, maxRequestsPerTick: 60, pauseSec: 0 });
  resetParaplanAccount('t1', COMPANY);
  clearParaplanHostPause();
  clearPhoneHistoryCache();
  getParaplanSession('t1', account, { minIntervalMs: 0, retryBaseMs: 1 }); // без паузы 1 запрос/с в тесте
  vi.mocked(prisma.paraplanRecord.findFirst).mockResolvedValue(null as any);
  vi.mocked(prisma.conversation.updateMany).mockResolvedValue({ count: 1 } as any);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); clearParaplanHostPause(); });

describe('windowRange', () => {
  it('35 дней назад по сегодня включительно, календарные дни Алматы', () => {
    const w = windowRange(NOW);
    expect(w.from).toBe('2026-09-18');
    expect(w.to).toBe('2026-10-23');
    expect(w.days).toHaveLength(36);
    expect(w.days[0]).toBe('2026-09-18');
    expect(w.days.at(-1)).toBe('2026-10-23');
  });
  it('после полуночи по Алматы день уже новый, хотя по UTC ещё вчера', () => {
    expect(windowRange(new Date('2026-10-23T20:30:00Z')).to).toBe('2026-10-24');
  });
  it('окно всегда по поясу дашборда Asia/Almaty, а не компании (N3)', () => {
    // 20:30 UTC: в Алматы уже 24-е, в Москве ещё 23-е; окно одно и то же при любом поясе компании
    expect(windowRange(new Date('2026-10-23T20:30:00Z')).to).toBe('2026-10-24');
    expect(windowRange(new Date('2026-10-23T20:30:00Z')).days).toHaveLength(36);
  });
});

describe('syncAccount на фикстурах', () => {
  /** Переписки: у +…101 первое сообщение 18 октября, до заявки (рекламная); у +…102 21 октября, после того как ученика завели. */
  function conversations() {
    vi.mocked(prisma.conversation.findMany).mockImplementation((async (args: any) => {
      if (args.where.contactPhone?.in) return [{ contactPhone: A1_PHONE, firstMessageAt: new Date('2026-10-18T03:00:00Z') }, { contactPhone: A2_PHONE, firstMessageAt: new Date('2026-10-21T03:00:00Z') }];
      if (args.where.contactPhone === A1_PHONE) {
        return [{ id: 'c1', sourceAdId: '120250000000000001', firstMessageAt: new Date('2026-10-18T03:00:00Z'), qualifiedAt: null, saleCompleted: false }];
      }
      if (args.where.contactPhone === A2_PHONE) {
        return [{ id: 'c2', sourceAdId: '120250000000000001', firstMessageAt: new Date('2026-10-21T03:00:00Z'), qualifiedAt: null, saleCompleted: false }];
      }
      return [];
    }) as any);
  }

  it('квал и первая продажа ставятся тому, чья переписка началась до заявки; постоянному клиенту нет', async () => {
    conversations();
    const calls = fakeParaplan();
    await syncAccount('t1', account, NOW);

    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true, reason: null, throttledUntil: null });
    const updates = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({ where: { id: 'c1', qualifiedAt: null }, data: { qualifiedAt: new Date('2026-10-19T11:40:00Z'), qualifiedBy: 'paraplan' } });
    expect(updates[1]).toMatchObject({ where: { id: 'c1', saleCompleted: false }, data: { saleAmount: 15000, saleCurrency: 'KZT' } });
    expect(updates.some((u) => u.where.id === 'c2')).toBe(false); // ученик 2 заведён 20 октября, раньше первого сообщения 21-го

    const records = vi.mocked(prisma.paraplanRecord.upsert).mock.calls.map((c) => (c[0] as any).create);
    expect(records.map((r: any) => `${r.recordKind}:${r.conversationId}`).sort()).toEqual(['payment:c1', 'student:c1', 'subscription:c1']);
    expect(records.find((r: any) => r.recordKind === 'student')).toMatchObject({ bitrixDealId: '217', companyId: COMPANY });

    // читали только по белому списку: карточки трёх свежих заявок (четвёртая старше окна) и двух сшитых учеников
    expect(calls.filter((c) => /^GET \/api\/open\/leads\/[0-9a-f-]{36}$/.test(c))).toHaveLength(3);
    expect(calls.filter((c) => /^GET \/api\/open\/students\/[0-9a-f-]{36}$/.test(c))).toHaveLength(2); // A1 и A2, не сшитый A3 без карточки
    expect(calls.filter((c) => c === 'POST /api/open/reports/subscriptions/sales')).toHaveLength(2); // QUANTITY и TIME
    // кандидат в новые клиенты один (A1): сеть филиалов спрошена по его номеру один раз; «длинный» номер 770000001011 с тем же началом не в счёт
    expect(calls.filter((c) => c === 'POST /api/open/students/paginated')).toHaveLength(1);
    expect(calls.every((c) => !/^(PATCH|PUT|DELETE)/.test(c))).toBe(true);
    expect(calls[0]).toBe('GET /api/public/ping'); // вход начинается с ping, /crm/ не запрашивается
    // список заявок: серверный фильтр по дате создания (окно 18.09..23.10 с запасом в сутки) и сортировка от новых
    expect(lastLeadsBody).toMatchObject({
      orderField: 'CREATION_DATE', orderType: 'DESC',
      leadCreationRange: { from: { year: 2026, month: 9, day: 17 }, to: { year: 2026, month: 10, day: 24 } },
    });
    expect(calls).not.toContain('GET /crm/');
  });

  it('дневные итоги: строка на каждый из 36 дней, цифры сходятся с фикстурами', async () => {
    conversations();
    fakeParaplan();
    await syncAccount('t1', account, NOW);

    const rows = vi.mocked(prisma.paraplanDaily.upsert).mock.calls.map((c) => (c[0] as any).create);
    expect(rows).toHaveLength(36);
    const d = (iso: string) => rows.find((r: any) => r.day.toISOString().startsWith(iso));
    expect(d('2026-10-19')).toMatchObject({ tenantId: 't1', companyId: COMPANY, leads: 2, newStudents: 1 });
    expect(d('2026-10-20')).toMatchObject({ newStudents: 1, subscriptionSales: 1, subscriptionSalesSum: 15000, payments: 2, paymentsSum: 17000 });
    expect(d('2026-10-21')).toMatchObject({ leads: 1, subscriptionSales: 1, payments: 2, paymentsSum: 16500 });
    expect(d('2026-10-23')).toMatchObject({ leads: 0, payments: 0 });
    // в итогах нет ни телефонов, ни имён
    expect(JSON.stringify(rows)).not.toMatch(/\+7700|Ученик|Мама/);
  });

  it('второй проход: карточки заявок и учеников не перечитываются (инкремент), результат тот же', async () => {
    conversations();
    const first = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(first.filter((c) => /^GET \/api\/open\/leads\/[0-9a-f-]{36}$/.test(c))).toHaveLength(3);

    const second = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(second.filter((c) => /^GET \/api\/open\/(leads|students)\/[0-9a-f-]{36}$/.test(c))).toHaveLength(0); // ничего не менялось
    expect(second.filter((c) => c === 'POST /api/public/login')).toHaveLength(0); // сессия жива, входа нет
    expect(second.filter((c) => c === 'POST /api/open/students/paginated')).toHaveLength(0); // история номера в кэше на 6 часов
  });

  // B1: ученика завели давно, а заявку конвертировали уже после первого сообщения. Новым он не является.
  it('ученик создан до первого сообщения (карточка), заявка конвертирована после: ни квала, ни продажи', async () => {
    conversations();
    CARDS[A1] = { ...(CARDS[A1] as object), creationDate: { year: 2026, month: 10, day: 10, hour: 9, minute: 0 } };
    try {
      fakeParaplan();
      await syncAccount('t1', account, NOW);
      expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
      expect(prisma.paraplanRecord.upsert).not.toHaveBeenCalled();
      expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
    } finally {
      CARDS[A1] = { ...(CARDS[A1] as object), creationDate: { year: 2026, month: 10, day: 19, hour: 16, minute: 40 } };
    }
  });

  it('карточку ученика прочитать нельзя (404): запись пропущена, аккаунт работает', async () => {
    conversations();
    fakeParaplan({ over: { [`GET /api/open/students/${A1}`]: () => json({ success: false }, 404) } });
    await syncAccount('t1', account, NOW);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
    expect(getParaplanSession('t1', account).blocked).toBeNull();
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled(); // без карточки дату заведения не знаем
  });

  it('403 на карточке одной заявки: пропущена, без повторного входа и без остановки', async () => {
    conversations();
    const calls = fakeParaplan({ over: { [`GET /api/open/leads/${'00000000-0000-4000-8000-0000000000b2'}`]: () => json({ success: false }, 403) } });
    await syncAccount('t1', account, NOW);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
    expect(getParaplanSession('t1', account).blocked).toBeNull();
    expect(calls.filter((c) => c === 'POST /api/public/login')).toHaveLength(1);
    const rows = vi.mocked(prisma.paraplanDaily.upsert).mock.calls.map((c) => (c[0] as any).create);
    const d = (iso: string) => rows.find((r: any) => r.day.toISOString().startsWith(iso));
    expect(d('2026-10-19')).toMatchObject({ leads: 2, newStudents: 1 }); // заявка b2 в счёте заявок есть, перевода по ней не знаем
    expect(d('2026-10-20').newStudents).toBe(0);

    // повторно эту карточку не читаем, пока заявка не изменилась
    const again = fakeParaplan({ over: { [`GET /api/open/leads/${'00000000-0000-4000-8000-0000000000b2'}`]: () => json({ success: false }, 403) } });
    await syncAccount('t1', account, NOW);
    expect(again.filter((c) => c.startsWith('GET /api/open/leads/'))).toHaveLength(0);
  });

  it('форма ответа поменялась: аккаунт остановлен, статус «нет данных» с причиной, в БД ничего не записано', async () => {
    conversations();
    fakeParaplan({ over: { 'GET /api/open/company/finances/income/paginated': () => json({ success: true, itemList: [] }) } }); // нет totalCount
    await syncAccount('t1', account, NOW);

    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'shape_changed', lastSyncAt: null });
    expect(getParaplanSession('t1', account).blocked).toBe('shape_changed');
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled();
    expect(prisma.paraplanRecord.upsert).not.toHaveBeenCalled();
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();

    // следующий тик остановленный аккаунт не трогает: ни одного запроса в сеть
    const again = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(again).toEqual([]);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'shape_changed' });
  });

  it('капча при входе: статус captcha, повторных входов нет', async () => {
    conversations();
    const calls = fakeParaplan({ over: { 'POST /api/public/login': () => json({ success: false, fieldErrorCodeList: { captcha: ['REQUIRED'] } }, 422) } });
    await syncAccount('t1', account, NOW);
    await syncAccount('t1', account, NOW);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'captcha' });
    expect(calls.filter((c) => c === 'POST /api/public/login')).toHaveLength(1);
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled();
  });

  it('временный сбой Параплана (500) не останавливает аккаунт; прошлое время успеха сохраняется', async () => {
    conversations();
    fakeParaplan();
    await syncAccount('t1', account, NOW);
    const okAt = getParaplanStatus('t1', COMPANY)!.lastSyncAt;
    expect(okAt).toBeTruthy();

    fakeParaplan({ over: { 'GET /api/open/company/finances/categories/income': () => json({}, 500) } });
    await syncAccount('t1', account, NOW);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'http_error', lastSyncAt: okAt, throttledUntil: null });
    expect(getParaplanSession('t1', account).blocked).toBeNull();
  });

  // N3: у компании другой пояс. Время дня переводится из него, а дни итогов остаются алматинскими.
  it('пояс компании Москва ночью: время из Параплана читается по Москве, дни окна и итогов по Алматы (без period_not_covered)', async () => {
    conversations();
    const moscow = { ...userFixture, user: { ...userFixture.user, companySettings: { timeZone: { id: 'Europe/Moscow', name: 'Europe/Moscow' } } } };
    fakeParaplan({ over: { 'GET /api/open/user': () => json(moscow) } });
    const night = new Date('2026-10-23T20:30:00Z'); // в Алматы уже 24 октября 01:30, в Москве ещё 23-е
    await syncAccount('t1', account, night);

    const rows = vi.mocked(prisma.paraplanDaily.upsert).mock.calls.map((c) => (c[0] as any).create);
    expect(rows).toHaveLength(36);
    expect(rows[0].day.toISOString().slice(0, 10)).toBe('2026-09-19');
    expect(rows.at(-1).day.toISOString().slice(0, 10)).toBe('2026-10-24'); // сегодняшний день сводки по Алматы есть
    // карточка ученика 16:40 по Москве = 13:40 UTC (по Алматы было бы 11:40 UTC)
    const qual = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any).find((c) => c.data.qualifiedBy === 'paraplan');
    expect(qual.data.qualifiedAt).toEqual(new Date('2026-10-19T13:40:00Z'));
  });

  // N5: недоступная карточка не перечитывается каждый тик, но и навсегда не забывается.
  it('карточка заявки без ответа (403) перечитывается не раньше чем через 6 часов', async () => {
    conversations();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const B2 = `GET /api/open/leads/${'00000000-0000-4000-8000-0000000000b2'}`;
    const denied = { [B2]: () => json({ success: false }, 403) };
    const t1 = fakeParaplan({ over: denied });
    await syncAccount('t1', account, NOW);
    expect(t1.filter((c) => c === B2)).toHaveLength(1);

    vi.setSystemTime(new Date(NOW.getTime() + NULL_CARD_TTL_MS - 60_000));
    const t2 = fakeParaplan({ over: denied });
    await syncAccount('t1', account, NOW);
    expect(t2.filter((c) => c === B2)).toHaveLength(0); // ещё рано

    vi.setSystemTime(new Date(NOW.getTime() + NULL_CARD_TTL_MS + 60_000));
    const t3 = fakeParaplan(); // теперь карточка отдаётся
    await syncAccount('t1', account, NOW);
    expect(t3.filter((c) => c === B2)).toHaveLength(1);
    expect(t3.filter((c) => c.startsWith('GET /api/open/leads/'))).toHaveLength(1); // остальные карточки в кэше
  });

  it('карточка ученика без ответа (404) тоже перечитывается через 6 часов', async () => {
    conversations();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const S1 = `GET /api/open/students/${A1}`;
    const denied = { [S1]: () => json({ success: false }, 404) };
    const t1 = fakeParaplan({ over: denied });
    await syncAccount('t1', account, NOW);
    expect(t1.filter((c) => c === S1)).toHaveLength(1);

    vi.setSystemTime(new Date(NOW.getTime() + 60 * 60_000));
    const t2 = fakeParaplan({ over: denied });
    await syncAccount('t1', account, NOW);
    expect(t2.filter((c) => c === S1)).toHaveLength(0);

    vi.setSystemTime(new Date(NOW.getTime() + NULL_CARD_TTL_MS + 60_000));
    const t3 = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(t3.filter((c) => c === S1)).toHaveLength(1);
    // карточка прочиталась: квал наконец поставлен
    expect(vi.mocked(prisma.conversation.updateMany).mock.calls.some((c) => (c[0] as any).where.id === 'c1')).toBe(true);
  });

  // Отчёт по продажам недоступен компании с просроченной оплатой Параплана (402).
  it('402 на отчёте по продажам: причина paraplan_payment_overdue, остальное читается и применяется, итоги дня не пишутся', async () => {
    conversations();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const SALES = 'POST /api/open/reports/subscriptions/sales';
    const overdue = { [SALES]: () => json({ success: false }, 402) };
    const t1 = fakeParaplan({ over: overdue });
    await syncAccount('t1', account, NOW);

    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'paraplan_payment_overdue', throttledUntil: null });
    expect(getParaplanSession('t1', account).blocked).toBeNull(); // аккаунт не остановлен
    expect(t1.filter((c) => c === SALES)).toHaveLength(1); // второй тип не спрашиваем
    expect(t1).toContain('GET /api/open/company/finances/income/paginated'); // остальное читали
    // квал выставлен (ученик заведён после первого сообщения), продажи нет: продаж мы не знаем
    const updates = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any);
    expect(updates).toHaveLength(1);
    expect(updates[0].data.qualifiedBy).toBe('paraplan');
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled(); // нулевые продажи вместо неизвестных не пишем

    // пока не прошло 6 часов, отчёт не спрашиваем, но статус остаётся
    vi.setSystemTime(new Date(NOW.getTime() + 60 * 60_000));
    const t2 = fakeParaplan({ over: overdue });
    await syncAccount('t1', account, NOW);
    expect(t2.filter((c) => c === SALES)).toHaveLength(0);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'paraplan_payment_overdue' });

    // оплату Параплана внесли: через 6 часов отчёт снова отдаётся, статус зелёный, итоги записаны
    vi.setSystemTime(new Date(NOW.getTime() + NULL_CARD_TTL_MS + 60_000));
    const t3 = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(t3.filter((c) => c === SALES)).toHaveLength(2);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true, reason: null });
    expect(vi.mocked(prisma.paraplanDaily.upsert)).toHaveBeenCalledTimes(36);
  });

  it('статус и лог тика: requests, http429, http503, durationMs; lastTick заполнен', async () => {
    conversations();
    const calls = fakeParaplan();
    await syncAccount('t1', account, NOW);

    const st = getParaplanStatus('t1', COMPANY)!;
    expect(st.lastTick).toMatchObject({ requests: calls.length, http429: 0, http503: 0, companySwitches: 0 }); // «одна компания»: переключений нет
    expect(calls.some((c) => c.startsWith('PATCH'))).toBe(false);
    expect(st.lastTick!.durationMs).toBeGreaterThanOrEqual(0);
    expect(new Date(st.lastTick!.at).toISOString()).toBe(st.lastTick!.at);
    expect(st.lastSyncAt).toBe(st.lastTick!.at);

    const done = logs.info.mock.calls.find((c) => c[1] === 'paraplan sync tick done')!;
    expect(done[0]).toMatchObject({ tenantId: 't1', companyId: COMPANY, requests: calls.length, http429: 0, http503: 0, companySwitches: 0, complete: true });
    expect(typeof done[0].durationMs).toBe('number');
    expect(JSON.stringify(done[0])).not.toMatch(/\+7700|77000000|Ученик|viewer-|pw-not-real/); // ни телефонов, ни логина
  });
});

describe('потолок запросов на тик', () => {
  function conversations() {
    vi.mocked(prisma.conversation.findMany).mockImplementation((async (args: any) => {
      if (args.where.contactPhone?.in) return [{ contactPhone: A1_PHONE, firstMessageAt: new Date('2026-10-18T03:00:00Z') }];
      if (args.where.contactPhone === A1_PHONE) {
        return [{ id: 'c1', sourceAdId: '120250000000000001', firstMessageAt: new Date('2026-10-18T03:00:00Z'), qualifiedAt: null, saleCompleted: false }];
      }
      return [];
    }) as any);
  }

  it('холодный старт с 83 заявками: первый тик ровно в потолок, итоги дня не пишем; второй дочитывает и пишет', async () => {
    conversations();
    const leads = manyLeads(80);
    const first = fakeParaplan({ leads });
    await syncAccount('t1', account, NOW);

    expect(first).toHaveLength(PARAPLAN_MAX_REQUESTS_PER_TICK);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'partial', lastSyncAt: null });
    expect(getParaplanStatus('t1', COMPANY)!.lastTick!.requests).toBe(PARAPLAN_MAX_REQUESTS_PER_TICK);
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled(); // по неполным данным итоги дня не пишем
    expect(getParaplanSession('t1', account).blocked).toBeNull();
    const partial = logs.info.mock.calls.find((c) => c[1] === 'paraplan sync tick done')![0];
    expect(partial).toMatchObject({ complete: false, budgetHit: true });
    expect(partial.pendingLeads).toBeGreaterThan(0);

    const second = fakeParaplan({ leads });
    await syncAccount('t1', account, NOW);
    expect(second.length).toBeLessThan(PARAPLAN_MAX_REQUESTS_PER_TICK);
    expect(second.filter((c) => c === 'POST /api/public/login')).toHaveLength(0);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true, reason: null });
    expect(vi.mocked(prisma.paraplanDaily.upsert)).toHaveBeenCalledTimes(36);
    // квал дописан тем, что успели прочитать: карточка A1 прочитана во втором тике
    expect(vi.mocked(prisma.conversation.updateMany).mock.calls.some((c) => (c[0] as any).where.id === 'c1')).toBe(true);
  });

  // N1: тик оборвался до списка заявок (потолок ушёл на оплаты), кэш карточек не должен быть затёрт.
  it('список заявок не прочитан из-за потолка: прежний кэш карточек не затирается, следующий тик их не перечитывает', async () => {
    conversations();
    const INCOME = 'GET /api/open/company/finances/income/paginated';
    const first = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(first.filter((c) => /^GET \/api\/open\/leads\/[0-9a-f-]{36}$/.test(c))).toHaveLength(3);

    // 56 страниц оплат съедают весь тик: категории 1 + оплаты 56 + списания 1 + продажи 2 = 60, до заявок не дошли
    let page = 0;
    const bulk = () => {
      const n = page++;
      return json({ success: true, totalCount: 5600, sum: 0, itemList: Array.from({ length: 100 }, (_, i) => ({
        id: `bulk-${n}-${i}`, sum: 1, paymentDate: { year: 2026, month: 10, day: 20 }, fromToFinancialOperationType: 'WORLD_TO_COMPANY', to: null,
      })) });
    };
    const cut = fakeParaplan({ over: { [INCOME]: bulk } });
    await syncAccount('t1', account, NOW);
    expect(cut).toHaveLength(PARAPLAN_MAX_REQUESTS_PER_TICK);
    expect(cut).not.toContain('POST /api/open/leads/paginated');
    expect(getParaplanStatus('t1', COMPANY)!.lastTick!.requests).toBe(PARAPLAN_MAX_REQUESTS_PER_TICK);

    const after = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(after.filter((c) => /^GET \/api\/open\/leads\/[0-9a-f-]{36}$/.test(c))).toHaveLength(0); // карточки в кэше
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
  });

  it('неполный тик после полного время последней полной синхронизации не двигает и статус ok не роняет', async () => {
    conversations();
    fakeParaplan();
    await syncAccount('t1', account, NOW);
    const okAt = getParaplanStatus('t1', COMPANY)!.lastSyncAt;
    expect(okAt).toBeTruthy();
    vi.mocked(prisma.paraplanDaily.upsert).mockClear();

    fakeParaplan({ leads: manyLeads(80) });
    await syncAccount('t1', account, NOW);
    const st = getParaplanStatus('t1', COMPANY)!;
    expect(st).toMatchObject({ ok: true, lastSyncAt: okAt });
    expect(st.lastTick!.requests).toBe(PARAPLAN_MAX_REQUESTS_PER_TICK);
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled();
  });
});

describe('429 и 503: пауза аккаунта между тиками', () => {
  const INCOME = 'GET /api/open/company/finances/income/paginated';
  const throttled = (status: number, retryAfter?: string) => () =>
    new Response('{}', { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] }); // таймеры настоящие (запросы не ждут), время управляемое
    vi.setSystemTime(NOW);
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // джиттер ×1.0
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);
  });

  it('429 с Retry-After: тик прекращён без записи в БД, аккаунт на паузе; пока пауза идёт, запросов нет; после неё работа возобновляется', async () => {
    fakeParaplan({ over: { [INCOME]: throttled(429, '120') } });
    await syncAccount('t1', account, NOW);

    const st = getParaplanStatus('t1', COMPANY)!;
    expect(st).toMatchObject({ ok: false, reason: 'throttled', throttledUntil: new Date(NOW.getTime() + 120_000).toISOString() });
    expect(st.lastTick).toMatchObject({ http429: 1, http503: 0 });
    expect(getParaplanSession('t1', account).blocked).toBeNull(); // не остановлен
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled();
    expect(prisma.paraplanRecord.upsert).not.toHaveBeenCalled();
    expect(prisma.conversation.updateMany).not.toHaveBeenCalled();
    const warn = logs.warn.mock.calls.find((c) => c[1] === 'paraplan sync account failed')![0];
    expect(warn).toMatchObject({ reason: 'throttled', http429: 1 });

    // через минуту пауза ещё идёт: в сеть ни одного запроса
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    const during = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(during).toEqual([]);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'throttled', throttledUntil: st.throttledUntil });

    // пауза кончилась: тик идёт, успех снимает паузу
    vi.setSystemTime(new Date(NOW.getTime() + 121_000));
    const after = fakeParaplan();
    await syncAccount('t1', account, NOW);
    expect(after.length).toBeGreaterThan(0);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true, reason: null, throttledUntil: null });
    expect(getParaplanSession('t1', account).throttledUntil).toBeNull();
    expect(prisma.paraplanDaily.upsert).toHaveBeenCalledTimes(36);
  });

  it('503 без Retry-After: пауза растёт 1, 2 минуты; успешный тик сбрасывает лесенку', async () => {
    const minutesLeft = () => Math.round((new Date(getParaplanStatus('t1', COMPANY)!.throttledUntil!).getTime() - Date.now()) / 60_000);

    fakeParaplan({ over: { [INCOME]: throttled(503) } });
    await syncAccount('t1', account, NOW);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ reason: 'throttled' });
    expect(getParaplanStatus('t1', COMPANY)!.lastTick).toMatchObject({ http503: 1, http429: 0 });
    expect(minutesLeft()).toBe(1);

    vi.setSystemTime(new Date(Date.now() + 61_000));
    fakeParaplan({ over: { [INCOME]: throttled(503) } });
    await syncAccount('t1', account, NOW);
    expect(minutesLeft()).toBe(2); // вторая ступень

    vi.setSystemTime(new Date(Date.now() + 121_000));
    fakeParaplan(); // тик проходит
    await syncAccount('t1', account, NOW);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true, throttledUntil: null });

    fakeParaplan({ over: { [INCOME]: throttled(503) } });
    await syncAccount('t1', account, NOW);
    expect(minutesLeft()).toBe(1); // после успеха снова с первой ступени
  });

  it('429 у одного филиала: второй филиал в ту же паузу в сеть не ходит (общая пауза хоста, N7)', async () => {
    const COMPANY2 = '00000000-0000-4000-8000-00000000c0a2';
    const account2: ParaplanAccount = { companyId: COMPANY2, branch: 'Филиал 2', username: 'viewer-2', password: 'pw-not-real-2' };
    resetParaplanAccount('t1', COMPANY2);
    getParaplanSession('t1', account2, { minIntervalMs: 0, retryBaseMs: 1 });

    fakeParaplan({ over: { [INCOME]: throttled(429, '120') } });
    await syncAccount('t1', account, NOW);
    const until = getParaplanStatus('t1', COMPANY)!.throttledUntil;
    expect(until).toBe(new Date(NOW.getTime() + 120_000).toISOString());

    const second = fakeParaplan();
    await syncAccount('t1', account2, NOW);
    expect(second).toEqual([]); // ни одного запроса
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ ok: false, reason: 'throttled', throttledUntil: until });
    expect(getParaplanSession('t1', account2).blocked).toBeNull();

    // пауза прошла: второй филиал работает (входит под своей компанией)
    vi.setSystemTime(new Date(NOW.getTime() + 121_000));
    const user2 = { ...userFixture, user: { ...userFixture.user, currentCompanyId: COMPANY2 } };
    const later = fakeParaplan({ over: { 'GET /api/open/user': () => json(user2) } });
    await syncAccount('t1', account2, NOW);
    expect(later.length).toBeGreaterThan(0);
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ ok: true, throttledUntil: null });
  });

  it('429 при входе тоже пауза без остановки', async () => {
    fakeParaplan({ over: { 'GET /api/public/ping': throttled(429, '30') } });
    await syncAccount('t1', account, NOW);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'throttled' });
    expect(getParaplanSession('t1', account).blocked).toBeNull();
  });
});

// ─── Статус интеграции тенанта (reportIntegration) ───────────────────────────

describe('статус интеграции: один вызов reportIntegration на тенант за тик', () => {
  const COMPANY2 = '00000000-0000-4000-8000-00000000c0a2';
  const account2: ParaplanAccount = { companyId: COMPANY2, branch: 'Филиал 2', username: 'viewer-2', password: 'pw-not-real-2' };
  const fast = { minIntervalMs: 0, retryBaseMs: 1 };
  const INCOME = 'GET /api/open/company/finances/income/paginated';
  const SALES = 'POST /api/open/reports/subscriptions/sales';
  const report = vi.mocked(reportIntegration);

  /** Сервер Параплана на два филиала: GET user отвечает компанией того, кто вошёл последним. */
  function twoBranches(over: Record<string, (body: any) => Response> = {}, leads?: any[]) {
    let company = COMPANY;
    return fakeParaplan({
      leads,
      over: {
        'POST /api/public/login': (body) => { company = body.username === 'viewer-2' ? COMPANY2 : COMPANY; return json(loginOk); },
        'GET /api/open/user': () => json({ ...userFixture, user: { ...userFixture.user, currentCompanyId: company } }),
        ...over,
      },
    });
  }

  beforeEach(() => {
    resetParaplanAccount('t1', COMPANY2);
    getParaplanSession('t1', account2, fast);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.tenant.findMany).mockResolvedValue([
      { id: 't1', paraplanAccountsEnc: encrypt(JSON.stringify([account, account2])) },
    ] as any);
  });

  it('все аккаунты прочитаны полностью: reportIntegration(t1, paraplan, ok:true) один раз', async () => {
    twoBranches();
    await paraplanTick();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('t1', 'paraplan', { ok: true });
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ ok: true });
  });

  it('стоп и просрочка оплаты: ok:false и перечень «филиал: причина» без логинов и паролей', async () => {
    // филиал 1: капча при входе; филиал 2: Параплан вернул 402 на отчёте по продажам
    twoBranches({
      'POST /api/public/login': (body) => (body.username === 'viewer-1'
        ? json({ success: false, fieldErrorCodeList: { captcha: ['required'] } }, 422)
        : json(loginOk)),
      'GET /api/open/user': () => json({ ...userFixture, user: { ...userFixture.user, currentCompanyId: COMPANY2 } }),
      [SALES]: () => json({ success: false }, 402),
    });
    await paraplanTick();
    expect(report).toHaveBeenCalledTimes(1);
    const [tenantId, id, result] = report.mock.calls[0] as any;
    expect([tenantId, id]).toEqual(['t1', 'paraplan']);
    expect(result).toEqual({ ok: false, error: 'Филиал 1: captcha; Филиал 2: paraplan_payment_overdue' });
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/viewer-|pw-not-real/);
  });

  it('форма ответа поменялась: shape_changed в перечне; на следующем тике остановленный филиал снова в ошибке', async () => {
    twoBranches({ [INCOME]: () => json({ success: true, itemList: [] }) }); // нет totalCount у обоих
    await paraplanTick();
    expect(report.mock.calls[0][2]).toEqual({ ok: false, error: 'Филиал 1: shape_changed; Филиал 2: shape_changed' });

    twoBranches();
    await paraplanTick();
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1][2]).toEqual({ ok: false, error: 'Филиал 1: shape_changed; Филиал 2: shape_changed' });
  });

  it('один филиал в ошибке, второй на паузе: в перечне только ошибка', async () => {
    // первый филиал получает 429 (пауза), второй из-за общей паузы хоста тоже временно ждёт; ошибки нет
    twoBranches({ [INCOME]: () => new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }) });
    await paraplanTick();
    expect(report).not.toHaveBeenCalled();

    // а теперь у первого филиала стоп по капче, у второго пауза: вызов с одной ошибкой
    resetParaplanAccount('t1', COMPANY);
    getParaplanSession('t1', account, fast).stop('captcha');
    await paraplanTick();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][2]).toEqual({ ok: false, error: 'Филиал 1: captcha' });
  });

  it('только пауза после 429/503 или неполный тик: reportIntegration не вызывается', async () => {
    // пауза: оба филиала
    twoBranches({ [INCOME]: () => new Response('{}', { status: 503 }) });
    await paraplanTick();
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ reason: 'throttled' });
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ reason: 'throttled' });
    expect(report).not.toHaveBeenCalled();

    // неполный тик: холодный старт на 83 заявках упирается в потолок запросов (partial), ошибок нет
    clearParaplanHostPause();
    resetParaplanAccount('t1', COMPANY);
    resetParaplanAccount('t1', COMPANY2);
    getParaplanSession('t1', account, fast);
    getParaplanSession('t1', account2, fast);
    twoBranches({}, manyLeads(80));
    await paraplanTick();
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'partial' });
    expect(report).not.toHaveBeenCalled();
  });

  it('один филиал ok, второй на паузе: вызова нет (временное состояние), ok:true не пишем', async () => {
    getParaplanSession('t1', account2, fast).throttledUntil = new Date(Date.now() + 10 * 60_000);
    twoBranches();
    await paraplanTick();
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ ok: false, reason: 'throttled' });
    expect(report).not.toHaveBeenCalled();
  });

  it('тенант без аккаунтов или с неразобранным полем вызова не делает', async () => {
    vi.mocked(prisma.tenant.findMany).mockResolvedValue([
      { id: 't2', paraplanAccountsEnc: encrypt('[]') },
      { id: 't3', paraplanAccountsEnc: 'не-шифр' },
    ] as any);
    twoBranches();
    await paraplanTick();
    expect(report).not.toHaveBeenCalled();
  });
});

// ─── Клиент = номер телефона (решение Александра 23.10.2026) ────────────────

describe('клиент это номер телефона: история по сети филиалов', () => {
  const COMPANY2 = '00000000-0000-4000-8000-00000000c0a2';
  const account2: ParaplanAccount = { companyId: COMPANY2, branch: 'Филиал 2', username: 'viewer-2', password: 'pw-not-real-2' };
  const both = [account, account2];
  const fast = { minIntervalMs: 0, retryBaseMs: 1 };
  const STUDENTS = 'POST /api/open/students/paginated';
  const kid = (id: string, phone: string, y: number, m: number, d: number): DirEntry => ({ id, phone, created: { year: y, month: m, day: d } });
  const A1_ROW = DIRECTORY[0];

  /** Два филиала: кто вошёл, видно по куке JSESSIONID; каталог учеников у каждого свой. */
  function world(dirs: { 'viewer-1': DirEntry[]; 'viewer-2': DirEntry[] }, extra: Record<string, (body: any, h: Record<string, string>) => Response> = {}) {
    const who = (h: Record<string, string>): 'viewer-1' | 'viewer-2' => (/JSESSIONID=s-(viewer-\d)/.exec(h.Cookie ?? '')?.[1] === 'viewer-2' ? 'viewer-2' : 'viewer-1');
    return fakeParaplan({ over: {
      'POST /api/public/login': (body) => new Response(JSON.stringify(loginOk), { status: 200, headers: { 'Set-Cookie': `JSESSIONID=s-${body.username}; Path=/` } }),
      'GET /api/open/user': (_b, h) => json({ ...userFixture, user: { ...userFixture.user, currentCompanyId: who(h) === 'viewer-2' ? COMPANY2 : COMPANY } }),
      [STUDENTS]: (body, h) => studentList(dirs[who(h)], body),
      ...extra,
    } });
  }

  function conversations(firstMessages: Record<string, string> = { [A1_PHONE]: '2026-10-18T03:00:00Z' }) {
    vi.mocked(prisma.conversation.findMany).mockImplementation((async (args: any) => {
      if (args.where.contactPhone?.in) return Object.entries(firstMessages).map(([contactPhone, at]) => ({ contactPhone, firstMessageAt: new Date(at) }));
      const at = firstMessages[args.where.contactPhone];
      return at ? [{ id: `c-${args.where.contactPhone}`, sourceAdId: '120250000000000001', firstMessageAt: new Date(at), qualifiedAt: null, saleCompleted: false }] : [];
    }) as any);
  }

  const run = () => syncAccount('t1', account, NOW, both);
  const updated = () => vi.mocked(prisma.conversation.updateMany).mock.calls.length;

  beforeEach(() => {
    resetParaplanAccount('t1', COMPANY2);
    getParaplanSession('t1', account2, fast);
  });

  it('мама с ребёнком с 2024 и новый ребёнок после сообщения: returning_client, ни квала, ни продажи', async () => {
    conversations();
    const calls = world({ 'viewer-1': [A1_ROW, kid(OLD_KID, '77000000101', 2024, 3, 5)], 'viewer-2': [] });
    await run();
    expect(updated()).toBe(0);
    expect(prisma.paraplanRecord.upsert).not.toHaveBeenCalled();
    expect(calls.filter((c) => c === STUDENTS)).toHaveLength(2); // спросили оба филиала
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
  });

  it('старший ребёнок раньше в другом филиале: returning_client; запрос в чужой филиал уложен в потолок тика этого аккаунта', async () => {
    conversations();
    const calls = world({ 'viewer-1': [A1_ROW], 'viewer-2': [kid(OLD_KID, '77000000101', 2025, 5, 5)] });
    await run();
    expect(updated()).toBe(0);
    expect(calls.filter((c) => c === STUDENTS)).toHaveLength(2);
    // в тик засчитано: свои запросы плюс один запрос в чужой филиал; вход чужой сессии (3 запроса) и её сам запрос в потолок этого тика не идут
    expect(getParaplanStatus('t1', COMPANY)!.lastTick!.requests).toBe(calls.length - 3);
  });

  it('номер без истории: новый клиент, квал и продажа ставятся', async () => {
    conversations();
    world({ 'viewer-1': [A1_ROW], 'viewer-2': [] });
    await run();
    const data = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => (c[0] as any).data);
    expect(data.map((d: any) => Object.keys(d).includes('saleCompleted') ? 'sale' : 'qual')).toEqual(['qual', 'sale']);
  });

  it('«длинный» номер с тем же началом (770000001011 для 77000000101) за историю номера не считается', async () => {
    conversations();
    world({ 'viewer-1': [A1_ROW, kid(LONG_NUMBER_KID, '770000001011', 2024, 1, 10)], 'viewer-2': [] });
    await run();
    expect(updated()).toBe(2); // квал и продажа: лишний номер отброшен после точной сверки
  });

  it('ученик заведён вручную в день первого сообщения (без перевода заявки): новый клиент', async () => {
    // A3: первое сообщение 18.10 утром, карточка и каталог говорят «18.10» (дата без времени, конец дня)
    conversations({ '+77000000103': '2026-10-18T03:00:00Z' });
    world({ 'viewer-1': [DIRECTORY[2]], 'viewer-2': [] });
    await run();
    const qual = vi.mocked(prisma.conversation.updateMany).mock.calls.map((c) => c[0] as any).find((c) => c.data.qualifiedBy === 'paraplan');
    expect(qual.where.id).toBe('c-+77000000103');
    expect(qual.data.qualifiedAt).toEqual(new Date('2026-10-18T18:59:59.999Z'));
  });

  it('карточка ученика не прочитана (404): pending, по номеру сеть даже не спрашиваем, решится после перечитывания', async () => {
    conversations();
    const calls = world({ 'viewer-1': [A1_ROW], 'viewer-2': [] }, { [`GET /api/open/students/${A1}`]: () => json({ success: false }, 404) });
    await run();
    expect(updated()).toBe(0);
    expect(calls.filter((c) => c === STUDENTS)).toHaveLength(0);
  });

  it('другой филиал на паузе: pending, к нему не идём, история не кэшируется; пауза кончилась, решение принято', async () => {
    conversations();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    getParaplanSession('t1', account2, fast).throttledUntil = new Date(NOW.getTime() + 10 * 60_000);
    const first = world({ 'viewer-1': [A1_ROW], 'viewer-2': [] });
    await run();
    expect(updated()).toBe(0);
    expect(first.filter((c) => c === STUDENTS)).toHaveLength(1); // только свой филиал

    vi.setSystemTime(new Date(NOW.getTime() + 11 * 60_000));
    const second = world({ 'viewer-1': [A1_ROW], 'viewer-2': [] });
    await run();
    expect(second.filter((c) => c === STUDENTS)).toHaveLength(2); // неполную историю не кэшировали
    expect(updated()).toBe(2);
  });

  it('другой филиал остановлен (капча): pending, аккаунт-инициатор работает дальше', async () => {
    conversations();
    getParaplanSession('t1', account2, fast).stop('captcha');
    const calls = world({ 'viewer-1': [A1_ROW], 'viewer-2': [] });
    await run();
    expect(updated()).toBe(0);
    expect(calls.filter((c) => c === STUDENTS)).toHaveLength(1);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
  });

  it('другой филиал ответил ошибкой сервера: pending, свой тик не падает', async () => {
    conversations();
    world({ 'viewer-1': [A1_ROW], 'viewer-2': [] }, {
      [STUDENTS]: (body, h) => (/s-viewer-2/.test(h.Cookie ?? '') ? json({}, 500) : studentList([A1_ROW], body)),
    });
    await run();
    expect(updated()).toBe(0);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
  });

  it('совпадений по началу номера больше одной страницы: история неполная, pending', async () => {
    conversations();
    world({ 'viewer-1': [A1_ROW], 'viewer-2': [] }, { [STUDENTS]: (body) => studentList([A1_ROW], body, 150) });
    await run();
    expect(updated()).toBe(0);
  });

  it('ответ по номеру кэшируется на 6 часов: второй тик не спрашивает снова, через 6 часов спрашивает', async () => {
    conversations();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world({ 'viewer-1': [A1_ROW, kid(OLD_KID, '77000000101', 2024, 3, 5)], 'viewer-2': [] });
    await run();
    const again = world({ 'viewer-1': [A1_ROW, kid(OLD_KID, '77000000101', 2024, 3, 5)], 'viewer-2': [] });
    await run();
    expect(again.filter((c) => c === STUDENTS)).toHaveLength(0);

    vi.setSystemTime(new Date(NOW.getTime() + PHONE_HISTORY_TTL_MS + 60_000));
    const later = world({ 'viewer-1': [A1_ROW, kid(OLD_KID, '77000000101', 2024, 3, 5)], 'viewer-2': [] });
    await run();
    expect(later.filter((c) => c === STUDENTS)).toHaveLength(2);
  });
});

// ─── Настройки частоты из админки ────────────────────────────────────────────

describe('настройки частоты синка: потолок запросов, пауза и расписание тика', () => {
  const T0 = NOW.getTime();
  const MIN15 = 15 * 60_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.tenant.findMany).mockResolvedValue([{ id: 't1', paraplanAccountsEnc: encrypt(JSON.stringify([account])) }] as any);
  });

  /** Что синк передал клиенту в beginTick. Реальную паузу обнуляем: тест не должен ждать секунды. */
  function captureLimits(a: ParaplanAccount = account) {
    const session = getParaplanSession('t1', a);
    const seen: unknown[] = [];
    const real = session.beginTick.bind(session);
    vi.spyOn(session, 'beginTick').mockImplementation((l) => { seen.push(l); real({ ...l, pauseMs: 0 }); });
    return seen;
  }

  it('потолок 10 и пауза 3 с из настроек доходят до клиента; тик упирается в потолок 10', async () => {
    admin.get.mockResolvedValue({ intervalMin: 30, maxRequestsPerTick: 10, pauseSec: 3 });
    const seen = captureLimits();
    const calls = fakeParaplan();
    await paraplanTick();
    expect(admin.get).toHaveBeenCalledWith('t1');
    expect(seen).toEqual([{ maxRequests: 10, pauseMs: 3000 }]);
    expect(calls).toHaveLength(10);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'partial' });
  });

  it('настроек нет: прежние значения, 60 запросов и пауза 1 с', async () => {
    admin.get.mockImplementation(admin.real);
    vi.mocked(prisma.integrationStatus.findUnique).mockResolvedValue(null as any);
    const seen = captureLimits();
    fakeParaplan();
    await paraplanTick();
    expect(seen).toEqual([{ maxRequests: PARAPLAN_MAX_REQUESTS_PER_TICK, pauseMs: 1000 }]);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
  });

  it('настройки не прочитались: синк не встаёт, идёт по умолчанию и пишет предупреждение', async () => {
    admin.get.mockRejectedValue(new Error('db down'));
    const seen = captureLimits();
    fakeParaplan();
    await paraplanTick();
    expect(seen).toEqual([{ maxRequests: PARAPLAN_MAX_REQUESTS_PER_TICK, pauseMs: 1000 }]);
    expect(logs.warn.mock.calls.some((c) => String(c[1]).includes('настройки частоты не прочитаны'))).toBe(true);
  });

  it('тик аккаунта не раньше своего времени: интервал 15 минут из настроек, сетка со сдвигом по хешу', async () => {
    admin.get.mockResolvedValue({ intervalMin: 15, maxRequestsPerTick: 60, pauseSec: 0 });
    const calls = fakeParaplan();
    await paraplanTick({ onlyDue: true, now: T0 }); // прохода ещё не было: идёт сразу
    const first = calls.length;
    expect(first).toBeGreaterThan(0);

    const next = nextParaplanTickAt('t1', COMPANY, 15, T0);
    expect(next - T0).toBeLessThanOrEqual(MIN15);
    await paraplanTick({ onlyDue: true, now: T0 + 1000 });
    await paraplanTick({ onlyDue: true, now: next - 1000 });
    expect(calls).toHaveLength(first); // время не пришло: в Параплан ни одного запроса

    await paraplanTick({ onlyDue: true, now: next });
    expect(calls.length).toBeGreaterThan(first);
  });

  it('остановку сбросили вручную: аккаунт идёт при ближайшей проверке, а не ждёт своей точки', async () => {
    const calls = fakeParaplan();
    await paraplanTick({ onlyDue: true, now: T0 });
    const first = calls.length;
    resetParaplanAccount('t1', COMPANY);
    getParaplanSession('t1', account, { minIntervalMs: 0, retryBaseMs: 1 });
    await paraplanTick({ onlyDue: true, now: T0 + 1000 });
    expect(calls.length).toBeGreaterThan(first);
  });

  it('у тенанта два филиала, идёт один: статус считается и по прошлому итогу второго (его ошибка не теряется)', async () => {
    const COMPANY2 = '00000000-0000-4000-8000-00000000c0a2';
    const account2: ParaplanAccount = { companyId: COMPANY2, branch: 'Филиал 2', username: 'viewer-2', password: 'pw-not-real-2' };
    resetParaplanAccount('t1', COMPANY2);
    getParaplanSession('t1', account2, { minIntervalMs: 0, retryBaseMs: 1 });
    vi.mocked(prisma.tenant.findMany).mockResolvedValue([{ id: 't1', paraplanAccountsEnc: encrypt(JSON.stringify([account, account2])) }] as any);

    // «ранний» филиал идёт один, «поздний» остановлен капчей и в этот раз не идёт
    const n1 = nextParaplanTickAt('t1', COMPANY, 30, T0);
    const n2 = nextParaplanTickAt('t1', COMPANY2, 30, T0);
    expect(n1).not.toBe(n2);
    const [early, late] = n1 < n2 ? [account, account2] : [account2, account];
    getParaplanSession('t1', late, { minIntervalMs: 0, retryBaseMs: 1 }).stop('captcha');

    let company = COMPANY;
    fakeParaplan({ over: {
      'POST /api/public/login': (body) => { company = body.username === 'viewer-2' ? COMPANY2 : COMPANY; return json(loginOk); },
      'GET /api/open/user': () => json({ ...userFixture, user: { ...userFixture.user, currentCompanyId: company } }),
    } });
    await paraplanTick({ onlyDue: true, now: T0 });
    expect(reportIntegration).toHaveBeenLastCalledWith('t1', 'paraplan', { ok: false, error: `${late.branch}: captcha` });

    vi.mocked(reportIntegration).mockClear();
    await paraplanTick({ onlyDue: true, now: Math.min(n1, n2) }); // время пришло только у раннего, он прочитан полностью
    expect(getParaplanStatus('t1', early.companyId)).toMatchObject({ ok: true });
    expect(reportIntegration).toHaveBeenCalledTimes(1);
    expect(reportIntegration).toHaveBeenCalledWith('t1', 'paraplan', { ok: false, error: `${late.branch}: captcha` });
  });
});

// ─── Одна учётка Параплана на несколько филиалов (решение Александра 24.10.2026) ─────────────────────

describe('одна учётка на два филиала: переключение филиала, данные не путаются', () => {
  const COMPANY2 = '00000000-0000-4000-8000-00000000c0a2';
  const COMPANY3 = '00000000-0000-4000-8000-00000000c0a3';
  // один служебный пользователь, две строки-филиала с одинаковым логином
  const shA: ParaplanAccount = { companyId: COMPANY, branch: 'Алтын', username: 'dash-viewer', password: 'pw-shared' };
  const shB: ParaplanAccount = { companyId: COMPANY2, branch: 'Жулдыз', username: 'dash-viewer', password: 'pw-shared' };
  const both = [shA, shB];
  const fast = { minIntervalMs: 0, retryBaseMs: 1 };
  const STUDENTS = 'POST /api/open/students/paginated';
  const PATCH = 'PATCH /api/open/user/company';
  const USER = 'GET /api/open/user';
  const CATS = 'GET /api/open/company/finances/categories/income';
  const isData = (key: string) => !/^(GET \/api\/public\/ping|POST \/api\/public\/login|GET \/api\/open\/user|PATCH )/.test(key);
  const kid = (id: string, phone: string, y: number, m: number, d: number): DirEntry => ({ id, phone, created: { year: y, month: m, day: d } });

  /** Один пользователь Параплана в двух компаниях: «текущая» хранится на сервере у пользователя, PATCH её меняет.
   *  Данные компании отвечают текущей: у филиала 1 фикстуры, у филиала 2 пусто (нули), так что чужие данные видны.
   *  log: каждый вызов с тем, какая компания была текущей на сервере в этот момент. */
  function sharedWorld(init: { current?: string; empty2?: boolean; dirs?: Record<string, DirEntry[]>; roles?: Array<{ id: string; name: string; active: boolean }> } = {}) {
    let current = init.current ?? COMPANY;
    const roles = init.roles ?? [{ id: COMPANY, name: 'Алтын', active: true }, { id: COMPANY2, name: 'Жулдыз', active: true }];
    const dirs = init.dirs ?? { [COMPANY]: DIRECTORY, [COMPANY2]: [] };
    const userBody = () => ({ ...userFixture, user: { ...userFixture.user, currentCompanyId: current, companyList: roles.map((r) => ({ ...r, userRole: 'CUSTOM' })) } });
    const emptyPage = () => json({ success: true, totalCount: 0, itemList: [] });
    const quiet = init.empty2 ?? true;
    const log: Array<{ key: string; company: string }> = [];
    const calls = fakeParaplan({ over: {
      [USER]: () => json(userBody()),
      [PATCH]: (body) => {
        const role = roles.find((r) => r.id === body.companyId);
        if (!role) return json({ success: false }, 404);
        if (!role.active) return json({ success: false }, 403);
        current = role.id;
        return json(userBody());
      },
      [CATS]: () => (quiet && current === COMPANY2 ? json({ success: true, categoryList: [] }) : undefined),
      'GET /api/open/company/finances/income/paginated': () => (quiet && current === COMPANY2 ? emptyPage() : undefined),
      'GET /api/open/company/finances/incomeFromSubscriptions': () => (quiet && current === COMPANY2 ? emptyPage() : undefined),
      'POST /api/open/reports/subscriptions/sales': () => (quiet && current === COMPANY2 ? emptyPage() : undefined),
      'POST /api/open/leads/paginated': () => (quiet && current === COMPANY2 ? emptyPage() : undefined),
      [STUDENTS]: (body) => studentList(dirs[current] ?? [], body),
    } });
    const f = vi.mocked(globalThis.fetch);
    const inner = f.getMockImplementation()!;
    f.mockImplementation((async (input: any, init: any = {}) => {
      log.push({ key: `${init.method ?? 'GET'} ${new URL(String(input)).pathname}`, company: current });
      return inner(input, init);
    }) as any);
    return { calls, log, currentCompany: () => current, patches: () => calls.filter((c) => c === PATCH).length };
  }

  const dailyRows = () => vi.mocked(prisma.paraplanDaily.upsert).mock.calls.map((c) => (c[0] as any).create);
  const sumOf = (companyId: string, field: string) => dailyRows().filter((r: any) => r.companyId === companyId).reduce((n: number, r: any) => n + Number(r[field]), 0);

  function conversations() {
    vi.mocked(prisma.conversation.findMany).mockImplementation((async (args: any) => {
      if (args.where.contactPhone?.in) return [{ contactPhone: A1_PHONE, firstMessageAt: new Date('2026-10-18T03:00:00Z') }];
      if (args.where.contactPhone === A1_PHONE) return [{ id: 'c1', sourceAdId: '120250000000000001', firstMessageAt: new Date('2026-10-18T03:00:00Z'), qualifiedAt: null, saleCompleted: false }];
      return [];
    }) as any);
  }

  beforeEach(() => {
    for (const c of [COMPANY, COMPANY2, COMPANY3]) resetParaplanAccount('t1', c);
    getParaplanSession('t1', shA, fast);
    getParaplanSession('t1', shB, fast);
    vi.mocked(prisma.conversation.findMany).mockResolvedValue([] as any);
  });

  it('тик первого филиала переключает на свой, тик второго на свой; один вход; данные каждого филиала не перепутаны', async () => {
    const w = sharedWorld({ current: COMPANY2 }); // пользователь стоит в чужом для первого филиала
    await syncAccount('t1', shA, NOW, both);
    const afterA = w.log.length;
    await syncAccount('t1', shB, NOW, both);

    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true, reason: null });
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ ok: true, reason: null });
    expect(w.calls.filter((c) => c === 'POST /api/public/login')).toHaveLength(1); // один вход на двоих
    expect(w.patches()).toBe(2); // первый тик: на свой; второй: на свой

    // каждое чтение данных шло, пока на сервере стоял филиал того, чей тик
    const tickA = w.log.slice(0, afterA).filter((e) => isData(e.key));
    const tickB = w.log.slice(afterA).filter((e) => isData(e.key));
    expect(tickA.length).toBeGreaterThan(5);
    expect(tickA.every((e) => e.company === COMPANY)).toBe(true);
    expect(tickB.length).toBeGreaterThan(5);
    expect(tickB.every((e) => e.company === COMPANY2)).toBe(true);
    // и в БД каждому филиалу легли его же цифры: у первого фикстуры, у второго нули
    expect(dailyRows().filter((r: any) => r.companyId === COMPANY)).toHaveLength(36);
    expect(dailyRows().filter((r: any) => r.companyId === COMPANY2)).toHaveLength(36);
    expect(sumOf(COMPANY, 'leads')).toBeGreaterThan(0);
    expect(sumOf(COMPANY, 'payments')).toBeGreaterThan(0);
    expect(sumOf(COMPANY2, 'leads')).toBe(0);
    expect(sumOf(COMPANY2, 'payments')).toBe(0);
    // переключение в lastTick и в логе тика, и оно входит в requests
    expect(getParaplanStatus('t1', COMPANY)!.lastTick).toMatchObject({ companySwitches: 1 });
    expect(getParaplanStatus('t1', COMPANY2)!.lastTick).toMatchObject({ companySwitches: 1 });
    const done = logs.info.mock.calls.filter((c) => c[1] === 'paraplan sync tick done').map((c) => c[0]);
    expect(done.map((d) => [d.companyId, d.companySwitches])).toEqual([[COMPANY, 1], [COMPANY2, 1]]);
  });

  it('paraplanTick по тенанту с двумя строками одного логина: обе читаются, статус интеграции ok', async () => {
    vi.mocked(prisma.tenant.findMany).mockResolvedValue([{ id: 't1', paraplanAccountsEnc: encrypt(JSON.stringify(both)) }] as any);
    const w = sharedWorld({ current: COMPANY });
    await paraplanTick();
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: true });
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ ok: true });
    expect(w.calls.filter((c) => c === 'POST /api/public/login')).toHaveLength(1);
    expect(w.patches()).toBe(1); // первая строка уже в своём филиале; вторая переключает
    expect(reportIntegration).toHaveBeenCalledWith('t1', 'paraplan', { ok: true });
  });

  it('склейка по телефону в другом филиале посреди тика: следующий свой запрос сначала переключает обратно', async () => {
    conversations();
    const w = sharedWorld({
      current: COMPANY,
      empty2: false,
      // у номера A1 в филиале 2 есть старший ребёнок 2025 года: клиент постоянный
      dirs: { [COMPANY]: [DIRECTORY[0]], [COMPANY2]: [kid(OLD_KID, '77000000101', 2025, 5, 5)] },
    });
    await syncAccount('t1', shA, NOW, both);

    // чтение номера по филиалу 2 прошло под филиалом 2 (PATCH перед ним), а в своём под своим
    const students = w.log.filter((e) => e.key === STUDENTS).map((e) => e.company);
    expect(students).toEqual([COMPANY, COMPANY2]);
    expect(w.log.map((e) => e.key).filter((k) => k === PATCH)).toHaveLength(1);
    expect(w.currentCompany()).toBe(COMPANY2); // тик закончился, пользователь остался в чужом филиале
    expect(vi.mocked(prisma.conversation.updateMany)).not.toHaveBeenCalled(); // постоянный клиент: ни квала, ни продажи
    // переключение на чужой сессии вошло в потолок и в счётчик ЭТОГО тика
    expect(getParaplanStatus('t1', COMPANY)!.lastTick).toMatchObject({ companySwitches: 1 });
    // в потолок вошло всё: запрос по номеру (резерв) и PATCH с проверкой на сессии второго филиала, вход ей не понадобился
    expect(getParaplanStatus('t1', COMPANY)!.lastTick!.requests).toBe(w.calls.length);

    // следующий тик первого филиала: первым делом возврат в свой, и только потом данные
    const mark = w.log.length;
    await syncAccount('t1', shA, NOW, both);
    const second = w.log.slice(mark);
    expect(second.slice(0, 3).map((e) => e.key)).toEqual([PATCH, USER, CATS]);
    expect(second.slice(2).filter((e) => isData(e.key)).every((e) => e.company === COMPANY)).toBe(true);
    expect(getParaplanStatus('t1', COMPANY)!.lastTick).toMatchObject({ companySwitches: 1 });
    expect(w.currentCompany()).toBe(COMPANY);
  });

  it('переключение входит в потолок запросов тика: вход 3 + PATCH + проверка = 5, дальше partial без чтения', async () => {
    const w = sharedWorld({ current: COMPANY2 });
    await syncAccount('t1', shA, NOW, both, { maxRequests: 5, pauseMs: 0 });
    expect(w.calls).toEqual(['GET /api/public/ping', 'POST /api/public/login', USER, PATCH, USER]);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'partial' });
    expect(getParaplanStatus('t1', COMPANY)!.lastTick).toMatchObject({ requests: 5, companySwitches: 1 });
    expect(getParaplanSession('t1', shA).blocked).toBeNull();
  });

  it('компании нет среди активных ролей: company_mismatch, PATCH не уходит, данные не читаются', async () => {
    const w = sharedWorld({ current: COMPANY2, roles: [{ id: COMPANY2, name: 'Жулдыз', active: true }] });
    await syncAccount('t1', shA, NOW, both);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'company_mismatch' });
    expect(getParaplanSession('t1', shA).blocked).toBe('company_mismatch');
    expect(w.patches()).toBe(0);
    expect(w.log.some((e) => isData(e.key))).toBe(false);
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled();
    // второй филиал того же пользователя при этом работает
    await syncAccount('t1', shB, NOW, both);
    expect(getParaplanStatus('t1', COMPANY2)).toMatchObject({ ok: true });
  });

  it('PATCH прошёл, а GET user показывает другую компанию: company_mismatch, в БД ничего', async () => {
    sharedWorld({ current: COMPANY2 });
    // перекрываем PATCH: отвечает 200, но филиал не меняет
    const f = vi.mocked(globalThis.fetch);
    const inner = f.getMockImplementation()!;
    f.mockImplementation((async (input: any, init: any = {}) => (init.method === 'PATCH' ? json({ success: true }) : inner(input, init))) as any);
    await syncAccount('t1', shA, NOW, both);
    expect(getParaplanStatus('t1', COMPANY)).toMatchObject({ ok: false, reason: 'company_mismatch' });
    expect(prisma.paraplanDaily.upsert).not.toHaveBeenCalled();
  });
});
