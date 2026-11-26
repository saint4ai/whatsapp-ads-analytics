import { describe, it, expect } from 'vitest';
import { isValidAmoSubdomain } from './amo-oauth.ts';

describe('isValidAmoSubdomain — allowlist referer OAuth (H-1)', () => {
  it('пускает настоящие Amo-хосты', () => {
    expect(isValidAmoSubdomain('orbita-academy.amocrm.ru')).toBe(true);
    expect(isValidAmoSubdomain('foo-bar.amocrm.com')).toBe(true);
    expect(isValidAmoSubdomain('Orbita.AmoCRM.ru')).toBe(true); // регистронезависимо
  });

  it('отсекает хосты атакующего и обходные варианты', () => {
    expect(isValidAmoSubdomain('evil.com')).toBe(false);
    expect(isValidAmoSubdomain('amocrm.ru.evil.com')).toBe(false); // суффикс-обман
    expect(isValidAmoSubdomain('foo.amocrm.ru.evil.com')).toBe(false);
    expect(isValidAmoSubdomain('foo.amocrm.net')).toBe(false); // не ru|com
    expect(isValidAmoSubdomain('amocrm.ru')).toBe(false); // нет субдомена
    expect(isValidAmoSubdomain('foo.amocrm.ru/oauth2/access_token')).toBe(false); // путь-инъекция
    expect(isValidAmoSubdomain('foo.amocrm.ru:8080')).toBe(false); // порт
    expect(isValidAmoSubdomain('foo.amocrm.ru@evil.com')).toBe(false); // userinfo-обман
    expect(isValidAmoSubdomain('')).toBe(false);
    expect(isValidAmoSubdomain(null)).toBe(false);
    expect(isValidAmoSubdomain(undefined)).toBe(false);
  });
});
