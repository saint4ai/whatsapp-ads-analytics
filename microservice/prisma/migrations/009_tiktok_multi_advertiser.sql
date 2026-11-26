-- 009_tiktok_multi_advertiser.sql — мульти-каб TikTok (по образцу fb_ad_accounts).
-- tiktok_advertiser_id (single, legacy) остаётся; новый массив tiktok_advertiser_ids для нескольких кабинетов.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS tiktok_advertiser_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
-- бэкфилл: если у тенанта задан одиночный advertiser, кладём его в массив (чтобы не потерять текущих)
UPDATE tenants SET tiktok_advertiser_ids = jsonb_build_array(tiktok_advertiser_id)
  WHERE tiktok_advertiser_id IS NOT NULL AND (tiktok_advertiser_ids = '[]'::jsonb OR tiktok_advertiser_ids IS NULL);
