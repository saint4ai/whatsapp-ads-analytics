-- 049: CAPI без CRM (WhatsApp) — события из переписок в пиксель/датасет Meta для проектов без CRM.
--  tenants.capi_wa — настройка режима: {enabled, events:{start:{on,name}, engaged:{on,name}}, engagedMin, adsOnly, since}.
--    Имена — только кастомные (WA_ChatStarted / WA_ChatEngaged). Пиксель и токен — общие (capi_pixel_id, токен FB).
--  Дедуп — общая capi_sent_events (deal_id = 'wa:<conversation_id>', stage_id = 'wa_start' | 'wa_engaged').
--  capi_wa_log — журнал отправок (последние 20 в админке): событие, переписка, ответ Meta, тест/живое.
-- RLS как у 040. Идемпотентно.

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS capi_wa jsonb;

CREATE TABLE IF NOT EXISTS capi_wa_log (
  id              bigserial PRIMARY KEY,
  tenant_id       text NOT NULL,
  conversation_id text,
  event_key       text NOT NULL,
  event_name      text NOT NULL,
  test            boolean NOT NULL DEFAULT false,
  ok              boolean NOT NULL,
  response        text NOT NULL DEFAULT '',
  created_at      timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS capi_wa_log_tenant_created_idx ON capi_wa_log (tenant_id, created_at DESC);

ALTER TABLE capi_wa_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE capi_wa_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON capi_wa_log;
CREATE POLICY tenant_isolation ON capi_wa_log
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  );

COMMIT;
