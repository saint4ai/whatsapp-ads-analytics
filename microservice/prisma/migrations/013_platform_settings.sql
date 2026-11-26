-- 011: общий (платформенный) FB System-User токен. Идемпотентно (IF NOT EXISTS) — штатный сценарий
-- переноса сервера прогоняет migrations/*.sql пакетно.
--
-- ЗАЧЕМ: мы подключаем всех клиентов ОДНИМ System User (клиенты шарят свои ad-кабинеты в наш BM).
-- Токен — свойство ПЛАТФОРМЫ, а не тенанта; свойство тенанта — только СПИСОК его кабинетов
-- (tenants.fb_ad_accounts). Раньше токен хранился per-tenant → один и тот же секрет дублировался
-- каждому клиенту, а ротация SU требовала обновить N тенантов вручную.
-- Теперь: tenants.fb_access_token_enc = ОПЦИОНАЛЬНЫЙ override (клиент со своим BM),
-- иначе берётся общий platform_settings.fb_system_user_token_enc.
--
-- Не tenant-scoped (одна строка на всю платформу) → RLS не нужен; доступ только через admin-хендлеры.
CREATE TABLE IF NOT EXISTS platform_settings (
  id                        text PRIMARY KEY DEFAULT 'singleton',
  fb_system_user_token_enc  text,
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_settings_singleton CHECK (id = 'singleton')
);

-- Синглтон-строка (пустая) — чтобы upsert в админке всегда имел цель.
INSERT INTO platform_settings (id) VALUES ('singleton') ON CONFLICT (id) DO NOTHING;
