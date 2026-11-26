-- 043: расшифровка голосовых клиентов (свой сервис orbita-stt, faster-whisper на CPU; данные не уходят третьим лицам).
-- Расшифровываем выборочно (services/stt.ts): голосовое клиента без ответа салона в открытом диалоге ИИ-РОПа, ≤3 мин,
-- не больше tenants.rop_stt_daily в день. Результат кешируется в messages — повторно не расшифровываем:
--   transcript      — текст (NULL при неудаче)
--   transcript_at   — когда расшифровали или пытались (не NULL = больше не пробуем)
--   transcript_lang — язык (ru/kk/…), либо too_long / error при отказе
-- Аудио не хранится нигде. Идемпотентно.

BEGIN;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS transcript text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS transcript_at timestamptz(3);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS transcript_lang text;
CREATE INDEX IF NOT EXISTS messages_tenant_transcript_at_idx ON messages (tenant_id, transcript_at) WHERE transcript_at IS NOT NULL;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS rop_stt_daily integer NOT NULL DEFAULT 50;

COMMIT;
