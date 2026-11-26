import { describe, it, expect, vi } from 'vitest';

describe('ночной ассистент: сторож такта', () => {
  it('зависший такт проекта не блокирует следующие такты', async () => {
    vi.resetModules();
    let calls = 0;
    vi.doMock('../services/night-assistant.ts', () => ({
      nightConfigOf: () => ({ enabled: true }),
      runTenantNight: () => { calls++; return new Promise(() => {}); },   // никогда не завершится
    }));
    vi.doMock('../lib/prisma.ts', () => ({ prisma: { tenant: { findMany: async () => [{ id: 't1', slug: 's', ropNight: {} }] } } }));
    const mod = await import('./night-assistant.ts');
    vi.useFakeTimers();
    const first = mod.tickNight(new Date());
    await vi.advanceTimersByTimeAsync(mod.TENANT_TIMEOUT_MS + 10);
    await first;
    const second = mod.tickNight(new Date());
    await vi.advanceTimersByTimeAsync(mod.TENANT_TIMEOUT_MS + 10);
    await second;
    vi.useRealTimers();
    expect(calls).toBe(2);
  });
});
