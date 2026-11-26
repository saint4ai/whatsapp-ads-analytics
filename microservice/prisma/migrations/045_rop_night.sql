-- 045: «Ночной ассистент» ИИ-РОПа (этап 1, без записи в Altegio): отвечает клиентам в WhatsApp ночью
-- (services/night-assistant.ts, jobs/night-assistant.ts). По умолчанию ВЫКЛ и в пробном режиме.
--  tenants.rop_night — {enabled, from, to, dailyUsd, dryRun}; NULL = выкл.
--  rop_night_dialog  — один ночной диалог (переписка × ночь): ответы ассистента (отправленные или пробные),
--                      статус (active | silenced — салон ответил сам | handed_off | limit), что хочет клиент,
--                      что сделать администратору утром, расход модели, когда ушла утренняя сводка.
-- RLS как у 040. Идемпотентно.

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_night jsonb;

CREATE TABLE IF NOT EXISTS rop_night_dialog (
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  night           date NOT NULL,
  tenant_id       text NOT NULL,
  replies         jsonb NOT NULL DEFAULT '[]'::jsonb,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'silenced', 'handed_off', 'limit')),
  lang            text,
  wants           text,
  admin_todo      text,
  cost_usd        numeric(10,5) NOT NULL DEFAULT 0,
  summary_sent_at timestamptz(3),
  updated_at      timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, night)
);
CREATE INDEX IF NOT EXISTS rop_night_dialog_tenant_night_idx ON rop_night_dialog (tenant_id, night);

ALTER TABLE rop_night_dialog ENABLE ROW LEVEL SECURITY;
ALTER TABLE rop_night_dialog FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rop_night_dialog;
CREATE POLICY tenant_isolation ON rop_night_dialog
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
