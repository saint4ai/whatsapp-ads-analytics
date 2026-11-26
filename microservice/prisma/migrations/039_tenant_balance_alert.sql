-- 039: настройка алерта о депозите рекламного кабинета Meta (jobs/ad-balance-alert.ts).
-- Повод (01.11, Luma): депозит кончился ночью 31.10, реклама стояла до утра — клиенту забыли
-- напомнить пополнить. Крон раз в час считает остаток и пишет в WhatsApp-чат с клиентом.
--  - balance_alert: {enabled, adAccount, instance, groupJid, thresholdUsd, state}; NULL = выключено.
--    Секретов не хранит (токен — платформенный/тенанта, как у остального FB-кода).
-- Идемпотентно.

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS balance_alert jsonb;

COMMIT;
