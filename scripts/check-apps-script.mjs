// Синтакс-проверка Apps Script: Код.js + инлайн-JS из Index.html.
// У Apps Script нет ни сборки, ни тестов — опечатка ловится только на проде.
// Этот чек ставим в CI, чтобы поймать её до clasp push.
//
// Запуск: node scripts/check-apps-script.mjs

import { readFileSync, writeFileSync, unlinkSync, readdirSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;

function check(label, file) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    console.log('✅', label);
  } catch (e) {
    failed = true;
    console.error('❌', label, '\n' + String(e.stderr || e.message));
  }
}

// ВСЕ живые apps_script*-папки, а не одна: make deploy-apps-script пушит apps_script/ (legacy Orbita),
// clasp — apps_script_dashboard/; шаблоны копируются новым клиентам. Синтакс-ошибка в любой ловится
// только на проде после push → проверяем все (M-10).
const dirs = readdirSync('.')
  .filter((d) => d.startsWith('apps_script') && statSync(d).isDirectory())
  .sort();

for (const DIR of dirs) {
  // Только .js, которые реально пушит clasp. Гитигнором отсечённое (напр. apps_script/тест.js с JWT)
  // в CI-чекауте отсутствует; локально — пропускаем, чтобы не падать на секретном файле.
  const jsFiles = readdirSync(DIR).filter((f) => f.endsWith('.js') && f !== 'тест.js').sort();
  for (const f of jsFiles) check(`${DIR}/${f}`, join(DIR, f));

  // Index.html (если есть) — вырезаем <script>-блоки и проверяем как JS.
  const indexPath = join(DIR, 'Index.html');
  if (existsSync(indexPath)) {
    const html = readFileSync(indexPath, 'utf8');
    const blocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    if (blocks.length) {
      const tmp = join(tmpdir(), `apps-script-inline-${DIR.replace(/\W/g, '_')}.js`);
      writeFileSync(tmp, blocks.join('\n;\n'));
      check(`${DIR}/Index.html — инлайн-JS (${blocks.length} блок(ов))`, tmp);
      unlinkSync(tmp);
    }
  }
}

process.exit(failed ? 1 : 0);
