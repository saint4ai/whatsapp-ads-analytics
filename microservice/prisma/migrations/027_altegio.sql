-- 027: Altegio (ex-YCLIENTS) — третья CRM-интеграция.
-- Платформенные креды (partner + user токен приложения) в platform_settings, per-tenant список
-- филиалов сети в tenants.altegio_location_ids. crmType='altegio' выбирает коннектор.

BEGIN;

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS altegio_partner_token_enc TEXT,
  ADD COLUMN IF NOT EXISTS altegio_user_token_enc TEXT;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS altegio_location_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
