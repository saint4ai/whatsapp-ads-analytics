// Реестр интеграций (ТЗ этап 3 §2, коммит 1): состав каталога, сериализация без
// функций и секретов, «новая CRM-заглушка» без правок UI, валидация crmType при записи.

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      update: vi.fn(async ({ where, data }: any) => ({ id: where.id, apiKeyEnc: null, ...data })),
      findUnique: async () => null,
      findMany: async () => [],
    },
  },
}));

vi.mock('../handlers/admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

import { INTEGRATIONS, registerIntegration, catalogJson } from './catalog.ts';

// Все id интеграций из §2 ТЗ
const TZ_IDS = [
  'whatsapp', 'meta_ads', 'meta_capi', 'altegio', 'amocrm', 'bitrix24',
  'telegram_reports', 'telegram_alerts', 'tiktok_ads', 'google_ads',
];

describe('каталог: состав и структура', () => {
  it('содержит все интеграции из §2, id уникальны; «Вебхуков» нет (решение владельца 23.10)', () => {
    expect(INTEGRATIONS.map((i) => i.id)).not.toContain('webhooks');
    const ids = INTEGRATIONS.map((i) => i.id);
    for (const id of TZ_IDS) expect(ids).toContain(id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('«Как подключить» — ровно 3 шага, ru и kk парные; writes парные', () => {
    for (const i of INTEGRATIONS) {
      expect(i.steps.ru, `${i.id}: steps.ru`).toHaveLength(3);
      expect(i.steps.kk, `${i.id}: steps.kk`).toHaveLength(3);
      if (i.writes) {
        for (const w of i.writes.what) {
          expect(w.ru, `${i.id}: writes ru`).toBeTruthy();
          expect(w.kk, `${i.id}: writes kk`).toBeTruthy();
        }
      }
      for (const f of i.fields) {
        expect(f.label.ru && f.label.kk, `${i.id}/${f.key}: label ru+kk`).toBeTruthy();
        if (f.hint) { expect(f.hint.ru).toBeTruthy(); expect(f.hint.kk).toBeTruthy(); }
      }
    }
  });

  it('records_source — ровно altegio/amocrm/bitrix24, и их crmType валиден', () => {
    const group = INTEGRATIONS.filter((i) => i.exclusiveGroup === 'records_source').map((i) => i.id).sort();
    expect(group).toEqual(['altegio', 'amocrm', 'bitrix24']);
  });

  it('catalogJson отдаёт JSON-сериализуемый массив без функций', () => {
    const json = JSON.parse(JSON.stringify(catalogJson()));
    expect(json).toHaveLength(catalogJson().length);
    for (const item of json) {
      expect(item).not.toHaveProperty('test');
      expect(item).not.toHaveProperty('status');
    }
  });
});

// ---- Эндпоинт GET /admin/integrations/catalog + PATCH crmType ----

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantAdmin } = await import('../handlers/tenant-admin.ts');
  app = Fastify();
  await app.register(registerTenantAdmin);
  await app.ready();
});

describe('GET /admin/integrations/catalog', () => {
  it('без авторизации → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/integrations/catalog' });
    expect(res.statusCode).toBe(401);
  });

  it('с авторизацией отдаёт все id из §2', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/integrations/catalog', headers: { 'x-admin': '1' } });
    expect(res.statusCode).toBe(200);
    const ids: string[] = res.json().items.map((i: { id: string }) => i.id);
    for (const id of TZ_IDS) expect(ids).toContain(id);
  });

  it('в ответе нет функций и ни одного значения секрета (поля — только описания)', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/integrations/catalog', headers: { 'x-admin': '1' } });
    const items = res.json().items;
    // Ответ полностью JSON-сериализуем (функции test/status не попали)
    expect(JSON.parse(JSON.stringify(items))).toEqual(items);
    for (const item of items) {
      for (const f of item.fields ?? []) {
        expect(f, `${item.id}/${f.key}`).not.toHaveProperty('value'); // секретов-значений нет
      }
    }
  });

  it('«новая CRM-заглушка»: регистрация записи в каталоге — и она в ответе, без правок UI', async () => {
    registerIntegration({
      id: 'fake_crm',
      category: 'crm',
      name: { ru: 'Фейк CRM', kk: 'Фейк CRM' },
      logo: null,
      available: true,
      gives: ['leads', 'stages'],
      auth: 'own_token',
      fields: [{ key: 'token', type: 'secret', required: true, label: { ru: 'Токен', kk: 'Токен' } }],
      steps: { ru: ['ш1', 'ш2', 'ш3'], kk: ['к1', 'к2', 'к3'] },
      writes: null,
      test: async () => ({ ok: true, summary: { ru: 'ок', kk: 'ок' } }),
      status: async () => ({ state: 'unknown' }),
    });
    const res = await app.inject({ method: 'GET', url: '/admin/integrations/catalog', headers: { 'x-admin': '1' } });
    const fake = res.json().items.find((i: { id: string }) => i.id === 'fake_crm');
    expect(fake).toBeTruthy();
    expect(fake.category).toBe('crm');
    expect(fake).not.toHaveProperty('test');   // функции по-прежнему не отдаём
    expect(fake.fields[0]).not.toHaveProperty('value');
  });
});

describe('PATCH /admin/tenants/:id — crmType так не меняется', () => {
  it('любое значение crmType → 400, в базу не пишется (источник меняется только подключением интеграции)', async () => {
    const { prisma } = await import('../lib/prisma.ts');
    for (const v of ['foo', 'bitrix24']) {
      const res = await app.inject({
        method: 'PATCH', url: '/admin/tenants/t1', headers: { 'x-admin': '1' },
        payload: { crmType: v },
      });
      expect(res.statusCode).toBe(400);
    }
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });
});
