// Подписка на отчёты по ссылке t.me/<бот>?start=<код> — без ручного ввода кода.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../lib/prisma.ts', () => ({ prisma: {
  tenant: { findUnique: vi.fn() },
  reportSubscriber: { upsert: vi.fn(() => Promise.resolve({})) },
} }));
vi.mock('./report-render.ts', () => ({ buildReport: vi.fn() }));
vi.mock('../lib/crypto.ts', () => ({ hmacKey: (s: string) => 'h:' + s }));
vi.mock('../lib/config.ts', async (orig) => ({ config: { ...((await orig()) as any).config, REPORT_BOT_TOKEN: 'test-token' } }));

import { handleReportUpdate } from './report-bot.ts';
import { prisma } from '../lib/prisma.ts';

const sent: any[] = [];
beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ ok: true, result: {} }) }; }));
  vi.mocked(prisma.reportSubscriber.upsert).mockClear();
});
const msg = (text: string) => ({ update_id: 1, message: { message_id: 1, date: 0, text, chat: { id: 555, type: 'private' as const }, from: { id: 555, is_bot: false, first_name: 'Айгерим' } } });

describe('report-bot: /start с кодом из ссылки', () => {
  it('«/start luma2026» подписывает сразу', async () => {
    vi.mocked(prisma.tenant.findUnique).mockResolvedValueOnce({ id: 't1', name: 'Luma', active: true, deletedAt: null } as any);
    await handleReportUpdate(msg('/start luma2026') as any);
    expect(prisma.reportSubscriber.upsert).toHaveBeenCalledTimes(1);
    expect(sent.at(-1).text).toContain('вы подписаны на отчёты «Luma»');
  });

  it('просто «/start» — приветствие с просьбой ввести код, без подписки', async () => {
    await handleReportUpdate(msg('/start') as any);
    expect(prisma.reportSubscriber.upsert).not.toHaveBeenCalled();
    expect(sent.at(-1).text).toContain('код доступа');
  });
});
