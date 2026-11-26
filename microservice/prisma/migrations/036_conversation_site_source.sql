-- 036: метка «Сайт» у переписки WhatsApp (решение 23.10: трафик с сайта и лид-форм в разделе «Продажи»).
-- Переписка без рекламной метки Meta, у номера которой есть сделка или лид CRM с сайта (UTM не Meta,
-- или источник «сайт»), заведённые не позже первого сообщения: site_source = utm_source сделки
-- (google, yandex, site…), site_campaign = utm_campaign. site_checked_at — когда проверяли: фоновый
-- джоб не ходит в CRM повторно. RLS у conversations уже включена. Идемпотентно.

BEGIN;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS site_source text,
  ADD COLUMN IF NOT EXISTS site_campaign text,
  ADD COLUMN IF NOT EXISTS site_checked_at timestamp(3);

CREATE INDEX IF NOT EXISTS conversations_tenant_id_site_source_idx
  ON conversations (tenant_id) WHERE site_source IS NOT NULL;

COMMIT;
