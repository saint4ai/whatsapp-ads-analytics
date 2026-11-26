// Создание проекта: ссылка из названия (кириллица и казахские буквы → латиница, -2/-3 при занятой),
// ошибки окна «Новый проект» только по-русски (причина и что делать), вход в админку при 429.

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { slugFromName } from '../lib/slug.ts';

let taken: Set<string>;
const created: Array<Record<string, any>> = [];
let failCreateOnce: { code: string } | null = null;

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where }: any) => (where.slug && taken.has(where.slug) ? { id: 'x', slug: where.slug } : null),
      create: async ({ data }: any) => {
        if (failCreateOnce) { const e = Object.assign(new Error('unique'), failCreateOnce); failCreateOnce = null; taken.add(data.slug); throw e; }
        taken.add(data.slug);
        const row = { id: 't_' + created.length, apiKeyEnc: null, active: true, deletedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
        created.push(row);
        return row;
      },
    },
  },
}));

vi.mock('../lib/config.ts', () => ({
  config: {
    SESSION_SECRET: 'test-session-secret-0123456789abcdef', COOKIE_NAME: 'orbita_admin', ADMIN_PASSWORD: 'correct-horse-battery',
    APPS_SCRIPT_API_KEY: 'legacy-key-123456', DEFAULT_TENANT_ID: 'tenant_orbita', NODE_ENV: 'test', LOG_LEVEL: 'info',
    WEBHOOK_PUBLIC_URL: 'http://microservice:3010', PUBLIC_BASE_URL: 'http://x.test',
  },
  publicBase: () => 'http://x.test',
  adminBase: () => 'http://x.test',
}));
vi.mock('../services/evolution-client.ts', () => ({ evolution: {}, mapState: (s: any) => String(s), classifyDisconnect: () => null }));
vi.mock('../services/instance-cleanup.ts', () => ({ unlinkActiveByPhone: async () => ({}), hardUnlink: async () => ({}), instancesToRetireOnConnect: () => [] }));
vi.mock('../services/amocrm-client.ts', () => ({ fetchAmoPipelines: async () => [] }));
vi.mock('../jobs/cohort-scheduler.ts', () => ({ createCohortNow: async () => ({}) }));
vi.mock('../services/registrations.ts', () => ({ listRecentRegistrations: async () => [], findRegistrationByPhone: async () => ({ found: false }) }));
vi.mock('./webhook.ts', () => ({ handleEvent: async () => ({}), webhookCallbackUrl: (b: string) => b + '/webhook' }));

let app: FastifyInstance;
let cookieValue = '';
beforeAll(async () => {
  const { registerAdmin } = await import('./admin.ts');
  const { registerTenantAdmin } = await import('./tenant-admin.ts');
  app = Fastify();
  await app.register(cookie, { secret: 'test-session-secret-0123456789abcdef' });
  await app.register(rateLimit, { global: false });
  // тот же обработчик 4xx, что в server.ts: клиенту уходит { error: сообщение }
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const sc = err.statusCode;
    return reply.code(sc && sc >= 400 && sc < 500 ? sc : 500).send({ error: err.message || 'bad request' });
  });
  await registerAdmin(app);
  await registerTenantAdmin(app);
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/admin/login', payload: { password: 'correct-horse-battery' }, remoteAddress: '10.0.0.1' });
  cookieValue = String(login.headers['set-cookie']).split(';')[0];
});
beforeEach(() => { taken = new Set(); created.length = 0; failCreateOnce = null; });

const create = (payload: unknown) => app.inject({ method: 'POST', url: '/admin/tenants', headers: { cookie: cookieValue }, payload: payload as any });

describe('slugFromName', () => {
  it('русский: «Мир детства» → mir-detstva', () => {
    expect(slugFromName('Мир детства')).toBe('mir-detstva');
    expect(slugFromName('Детский центр «Звёздочка»')).toBe('detskiy-tsentr-zvyozdochka');
    expect(slugFromName('Щука & Ёж')).toBe('shchuka-yozh');
  });
  it('казахские буквы: Ә Ғ Қ Ң Ө Ұ Ү Һ І', () => {
    expect(slugFromName('Әлем Ғылым Қала Аңсар Өнер Ұлт Үй Һәм Іс')).toBe('alem-gylym-kala-ansar-oner-ult-uy-ham-is');
    expect(slugFromName('ҚАЗАҚСТАН ҰЛТТЫҚ')).toBe('kazakstan-ulttyk');
  });
  it('латиница и цифры сохраняются, дефисы не повторяются и не торчат по краям', () => {
    expect(slugFromName('  Quantum   Fitness--Club 2 ')).toBe('quantum-fitness-club-2');
  });
  it('не длиннее 40 символов и без дефиса на конце', () => {
    const s = slugFromName('Очень длинное название детского развивающего центра в Алматы');
    expect(s.length).toBeLessThanOrEqual(40);
    expect(s).not.toMatch(/-$/);
    expect(s.startsWith('ochen-dlinnoe-nazvanie-detskogo')).toBe(true);
  });
  it('нет ни букв, ни цифр → пусто', () => {
    expect(slugFromName('***')).toBe('');
  });
});

describe('POST /admin/tenants', () => {
  it('«Мир детства» создаётся со ссылкой mir-detstva', async () => {
    const res = await create({ name: 'Мир детства' });
    expect(res.statusCode).toBe(200);
    expect(res.json().tenant.slug).toBe('mir-detstva');
    expect(created[0].slug).toBe('mir-detstva');
  });

  it('казахское название', async () => {
    const res = await create({ name: 'Қазақстан Ұлттық Әліпби' });
    expect(res.json().tenant.slug).toBe('kazakstan-ulttyk-alipbi');
  });

  it('повтор: -2, затем -3', async () => {
    expect((await create({ name: 'Мир детства' })).json().tenant.slug).toBe('mir-detstva');
    expect((await create({ name: 'Мир детства' })).json().tenant.slug).toBe('mir-detstva-2');
    expect((await create({ name: 'Мир детства' })).json().tenant.slug).toBe('mir-detstva-3');
  });

  it('ссылка набрана руками и занята: ошибка по-русски, ссылку не меняем молча', async () => {
    taken.add('mir-detstva');
    const res = await create({ name: 'Мир детства', slug: 'mir-detstva' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('Ссылка mir-detstva уже занята. Впишите другую латиницей');
    expect(created).toHaveLength(0);
  });

  it('служебные адреса (help, wa, d…) ссылкой проекта не становятся', async () => {
    const typed = await create({ name: 'Справка', slug: 'help' });
    expect(typed.statusCode).toBe(400);
    expect(typed.json().error).toBe('Ссылка help занята служебным адресом. Впишите другую латиницей');
    expect((await create({ name: 'Help' })).json().tenant.slug).toBe('help-2');
    expect(created.map((t) => t.slug)).toEqual(['help-2']);
  });

  it('гонка: уникальный индекс отбил создание → берём следующую свободную', async () => {
    failCreateOnce = { code: 'P2002' };
    const res = await create({ name: 'Мир детства' });
    expect(res.statusCode).toBe(200);
    expect(res.json().tenant.slug).toBe('mir-detstva-2');
  });

  it('все ошибки по-русски: причина и что делать, без «HTTP», «bad request», «slug»', async () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ name: '' }, /Впишите название/],
      [{}, /Впишите название/],
      [{ name: 'x'.repeat(101) }, /длиннее 100 символов/],
      [{ name: '***' }, /Из названия не получилось собрать ссылку.*латиницей/],
      [{ name: 'Проект', slug: 'мама' }, /только из латинских букв, цифр и дефиса/],
      [{ name: 'Проект', slug: 'a' }, /слишком короткая/],
      [{ name: 'Проект', slug: 'a'.repeat(51) }, /длиннее 50 символов/],
    ];
    for (const [payload, re] of cases) {
      const res = await create(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      const err = res.json().error as string;
      expect(err).toMatch(re);
      expect(err).not.toMatch(/HTTP|bad request|slug|valid|explicitly/i);
    }
    expect(created).toHaveLength(0);
  });
});

describe('POST /admin/login: 429', () => {
  it('после 5 неверных попыток: «Слишком много попыток. Подождите N мин», а не «неверный пароль»', async () => {
    const attempt = () => app.inject({ method: 'POST', url: '/admin/login', payload: { password: 'wrong' }, remoteAddress: '10.9.9.9' });
    for (let i = 0; i < 5; i++) expect((await attempt()).statusCode).toBe(401);
    const res = await attempt();
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatch(/^Слишком много попыток\. Подождите \d+ мин$/);
    expect(res.json().error).toContain('15 мин');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });
});
