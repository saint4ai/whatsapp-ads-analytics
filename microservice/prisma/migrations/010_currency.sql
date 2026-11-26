-- 010: мультивалюта (F5 spend, F6 сделки). Идемпотентно (IF NOT EXISTS / guard-блоки) —
-- штатный сценарий переноса сервера прогоняет migrations/*.sql пакетно.
BEGIN;

-- F6: валюта цены сделки (валюта аккаунта amo). Существующие строки → 'KZT' (Orbita/Orb Academy — KZT).
ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS price_currency text NOT NULL DEFAULT 'KZT';

-- F5: обобщаем fx_rate с USD-only до {валюта→KZT}.
--  (1) добавить currency (существующие строки = USD),
--  (2) переименовать usd_to_kzt → to_kzt (только если ещё не переименован),
--  (3) сменить PK date → (currency, date).
ALTER TABLE fx_rate ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'USD';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fx_rate' AND column_name = 'usd_to_kzt')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fx_rate' AND column_name = 'to_kzt') THEN
    ALTER TABLE fx_rate RENAME COLUMN usd_to_kzt TO to_kzt;
  END IF;
END $$;

DO $$
BEGIN
  -- старый PK был по date; меняем на (currency, date). Имя констрейнта в обоих случаях fx_rate_pkey.
  IF EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
    WHERE c.conname = 'fx_rate_pkey' AND t.relname = 'fx_rate'
      AND c.contype = 'p' AND array_length(c.conkey, 1) = 1
  ) THEN
    ALTER TABLE fx_rate DROP CONSTRAINT fx_rate_pkey;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
    WHERE c.conname = 'fx_rate_pkey' AND t.relname = 'fx_rate' AND c.contype = 'p'
  ) THEN
    ALTER TABLE fx_rate ADD CONSTRAINT fx_rate_pkey PRIMARY KEY (currency, date);
  END IF;
END $$;

COMMIT;
