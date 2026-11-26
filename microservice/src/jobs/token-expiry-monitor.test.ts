// D3 (ТЗ этап 3 §1): платформенный System User токен Meta проверяется как токены проектов —
// срок/валидность; итог в integration_status ('_platform', 'meta_platform_token'); бессрочный
// (expires_at=0) — норма. Значение токена не попадает в статус, алерт или лог.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

const report = vi.fn(async (_tenantId: string, _integrationId: string, _res: { ok: boolean; error?: string }) => {});
const notify = vi.fn(async (_text: string, _opts?: unknown) => {});

vi.mock('../integrations/status.ts', () => ({
  reportIntegration: (t: string, i: string, r: { ok: boolean; error?: string }) => report(t, i, r),
}));
vi.mock('../services/telegram.ts', () => ({
  notifyAllSubscribers: (text: string, opts?: unknown) => notify(text, opts),
  isTelegramConfigured: () => true,
}));
vi.mock('../services/tenant-telegram.ts', () => ({ alertTenantOrOps: vi.fn(async () => {}) }));
vi.mock('../services/tenant-fb.ts', () => ({
  getFbAccessToken: vi.fn(async () => null),
  getPlatformFbToken: vi.fn(async () => 'FAKE_PLATFORM_TOKEN'),
}));
vi.mock('../services/tenant-tiktok.ts', () => ({ getTiktokToken: vi.fn(async () => ({ token: 'x', advertiserId: '1' })) }));
vi.mock('../lib/prisma.ts', () => ({ prisma: { tenant: { findMany: async () => [] } } }));

import { checkPlatformFbToken } from './token-expiry-monitor.ts';

const DAY = 86_400;
// Фиктивный токен: не секрет, печатаем только факт отсутствия в выводах.
const FAKE = 'FAKE_PLATFORM_TOKEN';

function fetchResponds(data: Record<string, unknown>): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data }) }) as any));
}

beforeEach(() => {
  report.mockClear();
  notify.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('checkPlatformFbToken (D3)', () => {
  it('истекает раньше порога (5 дн.) → error «истекает» + один алерт; токен в текстах не светится', async () => {
    fetchResponds({ is_valid: true, expires_at: Math.floor(Date.now() / 1000) + 5 * DAY });
    await checkPlatformFbToken();
    expect(report).toHaveBeenCalledTimes(1);
    const [tenantId, integrationId, res] = report.mock.calls[0];
    expect(tenantId).toBe('_platform');
    expect(integrationId).toBe('meta_platform_token');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('истекает');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(notify.mock.calls)).not.toContain(FAKE);
    expect(JSON.stringify(report.mock.calls)).not.toContain(FAKE);
  });

  it('бессрочный (expires_at = 0) → ok без алерта', async () => {
    fetchResponds({ is_valid: true, expires_at: 0 });
    await checkPlatformFbToken();
    expect(report).toHaveBeenCalledWith('_platform', 'meta_platform_token', { ok: true });
    expect(notify).not.toHaveBeenCalled();
  });

  it('валидный с большим сроком (60 дн.) → ok без алерта', async () => {
    fetchResponds({ is_valid: true, expires_at: Math.floor(Date.now() / 1000) + 60 * DAY });
    await checkPlatformFbToken();
    expect(report).toHaveBeenCalledWith('_platform', 'meta_platform_token', { ok: true });
    expect(notify).not.toHaveBeenCalled();
  });

  it('невалидный → error с причиной FB, без значения токена', async () => {
    fetchResponds({ is_valid: false, error: { message: 'Session has expired' } });
    await checkPlatformFbToken();
    expect(report).toHaveBeenCalledTimes(1);
    const [, , res] = report.mock.calls[0];
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Session has expired');
    expect(res.error).not.toContain(FAKE);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(notify.mock.calls)).not.toContain(FAKE);
  });
});
