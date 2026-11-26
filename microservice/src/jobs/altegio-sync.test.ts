import { describe, it, expect } from 'vitest';
import { pollFrom } from './altegio-sync.ts';

describe('pollFrom — порог changed_after', () => {
  // РЕГРЕССИЯ (16.10.2026): фильтр Altegio сдвинут на ~1 ч, перекрытие 15 мин не ловило правки.
  it('перекрытие 2 часа от водяной метки', () => {
    expect(pollFrom('2026-10-16T14:00:32.241Z')).toBe('2026-10-16T12:00:32.241Z');
  });

  it('после полуночи перекрытие не обрезается началом суток', () => {
    expect(pollFrom('2026-10-17T00:05:00.000Z')).toBe('2026-10-16T22:05:00.000Z');
  });
});
