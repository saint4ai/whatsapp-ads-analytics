// Открытый проект: код-пароль не задан → дашборд пропускает без кода (решение владельца 24.10).
// GET /d/:slug сам выдаёт сессию с ОТКРЫТЫМ тегом (codeTagOf('')), /api/tenant/* пускает по ней,
// пока кода нет. Задали код — открытые сессии умерли, вход снова только по коду.

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { hashCode } from '../lib/crypto.ts';

type Row = { id: string; slug: string; name: string; active: boolean; deletedAt: Date | null; dashboardAccessCodeHash: string | null };
const TENANTS: Record<string, Row> = {
  tid_open: { id: 'tid_open', slug: 'otkryty', name: 'Otkryty', active: true, deletedAt: null, dashboardAccessCodeHash: null },
  tid_code: { id: 'tid_code', slug: 's-kodom', name: 'S Kodom', active: true, deletedAt: null, dashboardAccessCodeHash: hashCode('1234') },
  tid_ps: { id: 'tid_ps', slug: 'na-pauze', name: 'Na Pauze', active: false, deletedAt: null, dashboardAccessCodeHash: null },
  tid_dl: { id: 'tid_dl', slug: 'udalen', name: 'Udalen', active: false, deletedAt: new Date(), dashboardAccessCodeHash: null },
};

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findFirst: async ({ where }: any) => {
        const t = Object.values(TENANTS).find((x) => x.slug === where.slug);
        if (!t) return null;
        if (where.active === true && !t.active) return null;
        if (where.deletedAt === null && t.deletedAt) return null;
        return { ...t };
      },
      // Возвращаем САМ объект фикстуры (не копию): смена кода в тесте видна резолверу сквозь LRU-кеш.
      findUnique: async ({ where }: any) => (TENANTS as any)[where.id] ?? null,
    },
  },
}));

const SECRET = 'test-secret-for-signed-cookies';
let app: FastifyInstance;

beforeAll(async () => {
  const { registerDashboardWeb } = await import('./dashboard-web.ts');
  const { requireTenantApiKey } = await import('../lib/tenant-context.ts');
  app = Fastify();
  await app.register(cookie, { secret: SECRET });
  await registerDashboardWeb(app);
  // Проба клиентского гейта: тот же requireTenantApiKey, что на /api/tenant/* (в т.ч. /api/tenant/me).
  app.get('/probe', async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    return { tenantId: ctx.tenantId };
  });
  await app.ready();
});

const openCookieOf = async (slug: string): Promise<string> => {
  const res = await app.inject({ method: 'GET', url: `/d/${slug}` });
  const c = res.cookies.find((x: any) => x.name === 'dash_session');
  expect(c, `dash_session для ${slug}`).toBeTruthy();
  return `dash_session=${c!.value}`;
};

describe('проект без код-пароля открыт', () => {
  it('GET /d/:slug выдаёт сессию, /api/tenant/me по ней пускает к тому же тенанту', async () => {
    const cookie = await openCookieOf('otkryty');
    const probe = await app.inject({ method: 'GET', url: '/probe', headers: { cookie } });
    expect(probe.statusCode).toBe(200);
    expect(probe.json().tenantId).toBe('tid_open');
  });

  it('код задали → та же открытая сессия больше не работает', async () => {
    const cookie = await openCookieOf('otkryty');
    TENANTS.tid_open.dashboardAccessCodeHash = hashCode('5678');
    const probe = await app.inject({ method: 'GET', url: '/probe', headers: { cookie } });
    expect(probe.statusCode).toBe(401);
    TENANTS.tid_open.dashboardAccessCodeHash = null; // вернуть фикстуру
  });

  it('проект с кодом: страница cookie НЕ выдаёт, без cookie — 401 (как раньше)', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/s-kodom' });
    expect(res.statusCode).toBe(200);
    expect(res.cookies.some((x: any) => x.name === 'dash_session')).toBe(false);
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(401);
  });

  it('на паузе и удалённый без кода: cookie не выдаётся, /api/tenant/me — 401', async () => {
    for (const slug of ['na-pauze', 'udalen']) {
      const res = await app.inject({ method: 'GET', url: `/d/${slug}` });
      expect(res.cookies.some((x: any) => x.name === 'dash_session')).toBe(false);
    }
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(401);
  });

  it('открытая cookie проекта A не открывает проект B: тенант — из подписанного значения', async () => {
    const aCookie = await openCookieOf('otkryty');
    const probe = await app.inject({ method: 'GET', url: '/probe', headers: { cookie: aCookie } });
    expect(probe.statusCode).toBe(200);
    expect(probe.json().tenantId).toBe('tid_open'); // A, и только A
    // Подделка «tid_code:открытый_тег» без подписи сервера не аутентична — B не открыть.
    const forged = await app.inject({
      method: 'GET', url: '/probe',
      headers: { cookie: aCookie.replace('tid_open', 'tid_code') },
    });
    expect(forged.statusCode).toBe(401);
  });
});
