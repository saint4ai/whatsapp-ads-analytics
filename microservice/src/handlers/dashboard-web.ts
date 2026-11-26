// Серверная доставка дашборда клиенту: гейт по код-паролю (/d/:slug/login) → подписанная
// cookie-сессия tenantId. Дальше браузер зовёт /api/tenant/* по этой cookie (см. tenant-context.ts,
// ветка 2 в requireTenantApiKey) — apiKey тенанта в браузер не уходит.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/prisma.ts';
import { verifyCode, hashCode } from '../lib/crypto.ts';
import { DASH_COOKIE, dashSessionValue } from '../lib/tenant-context.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'dashboard-web' });
const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 дней — «клиент открыл ссылку, ходит месяц»
// Клиентский домен: на нём страница открывается как /<slug> (Caddy переписывает в /d/<slug>).
const DASH_PUBLIC_HOST = process.env.DASH_PUBLIC_HOST || 'dash.example.kz';
const ICON_BASE = '/brand/app/client';
const ADMIN_ICON_BASE = '/brand/app/admin';
const LIGHT_BG = '#fbfbfb'; // светлый фон токенов дизайн-системы (ТЗ §2)
const DARK_BG = '#121419'; // графитовый фон тёмной темы (токен --bg)

/** Короткое имя для иконки приложения: не длиннее 12 символов, обрезка по слову. */
export function shortNameOf(name: string | null, shortName: string | null): string {
  const base = String(shortName || name || '').trim();
  if (base.length <= 12) return base;
  const cut = base.slice(0, 12);
  const sp = cut.lastIndexOf(' ');
  return (sp > 0 ? cut.slice(0, sp) : cut).trim();
}

/** Общий генератор манифеста PWA (ТЗ §7.7): один код для клиентского дашборда и админки (ТЗ §4a).
 *  Опциональные поля (themeColor, iconBase, shortcuts) включает только админка — набор ключей
 *  клиентского манифеста не меняется. */
export function buildManifest(opts: {
  name: string; shortName: string; startUrl: string; scope: string; id: string;
  themeColor?: string; iconBase?: string; shortcuts?: Array<{ name: string; url: string }>;
}): string {
  const iconBase = opts.iconBase ?? ICON_BASE;
  const m: Record<string, unknown> = {
    name: opts.name,
    short_name: opts.shortName,
    id: opts.id,
    start_url: opts.startUrl,
    scope: opts.scope,
    display: 'standalone',
    lang: 'ru',
    background_color: LIGHT_BG,
    theme_color: opts.themeColor ?? LIGHT_BG,
    icons: [
      { src: iconBase + '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: iconBase + '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: iconBase + '/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  if (opts.shortcuts?.length) m.shortcuts = opts.shortcuts;
  return JSON.stringify(m);
}

// Брендинг ДО логина. dashboard.html собран из Index.html — живого дашборда Orb Academy, где имя
// зашито в вёрстку. Клиент на гейте кода видел чужой бренд («Orb Academy» в титуле и шапке), потому
// что настоящее имя приходит только с /api/tenant/me, а туда без сессии не пускают. Подставляем имя
// по slug'у из адреса при отдаче. Index.html не трогаем: для самой Orb Academy хардкод верен.
const DASH_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public/dashboard.html');
const BRAND_RE = /Orb Academy — Аналитика/g;
const LOGO_RE = /<div class="logo">AT<\/div>/;
let template: string | null = null;

/** HTML дашборда с брендом тенанта и PWA-head (ТЗ §7.2). name=null → нейтральный «Дашборд аналитики». */
async function dashboardHtml(name: string | null, shortName: string | null, slug: string | null): Promise<string> {
  template ??= await readFile(DASH_FILE, 'utf8');
  const esc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]!));
  const brand = name ? `${esc(name)} — Аналитика` : 'Дашборд аналитики';
  const logo = name ? esc(name.slice(0, 2).toUpperCase()) : '—';
  // PWA-голова (ТЗ §7.2): страница входа — та же страница, favicon у неё тоже есть
  const head = slug ? (
    '<link rel="manifest" href="/d/' + esc(slug) + '/manifest.webmanifest">'
    + '<link rel="apple-touch-icon" sizes="180x180" href="' + ICON_BASE + '/apple-touch-180.png">'
    + '<link rel="icon" type="image/png" sizes="32x32" href="' + ICON_BASE + '/favicon-32.png">'
    + '<link rel="icon" type="image/png" sizes="16x16" href="' + ICON_BASE + '/favicon-16.png">'
    + '<meta name="theme-color" media="(prefers-color-scheme: light)" content="' + LIGHT_BG + '">'
    + '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="' + DARK_BG + '">'
    + '<meta name="apple-mobile-web-app-capable" content="yes">'
    + '<meta name="apple-mobile-web-app-status-bar-style" content="default">'
    + '<meta name="apple-mobile-web-app-title" content="' + esc(shortNameOf(name, shortName)) + '">'
  ) : '';
  // Заменитель — функция: имя тенанта с $&, $` или $' не должно толковаться как шаблон replace
  return template.replace(BRAND_RE, () => brand).replace(LOGO_RE, () => `<div class="logo">${logo}</div>`).replace('</head>', () => (head + '</head>'));
}
// Фиктивный хеш для constant-work: verifyCode (scrypt, десятки мс) гоняем ВСЕГДА — и когда slug/код
// не существует — чтобы латентность не выдавала, у каких slug'ов заведён дашборд-доступ (timing-оракул).
const DUMMY_HASH = hashCode(randomBytes(16).toString('hex'));

export async function registerDashboardWeb(app: FastifyInstance) {
  // Страница дашборда. Статика одна для всех тенантов; авторизация — cookie-сессия (гейт кода
  // рисует сам клиент, увидев 401 от /api/tenant/me). slug из пути нужен клиенту для /d/:slug/login.
  //
  // Сессия одна на браузер (dash_session, path=/), а /api/tenant/* резолвит тенанта ТОЛЬКО по ней —
  // slug из адреса не участвует. Поэтому, открыв /d/radar с живой сессией orbita-academy, клиент молча
  // получал цифры Orb Academy под адресом Радара: чужих данных не видно (кука своя), но показывали
  // НЕ ТОГО тенанта, без единого признака подмены. Сверяем сессию со slug'ом и рвём при несовпадении —
  // клиент увидит гейт кода для того тенанта, чей адрес открыл.
  app.get('/d/:slug', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const t = await prisma.tenant.findFirst({
      where: { slug, active: true, deletedAt: null },
      select: { id: true, name: true, shortName: true, dashboardAccessCodeHash: true },
    });
    const raw = req.cookies?.[DASH_COOKIE];
    const r = raw ? req.unsignCookie?.(raw) : null;
    // Значение = «tenantId:tag» (см. dashSessionValue); сверяем тенант-часть со slug страницы.
    // Формат без «:» (сессии до перехода) сверяем как есть — тег валидирует API-гейт, не страница.
    const v = r?.valid && r.value ? r.value : null;
    const sep = v ? v.indexOf(':') : -1;
    const cookieTenant = v ? (sep > 0 ? v.slice(0, sep) : v) : null;
    // Проект без код-пароля открыт (решение владельца 24.10): выдаём сессию сразу, с теми же
    // опциями, что в логине. Одна Set-Cookie: новая сессия заменяет чужую, clearCookie не зовём.
    // Код задан (или slug неизвестен) — как раньше: чужую сессию рвём, своей не выдаём ничего.
    if (t && !t.dashboardAccessCodeHash) {
      reply.setCookie(DASH_COOKIE, dashSessionValue(t.id, ''), {
        path: '/', httpOnly: true, secure: true, sameSite: 'lax', signed: true, maxAge: SESSION_MAX_AGE,
      });
    } else if (cookieTenant && cookieTenant !== t?.id) {
      reply.clearCookie(DASH_COOKIE, { path: '/' });
    }
    return reply.type('text/html; charset=utf-8').send(await dashboardHtml(t?.name ?? null, t?.shortName ?? null, slug));
  });

  // Манифест PWA (ТЗ §7.1): тенант тот же, что у страницы. На клиентском домене страница и
  // область действия манифеста — /<slug>, на служебном — /d/<slug>. Неизвестный slug → 404.
  app.get('/d/:slug/manifest.webmanifest', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const t = await prisma.tenant.findFirst({
      where: { slug, active: true, deletedAt: null },
      select: { name: true, shortName: true },
    });
    if (!t) return reply.code(404).send({ error: 'no such slug' });
    const host = String(req.headers.host || '').split(':')[0];
    const prefix = host === DASH_PUBLIC_HOST ? '' : '/d';
    return reply.type('application/manifest+json; charset=utf-8').send(
      buildManifest({
        name: `${t.name} · Radar`,
        shortName: shortNameOf(t.name, t.shortName),
        startUrl: prefix + '/' + slug,
        scope: prefix + '/' + slug,
        id: '/d/' + slug,
      }),
    );
  });

  // Манифест PWA админки (ТЗ §4a): один на всю админку. Отдаёт сервис — на клиентском хосте его
  // не видно (Caddy режет /tenants* и корень), здесь он и нужен. Чернила как theme_color, иконки
  // админки, ярлыки: «Проблемы» и «Новый проект» (Android: долгое нажатие на иконку).
  app.get('/manifest.webmanifest', async (_req, reply) => {
    return reply.type('application/manifest+json; charset=utf-8').send(
      buildManifest({
        name: 'Radar · Админка',
        shortName: 'Админка',
        id: '/tenants',
        startUrl: '/tenants',
        scope: '/',
        themeColor: '#1f1f1f',
        iconBase: ADMIN_ICON_BASE,
        shortcuts: [
          { name: 'Проблемы', url: '/tenants#/problems' },
          { name: 'Новый проект', url: '/tenants#/new' },
        ],
      }),
    );
  });

  // Гейт: код-пароль → cookie-сессия. Rate-limit от брутфорса кода.
  app.post('/d/:slug/login', {
    config: { rateLimit: { max: 8, timeWindow: '15 minutes' } },
  }, async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const { code } = (req.body ?? {}) as { code?: unknown };
    if (typeof code !== 'string' || !code) {
      return reply.code(400).send({ error: 'code required' });
    }
    // Ищем БЕЗ фильтра active/deletedAt, а отсеиваем ниже: ответ от этого не меняется (всё тот же
    // единый 401), но в ЛОГ попадает причина. Клиент на паузе выглядел ровно как неверный код —
    // админка рапортовала «код-пароль задан», клиент упирался в «Неверный код», и лог,
    // где кроме slug'а ничего не было, эту разницу не показывал.
    const found = await prisma.tenant.findFirst({
      where: { slug },
      select: { id: true, name: true, active: true, deletedAt: true, dashboardAccessCodeHash: true },
    });
    const tenant = found?.active && !found.deletedAt ? found : null;
    // Единый 401 на «нет тенанта / на паузе / код не задан / неверный код» — не раскрываем, какой
    // slug существует. Constant-work: verifyCode гоняем и по DUMMY_HASH (нет тенанта/кода), чтобы
    // латентность была одинаковой; матч по dummy не пускает — нужен И реальный хеш, И его совпадение.
    const stored = tenant?.dashboardAccessCodeHash ?? DUMMY_HASH;
    const codeOk = verifyCode(code, stored);
    if (!tenant?.dashboardAccessCodeHash || !codeOk) {
      const reason = !found ? 'no such slug'
        : found.deletedAt ? 'tenant deleted'
        : !found.active ? 'tenant paused'
        : !found.dashboardAccessCodeHash ? 'code not set'
        : 'wrong code';
      log.warn({ slug, reason }, 'dashboard login failed');
      return reply.code(401).send({ error: 'invalid code' });
    }
    reply.setCookie(DASH_COOKIE, dashSessionValue(tenant.id, tenant.dashboardAccessCodeHash), {
      path: '/', httpOnly: true, secure: true, sameSite: 'lax', signed: true, maxAge: SESSION_MAX_AGE,
    });
    return { ok: true, name: tenant.name };
  });

  app.post('/d/logout', async (_req, reply) => {
    reply.clearCookie(DASH_COOKIE, { path: '/' });
    return { ok: true };
  });
}
