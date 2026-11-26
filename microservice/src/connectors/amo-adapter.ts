// AmoCRM-адаптер: реализует CrmAdapter поверх существующего services/tenant-amo.ts.
// Ничего в Amo-коде не меняет — только нормализует форму под общий интерфейс.

import { getTenantAmoClient } from '../services/tenant-amo.ts';
import type { CrmAdapter, CrmPipeline, CrmDeal, CrmStatus } from './types.ts';

// Amo status.type: 1 = «Успешно реализовано» (won), 2 = «Закрыто и не реализовано» (loss),
// плюс универсальные дефолтные id 142 (won) / 143 (loss).
function amoKind(type: number, id: number): CrmStatus['kind'] {
  if (type === 1 || id === 142) return 'won';
  if (type === 2 || id === 143) return 'loss';
  return 'open';
}

export async function createAmoAdapter(tenantId: string): Promise<CrmAdapter> {
  const client = await getTenantAmoClient(tenantId);

  return {
    type: 'amocrm',

    async testConnection() {
      const r = await client.testConnection();
      return r.ok ? { ok: true, info: r.account.name } : { ok: false, error: r.error };
    },

    async fetchPipelines(): Promise<CrmPipeline[]> {
      const pipes = await client.fetchPipelines();
      return pipes.map((p) => ({
        id: String(p.id),
        name: p.name,
        statuses: p.statuses.map((s) => ({
          id: String(s.id),
          name: s.name,
          sort: s.sort,
          kind: amoKind(s.type, s.id),
        })),
      }));
    },

    async fetchDeal(id: string): Promise<CrmDeal | null> {
      const lead = await client.fetch<any>(`/api/v4/leads/${id}?with=contacts`).catch(() => null);
      if (!lead || !lead.id) return null;
      const utm: Record<string, string> = {};
      for (const f of lead.custom_fields_values ?? []) {
        if (f.field_code && /^UTM_/.test(f.field_code)) {
          utm[String(f.field_code).toLowerCase()] = (f.values ?? []).map((v: any) => v.value).join(',');
        }
      }
      return {
        id: String(lead.id),
        pipelineId: String(lead.pipeline_id ?? ''),
        statusId: String(lead.status_id ?? ''),
        phone: null, // телефон в Amo — через contacts endpoint; для Phase 1 не требуется
        price: Number(lead.price) || 0,
        createdAt: Number(lead.created_at) || 0,
        utm,
      };
    },

    // Amo использует существующий runQuizFunnel/runTiktokFunnel (прямой доступ к Amo),
    // поэтому adapter-путь fetchDeals для Amo не задействован. Возвращаем пусто.
    async fetchDeals(): Promise<CrmDeal[]> { return []; },
  };
}
