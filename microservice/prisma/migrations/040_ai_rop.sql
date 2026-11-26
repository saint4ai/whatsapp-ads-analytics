-- 040: «ИИ-РОП» — подсказки продавцам в моменте (services/ai-rop.ts, jobs/ai-rop.ts).
-- Клиентам ничего не отправляем: только подсказки в дашборде. Altegio — только чтение.
--  tenants.rop_enabled      — опт-ин проекта (по умолчанию выкл): раздел и разбор только у включённых.
--  tenants.rop_daily_usd    — дневной потолок расхода на модель (по умолчанию 2.00 $). Достигнут — модель стоит до
--                             завтра (Алматы), правила без модели работают.
--  tenants.rop_monthly_usd  — месячный потолок; NULL = без месячного.
--  tenants.rop_model        — модель обычного разбора; NULL = по умолчанию (claude-haiku-5-5).
--  tenants.rop_hot_model    — модель «горячих» диалогов (клиент ждёт ответа, почти записан); NULL = как обычная.
--  tenants.rop_playbook     — плейбук проекта (текст для системного промпта). NULL = файл rop-playbooks/<slug>.md, если есть.
--  rop_chat_state — последний разбор диалога: сводка, этап, следующий шаг (next_action) и статус подсказки.
--  rop_events     — действия продавца по подсказке (петля обучения: потом сверяем с записью в Altegio).
--  rop_usage      — расход модели по дням и моделям (дневной/месячный лимит, отчёт в админке).
-- RLS как у 035. Идемпотентно.

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_daily_usd numeric(8,2) NOT NULL DEFAULT 2.00;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_monthly_usd numeric(8,2);
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_model text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_hot_model text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_playbook text;

CREATE TABLE IF NOT EXISTS rop_chat_state (
  conversation_id     text PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  tenant_id           text NOT NULL,
  analyzed_until      timestamptz(3),
  last_model_at       timestamptz(3),
  summary             text,
  stage               text,
  closed              boolean NOT NULL DEFAULT false,
  close_reason        text,
  temperature         text,
  wants               text,
  blockers            jsonb NOT NULL DEFAULT '[]'::jsonb,
  unanswered_question text,
  next_action         jsonb,
  hinted_at           timestamptz(3),
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed', 'snoozed')),
  status_at           timestamptz(3),
  snooze_until        timestamptz(3),
  model               text,
  tokens_in           integer NOT NULL DEFAULT 0,
  tokens_out          integer NOT NULL DEFAULT 0,
  cost_usd            numeric(10,5) NOT NULL DEFAULT 0,
  updated_at          timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rop_chat_state_tenant_open_idx ON rop_chat_state (tenant_id, closed, status);
CREATE INDEX IF NOT EXISTS rop_chat_state_tenant_hinted_idx ON rop_chat_state (tenant_id, hinted_at);

CREATE TABLE IF NOT EXISTS rop_events (
  id              bigserial PRIMARY KEY,
  tenant_id       text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  action          text NOT NULL CHECK (action IN ('copied', 'opened', 'done', 'dismissed', 'snoozed')),
  kind            text,
  at              timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rop_events_tenant_at_idx ON rop_events (tenant_id, at);
CREATE INDEX IF NOT EXISTS rop_events_conversation_idx ON rop_events (conversation_id);

CREATE TABLE IF NOT EXISTS rop_usage (
  tenant_id   text NOT NULL,
  day         date NOT NULL,
  model       text NOT NULL,
  calls       integer NOT NULL DEFAULT 0,
  tokens_in   integer NOT NULL DEFAULT 0,
  tokens_out  integer NOT NULL DEFAULT 0,
  cost_usd    numeric(10,5) NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, model)
);

-- RLS: тот же шаблон, что у 035 (пустой контекст = внутренний путь: крон, админка).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rop_chat_state', 'rop_events', 'rop_usage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (
        current_setting('app.current_tenant', true) IS NULL
        OR current_setting('app.current_tenant', true) = ''
        OR tenant_id = current_setting('app.current_tenant', true)
      )
      WITH CHECK (
        current_setting('app.current_tenant', true) IS NULL
        OR current_setting('app.current_tenant', true) = ''
        OR tenant_id = current_setting('app.current_tenant', true)
      )$p$, t);
  END LOOP;
END $$;

COMMIT;
