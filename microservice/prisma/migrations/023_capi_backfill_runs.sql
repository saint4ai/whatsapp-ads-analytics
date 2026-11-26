-- 023: журнал прогонов «Догрузить историю» — сворачиваемые отчёты в настройках CAPI. Одна строка на
-- нажатие кнопки. Крон (авто-отправку) сюда не пишем. Идемпотентно.

BEGIN;

CREATE TABLE IF NOT EXISTS capi_backfill_runs (
  id           text PRIMARY KEY,
  tenant_id    text NOT NULL,
  pixel_id     text NOT NULL,
  mode         text NOT NULL,
  deals        integer NOT NULL DEFAULT 0,
  sent         integer NOT NULL DEFAULT 0,
  already_sent integer NOT NULL DEFAULT 0,
  by_event     jsonb NOT NULL,
  window_days  integer,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS capi_backfill_runs_tenant_created ON capi_backfill_runs (tenant_id, created_at);

COMMIT;
