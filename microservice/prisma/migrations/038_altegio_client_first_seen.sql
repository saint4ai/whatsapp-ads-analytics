-- 038: когда клиент салона впервые появился в Altegio — для строки «Новые клиенты салона за период».
-- Повод (27.10, Luma): «за неделю 10 записей — абсурд, у нас 87»; 87 — записи НОВЫХ клиентов салона,
-- а дашборд показывал только тех, кто нажал кнопку WhatsApp в объявлении. Чтобы отличить нового клиента
-- от постоянного, нужна история всех записей, а не только сшитых с рекламой.
--  - phone_key: HMAC-SHA256 от последних 10 цифр телефона (ключ SESSION_SECRET). Телефонов, имён и
--    записей не храним: только «этот клиент впервые появился тогда-то»;
--  - first_at: самая ранняя дата из создания записи и визита по всем известным записям клиента.
-- RLS как у 029/032/034. Идемпотентно.

BEGIN;

CREATE TABLE IF NOT EXISTS altegio_client_first_seen (
  tenant_id   text NOT NULL,
  phone_key   text NOT NULL,
  first_at    timestamp(3) NOT NULL,
  location_id text,
  updated_at  timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, phone_key)
);

ALTER TABLE altegio_client_first_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE altegio_client_first_seen FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON altegio_client_first_seen;
CREATE POLICY tenant_isolation ON altegio_client_first_seen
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
