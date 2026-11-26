// Подписка нашего входящего URL в amoCRM (/api/v4/webhooks).
//
// Зачем: без подписки amo НЕ шлёт события, и crm_leads обновляются только ежечасным
// syncCrmLeads → квал доезжает в дашборд с задержкой до часа. С подпиской на `status_lead`
// сделка, попавшая на квал-этап, засчитывается квал-лидом (с привязкой к объявлению) сразу.
//
// События:
//   add_lead    — новая сделка (заявка появляется в дашборде сразу)
//   status_lead — СМЕНА ЭТАПА (ключевое: переход на квал-этап → квал-лид на своё объявление)
// update_lead намеренно НЕ берём: он шумный (любое поле), а дозаполненные UTM подхватит
// либо ближайший status_lead (мы перечитываем сделку целиком), либо ежечасный скан.

import { prisma } from '../lib/prisma.ts';
import { config, publicBase } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';
import { getTenantAmoClient } from './tenant-amo.ts';
import { amoWritesEnabled } from '../integrations/status.ts';

const log = logger.child({ component: 'amo-webhook' });

const AMO_EVENTS = ['add_lead', 'status_lead'];

export interface EnsureAmoWebhookResult {
  ok: boolean;
  action: 'created' | 'updated' | 'reenabled' | 'exists' | 'no_inbound_url' | 'writes_disabled';
  destination?: string;
  settings?: string[];
  error?: string;
  hooks?: unknown; // сырой список подписок amo (диагностика: disabled/чужие URL)
  removed?: string[]; // наши устаревшие подписки (старый домен), которые снесли
}

export async function ensureAmoWebhook(tenantId: string): Promise<EnsureAmoWebhookResult> {
  // Подписка и удаление старых подписок — это ЗАПИСЬ в amoCRM клиента. Переключатель «Запись в amoCRM»
  // выключен → ничего не трогаем (ни список, ни подписку). Квалы тогда доезжают сканом раз в час.
  if (!(await amoWritesEnabled(tenantId))) return { ok: true, action: 'writes_disabled' };
  const wc = await prisma.webhookConfig.findFirst({
    where: { tenantId, direction: 'in', kind: 'crm_event', active: true, token: { not: null } },
  });
  if (!wc?.token) return { ok: false, action: 'no_inbound_url', error: 'нет активного входящего webhook-токена (crm_event)' };

  const base = publicBase();
  const destination = `${base}/api/hooks/in/${wc.token}`;

  const client = await getTenantAmoClient(tenantId);

  // Список подписок. Пусто → amo отдаёт 204, клиент вернёт null (см. tenant-amo authedFetch).
  const list = await client.fetch<any>('/api/v4/webhooks').catch(() => null);
  const hooks: any[] = list?._embedded?.webhooks ?? [];
  // Наши УСТАРЕВШИЕ подписки: тот же наш токен в пути, но другой хост — остаются после смены домена.
  // amo их не удаляет сама, а две живые подписки = каждое событие приходит ДВАЖДЫ: quals защищены CAS,
  // а lead.sale (apply-event.ts) шлётся без guard → дублирующийся исходящий вебхук на продаже.
  // Матчим по НАШЕМУ токену (он уникален), поэтому чужие интеграции аккаунта (wazzup/sipuni/телефония)
  // не трогаем ни при каких условиях.
  const ours = (w: any) => String(w.destination ?? '').includes(`/api/hooks/in/${wc.token}`);
  const stale = hooks.filter((w: any) => ours(w) && String(w.destination) !== destination);
  const removed: string[] = [];
  for (const s of stale) {
    await client
      .fetch('/api/v4/webhooks', { method: 'DELETE', body: JSON.stringify({ destination: s.destination }) })
      .then(() => { removed.push(String(s.destination)); log.info({ tenantId, destination: s.destination }, 'amo webhook: удалена устаревшая подписка (старый домен)'); })
      .catch((e: unknown) => log.warn({ tenantId, destination: s.destination, err: (e as Error).message }, 'amo webhook: не удалось удалить устаревшую подписку'));
  }

  const mine = hooks.find((w: any) => String(w.destination ?? '') === destination);
  // ВАЖНО: amo сам отключает (disabled=true) подписку после серии неудачных доставок —
  // она остаётся в списке, но события не шлются. Тогда переподписываем принудительно.
  const disabled = !!mine?.disabled;
  if (mine && !disabled && AMO_EVENTS.every((e) => (mine.settings ?? []).includes(e))) {
    return { ok: true, action: 'exists', destination, settings: mine.settings, hooks, removed };
  }

  // Подписываем (тот же destination amo перезаписывает — идемпотентно; disabled снимается).
  await client.fetch('/api/v4/webhooks', {
    method: 'POST',
    body: JSON.stringify({ destination, settings: AMO_EVENTS }),
  });
  log.info({ tenantId, destination, settings: AMO_EVENTS, wasDisabled: disabled }, 'amo webhook подписан');
  return {
    ok: true,
    action: disabled ? 'reenabled' : mine ? 'updated' : 'created',
    destination, settings: AMO_EVENTS, hooks, removed,
  };
}
