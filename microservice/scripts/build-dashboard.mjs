// Собирает microservice/public/dashboard.html из НЕтронутого apps_script_dashboard/Index.html:
// в <head> инжектится crm-rows.js (общий модуль сверки) + браузерный шим google.script.run
// (scripts/dashboard-shim.js). Так рендер Orb Academy переиспользуется байт-в-байт, а данные на
// сервере тянутся fetch'ем по cookie-сессии. Запускается перед `make deploy` (rsync public/).
//
// Единственная точка правды рендера — Index.html. Правишь дашборд → правь Index.html, пересобирай.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = resolve(here, '../../apps_script_dashboard/Index.html');
const CRM_ROWS = resolve(here, '../../apps_script_dashboard/crm-rows.js');
const SHIM = resolve(here, 'dashboard-shim.js');
const OUT = resolve(here, '../public/dashboard.html');

function read(p) {
  const s = readFileSync(p, 'utf8');
  if (!s || !s.trim()) throw new Error(`пустой или отсутствует файл: ${p}`);
  return s;
}

let html = read(INDEX);
const crmRows = read(CRM_ROWS);
const shim = read(SHIM);

// Apps-Script-артефакт: <base target="_top"> нужен только внутри iframe HtmlService. На сервере страница
// top-level — убираем, чтобы target=_top не влиял на ссылки/формы.
html = html.replace(/\s*<base[^>]*>/i, '');

// Инжект перед </head>: сперва общий модуль сверки (даёт глобальный addCrmReconcileRows_),
// затем шим (определяет window.google.script.run до рендер-скрипта в конце body).
const inject =
  '<script>\n/* injected: crm-rows.js (общий модуль сверки Σ строк === amoCRM) */\n' + crmRows + '\n</script>\n' +
  '<script>\n/* injected: dashboard-shim.js (браузерный google.script.run по cookie-сессии) */\n' + shim + '\n</script>\n';

if (!/<\/head>/i.test(html)) throw new Error('в Index.html не найден </head> — некуда инжектить шим');
html = html.replace(/<\/head>/i, inject + '</head>');

// Синтакс-валидация ВСЕХ inline-скриптов сборки ДО записи: сломанная строка во влитом
// словаре (незакрытая скобка/кавычка) роняет рендер молча — клиент видит пустой дашборд,
// а деплой проходил (регресс 21.10: потерянная «}» в тултипе ушла в прод). new Function
// компилирует, но НЕ исполняет — достаточно, чтобы поймать синтаксис.
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1]).filter((s) => s.trim());
scripts.forEach((s, i) => {
  try { new Function(s); }
  catch (e) { throw new Error(`❌ скрипт #${i + 1} сборки dashboard.html не парсится: ${e.message}\nПервые 160 символов: ${s.slice(0, 160)}`); }
});

writeFileSync(OUT, html, 'utf8');
console.log(`✅ dashboard.html собран и синтаксис ${scripts.length} скриптов проверен → ${OUT} (${html.length} байт)`);
