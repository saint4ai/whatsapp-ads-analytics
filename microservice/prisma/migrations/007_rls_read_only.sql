-- 007_rls_read_only.sql — RLS изолирует ТОЛЬКО чтение (USING); запись разрешена всем (WITH CHECK true).
-- Экспозиция, которую закрываем — кросс-тенант ЧТЕНИЕ (клиент видит чужие данные). Запись делает
-- доверенный код приложения (сам ставит tenant_id) + идёт из крон/вебхук-путей без контекста, где
-- строгий WITH CHECK ложно ронял вставки. USING (чтение) остаётся строгим — забытый WHERE не утечёт.

DROP POLICY IF EXISTS tenant_isolation ON conversations;
CREATE POLICY tenant_isolation ON conversations
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON messages;
CREATE POLICY tenant_isolation ON messages
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON ad_mappings;
CREATE POLICY tenant_isolation ON ad_mappings
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON unmatched_amo_events;
CREATE POLICY tenant_isolation ON unmatched_amo_events
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON amo_pipeline_config;
CREATE POLICY tenant_isolation ON amo_pipeline_config
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON telegram_subscribers;
CREATE POLICY tenant_isolation ON telegram_subscribers
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON instances;
CREATE POLICY tenant_isolation ON instances
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON daily_metrics;
CREATE POLICY tenant_isolation ON daily_metrics
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON report_subscribers;
CREATE POLICY tenant_isolation ON report_subscribers
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON crm_leads;
CREATE POLICY tenant_isolation ON crm_leads
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON webhook_configs;
CREATE POLICY tenant_isolation ON webhook_configs
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

DROP POLICY IF EXISTS tenant_isolation ON utm_ad_snapshots;
CREATE POLICY tenant_isolation ON utm_ad_snapshots
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (true);

-- ── ОДНОРАЗОВЫЙ ops-шаг (НЕ идемпотентен, применён на проде вручную) ──────────
-- RLS игнорируется SUPERUSER/BYPASSRLS-ролью. Приложение ходило под orbita_app с обоими
-- атрибутами → политики выше не действовали бы. Снято (least privilege + включение RLS):
--   ALTER ROLE orbita_app NOSUPERUSER NOBYPASSRLS;
-- + рестарт микросервиса (свежие не-супер соединения). orbita_app остаётся ВЛАДЕЛЬЦЕМ таблиц,
-- поэтому FORCE ROW LEVEL SECURITY обязателен (владелец иначе обходит RLS). При восстановлении
-- из бэкапа/пересоздании роли — повторить этот ALTER ROLE (иначе RLS снова no-op).
