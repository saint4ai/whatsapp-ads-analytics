// «Платформа» + PWA админки (ТЗ §4 и §4a, коммиты 7 и 9): новые GET платформы без секретов,
// манифест админки через общий buildManifest, admin-sw.js без кэширования /admin/ и /api/,
// PWA-голова tenants.html и ярлык «Новый проект» (#/new).

process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(__dirname, '../../..');
const ADMIN_SW = readFileSync(path.join(root, 'microservice/public/admin-sw.js'), 'utf8');
const TENANTS_HTML = readFileSync(path.join(root, 'microservice/public/tenants.html'), 'utf8');

// Фейковые секреты: если они протекут в ответ любого нового GET — тест упадёт по вхождению строки.
const SECRET_TOKEN = 'TELEGRAM_SECRET_TOKEN_Xyz123';
const SECRET_REPORT = 'REPORT_SECRET_TOKEN_Abc456';

// Переключатели «настроен / не настроен» (имена с mock- — vitest разрешает ссылаться из factory).
const mockTg = { configured: true };
const mockReport = { configured: true };
vi.mock('../services/telegram.ts', () => ({ isTelegramConfigured: () => mockTg.configured }));
vi.mock('../services/report-bot.ts', () => ({ isReportBotConfigured: () => mockReport.configured }));

vi.mock('../lib/config.ts', () => ({
  config: {
    SESSION_SECRET: 'test-session-secret-0123456789abcdef', COOKIE_NAME: 'orbita_admin', ADMIN_PASSWORD: 'correct-horse-battery',
    APPS_SCRIPT_API_KEY: 'legacy-key-123456', DEFAULT_TENANT_ID: 'tenant_orbita', NODE_ENV: 'test', LOG_LEVEL: 'info',
    WEBHOOK_PUBLIC_URL: 'http://microservice:3010', PUBLIC_BASE_URL: 'http://x.test',
  },
  publicBase: () => 'http://x.test',
  adminBase: () => 'http://x.test',
}));

vi.mock('../services/evolution-client.ts', () => ({
  evolution: { isHealthy: async () => true },
  mapState: (s: any) => String(s),
  classifyDisconnect: () => null,
}));

const mockInstances = { total: 5, connected: 3 };
vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    instance: {
      count: async ({ where }: any) => {
        const all = mockInstances.total;
        if (where?.status === 'connected') return mockInstances.connected;
        return all;
      },
    },
    tenant: {
      findFirst: async ({ where }: any) => {
        const t = { id: 'tid_dk', name: 'Стоматологическая клиника Улыбка Алматы', shortName: 'Улыбка', active: true, deletedAt: null };
        if (where.slug !== 'radar') return null;
        if (where.active === true && !t.active) return null;
        if (where.deletedAt === null && t.deletedAt) return null;
        return { ...t };
      },
    },
  },
}));

vi.mock('../services/instance-cleanup.ts', () => ({ unlinkActiveByPhone: async () => ({}), hardUnlink: async () => ({}), instancesToRetireOnConnect: () => [] }));
vi.mock('../services/amocrm-client.ts', () => ({ fetchAmoPipelines: async () => [] }));
vi.mock('../jobs/cohort-scheduler.ts', () => ({ createCohortNow: async () => ({}) }));
vi.mock('../services/registrations.ts', () => ({ listRecentRegistrations: async () => [], findRegistrationByPhone: async () => ({ found: false }) }));
vi.mock('./webhook.ts', () => ({ handleEvent: async () => ({}), webhookCallbackUrl: (b: string) => b + '/webhook' }));

let app: FastifyInstance;
let cookieValue = '';
beforeAll(async () => {
  const { registerTenantAdmin } = await import('./tenant-admin.ts');
  const { registerDashboardWeb } = await import('./dashboard-web.ts');
  const { registerAdmin } = await import('./admin.ts');
  app = Fastify();
  await app.register(cookie, { secret: 'test-session-secret-0123456789abcdef' });
  await registerTenantAdmin(app);
  await registerDashboardWeb(app);
  await registerAdmin(app);
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/admin/login', payload: { password: 'correct-horse-battery' }, remoteAddress: '10.0.0.1' });
  cookieValue = String(login.headers['set-cookie']).split(';')[0];
});

const authed = (url: string) => app.inject({ method: 'GET', url, headers: { cookie: cookieValue } });

// ── GET /admin/platform/evolution ──
describe('GET /admin/platform/evolution', () => {
  it('без авторизации → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/platform/evolution' })).statusCode).toBe(401);
  });

  it('reachable + счётчики из instances (needsQr = не-connected), без секретов', async () => {
    const res = await authed('/admin/platform/evolution');
    expect(res.statusCode).toBe(200);
    const j = res.json();
    expect(j).toEqual({ ok: true, reachable: true, instances: { total: 5, connected: 3, needsQr: 2 } });
    expect(res.body).not.toContain(SECRET_TOKEN);
    expect(res.body).not.toContain(SECRET_REPORT);
  });
});

// ── GET /admin/platform/telegram ──
describe('GET /admin/platform/telegram', () => {
  it('без авторизации → 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/platform/telegram' })).statusCode).toBe(401);
  });

  it('только флаги «настроен», токены и chat id не утекают', async () => {
    const res = await authed('/admin/platform/telegram');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ alerts: { configured: true }, reports: { configured: true } });
    expect(res.body).not.toContain(SECRET_TOKEN);
    expect(res.body).not.toContain(SECRET_REPORT);
    expect(res.body).not.toContain('chat');
  });

  it('токен не задан → configured: false (иalerts, и reports)', async () => {
    mockTg.configured = false;
    mockReport.configured = false;
    try {
      expect((await authed('/admin/platform/telegram')).json()).toEqual({ alerts: { configured: false }, reports: { configured: false } });
    } finally {
      mockTg.configured = true;
      mockReport.configured = true;
    }
  });
});

// ── Манифест админки ──
describe('GET /manifest.webmanifest (админка)', () => {
  it('name, short_name, id, start_url, scope, theme_color, 3 иконки admin, 2 ярлыка', async () => {
    const res = await app.inject({ method: 'GET', url: '/manifest.webmanifest' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/manifest+json');
    const m = res.json();
    expect(m.name).toBe('Radar · Админка');
    expect(m.short_name).toBe('Админка');
    expect(m.id).toBe('/tenants');
    expect(m.start_url).toBe('/tenants');
    expect(m.scope).toBe('/');
    expect(m.theme_color).toBe('#1f1f1f');
    expect(m.display).toBe('standalone');
    expect(m.icons.map((i: any) => i.src)).toEqual([
      '/brand/app/admin/icon-192.png',
      '/brand/app/admin/icon-512.png',
      '/brand/app/admin/icon-512-maskable.png',
    ]);
    expect(m.icons[2].purpose).toBe('maskable');
    expect(m.shortcuts).toEqual([
      { name: 'Проблемы', url: '/tenants#/problems' },
      { name: 'Новый проект', url: '/tenants#/new' },
    ]);
  });

  it('иконки манифеста существуют в public/brand/app/admin — копии исходников байт в байт', () => {
    const files = ['apple-touch-180.png', 'favicon-16.png', 'favicon-32.png', 'icon-192.png', 'icon-512.png', 'icon-512-maskable.png'];
    for (const f of files) {
      const src = path.join(root, 'documents/redesign/app-icon/admin', f);
      const dst = path.join(root, 'microservice/public/brand/app/admin', f);
      expect(existsSync(src)).toBe(true);
      expect(existsSync(dst)).toBe(true);
      expect(readFileSync(dst).equals(readFileSync(src))).toBe(true);
    }
  });

  it('клиентский манифест не изменился (снапшот ключевых полей)', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/radar/manifest.webmanifest', headers: { host: 'dash.example.kz' } });
    const m = res.json();
    expect(m.name).toBe('Стоматологическая клиника Улыбка Алматы · Radar');
    expect(m.short_name).toBe('Улыбка');
    expect(m.id).toBe('/d/radar');
    expect(m.start_url).toBe('/radar');
    expect(m.scope).toBe('/radar');
    expect(m.icons.every((i: any) => i.src.startsWith('/brand/app/client/'))).toBe(true);
    expect(m.shortcuts).toBeUndefined();
    // набор ключей ровно прежний — расширение buildManifest не добавило ничего клиенту
    expect(Object.keys(m).sort()).toEqual(['background_color', 'display', 'icons', 'id', 'lang', 'name', 'scope', 'short_name', 'start_url', 'theme_color']);
  });
});

// ── admin-sw.js ──
describe('admin-sw.js — кэширует только оболочку', () => {
  it('в коде есть запрет кэширования /admin/, /api/ и /webhook*', () => {
    expect(ADMIN_SW).toContain("url.pathname.indexOf('/admin/') === 0");
    expect(ADMIN_SW).toContain("url.pathname.indexOf('/api/') === 0");
    expect(ADMIN_SW).toContain("url.pathname.indexOf('/webhook') === 0");
    expect(ADMIN_SW).toContain("'/brand/app/admin/");
    expect(ADMIN_SW).toContain('Нет связи');
  });

  it('static-cache отдаёт admin-sw.js с no-cache (как /sw.js)', async () => {
    const { staticCacheHeader } = await import('../lib/static-cache.ts');
    expect(staticCacheHeader('/app/public/admin-sw.js')).toBe('no-cache');
    expect(staticCacheHeader('/app/public/sw.js')).toBe('no-cache');
  });

  // Воркер в vm с подменёнными caches/fetch: /admin/ и /api/ уходят в сеть, офлайн-страница — как у клиента
  function runWorker() {
    const listeners: Record<string, any> = {};
    const cacheStore: Record<string, Map<string, any>> = {};
    const caches = {
      open: async (name: string) => {
        if (!cacheStore[name]) cacheStore[name] = new Map();
        return {
          put: async (req: any, res: any) => { cacheStore[name].set(typeof req === 'string' ? req : req.url, res); },
          addAll: async (urls: string[]) => { urls.forEach((u) => cacheStore[name].set(u, { ok: true, url: u })); },
          match: cacheStore[name].get.bind(cacheStore[name]),
        };
      },
      match: (req: any) => Promise.resolve(Object.values(cacheStore)[0]?.get(req.url)),
      keys: async () => Object.keys(cacheStore),
      delete: async (k: string) => { delete cacheStore[k]; },
    };
    const intercepted: boolean[] = [];
    const responded: any[] = [];
    let netFail = false;
    const sandbox: any = {
      console, JSON, Promise, Object, Array, Number, String, Boolean,
      URL, Response: class { constructor(public body: string, public init: any) {} text() { return Promise.resolve(this.body); } },
      caches,
      fetch: async () => { if (netFail) throw new Error('offline'); return { ok: true, clone() { return this; } }; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
      addEventListener: function (type: string, fn: any) { listeners[type] = fn; },
    };
    sandbox.self = sandbox;
    vm.runInContext(ADMIN_SW, vm.createContext(sandbox));
    return {
      install: () => listeners.install({ waitUntil: (p: any) => p }),
      fetchEvent: (req: any) => {
        const ev: any = { request: req, respondWith: (p: any) => { intercepted.push(true); responded.push(p); }, waitUntil: () => {} };
        intercepted.push(false);
        listeners.fetch(ev);
        return { ev, getResponse: async () => await responded[responded.length - 1] };
      },
      cacheStore,
      intercepted,
      setNetFail: (v: boolean) => { netFail = v; },
      _responded: responded,
    };
  }

  it('/admin/*, /api/* и /webhook* — не перехватываются и не попадают в кэш', async () => {
    const w = runWorker();
    await w.install();
    for (const url of [
      'https://admin-dash.example.kz/admin/tenants',
      'https://admin-dash.example.kz/api/tenant/me',
      'https://admin-dash.example.kz/webhook?hub.challenge=1',
    ]) {
      w.fetchEvent({ method: 'GET', url, mode: 'cors' });
      expect(w.intercepted[w.intercepted.length - 1]).toBe(false);
    }
    expect(Object.values(w.cacheStore)[0]!.size).toBe(6); // только PRECACHE-иконки
  });

  it('страница /tenants без сети — офлайн-экран «Нет связи»', async () => {
    const w = runWorker();
    await w.install();
    w.setNetFail(true);
    const offline = await w.fetchEvent({ method: 'GET', url: 'https://admin-dash.example.kz/tenants', mode: 'navigate' }).getResponse();
    expect(await offline.text()).toContain('Нет связи. Данные обновятся, когда интернет вернётся');
  });
});

// ── tenants.html: PWA-голова, воркер, ярлык «Новый проект» ──
describe('tenants.html — PWA-голова и #/new', () => {
  it('link rel=manifest, иконки admin, theme-color, apple-title, регистрация admin-sw.js', () => {
    expect(TENANTS_HTML).toContain('<link rel="manifest" href="/manifest.webmanifest">');
    expect(TENANTS_HTML).toContain('/brand/app/admin/apple-touch-180.png');
    expect(TENANTS_HTML).toContain('/brand/app/admin/favicon-32.png');
    expect(TENANTS_HTML).toContain('/brand/app/admin/favicon-16.png');
    expect(TENANTS_HTML).toContain('<meta name="theme-color" content="#1f1f1f">');
    expect(TENANTS_HTML).toContain('<meta name="apple-mobile-web-app-title" content="Админка">');
    expect(TENANTS_HTML).toContain("navigator.serviceWorker.register('/admin-sw.js'");
  });

  // parseHash исполняем в vm с подменённым location: проверяем поведение, не строки.
  function parseHashOf(hash: string): any {
    const m = TENANTS_HTML.match(/function parseHash\(\) \{[\s\S]*?\n\}/);
    if (!m) throw new Error('в tenants.html не найдена parseHash — тест устарел вместе с кодом');
    const sandbox: any = { location: { hash }, RegExp, decodeURIComponent };
    vm.runInContext(`globalThis.__r = (${m[0].replace('function parseHash', 'function')})(); __r;`, vm.createContext(sandbox));
    return sandbox.__r;
  }

  it("parseHash: '#/new' → список + isNew; прочие hash не ломаются", () => {
    expect(parseHashOf('#/new')).toEqual({ view: 'list', isNew: true });
    expect(parseHashOf('#/')).toEqual({ view: 'list' });
    expect(parseHashOf('#/problems')).toEqual({ view: 'problems' });
    expect(parseHashOf('#/platform')).toEqual({ view: 'platform' });
    expect(parseHashOf('#/t/abc/overview')).toEqual({ view: 'detail', id: 'abc', tab: 'overview', u: '' });
  });

  it("route при isNew вызывает openNewModal и убирает '#/new' из адреса", async () => {
    const m = TENANTS_HTML.match(/async function route\(\) \{[\s\S]*?\n\}/);
    if (!m) throw new Error('в tenants.html не найдена route — тест устарел вместе с кодом');
    const calls: string[] = [];
    const sandbox: any = {
      Promise, Object, location: { hash: '#/new' },
      history: { replaceState: (..._a: any[]) => calls.push('replaceState') },
      parseHash: () => ({ view: 'list', isNew: true }),
      openDetail: async () => calls.push('openDetail'),
      renderProblems: async () => calls.push('problems'),
      renderPlatform: () => calls.push('platform'),
      renderList: () => calls.push('list'),
      setHash: () => {},
      currentTenantId: null,
      view: 'list',
      openNewModal: () => calls.push('openNewModal'),
    };
    vm.runInContext(m[0] + '; route();', vm.createContext(sandbox));
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toContain('openNewModal');
    expect(calls).toContain('replaceState');
    expect(calls).toContain('list');
  });
});
