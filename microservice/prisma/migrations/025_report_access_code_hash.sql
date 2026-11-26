-- 025: hmac-хеш код-пароля отчётов (как apiKeyHmac/dashboardAccessCodeHash). Пробел из ревью:
-- report_access_code лежал ПЛЕЙНТЕКСТОМ, тогда как соседние креды хешированы — дамп БД отдавал бы
-- рабочие коды всех тенантов. Добавляем колонку; бэкфилл (hmac существующих + обнуление плейнтекста)
-- делает Node-скрипт (hmacKey требует секрет из config). Дроп report_access_code — отдельным шагом
-- после проверки. Идемпотентно; NULL-и в unique-индексе Postgres допускает.

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS report_access_code_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS tenants_report_access_code_hash_key ON tenants (report_access_code_hash);

COMMIT;
