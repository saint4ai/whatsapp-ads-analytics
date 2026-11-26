// Прогрев кэша греет только подключённые источники: неподключённые TikTok/amo не попадают в failed (шум level 50).
import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({ prisma: { tenant: { findMany: vi.fn() } } }));
vi.mock('../services/metric-cache.ts', () => ({ warmTenant: vi.fn() }));
vi.mock('../services/bitrix-funnel.ts', () => ({ warmBitrixContext: vi.fn() }));
vi.mock('../lib/heartbeat.ts', () => ({ beat: vi.fn() }));
vi.mock('../integrations/status.ts', () => ({ reportIntegration: vi.fn() }));

import { warmSources, runCycle } from './cache-refresh.ts';
import { prisma } from '../lib/prisma.ts';
import { warmTenant } from '../services/metric-cache.ts';
import { warmBitrixContext } from '../services/bitrix-funnel.ts';
import { reportIntegration } from '../integrations/status.ts';

describe('warmSources', () => {
  it('без TikTok и amo — только FB и классы, квалы не греем', () => {
    expect(warmSources({ hasTiktok: false, hasAmo: false })).toEqual({ ins: ['fb', 'classes'], qual: [] });
  });
  it('подключённые источники греются', () => {
    expect(warmSources({ hasTiktok: true, hasAmo: true })).toEqual({ ins: ['fb', 'tiktok', 'classes'], qual: ['amo', 'ttfunnel'] });
  });
});

describe('статус Bitrix24 по прогреву контекста', () => {
  const bitrixTenant = { id: 't1', slug: 'mir', fbAdAccounts: [], fbAccessTokenEnc: null, tiktokAppId: null, amoIntegrationId: null, bitrixWebhookUrlEnc: 'enc' };
  it('прогрев прошёл — bitrix24 ok (иначе админка пишет «Нет свежих данных» при рабочем Bitrix)', async () => {
    vi.mocked(prisma.tenant.findMany as any).mockResolvedValue([bitrixTenant]);
    vi.mocked(warmTenant).mockResolvedValue({ failed: [] } as any);
    vi.mocked(warmBitrixContext).mockResolvedValue(10 as any);
    vi.mocked(reportIntegration).mockClear();
    await runCycle();
    expect(reportIntegration).toHaveBeenCalledWith('t1', 'bitrix24', { ok: true });
  });
  it('прогрев упал — ok не пишем (ошибку покажет резолвер, медленный Bitrix не красит статус)', async () => {
    vi.mocked(prisma.tenant.findMany as any).mockResolvedValue([bitrixTenant]);
    vi.mocked(warmTenant).mockResolvedValue({ failed: [] } as any);
    vi.mocked(warmBitrixContext).mockRejectedValue(new Error('timeout'));
    vi.mocked(reportIntegration).mockClear();
    await runCycle();
    expect(reportIntegration).not.toHaveBeenCalledWith('t1', 'bitrix24', expect.anything());
  });
});
