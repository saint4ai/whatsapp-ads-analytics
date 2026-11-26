-- 034: Параплан CRM поверх основной CRM тенанта (протокол documents/paraplan-readonly-protocol.md).
--  - tenants.paraplan_accounts_enc: список аккаунтов (по одному на филиал) одним шифрованным JSON (AES-GCM);
--  - paraplan_records: копия записей Параплана, сшитых с WhatsApp-перепиской (ученик, покупка абонемента,
--    оплата). Храним ТОЛЬКО записи, привязанные к перепискам. Никаких ФИО, дат рождения, комментариев;
--  - paraplan_daily: обезличенные дневные итоги филиала (заявки, новые ученики, продажи, оплаты),
--    чтобы сводка показывала и выручку не с рекламы.
-- RLS как у 029/032. Идемпотентно.

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS paraplan_accounts_enc text;

CREATE TABLE IF NOT EXISTS paraplan_records (
  tenant_id       text NOT NULL,
  company_id      text NOT NULL,
  record_kind     text NOT NULL CHECK (record_kind IN ('student', 'subscription', 'payment')),
  record_id       text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  bitrix_deal_id  text,
  amount          numeric(12,2),
  category        text,
  occurred_at     timestamp(3) NOT NULL,
  updated_at      timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, record_kind, record_id)
);

CREATE INDEX IF NOT EXISTS paraplan_records_conversation ON paraplan_records (conversation_id);

CREATE TABLE IF NOT EXISTS paraplan_daily (
  tenant_id              text NOT NULL,
  company_id             text NOT NULL,
  day                    date NOT NULL,
  leads                  integer NOT NULL DEFAULT 0,
  new_students           integer NOT NULL DEFAULT 0,
  subscription_sales     integer NOT NULL DEFAULT 0,
  subscription_sales_sum numeric(14,2) NOT NULL DEFAULT 0,
  payments               integer NOT NULL DEFAULT 0,
  payments_sum           numeric(14,2) NOT NULL DEFAULT 0,
  payments_by_category   jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at             timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, day)
);

ALTER TABLE paraplan_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE paraplan_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON paraplan_records;
CREATE POLICY tenant_isolation ON paraplan_records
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

ALTER TABLE paraplan_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE paraplan_daily FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON paraplan_daily;
CREATE POLICY tenant_isolation ON paraplan_daily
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
