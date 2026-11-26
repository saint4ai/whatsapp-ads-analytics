-- 018: обратная запись UTM-меток FB в сделки Bitrix. Идемпотентно (IF NOT EXISTS) — штатный перенос
-- прогоняет migrations/*.sql.
--
-- ЗАЧЕМ. Клиент хочет видеть в самой CRM, из какого объявления пришла сделка, и фильтровать/сверять с
-- дашбордом. Мы уже знаем объявление по телефонной привязке (переписка → контакт Bitrix → сделки);
-- осталось записать названия кампании/группы/объявления в СТАНДАРТНЫЕ поля сделки
-- UTM_SOURCE/UTM_MEDIUM/UTM_CAMPAIGN/UTM_TERM/UTM_CONTENT (все writable, проверено scope=['crm']).
--
-- bitrix_utm_writeback (на тенанте) — опт-ин: это ЗАПИСЬ в живой CRM, по умолчанию выкл.
-- bitrix_utm_written_at (на переписке) — дедуп: джоб берёт переписки без отметки; корректность
-- страхует правило «пишем только в пустой UTM_SOURCE» (Google/ручные метки не трогаем).

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS bitrix_utm_writeback boolean NOT NULL DEFAULT false;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS bitrix_utm_written_at timestamp;

-- Джоб ищет привязанные к контакту (bitrix_contact_id IS NOT NULL) переписки с рекламной меткой,
-- по которым UTM ещё не писали (bitrix_utm_written_at IS NULL).
CREATE INDEX IF NOT EXISTS idx_conversations_utm_unwritten
  ON conversations (tenant_id)
  WHERE bitrix_contact_id IS NOT NULL AND source_ad_id IS NOT NULL AND bitrix_utm_written_at IS NULL;

COMMIT;
