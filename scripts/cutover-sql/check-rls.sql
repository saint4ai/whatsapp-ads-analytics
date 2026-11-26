SELECT '  таблиц: ' || count(*) FILTER (WHERE relrowsecurity) || ' с RLS, '
                    || count(*) FILTER (WHERE relforcerowsecurity) || ' с FORCE'
  FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace
UNION ALL
SELECT '  роль:   super=' || rolsuper || ' bypassrls=' || rolbypassrls
  FROM pg_roles WHERE rolname='orbita_app';
