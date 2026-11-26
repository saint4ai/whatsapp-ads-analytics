-- 020: CAPI — карта «этап CRM → событие пикселя» (несколько событий, по одному на этап трекинга
-- дашборда: квал + отслеживаемые + продажа). Заменяет одиночные capi_event_qual/sale (оставлены как
-- legacy). Идемпотентно.

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS capi_event_map jsonb;

COMMIT;
