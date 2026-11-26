-- Серверная доставка дашборда: код-пароль клиента (/d/:slug). scrypt-хеш, не plaintext.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS dashboard_access_code_hash text;
