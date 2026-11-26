-- 035: оценка качества переписок нейросетью (Anthropic) для раздела «Продажи».
--  conversation_scores    - оценка одной переписки (Haiku через Message Batches). PK (переписка, версия
--                           промпта): смена PROMPT_VERSION = переоценка. Телефонов в модель не уходит, номер
--                           связан с оценкой только здесь, через conversations.
--  tenant_quality_reports - дневная сводка Sonnet по проекту (читает только итоги Haiku, не переписки).
--  quality_batches        - пакеты Message Batches в работе и история расхода. Переживает рестарт: без неё
--                           пакет, отправленный до деплоя, не был бы забран, а следующий прогон оплатил бы его снова.
--  tenants.quality_analysis_enabled - опт-ин проекта (по умолчанию выкл).
-- RLS как у 033. Идемпотентно.

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS quality_analysis_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS conversation_scores (
  tenant_id       text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  prompt_version  text NOT NULL,
  model           text NOT NULL,
  scores          jsonb NOT NULL,
  total           integer NOT NULL CHECK (total BETWEEN 0 AND 10),
  loss_reason     text,
  errors          jsonb NOT NULL DEFAULT '[]'::jsonb,
  advice          text,
  evidence        jsonb NOT NULL DEFAULT '{}'::jsonb,
  scored_at       timestamp(3) NOT NULL DEFAULT now(),
  tokens_in       integer NOT NULL DEFAULT 0,
  tokens_out      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, prompt_version)
);

CREATE INDEX IF NOT EXISTS conversation_scores_tenant_id_scored_at_idx ON conversation_scores (tenant_id, scored_at);

CREATE TABLE IF NOT EXISTS tenant_quality_reports (
  tenant_id   text NOT NULL,
  day         date NOT NULL,
  model       text NOT NULL,
  report      jsonb NOT NULL,
  tokens_in   integer NOT NULL DEFAULT 0,
  tokens_out  integer NOT NULL DEFAULT 0,
  created_at  timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day)
);

CREATE TABLE IF NOT EXISTS quality_batches (
  batch_id       text PRIMARY KEY,
  tenant_id      text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('daily', 'backfill')),
  prompt_version text NOT NULL,
  model          text NOT NULL,
  requested      integer NOT NULL,
  status         text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'done', 'failed')),
  scored         integer NOT NULL DEFAULT 0,
  failed         integer NOT NULL DEFAULT 0,
  tokens_in      integer NOT NULL DEFAULT 0,
  tokens_out     integer NOT NULL DEFAULT 0,
  cost_usd       numeric(10,4) NOT NULL DEFAULT 0,
  error          text,
  submitted_at   timestamp(3) NOT NULL DEFAULT now(),
  finished_at    timestamp(3)
);

CREATE INDEX IF NOT EXISTS quality_batches_tenant_id_submitted_at_idx ON quality_batches (tenant_id, submitted_at);
CREATE INDEX IF NOT EXISTS quality_batches_status_idx ON quality_batches (status);

-- RLS: тот же шаблон, что у 029/033 (пустой контекст = внутренний путь: крон, админка).
ALTER TABLE conversation_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversation_scores FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON conversation_scores;
CREATE POLICY tenant_isolation ON conversation_scores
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

ALTER TABLE tenant_quality_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_quality_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_quality_reports;
CREATE POLICY tenant_isolation ON tenant_quality_reports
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

ALTER TABLE quality_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE quality_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON quality_batches;
CREATE POLICY tenant_isolation ON quality_batches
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
