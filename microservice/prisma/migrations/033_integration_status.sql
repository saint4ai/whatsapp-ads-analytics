-- 033: статус интеграций по проекту (ТЗ этап 3 §3). Одна строка на (тенант, интеграция): работает /
-- нет данных / ошибка с короткой причиной — то, что админка показывает в «Проекты» и «Проблемы».
-- tenant_id = '_platform' — персистентный heartbeat платформенных джобов (живёт рестарт контейнера).
-- last_error — человеческая причина без секретов и URL с токенами (это обязанность reportIntegration).
-- RLS как у 029/032. Идемпотентно.

BEGIN;

CREATE TABLE IF NOT EXISTS integration_status (
  tenant_id       text NOT NULL,
  integration_id  text NOT NULL,
  state           text NOT NULL DEFAULT 'off' CHECK (state IN ('ok', 'stale', 'error', 'off')),
  last_success_at timestamp(3),
  last_error_at   timestamp(3),
  last_error      text,
  error_count_24h integer NOT NULL DEFAULT 0,
  updated_at      timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, integration_id)
);

CREATE INDEX IF NOT EXISTS integration_status_state ON integration_status (state);

ALTER TABLE integration_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_status FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON integration_status;
CREATE POLICY tenant_isolation ON integration_status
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
