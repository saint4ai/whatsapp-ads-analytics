-- 026: дроп плейнтекст-колонки report_access_code. Код-пароль отчётов теперь только в
-- report_access_code_hash (025 + бэкфилл: hmac существующих, плейнтекст обнулён). Работа чтения по
-- hash подтверждена. DROP COLUMN снимает и unique-индекс колонки. Идемпотентно.

BEGIN;

DROP INDEX IF EXISTS tenants_report_access_code_key;
ALTER TABLE tenants DROP COLUMN IF EXISTS report_access_code;

COMMIT;
