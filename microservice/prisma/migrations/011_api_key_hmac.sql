-- 011: убираем плейнтекст apiKey из БД — поисковый HMAC-индекс + AES-копия для показа в админке.
-- Идемпотентно. Аддитивно: колонка api_key пока ЖИВЁТ (фолбэк резолва на время выкатки), её дропает
-- отдельная миграция 012 — только после того, как бэкфилл (на старте сервиса) проставит api_key_hmac
-- ВСЕМ тенантам и это проверено на проде. Так выкатка не может уронить auth клиентского дашборда.
--
-- Бэкфилл делает ПРИЛОЖЕНИЕ (lib/tenant-context.backfillApiKeyHmac на старте), а не SQL: HMAC/AES
-- считаются на MASTER_ENCRYPTION_KEY, которого в БД нет.
BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS api_key_hmac text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS api_key_enc  text;

-- @unique в schema.prisma → уникальный индекс. NULL'ы Postgres в уникальном индексе не конфликтуют,
-- поэтому индекс можно завести ДО бэкфилла.
CREATE UNIQUE INDEX IF NOT EXISTS tenants_api_key_hmac_key ON tenants (api_key_hmac);

COMMIT;
