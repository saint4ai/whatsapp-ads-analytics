-- 022: pixel_id в дедуп CAPI-событий. Иначе при смене пикселя события «уже отправлены» и не летят в
-- новый пиксель. Ключ дедупа теперь (тенант, сделка, этап, пиксель). Идемпотентно.

BEGIN;

ALTER TABLE capi_sent_events ADD COLUMN IF NOT EXISTS pixel_id text NOT NULL DEFAULT '';
DROP INDEX IF EXISTS capi_sent_events_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS capi_sent_events_uniq ON capi_sent_events (tenant_id, deal_id, stage_id, pixel_id);

COMMIT;
