// Ключ rate-limit /api/tenant/* (ревью DevOps В2).
// Было: без X-API-Key ключ = req.ip, а при trustProxy:true это ЛЕВЫЙ (клиентский) элемент
// X-Forwarded-For → лимит обходился ротацией заголовка, а офис за NAT делил 100/мин на всех.
// Стало: cookie-сессия → тенант сессии; X-API-Key → ключ; иначе — ПОСЛЕДНИЙ (доверенный,
// дописанный нашим прокси) элемент XFF, как в keyGenerator в server.ts.

import { describe, it, expect } from 'vitest';
import { tenantRateKey } from './handlers/tenant-proxy.ts';

const req = (over: Record<string, unknown> = {}) => ({ cookies: {}, headers: {}, ip: '10.0.0.1', ...over });

describe('tenantRateKey', () => {
  it('cookie-сессия дашборда → ключ по тенанту сессии', () => {
    const r = req({ cookies: { dash_session: 'sig:tenant_luma.x' }, unsignCookie: () => ({ valid: true, value: 'tenant_luma' }) });
    expect(tenantRateKey(r)).toBe('tenant:tenant_luma');
  });

  it('ротация X-Forwarded-For НЕ меняет ключ сессии — обход лимита закрыт', () => {
    const base = { cookies: { dash_session: 'sig:tenant_luma.x' }, unsignCookie: () => ({ valid: true, value: 'tenant_luma' }) };
    const a = tenantRateKey(req({ ...base, headers: { 'x-forwarded-for': '1.2.3.4' } }));
    const b = tenantRateKey(req({ ...base, headers: { 'x-forwarded-for': '5.6.7.8, 9.9.9.9' } }));
    const c = tenantRateKey(req({ ...base, headers: {} }));
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('битая/поддельная подпись cookie НЕ даёт тенант-ключ (падаем в XFF)', () => {
    const r = req({ cookies: { dash_session: 'forged' }, unsignCookie: () => ({ valid: false }), headers: { 'x-forwarded-for': '203.0.113.7, 10.1.1.1' } });
    expect(tenantRateKey(r)).toBe('ip:10.1.1.1');
  });

  it('X-API-Key → ключ по apiKey (Apps Script, как раньше)', () => {
    const r = req({ headers: { 'x-api-key': 'v1-secret' } });
    expect(tenantRateKey(r)).toBe('key:v1-secret');
  });

  it('без сессии и ключа — ПОСЛЕДНИЙ элемент XFF (дописывает наш прокси), не левый', () => {
    const r = req({ headers: { 'x-forwarded-for': '1.2.3.4, 10.1.1.1' } });
    expect(tenantRateKey(r)).toBe('ip:10.1.1.1');
  });

  it('голый req.ip — последний фолбэк', () => {
    expect(tenantRateKey(req())).toBe('ip:10.0.0.1');
  });

  it('два клиента за одним NAT (одинаковый XFF) с разными сессиями — РАЗНЫЕ лимиты', () => {
    const mk = (id: string) => req({
      cookies: { dash_session: `sig:${id}.x` },
      unsignCookie: () => ({ valid: true, value: id }),
      headers: { 'x-forwarded-for': '10.1.1.1' },
    });
    expect(tenantRateKey(mk('tenant_a'))).not.toBe(tenantRateKey(mk('tenant_b')));
  });
});
