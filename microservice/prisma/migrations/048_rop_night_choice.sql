-- 048: ночной ассистент, этап 2 — выбор клиента из свободных окошек Altegio (только чтение Altegio, записи не создаём).
-- choice: {date, time, staffId, staff, category, locId, location, service, serviceId, minutes, at} — окошко, которое клиент
-- выбрал ночью из предложенных; утром — первым в сводке («подтвердить и отправить предоплату»). Предложенные
-- окошки хранятся в replies[].offers (jsonb, без миграции).
BEGIN;
ALTER TABLE rop_night_dialog ADD COLUMN IF NOT EXISTS choice jsonb;
COMMIT;
