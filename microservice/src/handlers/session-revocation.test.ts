// SEC: отзыв сессий. Раньше dash_session (=tenantId) и админ-cookie (='1') не зависели от
// код-пароля/пароля: смена кода в админке НЕ выкидывала выданные на 30 дней сессии.
// Теперь значение cookie привязано к текущему хешу кода (dashSessionValue) / пароля
// (adminSessionValue) — смена секрета инвалидирует все старые cookie.

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findFirst: async ({ where }: any) => {
        const t = Object.values(tenants).find((x: any) => x.slug === where.slug
          && (where.active === undefined || x.active === where.active)
          && (where.deletedAt === null ? x.deletedAt === null : true));
        return t ?? null;
      },
      findUnique: async ({ where }: any) => (tenants as any)[where.id] ?? null,
      update: async ({ where, data }: any) => { Object.assign((tenants as any)[where.id], data); return (tenants as any)[where.id]; },
    },
  },
}));
vi.mock('../lib/config.ts', () => ({
  config: {
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    COOKIE_NAME: 'orbita_admin',
    ADMIN_PASSWORD: 'correct-horse-battery',
    APPS_SCRIPT_API_KEY: 'legacy-key-123456',
    DEFAULT_TENANT_ID: 'tenant_orbita',
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    WEBHOOK_PUBLIC_URL: 'http://microservice:3010',
    PUBLIC_BASE_URL: 'http://x.test',
  },
}));
vi.mock('../services/evolution-client.ts', () => ({ evolution: {}, mapState: (s: any) => String(s), classifyDisconnect: () => null }));
vi.mock('../services/instance-cleanup.ts', () => ({ unlinkActiveByPhone: async () => ({}), hardUnlink: async () => ({}), instancesToRetireOnConnect: () => [] }));
vi.mock('../services/amocrm-client.ts', () => ({ fetchAmoPipelines: async () => [] }));
vi.mock('../jobs/cohort-scheduler.ts', () => ({ createCohortNow: async () => ({}) }));
vi.mock('../services/registrations.ts', () => ({ listRecentRegistrations: async () => [], findRegistrationByPhone: async () => ({ found: false }) }));
vi.mock('./webhook.ts', () => ({ handleEvent: async () => ({}), webhookCallbackUrl: (b: string) => b + '/webhook' }));

import { hashCode, verifyCode } from '../lib/crypto.ts';

const tenants: Record<string, any> = {
  t1: {
    id: 't1', slug: 'acme', name: 'Acme', shortName: null,
    active: true, deletedAt: null, dashboardAccessCodeHash: hashCode('1234'),
  },
};

let app: FastifyInstance;
const adminCookie = { value: '' };
const dashCookie = { value: '' };

beforeAll(async () => {
  const { registerDashboardWeb } = await import('./dashboard-web.ts');
  const { registerAdmin, requireAuth } = await import('./admin.ts');
  const { requireTenantApiKey } = await import('../lib/tenant-context.ts');
  app = Fastify();
  await app.register(cookie, { secret: 'test-session-secret-0123456789abcdef' });
  await app.register(registerDashboardWeb);
  await app.register(registerAdmin);
  // Проба клиентского гейта: тот же requireTenantApiKey, что на /api/tenant/*
  app.get('/probe', async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    return { tenantId: ctx.tenantId };
  });
  app.get('/probe-admin', async (req, reply) => { if (!requireAuth(req, reply)) return; return { ok: true }; });
  await app.ready();
});

function cookieOf(res: any, name: string): string {
  const c = res.cookies.find((x: any) => x.name === name);
  expect(c, `set-cookie ${name}`).toBeTruthy();
  return `${c.name}=${c.value}`;
}

describe('отзыв клиентской сессии при смене код-пароля', () => {
  it('неверный код → 401; верный → cookie и доступ', async () => {
    expect((await app.inject({ method: 'POST', url: '/d/acme/login', payload: { code: '0000' } })).statusCode).toBe(401);
    const res = await app.inject({ method: 'POST', url: '/d/acme/login', payload: { code: '1234' } });
    expect(res.statusCode).toBe(200);
    dashCookie.value = cookieOf(res, 'dash_session');
    const probe = await app.inject({ method: 'GET', url: '/probe', headers: { cookie: dashCookie.value } });
    expect(probe.statusCode).toBe(200);
    expect(probe.json().tenantId).toBe('t1');
  });

  it('смена кода в админке → старая cookie больше не работает; новая — работает', async () => {
    // админ-логин для PUT dashboard-code
    const ares = await app.inject({ method: 'POST', url: '/admin/login', payload: { password: 'correct-horse-battery' } });
    expect(ares.statusCode).toBe(200);
    adminCookie.value = cookieOf(ares, 'orbita_admin');

    const put = await app.inject({
      method: 'PUT', url: '/admin/tenants/t1/dashboard-code',
      headers: { cookie: adminCookie.value }, payload: { code: '5678' },
    });
    expect(put.statusCode).toBe(200);
    expect(verifyCode('5678', tenants.t1.dashboardAccessCodeHash)).toBe(true);

    const oldProbe = await app.inject({ method: 'GET', url: '/probe', headers: { cookie: dashCookie.value } });
    expect(oldProbe.statusCode).toBe(401); // ← ДО патча: 200 (сессия жила независимо от смены кода)

    const res = await app.inject({ method: 'POST', url: '/d/acme/login', payload: { code: '5678' } });
    expect(res.statusCode).toBe(200);
    dashCookie.value = cookieOf(res, 'dash_session');
    expect((await app.inject({ method: 'GET', url: '/probe', headers: { cookie: dashCookie.value } })).statusCode).toBe(200);
  });

  it('/d/:slug с cookie другого тенанта → cookie сбрасывается', async () => {
    tenants.t2 = { ...tenants.t1, id: 't2', slug: 'other', dashboardAccessCodeHash: tenants.t1.dashboardAccessCodeHash };
    const res = await app.inject({ method: 'POST', url: '/d/other/login', payload: { code: '5678' } });
    const other = cookieOf(res, 'dash_session');
    const page = await app.inject({ method: 'GET', url: '/d/acme', headers: { cookie: other } });
    expect(page.statusCode).toBe(200);
    const cleared = page.cookies.some((c: any) => c.name === 'dash_session' && (!c.value || c.maxAge === 0));
    expect(cleared).toBe(true);
    delete tenants.t2;
  });
});

describe('отзыв админ-сессии при смене пароля', () => {
  it('легаси-значение cookie «1» (выданное старым кодом) больше не аутентично', async () => {
    const legacy = app.signCookie('1');
    const me = await app.inject({ method: 'GET', url: '/admin/me', headers: { cookie: `orbita_admin=${legacy}` } });
    expect(me.json().authenticated).toBe(false); // ← ДО патча: true
    expect((await app.inject({ method: 'GET', url: '/probe-admin', headers: { cookie: `orbita_admin=${legacy}` } })).statusCode).toBe(401);
  });

  it('верный пароль → рабочая сессия; неверный → 401', async () => {
    expect((await app.inject({ method: 'POST', url: '/admin/login', payload: { password: 'nope' } })).statusCode).toBe(401);
    const me = await app.inject({ method: 'GET', url: '/admin/me', headers: { cookie: adminCookie.value } });
    expect(me.json().authenticated).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/probe-admin', headers: { cookie: adminCookie.value } })).statusCode).toBe(200);
  });
});
