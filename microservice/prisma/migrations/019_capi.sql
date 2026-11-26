-- 019: CAPI (Meta Conversions API) — отправка событий «квал»/«продажа» из CRM в пиксель, чтобы Meta
-- оптимизировала WhatsApp-рекламу под качественных лидов, а не под «начало переписки».
-- Идемпотентно (IF NOT EXISTS). Опт-ин: capi_enabled по умолчанию false (это запись в живой пиксель).

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS capi_enabled    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS capi_pixel_id   text,
  ADD COLUMN IF NOT EXISTS capi_event_qual text,
  ADD COLUMN IF NOT EXISTS capi_event_sale text;

COMMIT;
