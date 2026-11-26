// reportIntegration (ТЗ этап 3 §3, коммит 2): upsert статуса, счётчик ошибок за 24 ч,
// санитайзер lastError, алерт один на эпизод (со второй ошибки подряд), устойчивость к сбою БД.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const upsert = vi.fn();
const findUnique = vi.fn();

vi.mock('../lib/prisma.ts', () => ({
  prisma: { integrationStatus: { upsert: (...a: unknown[]) => upsert(...a), findUnique: (...a: unknown[]) => findUnique(...a) } },
}));

import { reportIntegration, sanitizeError, setIntegrationErrorNotifier } from './status.ts';

const NOW = new Date('2026-10-23T10:00:00Z');
const lastUpsert = () => upsert.mock.calls[upsert.mock.calls.length - 1][0];

beforeEach(() => {
  upsert.mockReset();
  findUnique.mockReset();
  setIntegrationErrorNotifier(null);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

describe('reportIntegration — ok', () => {
  it('ok → upsert со state ok и lastSuccessAt = now', async () => {
    await reportIntegration('t1', 'altegio', { ok: true });
    expect(upsert).toHaveBeenCalledTimes(1);
    const arg = lastUpsert();
    expect(arg.where.tenantId_integrationId).toEqual({ tenantId: 't1', integrationId: 'altegio' });
    expect(arg.create.state).toBe('ok');
    expect(arg.create.lastSuccessAt).toEqual(NOW);
    expect(arg.update.state).toBe('ok');
    expect(arg.update.lastSuccessAt).toEqual(NOW);
  });
});

describe('reportIntegration — ошибка', () => {
  it('ошибка → state error, lastErrorAt, санитизированный lastError, счётчик +1', async () => {
    findUnique.mockResolvedValue({ state: 'error', lastErrorAt: new Date(NOW.getTime() - 60_000), errorCount24h: 4 });
    await reportIntegration('t1', 'bitrix24', { ok: false, error: '403 по филиалу 1234' });
    const arg = lastUpsert();
    expect(arg.update.state).toBe('error');
    expect(arg.update.lastErrorAt).toEqual(NOW);
    expect(arg.update.lastError).toBe('403 по филиалу 1234');
    expect(arg.update.errorCount24h).toBe(5);
  });

  it('ошибка старше 24 ч → счётчик с 1; успех между ошибками счётчик не сбрасывает', async () => {
    findUnique.mockResolvedValue({ state: 'error', lastErrorAt: new Date(NOW.getTime() - 25 * 3600_000), errorCount24h: 9 });
    await reportIntegration('t1', 'bitrix24', { ok: false, error: 'таймаут' });
    expect(lastUpsert().update.errorCount24h).toBe(1);

    findUnique.mockResolvedValue({ state: 'ok', lastErrorAt: new Date(NOW.getTime() - 3600_000), errorCount24h: 9 });
    await reportIntegration('t1', 'bitrix24', { ok: false, error: 'таймаут' });
    expect(lastUpsert().update.errorCount24h).toBe(10); // «мигает»: ошибка час назад, потом успех
  });

  it('первой записи ещё нет → счётчик 1', async () => {
    findUnique.mockResolvedValue(null);
    await reportIntegration('t1', 'amocrm', { ok: false, error: '401' });
    expect(lastUpsert().create.errorCount24h).toBe(1);
  });
});

describe('sanitizeError', () => {
  it('вырезает access_token из URL, код вебхука Bitrix и Bearer, причину оставляет', () => {
    const out = sanitizeError('GET https://api.example.com/rest/1/abc123/crm.deal.list?access_token=SECRET123&limit=1: 403 по филиалу 1234');
    expect(out).not.toContain('SECRET123');
    expect(out).not.toContain('abc123');
    expect(out).toContain('403 по филиалу 1234');
    expect(out).toContain('access_token=***');

    const b = sanitizeError('Bitrix: таймаут 30 с; Authorization: Bearer eyJhbGciOi.eyJzdWIi.x9; webhook=https://crm.kz/rest/42/tokencode/');
    expect(b).not.toContain('eyJhbGciOi');
    expect(b).not.toContain('tokencode');
    expect(b).toContain('Bitrix: таймаут 30 с');
    expect(b).toContain('/rest/42/***/');
    expect(b.length).toBeLessThanOrEqual(300);
  });

  it('token=/key=/secret= вырезает, но не трогает слова вроде «monkey=1»', () => {
    const out = sanitizeError('bad params monkey=1 token=XYZ');
    expect(out).toContain('monkey=1');
    expect(out).not.toContain('XYZ');
  });
});

describe('алерт: один на эпизод, со второй ошибки подряд', () => {
  const notify = vi.fn(async (_tenantId: string, _integrationId: string, _error: string) => {});
  // успешный отчёт закрывает эпизод — память алертов модульная и иначе тянулась бы из теста в тест
  beforeEach(async () => { notify.mockClear(); await reportIntegration('t1', 'altegio', { ok: true }); });
  const fail = (prevState: string | null, error: string) => {
    findUnique.mockResolvedValue(prevState ? { state: prevState, lastErrorAt: NOW, errorCount24h: 1 } : null);
    return reportIntegration('t1', 'altegio', { ok: false, error });
  };

  it('одиночный сбой молчит; вторая ошибка подряд — алерт; дальше в эпизоде — тишина', async () => {
    setIntegrationErrorNotifier(notify);
    await fail('ok', 'таймаут');
    expect(notify).toHaveBeenCalledTimes(0);                 // разовая икота
    await fail('error', 'нет доступа к филиалам: 5');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('t1', 'altegio', 'нет доступа к филиалам: 5');
    for (let i = 0; i < 5; i++) await fail('error', 'нет доступа к филиалам: 5');
    expect(notify).toHaveBeenCalledTimes(1);                 // стабильная поломка — один алерт
  });

  it('успех закрывает эпизод: следующая стабильная поломка алертит снова', async () => {
    setIntegrationErrorNotifier(notify);
    await fail('ok', 'a'); await fail('error', 'a');
    expect(notify).toHaveBeenCalledTimes(1);
    await reportIntegration('t1', 'altegio', { ok: true });
    await fail('ok', 'снова сломался'); await fail('error', 'снова сломался');
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith('t1', 'altegio', 'снова сломался');
  });

  it('«мигание» ok/error/ok/error алертов не даёт', async () => {
    setIntegrationErrorNotifier(notify);
    for (let i = 0; i < 4; i++) { await fail('ok', 'x'); await reportIntegration('t1', 'altegio', { ok: true }); }
    expect(notify).toHaveBeenCalledTimes(0);
  });

  it('alert:false (пульс платформы, WhatsApp) — без алерта', async () => {
    setIntegrationErrorNotifier(notify);
    findUnique.mockResolvedValue({ state: 'error', lastErrorAt: NOW, errorCount24h: 1 });
    await reportIntegration('t1', 'whatsapp', { ok: false, error: 'инстанс отключён' }, { alert: false });
    expect(notify).toHaveBeenCalledTimes(0);
  });

  it('алерт уже санитизирован (нотифаеру уходит lastError без секретов)', async () => {
    setIntegrationErrorNotifier(notify);
    findUnique.mockResolvedValue({ state: 'error', lastErrorAt: NOW, errorCount24h: 1 });
    await reportIntegration('t1', 'meta_ads', { ok: false, error: 'https://graph.facebook.com/me?access_token=TOPSECRET: 400' });
    expect(notify.mock.calls[0][2]).not.toContain('TOPSECRET');
  });
});

describe('устойчивость', () => {
  it('prisma бросает → reportIntegration не бросает (джоба работает дальше)', async () => {
    upsert.mockRejectedValue(new Error('connection refused'));
    findUnique.mockRejectedValue(new Error('connection refused'));
    await expect(reportIntegration('t1', 'whatsapp', { ok: true })).resolves.toBeUndefined();
    await expect(reportIntegration('t1', 'whatsapp', { ok: false, error: 'x' })).resolves.toBeUndefined();
  });
});
