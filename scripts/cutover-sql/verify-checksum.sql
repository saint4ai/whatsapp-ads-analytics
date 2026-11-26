-- Числа строк совпадают, а содержимое может разойтись (аудит поймал 203 такие строки).
-- Поэтому сверяем КОНТРОЛЬНУЮ СУММУ содержимого, а не count(*).
SELECT 'crm_leads: ' || md5(string_agg(id::text || coalesce(status_id::text,'') || coalesce(price::text,''), '|' ORDER BY id))
  FROM crm_leads
UNION ALL
SELECT 'daily_metrics: ' || md5(string_agg(id::text || coalesce(metrics_json::text,''), '|' ORDER BY id))
  FROM daily_metrics;
