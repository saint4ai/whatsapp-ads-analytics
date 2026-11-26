-- Phase: crm_leads — построчное зеркало сделок amoCRM (1:1 с CRM).
-- Зачем: «Лиды» на дашборде должны считаться по факту попадания сделки в amoCRM
-- (а не по счётчикам Facebook). Наполняется вебхуком (реалтайм) + ежечасным сканом
-- (гарантия полноты + бэкфилл прошлого месяца).
--
-- Как применить:
--   psql "$DATABASE_URL" -f prisma/migrations/002_crm_leads.sql
-- После — npm run db:generate (пересборка prisma client).
--
-- Backward-compatible: только НОВАЯ таблица, существующие не трогаются. Orbita не затронут.

BEGIN;

CREATE TABLE IF NOT EXISTS crm_leads (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
  amo_lead_id     TEXT NOT NULL,
  pipeline_id     INTEGER,
  status_id       INTEGER,
  created_at_amo  TIMESTAMP(3),
  name            TEXT,
  price           NUMERIC(12,2) DEFAULT 0,
  contact_phone   TEXT,
  utm_source      TEXT,
  utm_campaign    TEXT,
  utm_content     TEXT,
  utm_term        TEXT,
  source          TEXT NOT NULL DEFAULT 'untagged', -- whatsapp | site | tiktok | untagged
  source_ad_id    TEXT,
  is_qualified    BOOLEAN NOT NULL DEFAULT FALSE,
  is_won          BOOLEAN NOT NULL DEFAULT FALSE,
  is_lost         BOOLEAN NOT NULL DEFAULT FALSE,
  raw_json        JSONB,
  first_seen_at   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Идемпотентность пушей вебхука/скана: один лид на тенанта.
CREATE UNIQUE INDEX IF NOT EXISTS crm_leads_tenant_id_amo_lead_id_key ON crm_leads (tenant_id, amo_lead_id);
-- Счёт за период по дню создания сделки.
CREATE INDEX IF NOT EXISTS crm_leads_tenant_id_created_at_amo_idx ON crm_leads (tenant_id, created_at_amo);
-- Разбивка по источникам.
CREATE INDEX IF NOT EXISTS crm_leads_tenant_id_source_idx ON crm_leads (tenant_id, source);

COMMIT;
