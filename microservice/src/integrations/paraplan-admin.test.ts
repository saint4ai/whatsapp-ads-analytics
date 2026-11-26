// Админка Параплана: проверка аккаунта с лимитом, сохранение (пароль не в ответах и логах), статусы филиалов,
// настройки частоты, смещение тиков, сброс остановки, изоляция проектов.
// prisma, логгер и сам вход в Параплан замоканы: ни одного сетевого вызова.

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const SECRET = 'S3cret-Pass-Parap1an';
const COMPANY_A = '00000000-0000-4000-8000-00000000c0a1';
const COMPANY_B = '00000000-0000-4000-8000-00000000c0b2';

type TenantRow = Record<string, any>;
let tenants: Map<string, TenantRow>;
let statusRows: Array<Record<string, any>>;
const logged: string[] = [];

vi.mock('../lib/logger.ts', () => {
  const rec = (...a: unknown[]) => { logged.push(JSON.stringify(a)); };
  const l: any = { info: rec, warn: rec, error: rec, debug: rec, trace: rec, fatal: rec, child: () => l };
  return { logger: l };
});

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where, select }: any) => {
        const row = tenants.get(where.id);
        if (!row) return null;
        return select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row;
      },
      findMany: async ({ where }: any = {}) => [...tenants.values()].filter((t) => {
        if (where?.deletedAt === null && t.deletedAt) return false;
        if (where?.active === true && !t.active) return false;
        if (where?.id?.not && t.id === where.id.not) return false;
        if (where?.id?.in && !where.id.in.includes(t.id)) return false;
        if (where?.paraplanAccountsEnc?.not === null && !t.paraplanAccountsEnc) return false;
        return true;
      }),
      update: async ({ where, data }: any) => { Object.assign(tenants.get(where.id)!, data); return tenants.get(where.id); },
    },
    integrationStatus: {
      findUnique: async ({ where }: any) => statusRows.find((r) => r.tenantId === where.tenantId_integrationId.tenantId && r.integrationId === where.tenantId_integrationId.integrationId) ?? null,
      findMany: async ({ where }: any = {}) => statusRows.filter((r) => {
        if (where?.tenantId && typeof where.tenantId === 'string' && r.tenantId !== where.tenantId) return false;
        if (where?.tenantId?.not && r.tenantId === where.tenantId.not) return false;
        if (where?.integrationId?.in && !where.integrationId.in.includes(r.integrationId)) return false;
        if (where?.state?.not && r.state === where.state.not) return false;
        return true;
      }),
      upsert: async ({ where, create, update }: any) => {
        const k = where.tenantId_integrationId;
        const hit = statusRows.find((r) => r.tenantId === k.tenantId && r.integrationId === k.integrationId);
        if (hit) { Object.assign(hit, update); return hit; }
        statusRows.push({ lastSuccessAt: null, lastErrorAt: null, lastError: null, errorCount24h: 0, ...create });
        return create;
      },
    },
    instance: { count: async () => 0 },
    platformSettings: { findUnique: async () => null },
  },
}));

vi.mock('../handlers/admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

// Настоящий вход в Параплан не вызывается: подменяем только probeParaplanAccount, остальное (сессии, статусы,
// сброс) настоящее.
vi.mock('../services/paraplan-client.ts', async (orig) => ({
  ...(await orig<typeof import('../services/paraplan-client.ts')>()),
  probeParaplanAccount: vi.fn(),
}));

import { encrypt, decrypt } from '../lib/crypto.ts';
import {
  probeParaplanAccount, getParaplanSession, setParaplanStatus, getParaplanStatus, resetParaplanAccount, type ParaplanProbeResult,
} from '../services/paraplan-client.ts';
import {
  branchReasonText, paraplanTickOffsetMs, nextParaplanTickAt, resetProbeLimits, parseParaplanSettings, PARAPLAN_DEFAULTS,
} from './paraplan-admin.ts';
import { stateFromRow } from './status.ts';
import { INTEGRATIONS } from './catalog.ts';

const probe = vi.mocked(probeParaplanAccount);
const H = { 'x-admin': '1' };
const accountsEnc = (list: Array<{ companyId: string; branch: string; username: string; password: string }>) => encrypt(JSON.stringify(list));
const stored = (id: string) => JSON.parse(decrypt(tenants.get(id)!.paraplanAccountsEnc));

let app: FastifyInstance;
let resetTestRateLimits: () => void;
beforeAll(async () => {
  const { registerTenantAdmin, resetTestRateLimits: reset } = await import('../handlers/tenant-admin.ts');
  resetTestRateLimits = reset;
  app = Fastify();
  await app.register(registerTenantAdmin);
  await app.ready();
});

beforeEach(() => {
  logged.length = 0;
  resetProbeLimits();
  // «6 проверок в минуту» считается по Date.now. Тесты ниже ставят время 23.10 10:00Z, а предыдущие тесты
  // шли по настоящим часам: после 23.10 10:00Z их отметки оказывались «в будущем» и копились (сломалось 23.10).
  resetTestRateLimits();
  for (const t of ['t1', 't2']) for (const c of [COMPANY_A, COMPANY_B]) resetParaplanAccount(t, c); // реестры синка живут в памяти процесса
  probe.mockReset();
  statusRows = [];
  tenants = new Map([
    ['t1', { id: 't1', name: 'Мир детства', slug: 'mir', active: true, deletedAt: null, updatedAt: new Date('2026-10-23T10:00:00Z'), paraplanAccountsEnc: null }],
    ['t2', { id: 't2', name: 'Другой клиент', slug: 'other', active: true, deletedAt: null, updatedAt: new Date('2026-10-23T10:00:00Z'), paraplanAccountsEnc: null }],
  ]);
});
afterEach(() => { vi.useRealTimers(); });

const okProbe: ParaplanProbeResult = { ok: true, reason: null, companyId: COMPANY_A, companyName: 'Алтын', companies: [{ companyId: COMPANY_A, name: 'Алтын' }] };

describe('доступ: без входа 401, чужой проект 404', () => {
  const routes: Array<[string, string, unknown?]> = [
    ['POST', '/admin/tenants/t1/paraplan/test', { username: 'u', password: 'p' }],
    ['PUT', '/admin/tenants/t1/paraplan', { accounts: [] }],
    ['GET', '/admin/tenants/t1/paraplan/status'],
    ['PUT', '/admin/tenants/t1/paraplan/settings', PARAPLAN_DEFAULTS],
    ['POST', `/admin/tenants/t1/paraplan/${COMPANY_A}/reset`],
    ['POST', '/admin/tenants/t1/paraplan/host-pause/clear'],
  ];
  it.each(routes)('%s %s без авторизации → 401', async (method, url, payload) => {
    const res = await app.inject({ method: method as any, url, payload: payload as any });
    expect(res.statusCode).toBe(401);
    expect(probe).not.toHaveBeenCalled();
  });

  it.each(routes)('%s %s для несуществующего проекта → 404', async (method, url, payload) => {
    const res = await app.inject({ method: method as any, url: url.replace('/t1/', '/нет-такого/'), headers: H, payload: payload as any });
    expect(res.statusCode).toBe(404);
    expect(probe).not.toHaveBeenCalled();
  });

  it('чужой филиал: сброс по companyId, которого нет у проекта → 404', async () => {
    tenants.get('t1')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: SECRET }]);
    const res = await app.inject({ method: 'POST', url: `/admin/tenants/t1/paraplan/${COMPANY_B}/reset`, headers: H });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /paraplan/test: проверка аккаунта', () => {
  it('вход прошёл: отдаёт филиал из Параплана и companies с takenBy; пароль не в ответе и не в логах', async () => {
    probe.mockResolvedValueOnce(okProbe);
    const res = await app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { username: 'viewer1', password: SECRET } });
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j).toMatchObject({ ok: true, companyId: COMPANY_A, companyName: 'Алтын', takenBy: null });
    expect(j.companies).toEqual([{ companyId: COMPANY_A, name: 'Алтын', takenBy: null }]);
    expect(probe).toHaveBeenCalledWith({ username: 'viewer1', password: SECRET });
    expect(res.body).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('одна учётка на несколько филиалов: companies по строке на филиал с ролью, занятый помечен takenBy', async () => {
    tenants.get('t2')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'x', password: 'p' }]);
    probe.mockResolvedValueOnce({
      ok: true, reason: null, companyId: COMPANY_A, companyName: 'Алтын',
      companies: [{ companyId: COMPANY_A, name: 'Алтын' }, { companyId: COMPANY_B, name: 'Жулдыз' }],
    });
    const res = await app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { username: 'viewer1', password: SECRET } });
    expect(res.statusCode).toBe(200);
    expect(res.json().companies).toEqual([
      { companyId: COMPANY_A, name: 'Алтын', takenBy: 'Другой клиент' },
      { companyId: COMPANY_B, name: 'Жулдыз', takenBy: null },
    ]);
    expect(res.body).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('отказ: причина и выход, пароль не в ответе и не в логах', async () => {
    probe.mockResolvedValueOnce({ ok: false, reason: 'login_failed', companyId: null, companyName: null });
    const res = await app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { username: 'viewer1', password: SECRET } });
    const j = res.json();
    expect(j.ok).toBe(false);
    expect(j.message).toBe('Логин или пароль не подошли');
    expect(j.hint).toBe('После 5 неудачных входов Параплан попросит капчу: проверьте логин и пароль.');
    expect(j.companies).toBeUndefined(); // при отказе списка филиалов нет
    expect(res.body).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('капча: просим войти вручную и сбросить остановку', async () => {
    probe.mockResolvedValueOnce({ ok: false, reason: 'captcha', companyId: null, companyName: null });
    const j = (await app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { username: 'v', password: SECRET } })).json();
    expect(j.message + ' ' + j.hint).toBe('Параплан просит войти вручную Войдите в кабинет, пройдите капчу, затем «Сбросить остановку».');
  });

  it('филиал уже у другого проекта: проверка показывает, у какого', async () => {
    tenants.get('t2')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'x', password: 'p' }]);
    probe.mockResolvedValueOnce(okProbe);
    const j = (await app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { username: 'v', password: SECRET } })).json();
    expect(j.takenBy).toBe('Другой клиент');
  });

  it('сохранённый аккаунт проверяется по companyId: пароль берётся из базы, а не из браузера', async () => {
    tenants.get('t1')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: SECRET }]);
    probe.mockResolvedValueOnce(okProbe);
    const res = await app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { companyId: COMPANY_A } });
    expect(res.statusCode).toBe(200);
    expect(probe).toHaveBeenCalledWith({ username: 'viewer1', password: SECRET });
    expect(res.body).not.toContain(SECRET);
  });

  it('лимит частоты: второй вход того же сотрудника раньше чем через 30 с → 429, в Параплан не ходим', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T10:00:00Z'));
    probe.mockResolvedValue(okProbe);
    const send = (username: string) => app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { username, password: SECRET } });
    expect((await send('viewer1')).statusCode).toBe(200);

    vi.setSystemTime(new Date('2026-10-23T10:00:12Z'));
    const again = await send('viewer1');
    expect(again.statusCode).toBe(429);
    expect(again.headers['retry-after']).toBe('18');
    expect(again.json().error).toContain('не чаще раза в 30 секунд');
    expect(probe).toHaveBeenCalledTimes(1);

    expect((await send('viewer2')).statusCode).toBe(200); // другой сотрудник не заблокирован

    vi.setSystemTime(new Date('2026-10-23T10:00:31Z'));
    expect((await send('viewer1')).statusCode).toBe(200);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('три неудачных входа подряд → дальше не пускаем (капча на 5-м), даже через 30 с', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T10:00:00Z'));
    probe.mockResolvedValue({ ok: false, reason: 'login_failed', companyId: null, companyName: null });
    const send = () => app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: { username: 'viewer1', password: 'wrong' } });
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(new Date(Date.parse('2026-10-23T10:00:00Z') + i * 31_000));
      expect((await send()).statusCode).toBe(200);
    }
    vi.setSystemTime(new Date('2026-10-23T10:02:30Z'));
    const blocked = await send();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toContain('Три неудачных входа подряд');
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('пустое тело → 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/admin/tenants/t1/paraplan/test', headers: H, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('PUT /paraplan: сохранение аккаунтов', () => {
  const put = (accounts: unknown[]) => app.inject({ method: 'PUT', url: '/admin/tenants/t1/paraplan', headers: H, payload: { accounts } });

  it('шифрует список; в ответе пароль маской «•••• задан», сам пароль нигде', async () => {
    const res = await put([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: SECRET }]);
    expect(res.statusCode).toBe(200);
    expect(res.json().accounts).toEqual([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: '•••• задан', passwordSet: true }]);
    expect(res.body).not.toContain(SECRET);
    expect(tenants.get('t1')!.paraplanAccountsEnc).not.toContain(SECRET); // в базе только шифр
    expect(stored('t1')).toEqual([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: SECRET }]);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('пароль не прислали, логин прежний → остаётся сохранённый; логин сменили без пароля → 400', async () => {
    await put([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: SECRET }]);
    const keep = await put([{ companyId: COMPANY_A, branch: 'Алтын (новое имя)', username: 'viewer1' }]);
    expect(keep.statusCode).toBe(200);
    expect(stored('t1')[0]).toMatchObject({ branch: 'Алтын (новое имя)', password: SECRET });

    const changed = await put([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer2' }]);
    expect(changed.statusCode).toBe(400);
    expect(changed.json().error).toContain('введите пароль');
    expect(stored('t1')[0].username).toBe('viewer1');
  });

  it('два аккаунта на один филиал → 400', async () => {
    const dupCompany = await put([
      { companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: 'p1' },
      { companyId: COMPANY_A, branch: 'Жулдыз', username: 'u2', password: 'p2' },
    ]);
    expect(dupCompany.statusCode).toBe(400);
    expect(dupCompany.json().error).toContain('Два аккаунта на один филиал');
    expect(tenants.get('t1')!.paraplanAccountsEnc).toBeNull();
  });

  it('один сотрудник на два филиала (одинаковый логин и пароль) сохраняется; логин без учёта регистра', async () => {
    const res = await put([
      { companyId: COMPANY_A, branch: 'Алтын', username: 'dash', password: 'p1' },
      { companyId: COMPANY_B, branch: 'Жулдыз', username: 'DASH', password: 'p1' },
    ]);
    expect(res.statusCode).toBe(200);
    expect(stored('t1')).toEqual([
      { companyId: COMPANY_A, branch: 'Алтын', username: 'dash', password: 'p1' },
      { companyId: COMPANY_B, branch: 'Жулдыз', username: 'DASH', password: 'p1' },
    ]);
    expect(res.body).not.toContain('p1');
    // пароль второй строки не присылаем: берётся сохранённый
    const keep = await put([
      { companyId: COMPANY_A, branch: 'Алтын', username: 'dash' },
      { companyId: COMPANY_B, branch: 'Жулдыз', username: 'DASH' },
    ]);
    expect(keep.statusCode).toBe(200);
  });

  it('у одного логина пароли разные → 400: вход общий, пароль один', async () => {
    const res = await put([
      { companyId: COMPANY_A, branch: 'Алтын', username: 'U1', password: 'p1' },
      { companyId: COMPANY_B, branch: 'Жулдыз', username: 'u1', password: 'p2' },
    ]);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('один пароль на все его филиалы');
    expect(res.body).not.toContain('p1');
    expect(res.body).not.toContain('p2');
    expect(tenants.get('t1')!.paraplanAccountsEnc).toBeNull();
  });

  it('филиал другого проекта не сохраняется (записи одного клиента не должны попасть другому)', async () => {
    tenants.get('t2')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'x', password: 'p' }]);
    const res = await put([{ companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: 'p1' }]);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('«Другой клиент»');
    expect(tenants.get('t1')!.paraplanAccountsEnc).toBeNull();
  });

  it('пустой список → 400 (отключение идёт через «Отключить»)', async () => {
    expect((await put([])).statusCode).toBe(400);
  });

  it('убранный филиал: сессия и статус синка сбрасываются', async () => {
    await put([
      { companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: 'p1' },
      { companyId: COMPANY_B, branch: 'Жулдыз', username: 'u2', password: 'p2' },
    ]);
    setParaplanStatus('t1', COMPANY_B, { ok: false, reason: 'captcha', lastSyncAt: null, throttledUntil: null, lastTick: null });
    await put([{ companyId: COMPANY_A, branch: 'Алтын', username: 'u1' }]);
    expect(getParaplanStatus('t1', COMPANY_B)).toBeNull();
  });
});

describe('GET /integrations и DELETE: Параплан в экране интеграций', () => {
  it('подключён, логин виден, пароль только маской; секрета нет нигде в ответе', async () => {
    tenants.get('t1')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: SECRET }]);
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/integrations', headers: H });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(SECRET);
    const item = res.json().items.find((i: any) => i.id === 'paraplan');
    expect(item.connected).toBe(true);
    expect(item.values.accounts).toEqual([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: '•••• задан', passwordSet: true }]);
  });

  it('«Отключить»: поле очищено, сессии филиалов сброшены', async () => {
    tenants.get('t1')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: SECRET }]);
    getParaplanSession('t1', { companyId: COMPANY_A, branch: 'Алтын', username: 'viewer1', password: SECRET });
    setParaplanStatus('t1', COMPANY_A, { ok: true, reason: null, lastSyncAt: null, throttledUntil: null, lastTick: null });
    const res = await app.inject({ method: 'DELETE', url: '/admin/tenants/t1/integrations/paraplan', headers: H });
    expect(res.statusCode).toBe(200);
    expect(tenants.get('t1')!.paraplanAccountsEnc).toBeNull();
    expect(getParaplanStatus('t1', COMPANY_A)).toBeNull();
    expect(statusRows.find((r) => r.integrationId === 'paraplan')?.state).toBe('off');
  });
});

describe('GET /paraplan/status и сброс остановки', () => {
  beforeEach(() => {
    tenants.get('t1')!.paraplanAccountsEnc = accountsEnc([
      { companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: SECRET },
      { companyId: COMPANY_B, branch: 'Жулдыз', username: 'u2', password: SECRET },
    ]);
  });

  it('по филиалам: итоги тика (запросов, 429/503, длительность), причина с выходом, кнопка сброса только где она нужна', async () => {
    setParaplanStatus('t1', COMPANY_A, {
      ok: true, reason: null, lastSyncAt: '2026-10-23T10:00:00.000Z', throttledUntil: null,
      lastTick: { requests: 41, http429: 0, http503: 1, companySwitches: 2, durationMs: 52_000, at: '2026-10-23T10:00:00.000Z' },
    });
    setParaplanStatus('t1', COMPANY_B, { ok: false, reason: 'captcha', lastSyncAt: null, throttledUntil: null, lastTick: null });
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/paraplan/status', headers: H });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(SECRET);
    const j = res.json();
    expect(j.settings).toEqual(PARAPLAN_DEFAULTS);
    const [a, b] = j.branches;
    expect(a).toMatchObject({ ok: true, text: 'Данные идут', canReset: false, lastTick: { requests: 41, http429: 0, http503: 1, companySwitches: 2, durationMs: 52_000 } });
    expect(b).toMatchObject({ ok: false, reason: 'captcha', canReset: true, text: 'Параплан просит войти вручную' });
    expect(b.fix).toContain('«Сбросить остановку»');
    for (const br of j.branches) expect(br.offsetSec).toBeLessThan(30 * 60);
  });

  it('неверный пароль: «Сбросить остановку» не предлагаем (лишний вход приблизит капчу)', async () => {
    setParaplanStatus('t1', COMPANY_A, { ok: false, reason: 'login_failed', lastSyncAt: null, throttledUntil: null, lastTick: null });
    const [a] = (await app.inject({ method: 'GET', url: '/admin/tenants/t1/paraplan/status', headers: H })).json().branches;
    expect(a.canReset).toBe(false);
    expect(a.fix).toContain('Введите верный пароль');
  });

  it('филиал без прохода: «ждём первый проход», pending', async () => {
    const [a] = (await app.inject({ method: 'GET', url: '/admin/tenants/t1/paraplan/status', headers: H })).json().branches;
    expect(a).toMatchObject({ pending: true, ok: false, text: 'Ждём первый проход синка' });
  });

  it('reset снимает остановку: статус и сессия филиала забыты, соседний филиал не тронут', async () => {
    setParaplanStatus('t1', COMPANY_A, { ok: false, reason: 'captcha', lastSyncAt: null, throttledUntil: null, lastTick: null });
    setParaplanStatus('t1', COMPANY_B, { ok: false, reason: 'captcha', lastSyncAt: null, throttledUntil: null, lastTick: null });
    const session = getParaplanSession('t1', { companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: SECRET });
    session.stop('captcha');
    expect(getParaplanSession('t1', { companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: SECRET }).blocked).toBe('captcha');

    const res = await app.inject({ method: 'POST', url: `/admin/tenants/t1/paraplan/${COMPANY_A}/reset`, headers: H });
    expect(res.statusCode).toBe(200);
    expect(getParaplanStatus('t1', COMPANY_A)).toBeNull();
    expect(getParaplanSession('t1', { companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: SECRET }).blocked).toBeNull();
    expect(getParaplanStatus('t1', COMPANY_B)?.reason).toBe('captcha');
  });
});

describe('branchReasonText: причина и выход по филиалу', () => {
  it('company_mismatch: у служебного пользователя нет роли в филиале, сброс доступен', () => {
    expect(branchReasonText('company_mismatch')).toEqual({
      text: 'У служебного пользователя нет роли в этом филиале',
      fix: 'Добавьте сотруднику роль «Только просмотр» в этом филиале в Параплане и нажмите «Сбросить остановку».',
      canReset: true,
    });
  });
});

describe('настройки частоты', () => {
  const put = (body: unknown) => app.inject({ method: 'PUT', url: '/admin/tenants/t1/paraplan/settings', headers: H, payload: body as any });
  const ok = { intervalMin: 30, maxRequestsPerTick: 60, pauseSec: 1 };

  it('по умолчанию 30 мин, 60 запросов, 1 с', () => {
    expect(PARAPLAN_DEFAULTS).toEqual(ok);
    expect(parseParaplanSettings(null)).toEqual(ok);
    expect(parseParaplanSettings('{битый')).toEqual(ok);
  });

  it('границы: интервал не меньше 15, потолок не выше 60, пауза не меньше 1 с', async () => {
    expect((await put({ ...ok, intervalMin: 14 })).statusCode).toBe(400);
    expect((await put({ ...ok, intervalMin: 61 })).statusCode).toBe(400);
    expect((await put({ ...ok, maxRequestsPerTick: 61 })).statusCode).toBe(400);
    expect((await put({ ...ok, pauseSec: 0 })).statusCode).toBe(400);
    expect((await put({ ...ok, pauseSec: 0.5 })).statusCode).toBe(400);
    expect(statusRows.find((r) => r.integrationId === 'paraplan_settings')).toBeUndefined();
    expect((await put({ intervalMin: 15, maxRequestsPerTick: 30, pauseSec: 2 })).statusCode).toBe(200);
  });

  it('сохраняется и читается обратно через status; хранится без миграции, строкой integration_status', async () => {
    tenants.get('t1')!.paraplanAccountsEnc = accountsEnc([{ companyId: COMPANY_A, branch: 'Алтын', username: 'u1', password: SECRET }]);
    await put({ intervalMin: 20, maxRequestsPerTick: 40, pauseSec: 2 });
    const row = statusRows.find((r) => r.integrationId === 'paraplan_settings');
    expect(row?.state).toBe('off');
    const j = (await app.inject({ method: 'GET', url: '/admin/tenants/t1/paraplan/status', headers: H })).json();
    expect(j.settings).toEqual({ intervalMin: 20, maxRequestsPerTick: 40, pauseSec: 2 });
    expect(j.branches[0].offsetSec).toBeLessThan(20 * 60);
    expect(j.appliedBySync).toBe(true); // синк применяет настройки (jobs/paraplan-sync.ts)
  });
});

describe('смещение тиков по хешу tenantId+companyId', () => {
  it('детерминировано и лежит внутри интервала', () => {
    for (const interval of [15, 30, 45, 60]) {
      for (const [t, c] of [['t1', COMPANY_A], ['t1', COMPANY_B], ['t2', COMPANY_A], ['клиент-3', 'x']] as const) {
        const a = paraplanTickOffsetMs(t, c, interval);
        expect(a).toBe(paraplanTickOffsetMs(t, c, interval));
        expect(a).toBeGreaterThanOrEqual(0);
        expect(a).toBeLessThan(interval * 60_000);
      }
    }
  });

  it('разные филиалы и проекты расходятся по интервалу', () => {
    const offsets = new Set<number>();
    for (let i = 0; i < 20; i++) offsets.add(paraplanTickOffsetMs(`tenant-${i}`, `company-${i}`, 30));
    expect(offsets.size).toBeGreaterThan(15);
    expect(paraplanTickOffsetMs('t1', COMPANY_A, 30)).not.toBe(paraplanTickOffsetMs('t1', COMPANY_B, 30));
  });

  it('ближайший тик строго после now, не дальше интервала и на сетке со сдвигом', () => {
    const interval = 30 * 60_000;
    const off = paraplanTickOffsetMs('t1', COMPANY_A, 30);
    for (const now of [0, 1, off, off + 1, 1_760_000_000_000, 1_760_000_000_000 + interval - 1]) {
      const next = nextParaplanTickAt('t1', COMPANY_A, 30, now);
      expect(next).toBeGreaterThan(now);
      expect(next - now).toBeLessThanOrEqual(interval);
      expect((next - off) % interval).toBe(0);
    }
  });
});

describe('статус и каталог', () => {
  it('ошибка без единого успеха остаётся ошибкой (первый тик Параплана с неверным паролем)', () => {
    expect(stateFromRow({ state: 'error', lastSuccessAt: null, lastError: 'Алтын: login_failed' }, 'paraplan'))
      .toEqual({ state: 'error', lastSuccessAt: null, lastError: 'Алтын: login_failed' });
    expect(stateFromRow({ state: 'ok', lastSuccessAt: null, lastError: null }, 'paraplan').state).toBe('off');
  });

  it('Параплан: окно свежести 90 минут', () => {
    const now = new Date('2026-10-23T12:00:00Z');
    expect(stateFromRow({ state: 'ok', lastSuccessAt: new Date('2026-10-23T10:40:00Z'), lastError: null }, 'paraplan', now).state).toBe('ok');
    expect(stateFromRow({ state: 'ok', lastSuccessAt: new Date('2026-10-23T10:20:00Z'), lastError: null }, 'paraplan', now).state).toBe('stale');
  });

  it('запись каталога: не источник воронки, только чтение, 3 шага ru/kk, повторяемое поле аккаунтов', () => {
    const p = INTEGRATIONS.find((i) => i.id === 'paraplan')!;
    expect(p).toBeTruthy();
    expect(p.exclusiveGroup).toBeUndefined();
    expect(p.writes).toBeNull();
    expect(p.logo).toBe('/brand/integrations/paraplan.svg'); // знак Параплана, решение владельца 24.10
    expect(p.steps.ru).toHaveLength(3);
    expect(p.steps.kk).toHaveLength(3);
    const accounts = p.fields[0];
    expect(accounts).toMatchObject({ key: 'accounts', type: 'list' });
    expect(accounts.item?.map((f) => [f.key, f.type])).toEqual([['branch', 'text'], ['username', 'text'], ['password', 'secret']]);
    for (const s of [...p.steps.ru, ...p.steps.kk]) expect(s).not.toContain('—');
  });
});
