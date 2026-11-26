-- Вернуть FORCE на все таблицы с включённым RLS.
-- Зачем: политики RLS не применяются к ВЛАДЕЛЬЦУ таблиц (orbita_app) без FORCE.
-- backup-orbita-db.sh снимает FORCE перед pg_dump → в дампе его нет → restore не вернёт.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT relname FROM pg_class
            WHERE relrowsecurity AND relkind='r' AND relnamespace='public'::regnamespace
  LOOP
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
