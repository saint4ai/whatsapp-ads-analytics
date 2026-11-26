-- Phase 1: multi-tenant schema (BACKWARD-COMPATIBLE).
-- Создаёт Tenant + добавляет tenant_id во все доменные таблицы +
-- бэкфиллит существующие Orbita-записи в tenant_orbita.
--
-- ⚠️ Orbita production не должен сломаться после применения миграции:
-- все tenant_id колонки имеют DEFAULT 'tenant_orbita', поэтому старый код
-- (который про tenant_id ничего не знает) продолжит работать без изменений —
-- Postgres автоматически проставит default при INSERT'ах.
-- DEFAULT снимем отдельной миграцией ПОСЛЕ того как новый код развёрнут
-- и явно проставляет tenant_id во всех INSERT-местах (Phase 9 cleanup).
--
-- Как применить:
--   psql "$DATABASE_URL" -f prisma/migrations/001_multi_tenant_init.sql
-- После — npm run db:generate (пересборка prisma client).
--
-- ВАЖНО: api_key для Orbita проставлен placeholder'ом — сменить через админку
-- (POST /admin/tenants/:id/api-key/rotate) сразу после деплоя.

BEGIN;

-- 1. Tenant table -----------------------------------------------------------

CREATE TABLE tenants (
  id                       TEXT PRIMARY KEY,
  slug                     TEXT NOT NULL UNIQUE,
  name                     TEXT NOT NULL,
  api_key                  TEXT NOT NULL UNIQUE,
  fb_access_token_enc      TEXT,
  fb_ad_accounts           JSONB NOT NULL DEFAULT '[]'::jsonb,
  amo_subdomain            TEXT,
  amo_integration_id       TEXT,
  amo_client_secret_enc    TEXT,
  amo_access_token_enc     TEXT,
  amo_refresh_token_enc    TEXT,
  amo_token_expires_at     TIMESTAMP(3),
  tg_alert_chat_id         TEXT,
  site_domain              TEXT,
  active                   BOOLEAN NOT NULL DEFAULT TRUE,
  deleted_at               TIMESTAMP(3),
  created_at               TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at               TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX tenants_active_deleted_at_idx ON tenants(active, deleted_at);

-- 2. Orbita tenant (бэкфилл всех существующих записей через этот id) ----------

INSERT INTO tenants (
  id, slug, name, api_key,
  fb_ad_accounts, amo_subdomain,
  active, created_at, updated_at
) VALUES (
  'tenant_orbita',
  'orbita',
  'Orbita Education',
  'PLACEHOLDER_ROTATE_VIA_ADMIN_UI',
  '["act_688536450091617","act_1254961403085855"]'::jsonb,
  'orbita-edu.amocrm.ru',
  TRUE,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
);

-- 3. instances --------------------------------------------------------------
-- DEFAULT 'tenant_orbita' даёт backward-compat: старый код пишет без tenant_id, Postgres сам подставит.

ALTER TABLE instances ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_orbita';
ALTER TABLE instances ADD CONSTRAINT instances_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX instances_tenant_id_idx ON instances(tenant_id);

-- 4. conversations ----------------------------------------------------------

ALTER TABLE conversations ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_orbita';
ALTER TABLE conversations ADD CONSTRAINT conversations_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE;

-- amo_lead_id: drop single-column unique, add composite (tenant_id, amo_lead_id)
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_amo_lead_id_key;
CREATE UNIQUE INDEX conversations_tenant_id_amo_lead_id_key
  ON conversations(tenant_id, amo_lead_id);

CREATE INDEX conversations_tenant_id_last_message_at_idx
  ON conversations(tenant_id, last_message_at);

-- 5. messages ---------------------------------------------------------------

ALTER TABLE messages ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_orbita';
ALTER TABLE messages ADD CONSTRAINT messages_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX messages_tenant_id_idx ON messages(tenant_id);

-- 6. ad_mappings ------------------------------------------------------------

ALTER TABLE ad_mappings ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_orbita';
ALTER TABLE ad_mappings ADD CONSTRAINT ad_mappings_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE ad_mappings DROP CONSTRAINT IF EXISTS ad_mappings_ad_id_key;
CREATE UNIQUE INDEX ad_mappings_tenant_id_ad_id_key
  ON ad_mappings(tenant_id, ad_id);

-- 7. unmatched_amo_events ---------------------------------------------------

ALTER TABLE unmatched_amo_events ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_orbita';
ALTER TABLE unmatched_amo_events ADD CONSTRAINT unmatched_amo_events_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE unmatched_amo_events DROP CONSTRAINT IF EXISTS unmatched_amo_events_amo_lead_id_key;
CREATE UNIQUE INDEX unmatched_amo_events_tenant_id_amo_lead_id_key
  ON unmatched_amo_events(tenant_id, amo_lead_id);
CREATE INDEX unmatched_amo_events_tenant_id_resolved_at_idx
  ON unmatched_amo_events(tenant_id, resolved_at);

-- 8. amo_pipeline_config ----------------------------------------------------
-- PK change: pipeline_id → (tenant_id, pipeline_id) composite.

ALTER TABLE amo_pipeline_config ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_orbita';
ALTER TABLE amo_pipeline_config DROP CONSTRAINT amo_pipeline_config_pkey;
ALTER TABLE amo_pipeline_config ADD CONSTRAINT amo_pipeline_config_pkey
  PRIMARY KEY (tenant_id, pipeline_id);
ALTER TABLE amo_pipeline_config ADD CONSTRAINT amo_pipeline_config_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE;

-- 9. telegram_subscribers ---------------------------------------------------

ALTER TABLE telegram_subscribers ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'tenant_orbita';
ALTER TABLE telegram_subscribers ADD CONSTRAINT telegram_subscribers_tenant_id_fkey
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE telegram_subscribers DROP CONSTRAINT IF EXISTS telegram_subscribers_chat_id_key;
CREATE UNIQUE INDEX telegram_subscribers_tenant_id_chat_id_key
  ON telegram_subscribers(tenant_id, chat_id);
CREATE INDEX telegram_subscribers_tenant_id_active_idx
  ON telegram_subscribers(tenant_id, active);

COMMIT;

-- Verify (запустить отдельно):
--   SELECT 'tenants' AS t, COUNT(*) FROM tenants
--   UNION ALL SELECT 'instances_no_tenant', COUNT(*) FROM instances WHERE tenant_id IS NULL
--   UNION ALL SELECT 'conversations_no_tenant', COUNT(*) FROM conversations WHERE tenant_id IS NULL
--   UNION ALL SELECT 'messages_no_tenant', COUNT(*) FROM messages WHERE tenant_id IS NULL;
-- Все *_no_tenant строки должны быть = 0.
--
-- После полного rollout нового кода (когда все INSERT'ы пишут tenant_id явно):
--   ALTER TABLE instances           ALTER COLUMN tenant_id DROP DEFAULT;
--   ALTER TABLE conversations       ALTER COLUMN tenant_id DROP DEFAULT;
--   ALTER TABLE messages            ALTER COLUMN tenant_id DROP DEFAULT;
--   ALTER TABLE ad_mappings         ALTER COLUMN tenant_id DROP DEFAULT;
--   ALTER TABLE unmatched_amo_events ALTER COLUMN tenant_id DROP DEFAULT;
--   ALTER TABLE amo_pipeline_config ALTER COLUMN tenant_id DROP DEFAULT;
--   ALTER TABLE telegram_subscribers ALTER COLUMN tenant_id DROP DEFAULT;
-- Это второй файл миграции 002_drop_tenant_id_defaults.sql (когда придёт время).
