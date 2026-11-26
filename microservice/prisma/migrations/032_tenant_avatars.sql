-- 032: аватар компании (ТЗ редизайна §8). Картинки — в отдельной таблице, а не в tenants: Prisma без
-- select тянет все скалярные поля, и блоб по 50–200 КБ ехал бы с каждым запросом тенанта. В базе, а не
-- в томе: без нового тома в compose и без отдельного бэкапа — аватар уезжает в тот же дамп Postgres.
-- avatar_updated_at на tenants — версия для ?v= в адресе картинки (кэш браузера). RLS как у 029.
-- Идемпотентно.

BEGIN;

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS avatar_updated_at timestamp(3);

CREATE TABLE IF NOT EXISTS tenant_avatars (
  tenant_id  text PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  png256     bytea NOT NULL,
  png512     bytea NOT NULL,
  updated_at timestamp(3) NOT NULL DEFAULT now()
);

ALTER TABLE tenant_avatars ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_avatars FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenant_avatars;
CREATE POLICY tenant_isolation ON tenant_avatars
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
