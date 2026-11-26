-- 028: Altegio — доп. критерии продажи (конструктор этапов в админке).
-- Маппинг статусов attendance уже живёт в amo_pipeline_config (pipelineId=0, CRM-агностично);
-- сюда кладём только пер-тенантные опции сверх статусов: требование оплаты, мин. сумму.

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS altegio_extra JSONB;

COMMIT;
