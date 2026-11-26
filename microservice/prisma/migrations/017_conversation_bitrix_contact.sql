-- 017: материализованная привязка WhatsApp-переписки к контакту Bitrix (для атрибуции сделок к
-- рекламе по телефону). Идемпотентно (IF NOT EXISTS) — штатный перенос прогоняет migrations/*.sql.
--
-- ЗАЧЕМ. Клиент ставит кнопку WhatsApp на FB-рекламу; переписка знает объявление (ctwa_clid →
-- source_ad_id), а сделка Bitrix метку не несёт (замер Карго: сделок с utm — единицы, все Google;
-- телефонное пересечение WhatsApp↔Bitrix = 100%). Сшиваем по телефону: переписка → контакт Bitrix →
-- сделки контакта. Резолв телефон→контакт (crm.duplicate.findbycomm) ДОРОГОЙ, поэтому НЕ на лету на
-- каждой загрузке дашборда, а ОДИН РАЗ фоном (jobs/bitrix-contact-resolver) и в кэш здесь.
--
-- bitrix_contact_id — id контакта Bitrix, найденного по телефону переписки (NULL = не резолвили/не
-- нашли). bitrix_matched_at — время последней попытки резолва (для ретрая: лид мог написать раньше,
-- чем завели контакт; ретраим, пока не появится или не выйдет из окна свежести).
-- Дашборд строит carту contactId→ad_id из переписок с проставленным bitrix_contact_id — чтение БД,
-- без живых запросов в Bitrix.

BEGIN;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS bitrix_contact_id text,
  ADD COLUMN IF NOT EXISTS bitrix_matched_at timestamp;

-- Резолвер ищет НЕпривязанные (bitrix_contact_id IS NULL) свежие переписки с меткой и телефоном.
CREATE INDEX IF NOT EXISTS idx_conversations_bitrix_unresolved
  ON conversations (tenant_id, first_message_at)
  WHERE bitrix_contact_id IS NULL AND source_ad_id IS NOT NULL AND contact_phone IS NOT NULL;

-- Дашборд читает привязанные (bitrix_contact_id IS NOT NULL) по тенанту.
CREATE INDEX IF NOT EXISTS idx_conversations_bitrix_resolved
  ON conversations (tenant_id)
  WHERE bitrix_contact_id IS NOT NULL;

COMMIT;
