// GET /api/tenant/sales/quality и оценка в карточке переписки: вход по сессии, изоляция проектов,
// выключенный проект, период, 5 худших, сводка Sonnet. Настоящий requireTenantApiKey (cookie-сессия),
// БД - память (test-fixtures/quality.ts), Anthropic не вызывается.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

vi.mock('../lib/prisma.ts', async () => {
  const { qualityPrisma } = await import('../test-fixtures/quality.ts');
  return { prisma: qualityPrisma };
});

import { NOW, TENANT_A, TENANT_B, CODE_HASH, seed } from '../test-fixtures/sales.ts';
import { qdb, resetQuality, type QScore } from '../test-fixtures/quality.ts';
import { config } from '../lib/config.ts';
import { dashSessionValue, DASH_COOKIE } from '../lib/tenant-context.ts';
import { PROMPT_VERSION } from '../services/conversation-quality.ts';

const Q = 'from=2026-10-19&to=2026-10-23';
let app: FastifyInstance;

function session(tenantId: string): { cookie: string } {
  return { cookie: `${DASH_COOKIE}=${encodeURIComponent(app.signCookie(dashSessionValue(tenantId, CODE_HASH[tenantId])))}` };
}
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });

function score(tenantId: string, conversationId: string, total: number, over: Partial<QScore> = {}): QScore {
  return {
    tenantId, conversationId, promptVersion: PROMPT_VERSION, model: 'claude-haiku-5-5',
    scores: { answer: 2, discovery: 1, next_step: 0, objections: null, follow_up: 1 }, total, lossReason: 'price', errors: [],
    advice: `Совет ${conversationId}`, adviceKk: `Қазақша кеңес ${conversationId}`,
    evidence: { answer: `Цитата ${conversationId}` }, scoredAt: NOW, tokensIn: 2000, tokensOut: 600, ...over,
  };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const { registerTenantSales } = await import('./tenant-sales.ts');
  app = Fastify();
  await app.register(cookie, { secret: config.SESSION_SECRET });
  await registerTenantSales(app);
  await app.ready();
});
afterAll(() => vi.useRealTimers());
beforeEach(() => { seed(); resetQuality(); });

describe('вход', () => {
  it('без сессии 401, данных нет', async () => {
    const res = await get(`/api/tenant/sales/quality?${Q}`);
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toMatch(/enabled|coverage|stats/);
  });
  it('неверные параметры: 400', async () => {
    for (const url of ['/api/tenant/sales/quality', '/api/tenant/sales/quality?from=2026-10-19', '/api/tenant/sales/quality?from=вчера&to=2026-10-23']) {
      expect((await get(url, session(TENANT_A))).statusCode, url).toBe(400);
    }
    expect((await get('/api/tenant/sales/quality?from=2026-10-23&to=2026-10-19', session(TENANT_A))).statusCode).toBe(400);
  });
  it('ответ не кэшируется', async () => {
    expect((await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A))).headers['cache-control']).toBe('private, no-store');
  });
});

describe('проект без включённой оценки', () => {
  it('enabled=false и никаких данных, даже если старые оценки лежат в базе', async () => {
    qdb.scores.push(score(TENANT_A, 'a01', 3));
    const res = await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ period: { from: '2026-10-19', to: '2026-10-23', timezone: 'Asia/Almaty (UTC+5)' }, enabled: false });
  });
});

describe('сводка качества', () => {
  beforeEach(() => {
    qdb.enabled.add(TENANT_A);
    qdb.scores.push(
      score(TENANT_A, 'a01', 2, { errors: [{ kind: 'rude', quote: 'отстаньте', comment: 'грубость', comment_kk: 'дөрекілік' }], lossReason: 'price', scores: { answer: 0, discovery: 1, next_step: 0, objections: 0, follow_up: null } }),
      score(TENANT_A, 'a02', 8, { lossReason: 'converted', scores: { answer: 2, discovery: 2, next_step: 2, objections: null, follow_up: 2 } }),
      score(TENANT_A, 'a03', 5, { lossReason: 'time' }),
      score(TENANT_A, 'a04', 2, { errors: [{ kind: 'broken_promise', quote: 'перезвоню', comment: '' }, { kind: 'rude', quote: 'нет', comment: '' }] }),
      score(TENANT_A, 'a06', 6, { lossReason: 'price' }),
      score(TENANT_A, 'a07', 4, { lossReason: 'no_reply' }),
      score(TENANT_A, 'a08', 9, { lossReason: 'converted' }),
    );
  });

  it('покрытие, средние, причины потерь, доля ошибок, 5 худших, сводка Sonnet', async () => {
    qdb.reports.push({
      tenantId: TENANT_A, day: new Date('2026-10-22T00:00:00.000Z'), model: 'claude-sonnet-5-5',
      report: { weakPoint: 'Нет следующего шага.', actions: ['а', 'б', 'в'], worstIds: ['a04', 'a01'], itemsShown: 7, stats: {} },
      tokensIn: 1, tokensOut: 1, createdAt: new Date('2026-10-22T04:00:00Z'),
    });
    const j = (await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A))).json();
    expect(j.enabled).toBe(true);
    // Переписок A в периоде 19-23 октября: 21 (как в сводке «Продаж»); можно оценивать 17; оценено 7.
    expect(j.coverage).toEqual({ scored: 7, eligible: 17, total: 21 });
    expect(j.lowData).toBe(true); // меньше 10 оценённых
    expect(j.stats.conversations).toBe(7);
    expect(j.stats.avgTotal).toBeCloseTo((2 + 8 + 5 + 2 + 6 + 4 + 9) / 7, 2);
    expect(j.stats.criteria.answer).toEqual({ avg: expect.closeTo((0 + 2 + 2 + 2 + 2 + 2 + 2) / 7, 2), n: 7 });
    expect(j.stats.criteria.objections.n).toBe(1); // применимо в одной переписке (a01), у остальных «не было возражений»
    expect(j.stats.criteria.follow_up.n).toBe(6);
    expect(j.stats.lossReasons).toEqual({ price: 3, converted: 2, time: 1, no_reply: 1 });
    expect(j.stats.errors).toMatchObject({ conversations: 2, byKind: { rude: 2, broken_promise: 1 } });
    expect(j.stats.errors.share).toBeCloseTo(2 / 7, 3);
    expect(j.worst.map((w: { id: string }) => w.id)).toEqual(['a04', 'a01', 'a07', 'a03', 'a06']);
    expect(j.worst[0]).toEqual({
      id: 'a04', total: 2, advice: 'Совет a04', adviceKk: 'Қазақша кеңес a04', lossReason: 'price', flags: ['broken_promise', 'rude', 'no_next_step'],
    });
    expect(j.worst[1].flags).toEqual(['rude', 'no_answer', 'no_next_step', 'objection_failed']);
    // Запись без format - старый формат сводки: слабое место абзацем, действия строками.
    expect(j.report).toEqual({
      day: '2026-10-22', model: 'claude-sonnet-5-5', createdAt: '2026-10-22T04:00:00.000Z', format: 1,
      weakPoint: 'Нет следующего шага.', actions: ['а', 'б', 'в'], worstIds: ['a04', 'a01'], itemsShown: 7,
    });
  });

  it('сводка нового формата (format 2): headline, ключи проблем, действия с примерами, kk-блок', async () => {
    const actions = [
      { do: 'Предложите время в конце ответа', example: '«Завтра в 15:00 подойдёт?»' },
      { do: 'Напишите молчащему клиенту в тот же день', example: '' },
      { do: 'Ответьте на вопрос о цене сразу', example: '' },
    ];
    const kk = {
      headline: 'Менеджерлер клиентті жазылымға дейін алып бармайды',
      actions: [
        { do: 'Жауаптың соңында нақты уақытты ұсыныңыз', example: '«Ертең сағат 15:00 бола ма?»' },
        { do: 'Үнсіз қалған клиентке сол күні жазыңыз', example: '' },
        { do: 'Бағаны бірінші жауапта атаңыз', example: '' },
      ],
    };
    qdb.reports.push({
      tenantId: TENANT_A, day: new Date('2026-10-22T00:00:00.000Z'), model: 'claude-sonnet-5-5',
      report: {
        format: 2, headline: 'Менеджеры не доводят клиента до записи', problems: ['next_step', 'follow_up', 'no_reply'],
        actions, kk, worstIds: ['a04', 'a01'], itemsShown: 7, stats: {},
      },
      tokensIn: 1, tokensOut: 1, createdAt: new Date('2026-10-22T04:00:00Z'),
    });
    const j = (await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A))).json();
    expect(j.report).toEqual({
      day: '2026-10-22', model: 'claude-sonnet-5-5', createdAt: '2026-10-22T04:00:00.000Z', format: 2,
      headline: 'Менеджеры не доводят клиента до записи', problems: ['next_step', 'follow_up', 'no_reply'],
      actions, kk, worstIds: ['a04', 'a01'], itemsShown: 7,
    });
  });

  it('format 2 без kk-блока (запись до v4): report.kk null', async () => {
    qdb.reports.push({
      tenantId: TENANT_A, day: new Date('2026-10-22T00:00:00.000Z'), model: 'claude-sonnet-5-5',
      report: { format: 2, headline: 'Менеджеры не доводят клиента до записи', problems: [], actions: [], worstIds: [], itemsShown: 7 },
      tokensIn: 1, tokensOut: 1, createdAt: new Date('2026-10-22T04:00:00Z'),
    });
    const j = (await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A))).json();
    expect(j.report.format).toBe(2);
    expect(j.report.kk).toBeNull();
  });

  it('период режет по дате первого сообщения; сводки нет - report: null', async () => {
    const j = (await get('/api/tenant/sales/quality?from=2026-10-21&to=2026-10-21', session(TENANT_A))).json();
    expect(j.coverage.scored).toBe(0); // a01..a08 начаты 19-20 октября
    expect(j.worst).toEqual([]);
    expect(j.stats.avgTotal).toBeNull();
    expect(j.report).toBeNull();
  });

  it('оценки старой версии промпта не смешиваются с текущими', async () => {
    qdb.scores.push(score(TENANT_A, 'a09', 0, { promptVersion: 'v0' }));
    const j = (await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A))).json();
    expect(j.coverage.scored).toBe(7);
  });

  it('все запросы данных шли в скоупе своего проекта', async () => {
    qdb.reads.length = 0;
    await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A));
    const data = qdb.reads.filter((r) => r.tenantId === TENANT_A || r.tenantId === TENANT_B);
    expect(data.length).toBeGreaterThan(0);
    expect(data.every((r) => r.ctx === TENANT_A && r.tenantId === TENANT_A)).toBe(true);
  });
});

describe('изоляция проектов', () => {
  beforeEach(() => {
    qdb.enabled.add(TENANT_A); qdb.enabled.add(TENANT_B);
    qdb.scores.push(score(TENANT_A, 'a01', 3), score(TENANT_B, 'b01', 9, { advice: 'СОВЕТ_ПРОЕКТА_B', lossReason: 'competitor' }));
    qdb.reports.push({
      tenantId: TENANT_B, day: new Date('2026-10-22T00:00:00.000Z'), model: 'claude-sonnet-5-5',
      report: { weakPoint: 'СВОДКА_ПРОЕКТА_B', actions: [], worstIds: ['b01'], itemsShown: 1 }, tokensIn: 1, tokensOut: 1, createdAt: new Date(),
    });
  });

  it('проект A не видит оценок, советов, причин и сводки проекта B', async () => {
    const res = await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_A));
    expect(res.body).not.toMatch(/b01|СОВЕТ_ПРОЕКТА_B|СВОДКА_ПРОЕКТА_B|competitor/);
    expect(res.json().coverage.scored).toBe(1);
    const b = (await get(`/api/tenant/sales/quality?${Q}`, session(TENANT_B))).json();
    expect(b.worst.map((w: { id: string }) => w.id)).toEqual(['b01']);
    expect(b.report.weakPoint).toBe('СВОДКА_ПРОЕКТА_B');
    expect(JSON.stringify(b)).not.toContain('a01');
  });

  it('tenantId и slug в запросе игнорируются: проект только из сессии', async () => {
    const res = await get(`/api/tenant/sales/quality?${Q}&tenantId=${TENANT_B}&slug=beta`, session(TENANT_A));
    expect(res.json().coverage.scored).toBe(1);
    expect(res.body).not.toMatch(/b01|ПРОЕКТА_B/);
  });

  it('оценка в карточке: своя есть (с comment_kk), чужая переписка 404 без оценки, подложенная строка чужого проекта не отдаётся', async () => {
    qdb.scores.push(score(TENANT_A, 'a09', 4, { errors: [{ kind: 'rude', quote: 'отстаньте', comment: 'грубость', comment_kk: 'дөрекілік' }] }));
    const own = (await get('/api/tenant/sales/conversation/a01', session(TENANT_A))).json();
    expect(own.quality).toMatchObject({ total: 3, lossReason: 'price', advice: 'Совет a01', adviceKk: 'Қазақша кеңес a01', promptVersion: PROMPT_VERSION });
    const a09 = (await get('/api/tenant/sales/conversation/a09', session(TENANT_A))).json();
    expect(a09.quality.errors).toEqual([{ kind: 'rude', quote: 'отстаньте', comment: 'грубость', comment_kk: 'дөрекілік' }]);
    expect(own.quality.scores).toEqual({ answer: 2, discovery: 1, next_step: 0, objections: null, follow_up: 1 });
    expect(own.quality.evidence).toEqual({ answer: 'Цитата a01' });

    const foreign = await get('/api/tenant/sales/conversation/b01', session(TENANT_A));
    expect(foreign.statusCode).toBe(404);
    expect(foreign.body).not.toMatch(/СОВЕТ_ПРОЕКТА_B/);

    // Строка оценки проекта B с id переписки проекта A (подмена): проект A её не получает.
    qdb.scores.push(score(TENANT_B, 'a02', 1, { advice: 'ПОДМЕНА' }));
    const a02 = (await get('/api/tenant/sales/conversation/a02', session(TENANT_A))).json();
    expect(a02.quality).toBeNull();
  });

  it('переписка без оценки: quality null, остальная карточка на месте', async () => {
    const res = (await get('/api/tenant/sales/conversation/a03', session(TENANT_A))).json();
    expect(res.quality).toBeNull();
    expect(res.conversation.id).toBe('a03');
    expect(res.messages.length).toBeGreaterThan(0);
  });
});
