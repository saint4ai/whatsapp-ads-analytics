// Джобы зовут reportIntegration (ТЗ этап 3 §3, коммит 2): altegio-sync — по итогам тика
// (филиалы недоступны → «нет доступа к филиалам: <id>»), capi-dispatch — по итогам отправки.
// reportIntegration — spy; prisma и внешние службы замоканы, сетевых вызовов нет.

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../integrations/status.ts', () => ({ reportIntegration: vi.fn(async () => {}) }));

const altegioTenants = [ { id: 't1', slug: 's1', altegioLocationIds: [11, 12] } ];
const capiTenants = [{
  id: 'c1', slug: 'c1', crmType: 'bitrix24', capiPixelId: '111', capiEventMap: { st1: 'QualifiedLead' },
}];

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    // altegio-sync ищет crmType:'altegio', capi-dispatch — пиксель или датасет WABA (where.OR): мок различает по where.
    tenant: { findMany: async ({ where }: any) => (where?.capiPixelId || where?.OR ? capiTenants : altegioTenants) },
    conversation: { findMany: async () => [] },
    amoPipelineConfig: { findMany: async () => [] },
    capiSentEvent: { findMany: async () => [], createMany: async () => ({}) },
    capiBackfillRun: { create: async () => ({}) },
  },
}));

// altegio-sync: конфиг этапов и API Altegio
const listAppointments = vi.fn();
vi.mock('../services/altegio-client.ts', () => ({ listAppointments: (...a: unknown[]) => listAppointments(...a) }));
vi.mock('../services/altegio-funnel.ts', () => ({ loadAltegioConfig: async () => ({ stage: {}, extra: {} }) }));
vi.mock('../connectors/altegio-apply.ts', () => ({ applyAltegioRecord: async () => ({ action: 'none' }) }));

// capi-dispatch: Bitrix-адаптер и отправка в пиксель
vi.mock('../connectors/bitrix-adapter.ts', () => ({
  createBitrixAdapter: async () => ({
    fetchPipelines: async () => [{ id: 'p1', name: 'P', statuses: [{ id: 'st1', name: 'S', sort: 1, kind: 'won' }] }],
    findDealsByContact: async () => [],
    fetchContactPhones: async () => new Map([['c1', '+77015551234']]),
  }),
}));
vi.mock('../services/bitrix-funnel.ts', () => ({
  adSourcedBitrixDeals: async () => [{ id: 'd1', contactId: 'c1', statusId: 'st1', pipelineId: 'p1', price: 100 }],
}));
vi.mock('../services/capi.ts', () => ({
  buildEvent: () => ({ user_data: { ph: '+77015551234', ctwa_clid: null } }),
  sendEvents: vi.fn(async () => ({ ok: true, received: 1 })),
  META_EVENT_NAME_MAX: 50,
}));

import { reportIntegration } from '../integrations/status.ts';
import { tick as altegioTick } from '../jobs/altegio-sync.ts';
import { runCapiDispatch } from '../jobs/capi-dispatch.ts';

const reportMock = vi.mocked(reportIntegration);

beforeEach(() => {
  reportMock.mockClear();
  listAppointments.mockReset();
});

describe('altegio-sync → статус altegio', () => {
  it('чистый тик → ok по каждому тенанту', async () => {
    listAppointments.mockResolvedValue([]);
    await altegioTick();
    expect(reportMock).toHaveBeenCalledWith('t1', 'altegio', { ok: true });
  });

  it('филиал с ошибкой → error «нет доступа к филиалам: <id>»', async () => {
    listAppointments.mockImplementation((loc: any) =>
      loc === 11 ? Promise.reject(new Error('403')) : Promise.resolve([]));
    await altegioTick();
    expect(reportMock).toHaveBeenCalledWith('t1', 'altegio', { ok: false, error: 'нет доступа к филиалам: 11' });
  });

  it('падение тика целиком → error с причиной', async () => {
    listAppointments.mockRejectedValue(new Error('altegio 5xx'));
    await altegioTick();
    expect(reportMock).toHaveBeenCalledWith('t1', 'altegio', { ok: false, error: expect.any(String) });
  });
});

describe('capi-dispatch → статус meta_capi', () => {
  it('успешная отправка события в пиксель → ok', async () => {
    const r = await runCapiDispatch();
    expect(r.sent).toBeGreaterThan(0);
    expect(reportMock).toHaveBeenCalledWith('c1', 'meta_capi', { ok: true });
  });

  it('ошибка отправки → error с причиной, ok не пишется', async () => {
    const { sendEvents } = await import('../services/capi.ts');
    vi.mocked(sendEvents).mockResolvedValueOnce({ ok: false, error: 'Meta: invalid pixel' } as any);
    const r = await runCapiDispatch();
    expect(r.sent).toBe(0);
    expect(reportMock).toHaveBeenCalledWith('c1', 'meta_capi', { ok: false, error: 'Meta: invalid pixel' });
    expect(reportMock).not.toHaveBeenCalledWith('c1', 'meta_capi', { ok: true });
  });
});
