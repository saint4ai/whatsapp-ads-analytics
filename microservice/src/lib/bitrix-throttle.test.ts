// Троттл Bitrix по документированной модели «дырявого ведра» (apidocs.bitrix24.com/limits.html):
// не-Enterprise = слив 2/сек, порог блокировки 50 → QUERY_LIMIT_EXCEEDED (HTTP 503).
// Смысл теста: всплеск одного рендера обязан проходить БЕЗ задержки (иначе дашборд тормозит на
// ровном месте), а устойчивая долбёжка — упираться в наш лимит, а не в бан портала.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { bitrixGate, retryDelayMs, bitrixBudget, _resetBitrixThrottle } from './bitrix-throttle.ts';

beforeEach(() => { _resetBitrixThrottle(); vi.useRealTimers(); });

describe('bitrixGate — ведро', () => {
  it('всплеск рендера (~10 запросов) проходит мгновенно', async () => {
    const t0 = Date.now();
    for (let i = 0; i < 10; i++) await bitrixGate('t1');
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it('ведро тенантов не общее — портал у каждого свой', async () => {
    for (let i = 0; i < 25; i++) await bitrixGate('t1'); // выбрали ведро t1 целиком
    expect(bitrixBudget('t1')).toBeLessThan(1);
    expect(bitrixBudget('t2')).toBeGreaterThan(20);      // у соседа не тронуто
  });

  it('выбрав ведро, следующий запрос ждёт слива, а не падает', async () => {
    for (let i = 0; i < 25; i++) await bitrixGate('t3');
    const t0 = Date.now();
    await bitrixGate('t3');            // слив 2/сек → ~500мс
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThan(300);
    expect(waited).toBeLessThan(1500);
  });
});

describe('retryDelayMs — ретрай только на лимитах', () => {
  it('503 QUERY_LIMIT_EXCEEDED — ждём и повторяем', () => {
    expect(retryDelayMs(503, 'QUERY_LIMIT_EXCEEDED', {}, 0)).toBeGreaterThan(0);
    expect(retryDelayMs(200, 'QUERY_LIMIT_EXCEEDED', {}, 0)).toBeGreaterThan(0); // код важнее статуса
  });

  it('задержка растёт с попытками, но не бесконечно', () => {
    const d0 = retryDelayMs(503, '', {}, 0)!;
    const d1 = retryDelayMs(503, '', {}, 1)!;
    expect(d1).toBeGreaterThan(d0);
    expect(d1).toBeLessThanOrEqual(8000);
  });

  it('после 3 попыток сдаёмся — лучше честная ошибка, чем вечное ожидание', () => {
    expect(retryDelayMs(503, 'QUERY_LIMIT_EXCEEDED', {}, 3)).toBeNull();
  });

  it('429 OPERATION_TIME_LIMIT: слушаем operating_reset_at портала', () => {
    const soon = Math.floor((Date.now() + 5000) / 1000);
    const d = retryDelayMs(429, 'OPERATION_TIME_LIMIT', { operating_reset_at: soon }, 0);
    expect(d).toBeGreaterThan(0);
    expect(d).toBeLessThanOrEqual(5000);
  });

  it('429 без reset_at — не ретраим (ждать до 10 минут в запросе нельзя)', () => {
    expect(retryDelayMs(429, 'OPERATION_TIME_LIMIT', {}, 0)).toBeNull();
  });

  it('429 с далёким reset_at — не ретраим, отдаём ошибку наверх', () => {
    const far = Math.floor((Date.now() + 9 * 60_000) / 1000);
    expect(retryDelayMs(429, 'OPERATION_TIME_LIMIT', { operating_reset_at: far }, 0)).toBeNull();
  });

  it('обычные ошибки не ретраим (не лимит — повтор не поможет)', () => {
    expect(retryDelayMs(401, 'INVALID_TOKEN', {}, 0)).toBeNull();
    expect(retryDelayMs(400, 'ERROR_CORE', {}, 0)).toBeNull();
    expect(retryDelayMs(500, '', {}, 0)).toBeNull();
  });
});

// Длинный запрос обязан уходить POST'ом. Прод отдавал HTTP 414 (URI Too Long) на batch: 50 команд
// со своими select/filter после ДВОЙНОГО url-кодирования дают 15-20 КБ при лимите строки ~8 КБ.
// Проверяем саму границу в коде адаптера — чтобы порог не «уплыл» при следующей правке.
describe('bitrix-adapter — длинный запрос уходит POST (защита от HTTP 414)', () => {
  const SRC = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../connectors/bitrix-adapter.ts'), 'utf8');

  it('порог переключения на POST задан и с запасом ниже лимита 8 КБ', () => {
    const m = SRC.match(/const usePost = qs\.length > (\d+);/);
    expect(m, 'в адаптере не найден порог usePost — тест устарел вместе с кодом').toBeTruthy();
    const limit = Number(m![1]);
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThan(8000);
  });

  it('при POST параметры уходят в тело, а не в URL', () => {
    expect(SRC).toContain("method: 'POST', body: qs");
    expect(SRC).toContain('application/x-www-form-urlencoded');
    expect(SRC).toContain('!usePost && qs ?'); // в URL их дописываем ТОЛЬКО когда не POST
  });
});
