-- 047: оценка ответов ночного ассистента самим клиентом (раздел «ИИ-РОП» → «Ночной ассистент» в дашборде).
--  rop_night_feedback — 👍 / 👎 / «изменил и отправил» по каждому ответу ассистента (+ комментарий, исправленный
--  текст). Последние оценки попадают в промпт ночного ассистента: плохие — «как не надо / как надо», хорошие —
--  образцы тона. Одна оценка на ответ (повторная перезаписывает).
-- RLS как у 040. Идемпотентно.

BEGIN;

CREATE TABLE IF NOT EXISTS rop_night_feedback (
  tenant_id       text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  night           date NOT NULL,
  reply_index     integer NOT NULL,
  verdict         text NOT NULL CHECK (verdict IN ('good', 'bad', 'edited')),
  comment         text,
  original        text NOT NULL,
  corrected       text,
  created_at      timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, night, reply_index)
);
CREATE INDEX IF NOT EXISTS rop_night_feedback_tenant_created_idx ON rop_night_feedback (tenant_id, created_at);

ALTER TABLE rop_night_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE rop_night_feedback FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON rop_night_feedback;
CREATE POLICY tenant_isolation ON rop_night_feedback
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
