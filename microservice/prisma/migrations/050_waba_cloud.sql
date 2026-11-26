-- 050: номер на официальном WhatsApp Cloud API (WABA) — параллельно с действующим провайдером (пилот Radar).
--  instances.kind = 'evolution' (как раньше) | 'waba'. Для waba: waba_id, phone_number_id, webhook_token (неугадываемый
--  сегмент Callback URL /wa/cloud/<token>), verify_token (hub.verify_token при подписке вебхука в Meta), app_secret_enc
--  (опционально: проверка X-Hub-Signature-256), provider_name (кто отвечает клиентам — подпись маркеров исходящих),
--  last_webhook_at (статус в админке). Сообщения и переписки — в тех же conversations/messages.
--  tenants.capi_bm — CAPI business_messaging (whatsapp) для WABA: выключено по умолчанию.
-- Идемпотентно.

BEGIN;

ALTER TABLE instances ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'evolution';
ALTER TABLE instances ADD COLUMN IF NOT EXISTS waba_id text;
ALTER TABLE instances ADD COLUMN IF NOT EXISTS phone_number_id text;
ALTER TABLE instances ADD COLUMN IF NOT EXISTS webhook_token text;
ALTER TABLE instances ADD COLUMN IF NOT EXISTS verify_token text;
ALTER TABLE instances ADD COLUMN IF NOT EXISTS app_secret_enc text;
ALTER TABLE instances ADD COLUMN IF NOT EXISTS provider_name text;
ALTER TABLE instances ADD COLUMN IF NOT EXISTS last_webhook_at timestamptz(3);
DO $$ BEGIN
  ALTER TABLE instances ADD CONSTRAINT instances_kind_check CHECK (kind IN ('evolution', 'waba'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS instances_phone_number_id_key ON instances (phone_number_id) WHERE phone_number_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS instances_webhook_token_key ON instances (webhook_token) WHERE webhook_token IS NOT NULL;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS capi_bm jsonb;

COMMIT;
