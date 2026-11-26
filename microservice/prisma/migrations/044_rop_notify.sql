-- 044: уведомления ИИ-РОПа в рабочую группу WhatsApp продавцов (jobs/rop-notify.ts).
--  tenants.rop_notify — {enabled, instance, groupJid, quietFrom, quietTo, seededAt}; NULL = выключено.
--    Отправка с номера салона (инстанс клиента) в его рабочую группу, как алерт баланса (039).
--  rop_chat_state.notified_key / notified_at — какая подсказка уже ушла в группу (ключ kind + dueAt + hintedAt):
--    та же подсказка второй раз не уходит; новая (сменился вид/срок) — уходит.
-- Идемпотентно.

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_notify jsonb;
ALTER TABLE rop_chat_state ADD COLUMN IF NOT EXISTS notified_key text;
ALTER TABLE rop_chat_state ADD COLUMN IF NOT EXISTS notified_at timestamptz(3);
CREATE INDEX IF NOT EXISTS rop_chat_state_tenant_notified_idx ON rop_chat_state (tenant_id, notified_at) WHERE notified_at IS NOT NULL;

COMMIT;
