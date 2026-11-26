-- 024: RLS для CAPI-таблиц (как 006). Пробел из ревью: capi_sent_events и capi_backfill_runs несут
-- tenant_id, но не были покрыты RLS-политикой (defense-in-depth-бэкстоп отсутствовал). Политика
-- пермиссивна при незаданном app.current_tenant (крон/админ видят всё — не ломается), задан → строка
-- видна только своему тенанту. FORCE — чтобы owner (orbita_app) тоже подчинялся. Идемпотентно.

BEGIN;

ALTER TABLE capi_sent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE capi_sent_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON capi_sent_events;
CREATE POLICY tenant_isolation ON capi_sent_events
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

ALTER TABLE capi_backfill_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE capi_backfill_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON capi_backfill_runs;
CREATE POLICY tenant_isolation ON capi_backfill_runs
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
