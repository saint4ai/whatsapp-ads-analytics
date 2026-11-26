-- Phase: report_bot — клиентский Telegram-бот отчётов по таргету.
-- Добавляет: (1) Tenant.report_access_code — код-пароль клиента для подписки в боте;
--            (2) таблицу report_subscribers — подписчики клиентского бота (отдельно от
--                telegram_subscribers, который обслуживает внутренние ops-алёрты).
--
-- Как применить:
--   psql "$DATABASE_URL" -f prisma/migrations/004_report_bot.sql
-- После — npm run db:generate (пересборка prisma client).
--
-- Backward-compatible: новая колонка nullable + новая таблица. Существующие данные не трогаются.

BEGIN;

-- (1) Код-пароль клиента (уникален по всем тенантам, nullable — задаётся из админки).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS report_access_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS tenants_report_access_code_key ON tenants (report_access_code);

-- (2) Подписчики клиентского бота отчётов.
CREATE TABLE IF NOT EXISTS report_subscribers (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  chat_id       TEXT NOT NULL,
  username      TEXT,
  first_name    TEXT,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  subscribed_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_sent_at  TIMESTAMP(3)
);

-- Один подписчик (chat) на тенанта.
CREATE UNIQUE INDEX IF NOT EXISTS report_subscribers_tenant_id_chat_id_key ON report_subscribers (tenant_id, chat_id);
-- Быстрая выборка активных подписчиков тенанта при рассылке.
CREATE INDEX IF NOT EXISTS report_subscribers_tenant_id_active_idx ON report_subscribers (tenant_id, active);

COMMIT;
