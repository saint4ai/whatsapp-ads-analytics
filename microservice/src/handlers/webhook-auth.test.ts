// SEC: /webhook без аутентификации — фейковое messages.upsert/qrcode.updated пишется в любого
// тенанта, если запрос дошёл до сервиса (из docker-сети или при дрейфе конфига Caddy).
// WEBHOOK_SECRET (shadow-mode): задан → без секрета 401, с секретом (заголовок или путь) → 200;
// не задан → прежнее поведение (200), выкат ничего не ломает.

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    eventLog: { create: async () => ({}), deleteMany: async () => ({ count: 0 }), findMany: async () => [] },
    instance: { findUnique: async () => null },
  },
}));
vi.mock('../services/telegram.ts', () => ({ notifyAllSubscribers: async () => ({}), isTelegramConfigured: () => false }));
vi.mock('../services/evolution-client.ts', () => ({ evolution: {}, mapState: (s: any) => String(s), classifyDisconnect: () => null }));

async function buildApp(env: Record<string, string | undefined>): Promise<FastifyInstance> {
  vi.resetModules();
  vi.doMock('../lib/config.ts', () => ({
    config: {
      WEBHOOK_SECRET: env.WEBHOOK_SECRET,
      WEBHOOK_PUBLIC_URL: 'http://microservice:3010',
      PUBLIC_BASE_URL: 'http://x.test',
      DEFAULT_TENANT_ID: 'tenant_orbita',
      LOG_LEVEL: 'info',
    },
  }));
  const { registerWebhook } = await import('./webhook.ts');
  const app = Fastify();
  await app.register(registerWebhook);
  await app.ready();
  return app;
}

const payload = { event: 'messages.upsert', instance: 'ghost_instance', data: {} };

describe('gate /webhook по WEBHOOK_SECRET', () => {
  it('секрет задан: без секрета → 401', async () => {
    const app = await buildApp({ WEBHOOK_SECRET: 'test-secret-1234567890' });
    expect((await app.inject({ method: 'POST', url: '/webhook', payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/webhook/messages.upsert', payload })).statusCode).toBe(401);
  });

  it('секрет задан: заголовок x-webhook-secret → 200', async () => {
    const app = await buildApp({ WEBHOOK_SECRET: 'test-secret-1234567890' });
    const res = await app.inject({ method: 'POST', url: '/webhook', payload, headers: { 'x-webhook-secret': 'test-secret-1234567890' } });
    expect(res.statusCode).toBe(200);
  });

  it('секрет задан: секрет в пути /webhook/<secret> и /webhook/<event>/<secret> → 200; неверный → 401', async () => {
    const app = await buildApp({ WEBHOOK_SECRET: 'test-secret-1234567890' });
    expect((await app.inject({ method: 'POST', url: '/webhook/test-secret-1234567890', payload })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/webhook/messages.upsert/test-secret-1234567890', payload })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/webhook/wrong-secret-123456789', payload })).statusCode).toBe(401);
  });

  it('shadow-mode: секрет не задан → прежнее поведение (200 без секрета)', async () => {
    const app = await buildApp({ WEBHOOK_SECRET: undefined });
    expect((await app.inject({ method: 'POST', url: '/webhook', payload })).statusCode).toBe(200);
  });

  it('webhookCallbackUrl подставляет секрет в URL инстанса', async () => {
    vi.doMock('../lib/config.ts', () => ({ config: { WEBHOOK_SECRET: 'test-secret-1234567890', LOG_LEVEL: 'info' } }));
    vi.resetModules();
    const mod = await import('./webhook.ts');
    expect(mod.webhookCallbackUrl('http://microservice:3010')).toBe('http://microservice:3010/webhook/test-secret-1234567890');
  });
});

// На неотпатченном коде первый тест падает: /webhook отвечал 200 без всякого секрета —
// этим фиксируется «тест падает до патча, проходит после».
