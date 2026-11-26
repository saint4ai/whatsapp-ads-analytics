// ТЗ этап 3, коммит 4а — экран интеграции:
//  1) GET /admin/tenants/:id/integrations — 401 без авторизации, ни одного секрета в ответе,
//     stale считается при чтении по окнам свежести §3;
//  2) «Проверить подключение» — только GET во внешние CRM (мок fetch: ни одного не-GET);
//  3) шаблон экрана §6 рендерит новую CRM-заглушку без правок UI;
//  4) переключатель записи (amocrm_writes) и «Отключить»;
//  5) неудачная проверка откатывает введённые креды, ошибки без токенов (санитайзер);
//  6) новый amo-проект: запись выключена; филиал Altegio не уходит двум проектам.

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const NOW = new Date('2026-10-23T10:00:00Z');

let statusRows: Array<{ tenantId: string; integrationId: string; state: string; lastSuccessAt: Date | null; lastError: string | null }> = [];
let tenantFixture: Record<string, unknown> = {};
let otherTenants: Array<{ name: string; altegioLocationIds: number[] }> = [];
const platformUpsert = vi.fn(async (...a: any[]) => a[0].update);
const tenantUpdate = vi.fn(async (...a: any[]) => a[0].data);
const statusUpsert = vi.fn(async (...a: any[]) => a[0].create);

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findUnique: async ({ where, select }: any) => {
        if (where.id !== 't1') return null;
        const row: Record<string, unknown> = { id: 't1', ...tenantFixture };
        return select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row;
      },
      findMany: async () => otherTenants,
      update: (...a: any[]) => tenantUpdate(...a),
    },
    integrationStatus: {
      findMany: async () => statusRows.map((r) => ({ ...r })),
      upsert: (...a: any[]) => statusUpsert(...a),
    },
    instance: { count: async () => 2 },
    webhookConfig: {
      findFirst: async () => null,
      create: async ({ data }: any) => ({ id: 'wh1', ...data }),
    },
    platformSettings: {
      // Платформенные креды Altegio заданы (шифрованные) — иначе проверка честно отвечает
      // «не настроены» и до fetch дело не доходит.
      findUnique: async () => ({ altegioPartnerTokenEnc: encrypt('partner-token-123'), altegioUserTokenEnc: encrypt('user-token-123'), updatedAt: NOW }),
      upsert: (...a: any[]) => platformUpsert(...a),
    },
  },
}));

vi.mock('../lib/net-guard.ts', () => ({ assertPublicUrl: async () => {} }));

vi.mock('../handlers/admin.ts', () => ({
  requireAuth: (req: any, reply: any) => {
    if (req.headers['x-admin'] !== '1') { reply.code(401).send({ error: 'unauthorized' }); return false; }
    return true;
  },
}));

import { encrypt, decrypt } from '../lib/crypto.ts';

beforeEach(() => {
  statusRows = [];
  otherTenants = [];
  tenantUpdate.mockClear();
  statusUpsert.mockClear();
  platformUpsert.mockClear();
  tenantFixture = {
    slug: 'test', name: 'Тест', updatedAt: NOW,
    crmType: 'altegio',
    altegioLocationIds: [11],
    amoSubdomain: 'test.amocrm.ru',
    amoAccessTokenEnc: encrypt('amo-long-token-plaintext'),
    amoTokenExpiresAt: new Date('2035-01-01T00:00:00Z'),
    bitrixWebhookUrlEnc: encrypt('https://portal.example.com/rest/1/webh0oktok/'),
    fbAdAccounts: ['act_1'],
    capiPixelId: '111',
  };
});

let app: FastifyInstance;
beforeAll(async () => {
  const { registerTenantAdmin } = await import('../handlers/tenant-admin.ts');
  app = Fastify();
  await app.register(registerTenantAdmin);
  await app.ready();
});

const getItems = async () => {
  const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/integrations', headers: { 'x-admin': '1' } });
  return res.json().items;
};

// ── 1. GET /admin/tenants/:id/integrations ────────────────────────────────────────

describe('GET /admin/tenants/:id/integrations', () => {
  it('без авторизации → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/integrations' });
    expect(res.statusCode).toBe(401);
  });

  it('в ответе нет ни одного значения секрета', async () => {
    const items = await getItems();
    const raw = JSON.stringify(items);
    expect(raw).not.toContain('amo-long-token-plaintext');
    expect(raw).not.toContain('https://portal.example.com');
    for (const item of items) {
      for (const f of item.fields ?? []) expect(f).not.toHaveProperty('value');
      for (const s of Object.values(item.secrets ?? {})) {
        expect(Object.keys(s as object).sort()).toEqual(['at', 'set']); // только флаг и дата
      }
    }
  });

  it('connected — по тем же фактам, что видны в карточке тенанта', async () => {
    const items = await getItems();
    const by = (id: string) => items.find((i: any) => i.id === id);
    expect(by('altegio')?.connected).toBe(true);
    expect(by('amocrm')?.connected).toBe(true);
    expect(by('bitrix24')?.connected).toBe(true);
    expect(by('whatsapp')?.connected).toBe(true);   // instance.count = 2
    expect(by('meta_ads')?.connected).toBe(true);
    expect(by('meta_capi')?.connected).toBe(true);
    expect(by('google_ads')?.connected).toBe(false);
    expect(by('tiktok_ads')?.connected).toBe(false);
  });

  it('stale считается при чтении: успех 10 мин назад → ok, 40 мин назад (Altegio) → stale, ошибка → error, нет строки → off', async () => {
    const check = async () => {
      const items = await getItems();
      return (id: string) => items.find((i: any) => i.id === id)?.status?.state;
    };
    statusRows = [{ tenantId: 't1', integrationId: 'altegio', state: 'ok', lastSuccessAt: new Date(Date.now() - 10 * 60_000), lastError: null }];
    expect((await check())('altegio')).toBe('ok');

    statusRows = [{ tenantId: 't1', integrationId: 'altegio', state: 'ok', lastSuccessAt: new Date(Date.now() - 40 * 60_000), lastError: null }];
    expect((await check())('altegio')).toBe('stale'); // окно Altegio 30 мин (§3)

    statusRows = [{ tenantId: 't1', integrationId: 'bitrix24', state: 'error', lastSuccessAt: new Date(Date.now() - 10 * 60_000), lastError: 'токен истёк' }];
    const items = await getItems();
    const bx = items.find((i: any) => i.id === 'bitrix24');
    expect(bx.status.state).toBe('error');
    expect(bx.status.lastError).toBe('токен истёк');

    statusRows = [];
    expect((await check())('altegio')).toBe('off');
  });

  it('«Вебхуков» в ответе нет; интеграции без шаблонного экрана ведут в свою прежнюю вкладку (legacyTab)', async () => {
    const items = await getItems();
    expect(items.map((i: any) => i.id)).not.toContain('webhooks');
    const by = (id: string) => items.find((i: any) => i.id === id);
    expect(by('whatsapp').legacyTab).toBe('whatsapp');
    expect(by('meta_ads').legacyTab).toBe('fb');
    for (const id of ['altegio', 'amocrm', 'bitrix24']) expect(by(id).legacyTab, id).toBeUndefined();
  });

  it('токены Altegio платформы: у секрета только «задан» и дата, самих токенов в ответе нет', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/t1/integrations', headers: { 'x-admin': '1' } });
    expect(res.body).not.toContain('partner-token-123');
    expect(res.body).not.toContain('user-token-123');
    const altegio = res.json().items.find((i: any) => i.id === 'altegio');
    expect(altegio.secrets.partnerToken).toEqual({ set: true, at: NOW.toISOString() });
    expect(altegio.secrets.userToken).toEqual({ set: true, at: NOW.toISOString() });
  });

  it('несуществующий проект → 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/tenants/nope/integrations', headers: { 'x-admin': '1' } });
    expect(res.statusCode).toBe(404);
  });

  it('после «Отключить» (state off, успех в прошлом) статус off, а не stale', async () => {
    statusRows = [{ tenantId: 't1', integrationId: 'altegio', state: 'off', lastSuccessAt: new Date(Date.now() - 5 * 3600_000), lastError: null }];
    const altegio = (await getItems()).find((i: any) => i.id === 'altegio');
    expect(altegio.status.state).toBe('off');
  });

  it('«Запись в amoCRM» (§10 п.1): без строки — как сейчас (подключён → включено); строка off → выключено', async () => {
    expect((await getItems()).find((i: any) => i.id === 'amocrm')?.writesEnabled).toBe(true);
    statusRows = [{ tenantId: 't1', integrationId: 'amocrm_writes', state: 'off', lastSuccessAt: null, lastError: null }];
    expect((await getItems()).find((i: any) => i.id === 'amocrm')?.writesEnabled).toBe(false);
  });
});

// ── 2. «Проверить подключение» — только GET к CRM ─────────────────────────────────

describe('POST /admin/tenants/:id/integrations/:key/test — только GET', () => {
  const calls: Array<{ method: string; url: string }> = [];

  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: any, init: any = {}) => {
      const u = String(url);
      calls.push({ method: String(init?.method ?? 'GET').toUpperCase(), url: u });
      const j = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
      if (u.includes('alteg.io')) {
        // Пагинированный ответ Altegio: meta вложена ВНУТРИ data (альтернатива — пустая последняя страница).
        if (u.includes('/appointments')) return j({ success: true, data: { data: [{ id: 1 }, { id: 2 }], meta: [{ total: 2, page_count: 1 }] } });
        return j({ success: true, data: [{ id: 11, title: 'Филиал' }] });
      }
      if (u.includes('amocrm')) {
        if (u.includes('/api/v4/account')) return j({ id: 1, name: 'TestAmo' });
        return j({ _embedded: { pipelines: [{ id: 10, name: 'Продажи', _embedded: { statuses: [{ id: 142, name: 'Успешно', type: 1, sort: 100 }] } }] } });
      }
      if (u.includes('crm.status.list')) return j({ result: [{ STATUS_ID: 'C1_NEW', NAME: 'Новая', SORT: 10 }, { STATUS_ID: 'C1_WON', NAME: 'Выигрыш', SORT: 110, SEMANTICS: 'S' }] });
      if (u.includes('crm.dealcategory.list')) return j({ result: [] });
      return j({ result: [{ ID: '1' }], total: 1 }); // bitrix crm.deal.list и прочее
    }));
  });

  const run = (key: string) => app.inject({
    method: 'POST', url: `/admin/tenants/t1/integrations/${key}/test`,
    headers: { 'x-admin': '1' }, payload: { fields: {} },
  });

  it('Altegio: филиалы и записи за 7 дней, ни одного не-GET', async () => {
    const r = (await run('altegio')).json();
    expect(r.ok).toBe(true);
    expect(r.summary.ru).toContain('филиалов: 1');
    expect(r.summary.ru).toContain('записей за 7 дней: 2');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('amoCRM: аккаунт и воронки, ни одного не-GET', async () => {
    const r = (await run('amocrm')).json();
    expect(r.ok).toBe(true);
    expect(r.summary.ru).toContain('TestAmo');
    expect(r.summary.ru).toContain('воронок: 1');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('Bitrix24: воронки, ни одного не-GET', async () => {
    const r = (await run('bitrix24')).json();
    expect(r.ok).toBe(true);
    expect(r.summary.ru).toContain('воронок: 1');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('Bitrix: проверка не прошла → введённый вебхук откатывается, токена вебхука нет в ответе', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: any) => {
      throw new Error(`connect ECONNREFUSED ${String(url)}`); // в тексте — адрес с токеном вебхука
    }));
    const oldEnc = tenantFixture.bitrixWebhookUrlEnc;
    const res = await app.inject({
      method: 'POST', url: '/admin/tenants/t1/integrations/bitrix24/test', headers: { 'x-admin': '1' },
      payload: { fields: { webhookUrl: 'https://portal.example.com/rest/2/newsecret999/' } },
    });
    const r = res.json();
    expect(r.ok).toBe(false);
    expect(res.body).not.toContain('newsecret999');
    expect(tenantUpdate).toHaveBeenCalledTimes(2);
    expect(tenantUpdate.mock.calls[0][0].data.bitrixWebhookUrlEnc).not.toBe(oldEnc);   // сохранили для проверки
    expect(tenantUpdate.mock.calls[1][0].data.bitrixWebhookUrlEnc).toBe(oldEnc);       // откатили к прежнему
    expect(tenantUpdate.mock.calls[0][0].data).not.toHaveProperty('crmType');          // источник не переключали
  });

  it('Bitrix: проверка прошла → новый вебхук остаётся, откатов нет, источник записей не тронут', async () => {
    const res = await app.inject({
      method: 'POST', url: '/admin/tenants/t1/integrations/bitrix24/test', headers: { 'x-admin': '1' },
      payload: { fields: { webhookUrl: 'https://portal.example.com/rest/2/goodsecret1/' } },
    });
    expect(res.json().ok).toBe(true);
    expect(tenantUpdate).toHaveBeenCalledTimes(1);
    expect(tenantUpdate.mock.calls[0][0].data).not.toHaveProperty('crmType');
  });

  it('Altegio: токены платформы не прошли проверку (403) → прежние токены возвращены', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ success: false, meta: { message: 'No access' } }) })));
    const res = await app.inject({
      method: 'POST', url: '/admin/tenants/t1/integrations/altegio/test', headers: { 'x-admin': '1' },
      payload: { fields: { partnerToken: 'typo-partner-777', userToken: 'typo-user-777' } },
    });
    expect(res.json().ok).toBe(false);
    expect(res.body).not.toContain('typo-partner-777');
    expect(platformUpsert).toHaveBeenCalledTimes(2);
    const restored = platformUpsert.mock.calls[1][0].update;
    expect(decrypt(restored.altegioPartnerTokenEnc)).toBe('partner-token-123');
    expect(decrypt(restored.altegioUserTokenEnc)).toBe('user-token-123');
  });

  it('amoCRM: OAuth-тройка без токена заранее не проверяется — подсказка «Войти в amoCRM», в базу ничего не пишется', async () => {
    const res = await app.inject({
      method: 'POST', url: '/admin/tenants/t1/integrations/amocrm/test', headers: { 'x-admin': '1' },
      payload: { fields: { subdomain: 'new.amocrm.ru', integrationId: 'abc', clientSecret: 'x'.repeat(30) } },
    });
    const r = res.json();
    expect(r.ok).toBe(false);
    expect(r.hint).toContain('Войти в amoCRM');
    expect(tenantUpdate).not.toHaveBeenCalled();
    expect(calls.length).toBe(0);
  });

  it('проверка несуществующего проекта → 404', async () => {
    const res = await app.inject({ method: 'POST', url: '/admin/tenants/nope/integrations/altegio/test', headers: { 'x-admin': '1' }, payload: { fields: {} } });
    expect(res.statusCode).toBe(404);
  });

  it('rate limit: 7-я проверка за минуту → 429 (ТЗ §8)', async () => {
    let last = 0;
    for (let i = 0; i < 7; i++) last = (await run('telegram_alerts')).statusCode; // test-заглушка, без fetch
    expect(last).toBe(429);
  });
});

// ── 3. Запись и отключение ────────────────────────────────────────────────────────

describe('PUT writes / DELETE отключение', () => {
  it('«Запись в amoCRM» off → строка amocrm_writes со state off', async () => {
    const res = await app.inject({ method: 'PUT', url: '/admin/tenants/t1/integrations/amocrm/writes', headers: { 'x-admin': '1' }, payload: { enabled: false } });
    expect(res.statusCode).toBe(200);
    const arg = statusUpsert.mock.calls[0][0];
    expect(arg.where.tenantId_integrationId).toEqual({ tenantId: 't1', integrationId: 'amocrm_writes' });
    expect(arg.create.state).toBe('off');
  });

  it('«Отключить» Bitrix: вебхук очищен, история (crmType) не тронута, статус → off', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/admin/tenants/t1/integrations/bitrix24', headers: { 'x-admin': '1' } });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate).toHaveBeenCalledWith({ where: { id: 't1' }, data: { bitrixWebhookUrlEnc: null, bitrixDomain: null } });
    const arg = statusUpsert.mock.calls[0][0];
    expect(arg.create.state).toBe('off');
  });
});

describe('POST /admin/tenants/:id/integrations/:key — сохранение', () => {
  const save = (key: string, fields: Record<string, unknown>) => app.inject({
    method: 'POST', url: `/admin/tenants/t1/integrations/${key}`, headers: { 'x-admin': '1' }, payload: { fields },
  });
  const writesRow = () => statusUpsert.mock.calls.map((c) => c[0]).find((a) => a.where.tenantId_integrationId.integrationId === 'amocrm_writes');

  it('новый amo-проект (токена и ключей ещё нет): строка «запись выключена» создаётся до сохранения кредов', async () => {
    tenantFixture = { ...tenantFixture, amoAccessTokenEnc: null, amoClientSecretEnc: null };
    const res = await save('amocrm', { subdomain: 'new.amocrm.ru', token: 'x'.repeat(30) });
    expect(res.statusCode).toBe(200);
    const row = writesRow();
    expect(row.create.state).toBe('off');
    expect(row.update).toEqual({});   // уже сделанный выбор админа не перетирается
  });

  it('уже подключённый amo-проект: переключатель записи не трогается', async () => {
    const res = await save('amocrm', { subdomain: 'test.amocrm.ru', token: 'y'.repeat(30) });
    expect(res.statusCode).toBe(200);
    expect(writesRow()).toBeUndefined();
  });

  it('Altegio: филиал, уже привязанный к другому проекту, не уходит второму', async () => {
    otherTenants = [{ name: 'Салон Соседа', altegioLocationIds: [11, 12] }];
    const res = await save('altegio', { locationIds: [11] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('Салон Соседа');
    expect(tenantUpdate).not.toHaveBeenCalled();
  });

  it('Altegio: свободные филиалы привязываются', async () => {
    otherTenants = [{ name: 'Салон Соседа', altegioLocationIds: [99] }];
    const res = await save('altegio', { locationIds: [11, 12] });
    expect(res.statusCode).toBe(200);
    expect(tenantUpdate.mock.calls[0][0].data.altegioLocationIds).toEqual([11, 12]);
  });

  it('Bitrix: вебхук уже задан, поле пустое → 200 без перезаписи вебхука (только источник воронки)', async () => {
    tenantFixture = { ...tenantFixture, bitrixWebhookUrlEnc: encrypt('https://x.bitrix24.kz/rest/1/abc/'), bitrixDomain: 'x.bitrix24.kz' };
    const res = await save('bitrix24', {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, unchanged: true, domain: 'x.bitrix24.kz' });
    expect(tenantUpdate).toHaveBeenCalledWith({ where: { id: 't1' }, data: { crmType: 'bitrix24' } });
  });

  it('Bitrix: вебхука нет и поле пустое → 400 «Вставьте адрес»', async () => {
    tenantFixture = { ...tenantFixture, bitrixWebhookUrlEnc: null };
    const res = await save('bitrix24', {});
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('Вставьте адрес');
  });

  it('интеграция без шаблонного экрана (WhatsApp) → 400 с отсылкой в её вкладку', async () => {
    const res = await save('whatsapp', {});
    expect(res.statusCode).toBe(400);
  });

  it('несуществующий проект → 404; без авторизации → 401', async () => {
    const miss = await app.inject({ method: 'POST', url: '/admin/tenants/nope/integrations/altegio', headers: { 'x-admin': '1' }, payload: { fields: {} } });
    expect(miss.statusCode).toBe(404);
    const anon = await app.inject({ method: 'POST', url: '/admin/tenants/t1/integrations/altegio', payload: { fields: {} } });
    expect(anon.statusCode).toBe(401);
  });
});

// ── 4. Шаблон §6: новая CRM-заглушка без правок UI ────────────────────────────────

describe('шаблон экрана интеграции (tenants.html)', () => {
  it('inline-скрипт tenants.html синтаксически валиден (регресс AGENTS §1: потерянная скобка молча убивает рендер)', async () => {
    const fs = await import('node:fs');
    const html = fs.readFileSync(new URL('../../public/tenants.html', import.meta.url), 'utf8');
    // Все inline-скрипты страницы: в <head> короткий скрипт темы, основной в конце <body>.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const script of scripts) expect(() => new Function(script)).not.toThrow();
  });

  it('рендерит экран из фейковой записи каталога — без правок UI', async () => {
    const { registerIntegration } = await import('./catalog.ts');
    registerIntegration({
      id: 'fake_crm',
      category: 'crm',
      name: { ru: 'Фейк CRM', kk: 'Фейк CRM' },
      logo: null,
      available: true,
      gives: ['leads', 'stages'],
      auth: 'own_token',
      fields: [{ key: 'token', type: 'secret', required: true, label: { ru: 'Токен', kk: 'Токен' } }],
      steps: { ru: ['шаг 1', 'шаг 2', 'шаг 3'], kk: ['к1', 'к2', 'к3'] },
      writes: null,
      test: async () => ({ ok: true, summary: { ru: 'ок', kk: 'ок' } }),
      status: async () => ({ state: 'unknown' }),
    });
    // Данные экрана приходят из каталога через GET /integrations — заглушка там есть:
    const fake = (await getItems()).find((i: any) => i.id === 'fake_crm');
    expect(fake).toBeTruthy();
    expect(fake.connected).toBe(false);

    // Фронт: извлекаем шаблонный блок из tenants.html и рендерим его на фейковой записи.
    const fs = await import('node:fs');
    const html = fs.readFileSync(new URL('../../public/tenants.html', import.meta.url), 'utf8');
    const begin = html.indexOf('// ── INT-TEMPLATE BEGIN');
    const end = html.indexOf('// ── INT-TEMPLATE END');
    expect(begin).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(begin);
    const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c] as string));
    const render = new Function('esc', `${html.slice(begin, end)}; return integrationScreenHtml;`)(esc);
    const out = render(fake, { connected: false, status: { state: 'off', lastSuccessAt: null }, values: {}, secrets: {} });
    expect(out).toContain('Фейк CRM');
    expect(out).toContain('шаг 1');
    expect(out).toContain('Только чтение');
    expect(out).toContain('data-fkey="token"'); // поле секрета отрисовано по FieldDef
    expect(out).toContain('Не подключено');      // пилюля статуса
  });
});
