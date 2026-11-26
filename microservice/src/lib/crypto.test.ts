import { describe, it, expect } from 'vitest';
// Ключ шифрования нужен до первого encrypt/decrypt (getKey читает env лениво). Ставим детерминированный.
process.env.MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
import { hashCode, verifyCode, encrypt, decrypt, encryptNullable, decryptNullable } from './crypto.ts';

describe('encrypt / decrypt — AES-256-GCM для секретов тенанта', () => {
  it('round-trip: decrypt(encrypt(x)) === x (в т.ч. unicode/пустая строка)', () => {
    for (const s of ['token_abc123', 'Пароль с пробелами 🔑', '', 'a'.repeat(500)]) {
      expect(decrypt(encrypt(s))).toBe(s);
    }
  });

  it('один plaintext → разный ciphertext (random IV), но оба расшифровываются', () => {
    const a = encrypt('same-secret'), b = encrypt('same-secret');
    expect(a).not.toBe(b);
    expect(decrypt(a)).toBe('same-secret');
    expect(decrypt(b)).toBe('same-secret');
  });

  it('формат iv:tag:ct (3 base64-части)', () => {
    expect(encrypt('x').split(':')).toHaveLength(3);
  });

  it('порча ciphertext/тега → decrypt БРОСАЕТ (GCM ловит подмену, не отдаёт мусор)', () => {
    const enc = encrypt('secret-value');
    const [iv, tag, ct] = enc.split(':');
    const flip = (b64: string) => { const buf = Buffer.from(b64, 'base64'); buf[0] ^= 0xff; return buf.toString('base64'); };
    expect(() => decrypt(`${iv}:${tag}:${flip(ct)}`)).toThrow(); // подменённый ct
    expect(() => decrypt(`${iv}:${flip(tag)}:${ct}`)).toThrow(); // подменённый auth-tag
    expect(() => decrypt('not-a-valid-payload')).toThrow();      // битый формат
  });

  it('encryptNullable/decryptNullable: null проходит насквозь', () => {
    expect(encryptNullable(null)).toBeNull();
    expect(decryptNullable(null)).toBeNull();
    expect(decryptNullable(encryptNullable('v'))).toBe('v');
  });
});

describe('hashCode / verifyCode — код-пароль дашборда', () => {
  it('верный код проходит, неверный — нет', () => {
    const h = hashCode('SunFlower-42');
    expect(verifyCode('SunFlower-42', h)).toBe(true);
    expect(verifyCode('sunflower-42', h)).toBe(false); // регистр важен
    expect(verifyCode('SunFlower-43', h)).toBe(false);
    expect(verifyCode('', h)).toBe(false);
  });

  it('соль случайная: один код → разные хеши, но оба валидны', () => {
    const a = hashCode('same-code-123');
    const b = hashCode('same-code-123');
    expect(a).not.toBe(b);            // разная соль
    expect(verifyCode('same-code-123', a)).toBe(true);
    expect(verifyCode('same-code-123', b)).toBe(true);
  });

  it('битый формат хеша не роняет, а возвращает false', () => {
    expect(verifyCode('x', 'no-colon')).toBe(false);
    expect(verifyCode('x', '')).toBe(false);
    expect(verifyCode('x', 'onlysalt:')).toBe(false);
  });

  it('формат хеша — salt_b64:hash_b64', () => {
    const h = hashCode('abc123');
    expect(h.split(':')).toHaveLength(2);
    expect(h.split(':').every((p) => p.length > 0)).toBe(true);
  });
});
