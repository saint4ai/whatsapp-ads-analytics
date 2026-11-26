// AES-256-GCM шифрование чувствительных полей Tenant (FB token, Amo OAuth-токены).
// Мастер-ключ — process.env.MASTER_ENCRYPTION_KEY (32 байта в base64).
// Сгенерировать: `openssl rand -base64 32` или `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
//
// Формат ciphertext: "<iv_b64>:<tag_b64>:<ct_b64>". IV — 96 бит (рекомендация для GCM),
// auth-tag — 128 бит. Один и тот же plaintext даёт разный ciphertext (random IV).

import { randomBytes, createCipheriv, createDecipheriv, createHmac, scryptSync, timingSafeEqual, type CipherGCM, type DecipherGCM } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const KEY_LEN = 32;

let cachedKey: Buffer | null = null;

function getKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.MASTER_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'MASTER_ENCRYPTION_KEY is not set. Generate with: openssl rand -base64 32',
    );
  }
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== KEY_LEN) {
    throw new Error(
      `MASTER_ENCRYPTION_KEY must be ${KEY_LEN} bytes (256 bits) base64-encoded; got ${buf.length} bytes`,
    );
  }
  cachedKey = buf;
  return buf;
}

// Форсит загрузку ключа на старте сервиса (fail-fast при деплое, а не на первом запросе).
// Возвращает длину ключа в байтах; бросает, если ключ не задан/некорректен.
export function initEncryption(): number {
  return getKey().length;
}

export function encrypt(plain: string): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, getKey(), iv) as CipherGCM;
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

export function decrypt(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('invalid encrypted payload: expected "iv:tag:ct"');
  }
  const [ivB, tagB, ctB] = parts;
  const iv = Buffer.from(ivB, 'base64');
  const tag = Buffer.from(tagB, 'base64');
  const ct = Buffer.from(ctB, 'base64');
  const decipher = createDecipheriv(ALGO, getKey(), iv) as DecipherGCM;
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

// Хеш кода-пароля дашборда: scrypt + случайная соль. Формат "salt_b64:hash_b64".
// Одностороннее (в отличие от encrypt): пароль восстанавливать не нужно, только сверять.
export function hashCode(plain: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(plain, salt, 32);
  return `${salt.toString('base64')}:${hash.toString('base64')}`;
}

/** Константное сравнение кода с хешем. false — не совпал/битый формат. */
export function verifyCode(plain: string, stored: string): boolean {
  const [saltB64, hashB64] = stored.split(':');
  if (!saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = scryptSync(plain, Buffer.from(saltB64, 'base64'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Детерминированный HMAC-SHA256 для ПОИСКОВОГО индекса по секрету (apiKey).
 *
 * Зачем: apiKey — bearer-токен, его нельзя хешировать как пароль (scrypt со случайной солью), иначе
 * невозможен lookup по предъявленному ключу. HMAC с общим секретом даёт стабильное значение →
 * @unique-индекс работает, а в БД плейнтекста нет: дамп/компрометация БД больше не отдаёт рабочие
 * ключи всех тенантов. Значение самого ключа НЕ меняется — клиентам ничего перевыпускать не надо.
 *
 * Осознанный размен: общая соль (секрет) — иначе индексный поиск невозможен; HMAC защищает от чтения
 * ключей из дампа, но не от онлайн-перебора (его закрывает rate-limit на роутах). Показ ключа в
 * админке — из отдельной AES-копии (encrypt), не из hmac (он односторонний).
 */
export function hmacKey(plain: string): string {
  return createHmac('sha256', getKey()).update(plain).digest('hex');
}

/** Сравнение секретов в постоянное время (false при разной длине — длину не прячем, она не секрет). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function encryptNullable(plain: string | null | undefined): string | null {
  return plain ? encrypt(plain) : null;
}

export function decryptNullable(payload: string | null | undefined): string | null {
  return payload ? decrypt(payload) : null;
}

// CLI-helper: сгенерировать новый master-ключ. Запуск:
//   node --import tsx/esm src/lib/crypto.ts
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(randomBytes(KEY_LEN).toString('base64'));
}
