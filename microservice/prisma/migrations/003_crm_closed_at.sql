-- CRM-заявки: дата закрытия сделки в amoCRM (won/lost), чтобы считать «Продажи» по факту
-- закрытия в периоде, а не по дате прихода лида (сделки дозревают позже создания).
-- Additive/безопасно: колонка nullable, старый код её не использует; бэкфилл — ближайшим
-- ежечасным syncCrmLeads (скан заново апсёртит окно 92 дня и проставит closed_at_amo).

ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS closed_at_amo timestamp(3);

CREATE INDEX IF NOT EXISTS crm_leads_tenant_id_closed_at_amo_idx
  ON crm_leads (tenant_id, closed_at_amo);
