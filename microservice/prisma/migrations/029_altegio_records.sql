-- 029: Altegio — копия записей салона, сшитых с рекламной WhatsApp-перепиской. Нужна воронке салона
-- на дашборде (записались → пришли / не пришли / отменили / ждут визита, визиты и выручка по
-- объявлению): на самой переписке лежат только квал и первая продажа. Храним ТОЛЬКО записи, привязанные
-- к перепискам, — не всю базу салона. RLS как у 024. Идемпотентно.

BEGIN;

CREATE TABLE IF NOT EXISTS altegio_records (
  tenant_id       text NOT NULL,
  record_id       text NOT NULL,
  location_id     text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  attendance      integer NOT NULL,
  deleted         boolean NOT NULL DEFAULT false,
  won             boolean NOT NULL DEFAULT false,
  price           numeric(12,2),
  booked_at       timestamp(3),
  visit_at        timestamp(3),
  updated_at      timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, record_id)
);

CREATE INDEX IF NOT EXISTS altegio_records_conversation ON altegio_records (conversation_id);

ALTER TABLE altegio_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE altegio_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON altegio_records;
CREATE POLICY tenant_isolation ON altegio_records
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
