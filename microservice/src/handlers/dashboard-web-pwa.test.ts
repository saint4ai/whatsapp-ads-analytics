// PWA клиентского дашборда (ТЗ §7): манифест на клиента, PWA-голова страницы, service worker
// оболочки. Тенант — по образцу dashboard-web.test.ts (мок prisma, одинаковый набор slug'ов).

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(__dirname, '../../..');

type Row = { id: string; name: string; shortName: string | null; active: boolean; deletedAt: Date | null };
const TENANTS: Record<string, Row> = {
  'orbita-academy': { id: 'tid_at', name: 'Orb Academy', shortName: null, active: true, deletedAt: null },
  radar: { id: 'tid_dk', name: 'Стоматологическая клиника Улыбка Алматы', shortName: 'Улыбка', active: true, deletedAt: null },
  dollar: { id: 'tid_dl', name: `A$&B$'C`, shortName: null, active: true, deletedAt: null },
};

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: {
      findFirst: async ({ where }: any) => {
        const t = TENANTS[where.slug];
        if (!t) return null;
        if (where.active === true && !t.active) return null;
        if (where.deletedAt === null && t.deletedAt) return null;
        return { ...t };
      },
    },
  },
}));

let app: FastifyInstance;
beforeAll(async () => {
  const { registerDashboardWeb } = await import('./dashboard-web.ts');
  app = Fastify();
  // GET /d/:slug теперь сам выдаёт подписанную dash_session (открытый проект) → плагину нужен секрет.
  await app.register(cookie, { secret: 'test-secret-for-signed-cookies' });
  await registerDashboardWeb(app);
  await app.ready();
});

// ── Иконки: копии байт в байт с исходниками (перерисовывать нельзя) ──
describe('иконки /brand/app/client — копии исходников', () => {
  const files = ['apple-touch-180.png', 'favicon-16.png', 'favicon-32.png', 'icon-192.png', 'icon-512.png', 'icon-512-maskable.png'];
  it.each(files)('%s — cmp с исходником без расхождений', (f) => {
    const src = path.join(root, 'documents/redesign/app-icon/client', f);
    const dst = path.join(root, 'microservice/public/brand/app/client', f);
    expect(existsSync(src)).toBe(true);
    expect(existsSync(dst)).toBe(true);
    expect(readFileSync(dst).equals(readFileSync(src))).toBe(true);
  });
});

// ── Манифест на клиента ──
describe('GET /d/:slug/manifest.webmanifest', () => {
  it('клиентский хост: start_url и scope = /<slug>, name «Проект · Radar», short_name из shortName', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/radar/manifest.webmanifest',
      headers: { host: 'dash.example.kz' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/manifest+json');
    const m = JSON.parse(res.body);
    expect(m.name).toBe('Стоматологическая клиника Улыбка Алматы · Radar');
    expect(m.short_name).toBe('Улыбка');
    expect(m.id).toBe('/d/radar');
    expect(m.start_url).toBe('/radar');
    expect(m.scope).toBe('/radar');
    expect(m.display).toBe('standalone');
    expect(m.lang).toBe('ru');
    expect(m.icons.map((i: any) => i.sizes)).toEqual(['192x192', '512x512', '512x512']);
    expect(m.icons[2].purpose).toBe('maskable');
    // в ответе нет ничего, кроме полей манифеста
    expect(Object.keys(m).sort()).toEqual(['background_color', 'display', 'icons', 'id', 'lang', 'name', 'scope', 'short_name', 'start_url', 'theme_color']);
  });

  it('служебный хост (и порт в Host): start_url и scope = /d/<slug>', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/radar/manifest.webmanifest',
      headers: { host: 'dash.internal.example:8080' },
    });
    const m = JSON.parse(res.body);
    expect(m.start_url).toBe('/d/radar');
    expect(m.scope).toBe('/d/radar');
  });

  it('short_name без shortName — обрезка имени по слову до 12 символов', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/orbita-academy/manifest.webmanifest',
      headers: { host: 'dash.example.kz' },
    });
    const m = JSON.parse(res.body);
    expect(m.short_name).toBe('Orb Academy');
    expect(m.short_name.length).toBeLessThanOrEqual(12);
  });

  it('неизвестный slug → 404; на паузе → 404', async () => {
    expect((await app.inject({ method: 'GET', url: '/d/opechatka/manifest.webmanifest', headers: { host: 'dash.example.kz' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/d/na-pauze/manifest.webmanifest', headers: { host: 'dash.example.kz' } })).statusCode).toBe(404);
  });

  it('имя с $-паттернами ($&, $`) не толкуется как шаблон replace — на странице исходный текст после esc', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/dollar' });
    expect(res.body).toContain(`A$&amp;B$'C — Аналитика`);   // ровно esc(name), без кусков шаблона
    expect(res.body).not.toContain('Orb Academy');             // $& не развернул совпадение BRAND_RE
  });
});

// ── PWA-голова страницы ──
describe('GET /d/:slug — PWA-голова', () => {
  it('link rel=manifest с правильным slug, apple-touch-icon, favicon 16/32, theme-color ×2', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/radar' });
    expect(res.body).toContain('<link rel="manifest" href="/d/radar/manifest.webmanifest">');
    expect(res.body).toContain('/brand/app/client/apple-touch-180.png');
    expect(res.body).toContain('/brand/app/client/favicon-32.png');
    expect(res.body).toContain('/brand/app/client/favicon-16.png');
    expect((res.body.match(/<meta name="theme-color" /g) || []).length).toBe(2);
    expect(res.body).toContain('apple-mobile-web-app-capable');
    expect(res.body).toContain('apple-mobile-web-app-status-bar-style');
    expect(res.body).toContain('<meta name="apple-mobile-web-app-title" content="Улыбка">');
  });
});

// ── Service worker: vm с подменёнными caches/fetch ──
describe('sw.js — кэширует только оболочку', () => {
  // Имя кэша берём из исходника воркера: версия — плейсхолдер __BUILD_SHA__ (сервер подставляет
  // SHA при отдаче), хардкод 'dash-shell-v1' больше не существует.
  const CACHE_NAME = readFileSync(path.join(root, 'microservice/public/sw.js'), 'utf8')
    .match(/var CACHE = '([^']+)'/)![1];
  function runWorker() {
    const listeners: Record<string, any> = {};
    const cacheStore: Record<string, Map<string, any>> = { [CACHE_NAME]: new Map() };
    const caches = {
      open: async (name: string) => {
        if (!cacheStore[name]) cacheStore[name] = new Map();
        return {
          put: async (req: any, res: any) => { cacheStore[name].set(typeof req === 'string' ? req : req.url, res); }, // Cache API принимает и строку, и Request
          addAll: async (urls: string[]) => { urls.forEach((u) => cacheStore[name].set(u, { ok: true, url: u })); },
          match: cacheStore[name].get.bind(cacheStore[name]),
        };
      },
      match: (req: any) => Promise.resolve(cacheStore[CACHE_NAME].get(req.url) || cacheStore[CACHE_NAME].get(req)),
      keys: async () => Object.keys(cacheStore),
      delete: async (k: string) => { delete cacheStore[k]; },
    };
    const responded: any[] = [];
    const intercepted: boolean[] = [];
    let fetchCalls = 0;
    let netFail = false;
    const sandbox: any = {
      console, JSON, Promise, Object, Array, Number, String, Boolean,
      URL: URL, Response: class { constructor(public body: string, public init: any) {} text() { return Promise.resolve(this.body); } },
      caches,
      fetch: async () => { fetchCalls++; if (netFail) throw new Error('offline'); return { ok: true, clone() { return this; } }; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    };
    sandbox.self = sandbox;
    const code = readFileSync(path.join(root, 'microservice/public/sw.js'), 'utf8');
    vm.runInContext(code, ctxOf(sandbox, listeners));
    const fetchEvent = (req: any) => {
      const ev: any = {
        request: req,
        respondWith: (p: any) => { intercepted.push(true); responded.push(p); },
        waitUntil: () => {},
      };
      intercepted.push(false);
      listeners.fetch(ev);
      return { ev, getResponse: async () => await responded[responded.length - 1] };
    };
    return {
      listeners,
      fetchEvent,
      cacheStore,
      stats: { get interceptedArr() { return intercepted; }, get fetchCount() { return fetchCalls; } },
      setNetFail: (v: boolean) => { netFail = v; },
      _responded: responded,
      _intercepted: intercepted,
    };
  }
  // addEventListener воркера пишет обработчики в переданный объект
  function ctxOf(sandbox: any, listeners: Record<string, any>) {
    sandbox.addEventListener = function (type: string, fn: any) { listeners[type] = fn; };
    return vm.createContext(sandbox);
  }

  it('/api/tenant/me — не перехватывается и не попадает в кэш', async () => {
    const w = runWorker();
    await w.listeners.install({ waitUntil: (p: any) => p });   // install: PRECACHE-иконки в кэш
    const req = { method: 'GET', url: 'https://dash.example.kz/api/tenant/me', mode: 'cors' };
    w.fetchEvent(req);
    expect(w._intercepted[0]).toBe(false);          // respondWith не вызван — запрос ушёл в сеть
    expect(w.cacheStore[CACHE_NAME].size).toBe(6); // только PRECACHE-иконки, API-ответа нет
  });

  it('страница без сети отдаётся из кэша; без кэша — офлайн-экран', async () => {
    const w = runWorker();
    await w.listeners.install({ waitUntil: (p: any) => p });
    const url = 'https://dash.example.kz/d/radar';
    // первый проход с сетью: страница попадает в кэш (network-first)
    w.fetchEvent({ method: 'GET', url, mode: 'navigate' });
    await new Promise((r) => setTimeout(r, 5));
    expect(w.cacheStore[CACHE_NAME].get(url)).toBeTruthy();
    // сеть отвалилась: страница отдаётся из кэша
    w.setNetFail(true);
    const fromCache = await w.fetchEvent({ method: 'GET', url, mode: 'navigate' }).getResponse();
    expect(fromCache).toBeTruthy();
    // другая страница (в кэше её нет) — офлайн-экран
    const offline = await w.fetchEvent({ method: 'GET', url: 'https://dash.example.kz/d/other', mode: 'navigate' }).getResponse();
    expect(await offline.text()).toContain('Нет связи. Данные обновятся, когда интернет вернётся');
  });

  it('страница кэшируется без ?from&to: один ключ на страницу, офлайн отдаётся при любом периоде', async () => {
    const w = runWorker();
    await w.listeners.install({ waitUntil: (p: any) => p });
    w.fetchEvent({ method: 'GET', url: 'https://dash.example.kz/d/radar?from=2026-10-01&to=2026-10-22', mode: 'navigate' });
    await new Promise((r) => setTimeout(r, 5));
    expect(w.cacheStore[CACHE_NAME].get('https://dash.example.kz/d/radar')).toBeTruthy();
    w.setNetFail(true);
    const hit = await w.fetchEvent({ method: 'GET', url: 'https://dash.example.kz/d/radar?from=2026-09-01&to=2026-09-30', mode: 'navigate' }).getResponse();
    expect(hit).toBe(w.cacheStore[CACHE_NAME].get('https://dash.example.kz/d/radar'));
  });

  it('не-GET не перехватывается', async () => {
    const w = runWorker();
    await w.listeners.install({ waitUntil: (p: any) => p });
    w.fetchEvent({ method: 'POST', url: 'https://dash.example.kz/api/tenant/cache/refresh', mode: 'cors' });
    expect(w._intercepted[0]).toBe(false);
  });
});
