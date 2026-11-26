-- 021: дедуп отправленных CAPI-событий — одно событие на (тенант, сделка, этап). Идемпотентно.

BEGIN;

CREATE TABLE IF NOT EXISTS capi_sent_events (
  id         text PRIMARY KEY,
  tenant_id  text NOT NULL,
  deal_id    text NOT NULL,
  stage_id   text NOT NULL,
  event_name text NOT NULL,
  sent_at    timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS capi_sent_events_uniq ON capi_sent_events (tenant_id, deal_id, stage_id);
CREATE INDEX IF NOT EXISTS capi_sent_events_tenant ON capi_sent_events (tenant_id);

COMMIT;
