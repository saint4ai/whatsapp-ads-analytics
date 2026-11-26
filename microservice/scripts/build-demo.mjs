// Собирает демо-страницы без пароля: public/demo/index.html (салон на Altegio),
// public/demo/crm/index.html (школа на Bitrix24) и public/demo/edu/index.html (образовательный проект
// «Академия Новалингва»: полгода роста, свой мок scripts/demo-edu-mock.js). Их отправляют потенциальным клиентам.
//
// Исходник — готовая сборка public/dashboard.html (транслируется байт-в-байт, Index.html не трогаем).
// Правки — те же, что сервер делает при отдаче (dashboard-web.ts dashboardHtml: брендинг), плюс мок
// API (scripts/demo-mock.js) ПЕРВЫМ скриптом <head>: демо отвечает на /api/tenant/* сам, без сервера.
// Синтаксис всех inline-скриптов демо-страниц проверяется так же, как в build-dashboard.mjs (AGENTS.md §1).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const DASH = resolve(here, '../public/dashboard.html');
const MOCK = resolve(here, 'demo-mock.js');
const MOCK_EDU = resolve(here, 'demo-edu-mock.js');
const OUT_MAIN = resolve(here, '../public/demo/index.html');
const OUT_CRM_DIR = resolve(here, '../public/demo/crm');
const OUT_CRM = resolve(OUT_CRM_DIR, 'index.html');
const OUT_EDU_DIR = resolve(here, '../public/demo/edu');
const OUT_EDU = resolve(OUT_EDU_DIR, 'index.html');

const html = readFileSync(DASH, 'utf8');
if (!html.includes('Orb Academy — Аналитика')) throw new Error('в dashboard.html не найден бренд «Orb Academy — Аналитика» — билд демо устарел вместе со сборкой');

const mock = readFileSync(MOCK, 'utf8');
try { new Function(mock); } // мок валиден сам по себе — иначе сломаются обе страницы разом
catch (e) { throw new Error(`❌ demo-mock.js не парсится: ${e.message}`); }
const mockEdu = readFileSync(MOCK_EDU, 'utf8');
try { new Function(mockEdu); }
catch (e) { throw new Error(`❌ demo-edu-mock.js не парсится: ${e.message}`); }

function buildDemo({ name, crm, mockSrc = mock, mockName = 'demo-mock.js', logo = 'ДЕ' }) {
  let out = html;
  // 1. noindex + мок первым скриптом <head>: fetch подменён до темы, шима и рендера.
  out = out.replace('<head>',
    '<head>\n<meta name="robots" content="noindex">\n'
    + '<script>\n/* injected: ' + mockName + ' (демо без сервера: fetch → мок-данные, курс 452 ₸/$) */\n' + mockSrc + '\n</script>\n');
  // 2. Брендинг как у сервера (dashboard-web.ts): <title> — «Демо · Radar», видимое имя (#title) —
  // демо-проект; инициалы в слоте логотипа (LOGO_RE). Сам знак-маску Radar не трогаем.
  out = out.replace('<title>Orb Academy — Аналитика</title>', '<title>Демо · Radar</title>');
  out = out.split('Orb Academy — Аналитика').join(name + ' — Аналитика');
  out = out.replace('<div class="logo">AT</div>', '<div class="logo">' + logo + '</div>');
  // 3. Демо не ставит сервис-воркер клиентского домена: регистрацию подменяет функция из мока.
  out = out.split('navigator.serviceWorker.register').join('window.__dzDemoSwRegister');
  // 4. CRM (те же правки, что стенд делал для ?crm=1): заголовок панели графика зашит в сборку —
  // на месте записей квалы. sinceNoteHidden ставит сам мок (значение = analyticsSince, он динамический).
  if (crm) out = out.split('Заявки и записи').join('Заявки и квалы');
  return out;
}

// Синтакс-валидация всех inline-скриптов ДО записи (см. build-dashboard.mjs — регресс 21.10).
function validateScripts(page, label) {
  const scripts = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  scripts.forEach((s, i) => {
    try { new Function(s); }
    catch (e) { throw new Error(`❌ скрипт #${i + 1} демо-страницы ${label} не парсится: ${e.message}\nПервые 160 символов: ${s.slice(0, 160)}`); }
  });
  return scripts.length;
}

mkdirSync(OUT_CRM_DIR, { recursive: true });
mkdirSync(OUT_EDU_DIR, { recursive: true });
for (const [page, label, file] of [
  [buildDemo({ name: 'Демо-салон', crm: false }), '/demo/', OUT_MAIN],
  [buildDemo({ name: 'Демо-школа', crm: true }), '/demo/crm/', OUT_CRM],
  [buildDemo({ name: 'Академия Новалингва', crm: true, mockSrc: mockEdu, mockName: 'demo-edu-mock.js', logo: 'АН' }), '/demo/edu/', OUT_EDU],
]) {
  const n = validateScripts(page, label);
  writeFileSync(file, page, 'utf8');
  console.log(`✅ демо-страница ${label} собрана, синтаксис ${n} скриптов проверен → ${file}`);
}
