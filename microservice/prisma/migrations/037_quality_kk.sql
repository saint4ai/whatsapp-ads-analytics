-- 037: советы нейросети на казахском (решение 23.10: «интерфейс в казахской версии тоже казахский»).
-- conversation_scores.advice_kk — совет менеджеру по-казахски (как advice, ≤110 знаков). Казахские
-- комментарии к ошибкам лежат в errors (jsonb, поле comment_kk), сводка Sonnet — в report (jsonb, блок kk):
-- для них колонок не нужно. Идемпотентно.

BEGIN;

ALTER TABLE conversation_scores
  ADD COLUMN IF NOT EXISTS advice_kk text;

COMMIT;
