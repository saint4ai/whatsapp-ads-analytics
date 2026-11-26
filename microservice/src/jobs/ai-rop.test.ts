// Такт ИИ-РОПа: строка «ai-rop alive» раз в 10 минут на проект (due / backlog / итоги за 10 мин), даже когда
// такт ничего не разобрал — по логу видно, что джоб жив после рестарта.

import { describe, it, expect, vi } from 'vitest';

const infos: Array<{ obj: any; msg: string }> = [];
vi.mock('../lib/logger.ts', () => {
  const l: any = { info: (obj: any, msg: string) => infos.push({ obj, msg }), warn: () => {}, debug: () => {}, error: () => {} };
  l.child = () => l;
  return { logger: l };
});
vi.mock('../lib/heartbeat.ts', () => ({ beat: () => {}, beatFail: () => {} }));
vi.mock('../lib/prisma.ts', () => ({ prisma: { tenant: { findMany: async () => [{ id: 't1', slug: 'luma' }] } } }));
let analyzed = 0;
vi.mock('../services/ai-rop.ts', () => ({
  runTenant: async () => ({ slug: 'luma', due: 0, backlog: 535, analyzed, modelCalls: analyzed, costUsd: analyzed * 0.0004, rechecked: 0, budgetLeftUsd: 1.9, limitReached: false, outcomes: [] }),
}));

import { tickAiRop } from './ai-rop.ts';

describe('строка «джоб жив»', () => {
  it('первый такт — сразу, дальше раз в 10 минут, с суммой за период', async () => {
    const t0 = new Date('2026-11-06T10:00:00Z');
    await tickAiRop(t0);
    expect(infos.filter((x) => x.msg === 'ai-rop alive')).toHaveLength(1);
    expect(infos.find((x) => x.msg === 'ai-rop alive')!.obj).toMatchObject({ slug: 'luma', due: 0, backlog: 535 });
    analyzed = 2;
    for (let m = 1; m < 10; m++) await tickAiRop(new Date(t0.getTime() + m * 60_000));
    expect(infos.filter((x) => x.msg === 'ai-rop alive')).toHaveLength(1);
    expect(infos.filter((x) => x.msg === 'ai-rop tick')).toHaveLength(9);
    await tickAiRop(new Date(t0.getTime() + 10 * 60_000));
    const alive = infos.filter((x) => x.msg === 'ai-rop alive');
    expect(alive).toHaveLength(2);
    expect(alive[1].obj.last10min).toMatchObject({ ticks: 10, analyzed: 20, modelCalls: 20 });
  });
});
