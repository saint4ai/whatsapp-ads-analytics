-- 031: «Короткое название» проекта — для шапки дашборда на телефоне и подписи иконки приложения
-- (short_name манифеста). NULL = берём полное name. Решение владельца 22.10.2026 (длинные названия).
-- Идемпотентно.

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS short_name varchar(16);

COMMIT;
