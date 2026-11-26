// Тест доставки дашборда /d/:slug. Ловит баг, из-за которого клиенту показывали НЕ ТОГО тенанта:
// сессия одна на браузер (dash_session, path=/), а /api/tenant/* резолвит тенанта только по ней —
// slug из адреса не участвует. Открыв /d/radar с живой сессией orbita-academy, видели цифры Orb Academy
// под адресом Радара, без единого признака подмены. Инвариант: сессия, не совпавшая со slug'ом
// в адресе, рвётся → клиент получает гейт кода того тенанта, чей адрес открыл.

import { describe, it, expect, beforeAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { hashCode } from '../lib/crypto.ts';

// Код-пароль одинаковый у всех троих — единственная разница между ними в active/deletedAt.
const CODE = 'code-2134';
const CODE_HASH = hashCode(CODE);

type Row = { id: string; name: string; active: boolean; deletedAt: Date | null; dashboardAccessCodeHash: string | null };
const TENANTS: Record<string, Row> = {
  'orbita-academy': { id: 'tid_at', name: 'Orb Academy', active: true, deletedAt: null, dashboardAccessCodeHash: CODE_HASH },
  radar: { id: 'tid_dk', name: 'Radar', active: true, deletedAt: null, dashboardAccessCodeHash: null },
  'na-pauze': { id: 'tid_ps', name: 'Na Pauze', active: false, deletedAt: null, dashboardAccessCodeHash: CODE_HASH },
  udalen: { id: 'tid_dl', name: 'Udalen', active: false, deletedAt: new Date(), dashboardAccessCodeHash: CODE_HASH },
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

const SECRET = 'test-secret-for-signed-cookies';
let app: FastifyInstance;

beforeAll(async () => {
  const { registerDashboardWeb } = await import('./dashboard-web.ts');
  app = Fastify();
  await app.register(cookie, { secret: SECRET });
  await registerDashboardWeb(app);
  await app.ready();
});

const sess = (tenantId: string) => `dash_session=${app.signCookie(tenantId)}`;
/** Set-Cookie, которым сервер РВЁТ сессию (пустое значение + истёкший срок). */
const clears = (res: any) => {
  const sc = [res.headers['set-cookie'] ?? []].flat().join(';');
  return sc.includes('dash_session=;') || sc.includes('dash_session=""') || /Expires=Thu, 01 Jan 1970/i.test(sc);
};

describe('GET /d/:slug — сессия привязана к slug в адресе', () => {
  it('чужой slug на проекте БЕЗ кода: чужую сессию заменяет открытая сессия этого проекта (цифр другого тенанта не видно)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/radar', headers: { cookie: sess('tid_at') },
    });
    expect(res.statusCode).toBe(200);
    expect(clears(res)).toBe(false);
    const c = res.cookies.find((x: any) => x.name === 'dash_session');
    expect(c, 'новая сессия radar').toBeTruthy();
    expect(decodeURIComponent(String(c!.value)).startsWith('tid_dk:')).toBe(true);
  });

  it('чужой slug на проекте С кодом: чужую сессию рвём, своей не выдаём — клиент увидит гейт', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/orbita-academy', headers: { cookie: sess('tid_dk') },
    });
    expect(res.statusCode).toBe(200);
    expect(clears(res)).toBe(true);
    expect(res.cookies.some((x: any) => x.name === 'dash_session' && x.value)).toBe(false);
  });

  it('свой slug: сессию не трогаем — клиент работает дальше', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/radar', headers: { cookie: sess('tid_dk') },
    });
    expect(res.statusCode).toBe(200);
    expect(clears(res)).toBe(false);
  });

  it('несуществующий slug: сессию рвём (совпасть не с чем)', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/opechatka', headers: { cookie: sess('tid_dk') },
    });
    expect(clears(res)).toBe(true);
  });

  it('без сессии: страницу отдаём и ничего не рвём (гейт нарисует клиент)', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/radar' });
    expect(res.statusCode).toBe(200);
    expect(clears(res)).toBe(false);
  });

  it('подделанная подпись не считается сессией', async () => {
    const res = await app.inject({
      method: 'GET', url: '/d/radar', headers: { cookie: 'dash_session=tid_at.ФАЛЬШИВАЯ_ПОДПИСЬ' },
    });
    expect(res.statusCode).toBe(200);
    expect(clears(res)).toBe(false); // невалидную куку просто игнорируем → /api/tenant/* даст 401
  });
});

// Гейт кода клиент видит ДО логина, когда имя тенанта ещё неоткуда взять (/api/tenant/me даёт 401).
// Шаблон собран из дашборда Orb Academy → без подстановки каждый клиент видел на гейте чужой бренд.
describe('GET /d/:slug — бренд на странице до логина', () => {
  it('показывает имя того тенанта, чей адрес открыт', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/radar' });
    expect(res.body).toContain('<title>Radar — Аналитика</title>');
    expect(res.body).toContain('<div class="logo">RA</div>');
  });

  it('чужой бренд не протекает', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/radar' });
    expect(res.body).not.toContain('Orb Academy');
  });

  it('своему тенанту — своё имя', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/orbita-academy' });
    expect(res.body).toContain('<title>Orb Academy — Аналитика</title>');
    expect(res.body).not.toContain('Radar');
  });

  it('несуществующий slug — нейтральный бренд, без имён клиентов', async () => {
    const res = await app.inject({ method: 'GET', url: '/d/opechatka' });
    expect(res.body).toContain('<title>Дашборд аналитики</title>');
    expect(res.body).not.toContain('Orb Academy');
  });
});

// Гейт пускает ТОЛЬКО активных: тенант на паузе отвечает тем же 401 «invalid code», что и неверный
// код (осознанно — не раскрываем, какие slug'и существуют). Со стороны это неотличимо от «код не
// сохранился»: Orb Academy с верным кодом 2134 не пускало именно из-за паузы. Проверка активности
// теперь живёт в коде, а не в where — эти тесты держат, что она не потерялась.
describe('POST /d/:slug/login — пауза клиента важнее верного кода', () => {
  const login = (slug: string, code: string) =>
    app.inject({ method: 'POST', url: `/d/${slug}/login`, payload: { code } });
  const setCookie = (res: any) => [res.headers['set-cookie'] ?? []].flat().join(';');

  it('активный + верный код → 200 и сессия', async () => {
    const res = await login('orbita-academy', CODE);
    expect(res.statusCode).toBe(200);
    expect(setCookie(res)).toContain('dash_session=');
  });

  it('активный + неверный код → 401', async () => {
    expect((await login('orbita-academy', 'ne-tot-kod')).statusCode).toBe(401);
  });

  it('на паузе + ВЕРНЫЙ код → 401, сессии нет', async () => {
    const res = await login('na-pauze', CODE);
    expect(res.statusCode).toBe(401);
    expect(setCookie(res)).not.toContain('dash_session=');
  });

  it('soft-deleted + верный код → 401', async () => {
    expect((await login('udalen', CODE)).statusCode).toBe(401);
  });

  it('код-пароль не задан → 401', async () => {
    expect((await login('radar', CODE)).statusCode).toBe(401);
  });

  it('несуществующий slug → 401', async () => {
    expect((await login('opechatka', CODE)).statusCode).toBe(401);
  });
});
