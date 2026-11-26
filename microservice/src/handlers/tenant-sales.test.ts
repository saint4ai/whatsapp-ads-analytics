// Клиентский API раздела «Продажи»: вход по сессии, изоляция проектов, полные телефоны и ссылка в CRM,
// связь «цифра сводки = фильтр списка» через HTTP. Настоящий requireTenantApiKey (cookie-сессия),
// данные из src/test-fixtures/sales.ts (два проекта-CRM с пересекающимися датами).

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

vi.mock('../lib/prisma.ts', async () => {
  const { memPrisma } = await import('../test-fixtures/sales.ts');
  return { prisma: memPrisma };
});

import { NOW, TENANT_A, TENANT_B, TENANT_S, CODE_HASH, db, seed } from '../test-fixtures/sales.ts';
import { config } from '../lib/config.ts';
import { dashSessionValue, DASH_COOKIE } from '../lib/tenant-context.ts';

const Q = 'from=2026-10-19&to=2026-10-23';
let app: FastifyInstance;

/** Заголовок cookie с подписанной сессией проекта (как после входа по код-паролю). */
function session(tenantId: string, hash = CODE_HASH[tenantId]): { cookie: string } {
  return { cookie: `${DASH_COOKIE}=${encodeURIComponent(app.signCookie(dashSessionValue(tenantId, hash)))}` };
}
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); // «сейчас» = NOW, таймеры Fastify не трогаем
  vi.setSystemTime(NOW);
  const { registerTenantSales } = await import('./tenant-sales.ts');
  app = Fastify();
  await app.register(cookie, { secret: config.SESSION_SECRET });
  await registerTenantSales(app);
  await app.ready();
});
afterAll(() => vi.useRealTimers());
beforeEach(() => seed());

const ROUTES = [
  `/api/tenant/sales/summary?${Q}`,
  `/api/tenant/sales/conversations?${Q}`,
  `/api/tenant/sales/attention?${Q}`,
  '/api/tenant/sales/conversation/a01',
];

describe('вход', () => {
  it('без сессии: 401 на всех четырёх маршрутах, данных в ответе нет', async () => {
    for (const url of ROUTES) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(401);
      expect(res.body).not.toMatch(/a01|alpha|conversations/);
    }
    expect(db.scopes).toEqual([]); // к данным не обращались
  });
  it('поддельная cookie (без подписи) и cookie с чужим кодом доступа: 401', async () => {
    for (const url of ROUTES) {
      expect((await get(url, { cookie: `${DASH_COOKIE}=${TENANT_A}:abc` })).statusCode, url).toBe(401);
      expect((await get(url, session(TENANT_A, 'other-hash'))).statusCode, url).toBe(401);
    }
  });
  it('сессия есть: 200 и ответ не кэшируется', async () => {
    const res = await get(`/api/tenant/sales/summary?${Q}`, session(TENANT_A));
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
});

describe('изоляция: проект видит только свои данные', () => {
  it('сводка A и сводка B считаются по своим переписками', async () => {
    const a = (await get(`/api/tenant/sales/summary?${Q}`, session(TENANT_A))).json();
    const b = (await get(`/api/tenant/sales/summary?${Q}`, session(TENANT_B))).json();
    expect(a.totals).toMatchObject({ conversations: 21, revenue: { KZT: 180000 } });
    expect(b.totals).toMatchObject({ conversations: 2, revenue: { KZT: 999999 } });
  });
  it('tenantId в запросе игнорируется: тенант только из сессии', async () => {
    const res = await get(`/api/tenant/sales/summary?${Q}&tenantId=${TENANT_B}&slug=beta`, session(TENANT_A));
    expect(res.json().totals.conversations).toBe(21);
    const list = (await get(`/api/tenant/sales/conversations?${Q}&tenantId=${TENANT_B}&limit=100`, session(TENANT_A))).json();
    expect(list.items.some((i: any) => i.id.startsWith('b'))).toBe(false);
  });
  it('чужой id переписки: 404, как несуществующий; свой: 200', async () => {
    expect((await get('/api/tenant/sales/conversation/b01', session(TENANT_A))).statusCode).toBe(404);
    expect((await get('/api/tenant/sales/conversation/a01', session(TENANT_B))).statusCode).toBe(404);
    expect((await get('/api/tenant/sales/conversation/nope', session(TENANT_A))).statusCode).toBe(404);
    expect((await get('/api/tenant/sales/conversation/b01', session(TENANT_B))).statusCode).toBe(200);
    expect((await get('/api/tenant/sales/conversation/a01', session(TENANT_A))).statusCode).toBe(200);
  });
  it('чужой курсор не открывает чужие страницы', async () => {
    const res = await get(`/api/tenant/sales/conversations?${Q}&cursor=b01`, session(TENANT_A));
    expect(res.statusCode).toBe(400);
  });
  it('все запросы к данным шли в скоупе сессионного тенанта', async () => {
    await get(`/api/tenant/sales/summary?${Q}`, session(TENANT_A));
    await get(`/api/tenant/sales/attention?${Q}`, session(TENANT_A));
    await get('/api/tenant/sales/conversation/a01', session(TENANT_A));
    expect(db.scopes.length).toBeGreaterThan(0);
    expect(new Set(db.scopes)).toEqual(new Set([TENANT_A]));
  });
});

describe('телефоны и тексты отдаются целиком (решение владельца 23.10)', () => {
  const FULL = /^\+7700000\d{4}$/;
  it('список и «требуют внимания»: полный номер, без звёздочек', async () => {
    const list = (await get(`/api/tenant/sales/conversations?${Q}&limit=100`, session(TENANT_A))).json();
    const att = (await get(`/api/tenant/sales/attention?${Q}`, session(TENANT_A))).json();
    expect(list.items.length).toBeGreaterThan(0);
    for (const i of [...list.items, ...att.items]) expect(i.phone, i.id).toMatch(FULL);
    expect(JSON.stringify([list, att])).not.toContain('***');
  });
  it('переписка: номер в карточке и номер, который клиент написал в тексте', async () => {
    const res = await get('/api/tenant/sales/conversation/a02', session(TENANT_A));
    const body = res.json();
    expect(body.conversation.phone).toMatch(FULL);
    expect(body.messages[0].text).toBe('Мой номер 8 700 000 12 34, перезвоните');
    expect(res.body).not.toContain('***');
  });
  it('номер своего проекта виден, чужого: нет (404 и 401 как раньше)', async () => {
    const b = await get('/api/tenant/sales/conversation/b01', session(TENANT_A));
    expect(b.statusCode).toBe(404);
    expect(b.body).not.toMatch(/7700000/);
    expect((await get('/api/tenant/sales/conversation/a02')).statusCode).toBe(401);
  });
});

describe('ссылка «Открыть в CRM» (crmUrl)', () => {
  const item = async (tenant: string, id: string) => {
    const l = (await get(`/api/tenant/sales/conversations?${Q}&limit=100`, session(tenant))).json();
    return l.items.find((i: any) => i.id === id);
  };
  it('amoCRM: сделка по amoLeadId на адресе проекта; нет номера сделки: null', async () => {
    expect((await item(TENANT_A, 'a01')).crmUrl).toBe('https://alpha.amocrm.ru/leads/detail/555');
    expect((await item(TENANT_A, 'a02')).crmUrl).toBeNull();
    const c = (await get('/api/tenant/sales/conversation/a01', session(TENANT_A))).json();
    expect(c.conversation.crmUrl).toBe('https://alpha.amocrm.ru/leads/detail/555');
  });
  it('Bitrix24: карточка контакта по bitrixContactId; нет контакта: null', async () => {
    const l = (await get(`/api/tenant/sales/conversations?from=2026-10-19&to=2026-10-23&limit=100`, session(TENANT_B))).json();
    expect(l.items.find((i: any) => i.id === 'b01').crmUrl).toBe('https://beta.bitrix24.kz/crm/contact/details/77/');
    expect(l.items.find((i: any) => i.id === 'b02').crmUrl).toBeNull();
  });
  it('Altegio: null, даже если в базе есть номер сделки', async () => {
    const l = (await get(`/api/tenant/sales/conversations?from=2026-10-19&to=2026-10-23&limit=100`, session(TENANT_S))).json();
    expect(l.items.find((i: any) => i.id === 's01').crmUrl).toBeNull();
  });
  it('«требуют внимания» тоже несёт crmUrl (поле есть у каждой строки)', async () => {
    const att = (await get(`/api/tenant/sales/attention?${Q}`, session(TENANT_A))).json();
    expect(att.items.length).toBeGreaterThan(0);
    for (const i of att.items) expect(i, i.id).toHaveProperty('crmUrl');
  });
});

describe('связь со сводкой через HTTP', () => {
  it('каждая корзина и каждый источник сводки открывается списком с тем же числом строк', async () => {
    const s = (await get(`/api/tenant/sales/summary?${Q}`, session(TENANT_A))).json();
    for (const b of s.bySpeed) {
      const l = (await get(`/api/tenant/sales/conversations?${Q}&speed=${b.bucket}&limit=100`, session(TENANT_A))).json();
      expect(l.total, b.bucket).toBe(b.conversations);
      const closed = (await get(`/api/tenant/sales/conversations?${Q}&speed=${b.bucket}&outcome=closed`, session(TENANT_A))).json();
      expect(closed.total, `${b.bucket} closed`).toBe(b.closed);
    }
    for (const r of s.sources) {
      const l = (await get(`/api/tenant/sales/conversations?${Q}&source=${r.source}`, session(TENANT_A))).json();
      expect(l.total, r.source).toBe(r.conversations);
    }
    for (const f of s.flags) {
      const l = (await get(`/api/tenant/sales/conversations?${Q}&flag=${f.flag}`, session(TENANT_A))).json();
      expect(l.total, f.flag).toBe(f.conversations);
    }
  });
  it('строка списка открывается по своему id', async () => {
    const l = (await get(`/api/tenant/sales/conversations?${Q}&flag=no_reply`, session(TENANT_A))).json();
    expect(l.items.map((i: any) => i.id)).toEqual(['a05']);
    const c = (await get(`/api/tenant/sales/conversation/${l.items[0].id}`, session(TENANT_A))).json();
    expect(c.conversation).toMatchObject({ id: 'a05', speed: 'no_reply', flags: ['no_reply', 'waiting', 'no_result'] });
    expect(c.messages).toHaveLength(1);
  });
});

describe('неверные параметры: 400 с причиной', () => {
  it.each([
    [`/api/tenant/sales/summary`, /from/],
    [`/api/tenant/sales/summary?from=2026-10-19`, /to/],
    [`/api/tenant/sales/summary?from=19.10.2026&to=2026-10-23`, /YYYY-MM-DD/],
    [`/api/tenant/sales/summary?from=2026-10-23&to=2026-10-19`, /позже/],
    [`/api/tenant/sales/summary?${Q}&clock=night`, /clock/],
    [`/api/tenant/sales/conversations?${Q}&speed=fast`, /speed/],
    [`/api/tenant/sales/conversations?${Q}&limit=1000`, /limit/],
  ])('%s', async (url, re) => {
    const res = await get(url, session(TENANT_A));
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(re);
  });
});

describe('сводка: пример ответа', () => {
  it('содержит скорость, источники, корзины, флаги и подписи этапов', async () => {
    const s = (await get(`/api/tenant/sales/summary?${Q}`, session(TENANT_A))).json();
    expect(Object.keys(s)).toEqual(expect.arrayContaining(['period', 'clock', 'workHours', 'crmType', 'stageLabels', 'totals', 'sources', 'speed', 'bySpeed', 'flags']));
    expect(s.clock).toBe('work');
    expect(s.workHours).toEqual({ start: '09:00', end: '21:00' });
    expect(s.speed.overall.workHours.medianMin).toBe(1);
  });
});
