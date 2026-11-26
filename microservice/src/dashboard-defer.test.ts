// Отложенная загрузка «недели» и «прогноза» (ревью DevOps В1): до прокрутки секции запросы
// НЕ уходят; по появлению секции — уходят ПО ОЧЕРЕДИ (неделя, потом прогноз); нет
// IntersectionObserver — сразу после основной загрузки. Логика dash-defer исполняется из
// Index.html над стабами (как markPeriod в dashboard-period-ui.test.ts).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(resolve(here, '../../apps_script_dashboard/Index.html'), 'utf8');
const SHIM = readFileSync(resolve(here, '../scripts/dashboard-shim.js'), 'utf8');

function deferBlock(): string {
  const m = INDEX.match(/\/\* dash-defer:start \*\/([\s\S]*?)\/\* dash-defer:end \*\//);
  if (!m) throw new Error('в Index.html нет блока dash-defer — тест устарел вместе с кодом');
  return m[1];
}

/** Запускает блок dash-defer. Задачи — именованные, завершаются вручную (done из очереди).
 *  Все наблюдатели IO копятся: io.fire() = «все секции появились на экране». */
function runDefer(opts: { hasIO: boolean }) {
  const started: string[] = [];
  const dones: (() => void)[] = [];     // done-колбеки незавершённых задач, по порядку старта
  const observers: ((en: { isIntersecting: boolean }[]) => void)[] = [];
  class FakeIO {
    constructor(cb: (entries: { isIntersecting: boolean }[]) => void) { observers.push(cb); }
    observe() {} disconnect() {}
  }
  const sandbox = new Function(
    'document', 'IntersectionObserver',
    `${deferBlock()}
     return { dashQueue, dashWhenVisible, dashPump };`,
  );
  const api: any = sandbox(
    { getElementById: (id: string) => (id ? { id } : null) },
    opts.hasIO ? FakeIO : undefined,
  );
  return {
    api,
    started,
    dones,
    io: { fire: () => observers.forEach((cb) => cb([{ isIntersecting: true }])) },
    // именованная задача: пишет факт старта, завершается вызовом dones[i]()
    task: (name: string) => (next: (d: () => void) => void) => { started.push(name); dones.push(() => next(() => {})); },
  };
}

describe('dash-defer: неделя и прогноз не душат открытие страницы', () => {
  it('есть IO: до появления секции задача не стартует, после — стартует', () => {
    const { api, started, io, task } = runDefer({ hasIO: true });
    api.dashWhenVisible('weekSec', task('week'));
    expect(started).toEqual([]);            // до прокрутки запросов нет
    io.fire();
    expect(started).toEqual(['week']);      // секция «появилась» → запрос ушёл
  });

  it('повторный рендер не ставит секцию в очередь второй раз', () => {
    const { api, started, io, task } = runDefer({ hasIO: true });
    api.dashWhenVisible('weekSec', task('week'));
    api.dashWhenVisible('weekSec', task('week-again')); // рендер по смене языка/периода
    io.fire();
    expect(started).toEqual(['week']);
  });

  it('нет IO — задача стартует сразу (после основной загрузки)', () => {
    const { api, started, task } = runDefer({ hasIO: false });
    api.dashWhenVisible('fcSec', task('forecast'));
    expect(started).toEqual(['forecast']);
  });

  it('ПО ОЧЕРЕДИ: прогноз стартует только после завершения недели', () => {
    const { api, started, io, dones, task } = runDefer({ hasIO: true });
    api.dashWhenVisible('weekSec', task('week'));
    api.dashWhenVisible('fcSec', task('forecast'));
    io.fire();                                // обе секции на экране
    expect(started).toEqual(['week']);        // прогноз ждёт
    dones[0]();                               // неделя завершена → очередь пускает прогноз
    expect(started).toEqual(['week', 'forecast']);
  });
});

describe('обвязка в Index.html', () => {
  it('неделя и прогноз запускаются через dashWhenVisible, а не на рендере', () => {
    expect(INDEX).toMatch(/safeBlock\('неделя'[\s\S]{0,200}?dashWhenVisible\('weekSec'/);
    expect(INDEX).toMatch(/safeBlock\('прогноз'[\s\S]{0,200}?dashWhenVisible\('fcSec'/);
    expect(INDEX).not.toMatch(/WEEK_STARTED = true; loadWeek\(\)/);
    expect(INDEX).not.toMatch(/FC_STARTED = true; loadFc\(\)/);
  });

  it('в очередь ставятся fetchWeek/fetchFc с done — очередь знает о завершении', () => {
    expect(INDEX).toMatch(/function fetchWeek\(done\)/);
    expect(INDEX).toMatch(/function fetchFc\(done\)/);
    expect(INDEX).toMatch(/dashWhenVisible\('weekSec', fetchWeek\)/);
    expect(INDEX).toMatch(/dashWhenVisible\('fcSec', fetchFc\)/);
  });

  it('failureHandler основной загрузки, недели и прогноза шлют dashLog', () => {
    expect(INDEX).toMatch(/dashLog\('main', e\)/);
    expect(INDEX).toMatch(/dashLog\('week', e\)/);
    expect(INDEX).toMatch(/dashLog\('forecast', e\)/);
  });

  it('safeBlock отправляет ошибку блока в телеметрию', () => {
    expect(INDEX).toMatch(/console\.error\('\[block\] ' \+ name, e\);\s*dashLog\('block:' \+ name, e\);/);
  });

  it('в шиме есть метод sendClientLog (иначе dashLog — звонок в никуда)', () => {
    expect(SHIM).toMatch(/async function sendClientLog\(/);
    expect(SHIM).toMatch(/sendClientLog: sendClientLog/);
    expect(SHIM).toMatch(/'\/api\/client-log'/);
  });
});
