-- 046: единый учёт расхода ИИ (services/ai-usage.ts): проект × день (Алматы) × функция × модель.
--  feature: rop | rop_hot | night | quality_score | quality_report | stt (свой сервер, $0 — считаем количество).
--  tenant_id '_platform' — платформенные вызовы без проекта.
-- Backfill истории (идемпотентно, ON CONFLICT DO NOTHING — повторный прогон ничего не удваивает):
--  rop_usage → rop (кеш в истории не разделён: tokens_in уже включает кеш);
--  rop_night_dialog → night (вызовы = ответы с by model/handoff; токены в истории не хранились);
--  quality_batches (done) → quality_score (стоимость из пакета, со скидкой Batch);
--  tenant_quality_reports → quality_report (стоимость по цене Sonnet 5.5: $2 / $10 за 1M — раньше не писалась);
--  messages.transcript_at → stt (количество расшифровок, $0).
-- rop_usage дальше не пишется (лимиты ИИ-РОПа считаются по ai_usage), таблица остаётся для истории.

BEGIN;

CREATE TABLE IF NOT EXISTS ai_usage (
  tenant_id   text NOT NULL DEFAULT '_platform',
  day         date NOT NULL,
  feature     text NOT NULL,
  model       text NOT NULL,
  calls       integer NOT NULL DEFAULT 0,
  tokens_in   integer NOT NULL DEFAULT 0,
  tokens_out  integer NOT NULL DEFAULT 0,
  cache_read  integer NOT NULL DEFAULT 0,
  cache_write integer NOT NULL DEFAULT 0,
  cost_usd    numeric(12,6) NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, feature, model)
);
CREATE INDEX IF NOT EXISTS ai_usage_day_idx ON ai_usage (day);

INSERT INTO ai_usage (tenant_id, day, feature, model, calls, tokens_in, tokens_out, cost_usd)
SELECT tenant_id, day, 'rop', model, calls, tokens_in, tokens_out, cost_usd FROM rop_usage
ON CONFLICT DO NOTHING;

INSERT INTO ai_usage (tenant_id, day, feature, model, calls, cost_usd)
SELECT tenant_id, night, 'night', 'claude-sonnet-5-5',
       sum((SELECT count(*) FROM jsonb_array_elements(replies) r WHERE r->>'by' IN ('model', 'handoff')))::int,
       sum(cost_usd)
FROM rop_night_dialog GROUP BY tenant_id, night
ON CONFLICT DO NOTHING;

INSERT INTO ai_usage (tenant_id, day, feature, model, calls, tokens_in, tokens_out, cost_usd)
SELECT tenant_id, (submitted_at + interval '5 hours')::date, 'quality_score', model,
       sum(requested)::int, sum(tokens_in)::int, sum(tokens_out)::int, sum(cost_usd)
FROM quality_batches WHERE status = 'done'
GROUP BY 1, 2, 4
ON CONFLICT DO NOTHING;

INSERT INTO ai_usage (tenant_id, day, feature, model, calls, tokens_in, tokens_out, cost_usd)
SELECT tenant_id, day, 'quality_report', model, count(*)::int, sum(tokens_in)::int, sum(tokens_out)::int,
       sum(tokens_in * 2.0 / 1e6 + tokens_out * 10.0 / 1e6)
FROM tenant_quality_reports GROUP BY tenant_id, day, model
ON CONFLICT DO NOTHING;

INSERT INTO ai_usage (tenant_id, day, feature, model, calls)
SELECT tenant_id, (transcript_at + interval '5 hours')::date, 'stt', 'faster-whisper', count(*)::int
FROM messages WHERE transcript_at IS NOT NULL
GROUP BY 1, 2
ON CONFLICT DO NOTHING;

-- RLS как у 040 (пустой контекст = внутренний путь: крон, админка).
ALTER TABLE ai_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_usage;
CREATE POLICY tenant_isolation ON ai_usage
  USING (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  )
  WITH CHECK (
    current_setting('app.current_tenant', true) IS NULL
    OR current_setting('app.current_tenant', true) = ''
    OR tenant_id = current_setting('app.current_tenant', true)
  );

COMMIT;
