// Мульти-устройство WhatsApp: при добавлении номера connected-инстансы сохраняются, брошенные
// попытки гасятся. Раньше connect сносил ВСЕ активные → второй номер убивал первый.
import { describe, it, expect } from 'vitest';
import { instancesToRetireOnConnect } from './instance-cleanup.ts';

const inst = (id: string, status: string) => ({ id, status });

describe('instancesToRetireOnConnect — что гасим при добавлении номера', () => {
  it('connected НИКОГДА не гасим — первый номер переживает подключение второго', () => {
    const active = [inst('a', 'connected'), inst('b', 'connecting')];
    const retire = instancesToRetireOnConnect(active).map((i) => i.id);
    expect(retire).not.toContain('a'); // подключённый остаётся
    expect(retire).toContain('b');     // брошенная попытка — под снос
  });

  it('несколько connected — все сохраняются (клиент с 3 номерами)', () => {
    const active = [inst('a', 'connected'), inst('b', 'connected'), inst('c', 'connected')];
    expect(instancesToRetireOnConnect(active)).toEqual([]);
  });

  it('гасим connecting/error/disconnected (мусорные состояния)', () => {
    const active = [inst('a', 'connecting'), inst('b', 'error'), inst('c', 'disconnected')];
    expect(instancesToRetireOnConnect(active).map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('пустой список — пусто, без падения', () => {
    expect(instancesToRetireOnConnect([])).toEqual([]);
  });
});
