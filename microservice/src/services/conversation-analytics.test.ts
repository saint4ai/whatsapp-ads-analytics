// Аналитика переписок: правила разбора (чистые функции) и сервис на синтетической фикстуре из двух
// CRM-проектов и салона (src/test-fixtures/sales.ts). Ожидаемые числа посчитаны вручную по таблице
// фикстуры: «сейчас» = 2026-10-23 12:00 Almaty, рабочее окно 09:00-21:00.

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../lib/prisma.ts', async () => {
  const { memPrisma } = await import('../test-fixtures/sales.ts');
  return { prisma: memPrisma };
});

import { NOW, TENANT_A, TENANT_B, TENANT_S, db, seed, type MemConv } from '../test-fixtures/sales.ts';
import {
  AnalyticsInputError, OUTCOMES, QUALITY_FLAGS, SOURCE_KINDS, SPEED_BUCKETS, analyzeConversation, analyzeWindow,
  attentionList, getConversation, listConversations, parsePeriod, responseStats, salesSummary, sourceBreakdown,
  sourceKindOf, summarizeSales, workMinutesBetween, crmUrlOf, type ConvFacts,
} from './conversation-analytics.ts';

const P = { from: '2026-10-19', to: '2026-10-23', now: NOW };
const t = (day: string, hm: string) => new Date(`2026-10-${day}T${hm}:00+05:00`);

beforeEach(() => seed());

describe('рабочие минуты (09:00-21:00 Almaty)', () => {
  it('ночью часы стоят: 23:30 -> 09:10 следующего дня = 10 минут', () => {
    expect(workMinutesBetween(t('19', '23:30'), t('20', '09:10'))).toBe(10);
  });
  it('хвост до закрытия: 20:50 -> 21:20 = 10; вне окна целиком = 0', () => {
    expect(workMinutesBetween(t('20', '20:50'), t('20', '21:20'))).toBe(10);
    expect(workMinutesBetween(t('20', '22:00'), t('20', '22:05'))).toBe(0);
  });
  it('несколько суток: каждые целые сутки дают 720 минут', () => {
    expect(workMinutesBetween(t('19', '14:00'), t('23', '12:00'))).toBe(420 + 3 * 720 + 180);
  });
});

describe('метка источника', () => {
  const c = (sourceAdId: string | null, ctwaClid: string | null, attributionType: string | null, siteSource: string | null = null) => ({ sourceAdId, ctwaClid, attributionType, siteSource });
  it('реклама / органика / другое', () => {
    expect(sourceKindOf(c('ad1', 'x', 'ad'))).toBe('ad');
    expect(sourceKindOf(c('ad1', null, null))).toBe('ad');
    expect(sourceKindOf(c(null, null, null))).toBe('organic');
    expect(sourceKindOf(c(null, null, 'organic'))).toBe('organic');
    expect(sourceKindOf(c('ad1', null, 'manual'))).toBe('other');   // ручная атрибуция
    expect(sourceKindOf(c('ad1', null, 'ad_phone'))).toBe('other'); // добор по телефону
    expect(sourceKindOf(c(null, null, 'unknown'))).toBe('other');
    expect(sourceKindOf(c(null, 'clid', null))).toBe('other');      // клик без распознанного объявления
  });
  it('порядок вердиктов: сайт слабее рекламы и клика, сильнее органики', () => {
    expect(sourceKindOf(c(null, null, null, 'google'))).toBe('site');
    expect(sourceKindOf(c('ad1', null, null, 'google'))).toBe('ad');       // реклама сильнее
    expect(sourceKindOf(c(null, 'clid', null, 'google'))).toBe('other');   // клик без объявления сильнее
    expect(sourceKindOf(c(null, null, 'manual', 'google'))).toBe('other'); // косвенный тип сильнее
  });
});

describe('период', () => {
  it('неверные даты и слишком длинный период отклоняются понятным текстом', () => {
    expect(() => parsePeriod('2026-13-01', '2026-13-02')).toThrow(AnalyticsInputError);
    expect(() => parsePeriod('2026-02-31', '2026-03-01')).toThrow(AnalyticsInputError);
    expect(() => parsePeriod('2026-10-05', '2026-10-01')).toThrow(/позже/);
    expect(() => parsePeriod('2025-01-01', '2026-10-01')).toThrow(/длиннее/);
  });
});

describe('разбор одной переписки', () => {
  const base: ConvFacts = {
    id: 'x', phone: null, firstMessageAt: t('23', '11:00'), lastMessageAt: t('23', '11:00'), messagesCount: 1,
    sourceAdId: null, sourceAdName: null, sourceCampaignId: null, sourceCampaignName: null, ctwaClid: null,
    attributionType: null, siteSource: null, siteCampaign: null,
    qualifiedAt: null, saleCompleted: false, saleRecordedAt: null, saleAmount: null,
    saleCurrency: 'KZT', salon: null, firstIn: null, lastIn: null, firstOut: null, lastOut: null,
  };
  const run = (f: Partial<ConvFacts>, clock: 'work' | 'calendar' = 'work') =>
    analyzeConversation({ ...base, ...f }, { now: NOW, wh: { startMin: 540, endMin: 1260 }, clock }).row;

  it('клиент написал 10 минут назад, ответа нет: ещё не просрочено (pending), без флагов', () => {
    const r = run({ firstIn: t('23', '11:50'), lastIn: t('23', '11:50') });
    expect(r.speed).toBe('pending');
    expect(r.flags).toEqual([]);
  });
  it('ждёт 20 минут: без ответа, флаг no_reply, но ещё не «ждёт больше часа»', () => {
    const r = run({ firstIn: t('23', '11:40'), lastIn: t('23', '11:40') });
    expect(r.speed).toBe('no_reply');
    expect(r.flags).toEqual(['no_reply']);
    expect(r.waitingMin).toBe(20);
  });
  it('границы корзин: 5 мин = до 5, 15 = 5-15, 60 = 15-60, 61 = позже часа', () => {
    const at = (min: number) => run({ firstIn: t('23', '10:00'), lastIn: t('23', '10:00'), firstOut: new Date(t('23', '10:00').getTime() + min * 60_000), lastOut: new Date(t('23', '10:00').getTime() + min * 60_000) }).speed;
    expect([at(5), at(15), at(60), at(61)]).toEqual(['under5', 'min5to15', 'min15to60', 'over60']);
  });
  it('повторное касание было: последний исходящий ушёл через сутки после клиента, флага no_followup нет', () => {
    const r = run({ firstIn: t('19', '10:00'), lastIn: t('19', '10:00'), firstOut: t('19', '10:05'), lastOut: t('21', '10:00') });
    expect(r.flags).not.toContain('no_followup');
    expect(r.flags).toContain('no_result');
  });
  it('закрытая сделка не получает ни no_followup, ни no_result', () => {
    const r = run({ firstIn: t('19', '10:00'), lastIn: t('19', '10:00'), firstOut: t('19', '10:05'), lastOut: t('19', '10:05'), saleCompleted: true });
    expect(r.flags).toEqual([]);
    expect(r.outcome).toBe('closed');
  });
});

describe('скорость первого ответа (responseStats) на фикстуре', () => {
  it('календарные минуты: медиана, p90, без ответа, доли дольше 15 мин и 1 ч', async () => {
    const r = await responseStats(TENANT_A, P);
    expect(r.overall.calendar).toEqual({
      total: 17, answered: 16, unanswered: 1, pending: 1, unansweredShare: 0.059,
      medianMin: 1.5, p90Min: 90, over15MinShare: 0.25, over60MinShare: 0.125,
    });
  });
  it('рабочие минуты: ночное ожидание не считается', async () => {
    const r = await responseStats(TENANT_A, P);
    expect(r.overall.workHours).toEqual({
      total: 17, answered: 16, unanswered: 1, pending: 1, unansweredShare: 0.059,
      medianMin: 1, p90Min: 30, over15MinShare: 0.125, over60MinShare: 0.063,
    });
    // ответ на 23:30 в 09:10 утра: 580 календарных минут, но 10 рабочих
    const night = await analyzeWindow(TENANT_A, P);
    const a06 = night.records.find((a) => a.row.id === 'a06')!;
    expect([a06.calMin, a06.workMin]).toEqual([580, 10]);
  });
  it('что не входит: менеджер написал первым и переписки без входящих', async () => {
    const r = await responseStats(TENANT_A, P);
    expect(r.excluded).toEqual({ managerInitiated: 1, noIncoming: 2 });
  });
  it('разбивка по источникам', async () => {
    const r = await responseStats(TENANT_A, P);
    expect(r.bySource.ad.calendar).toMatchObject({ total: 14, answered: 13, unanswered: 1, medianMin: 1, p90Min: 30 });
    expect(r.bySource.organic.calendar).toMatchObject({ answered: 2, medianMin: 292.5, p90Min: 580, pending: 1 });
    expect(r.bySource.organic.workHours).toMatchObject({ answered: 2, medianMin: 7.5, p90Min: 10 });
    expect(r.bySource.other.calendar).toMatchObject({ answered: 1, medianMin: 30 });
  });
  it('разбивка по дням первого сообщения клиента', async () => {
    const r = await responseStats(TENANT_A, P);
    expect(r.byDay.map((d) => [d.date, d.conversations])).toEqual([
      ['2026-10-19', 6], ['2026-10-20', 3], ['2026-10-21', 8], ['2026-10-23', 1],
    ]);
  });
  it('свои рабочие часы меняют только рабочий вариант', async () => {
    const r = await responseStats(TENANT_A, { ...P, workHours: { start: '10:00', end: '18:00' } });
    expect(r.workHours).toEqual({ start: '10:00', end: '18:00' });
    expect(r.overall.calendar.medianMin).toBe(1.5);
  });
});

describe('источники (sourceBreakdown)', () => {
  it('сумма по источникам = всего, и по обращениям, и по квалам, и по продажам, и по выручке', async () => {
    const r = await sourceBreakdown(TENANT_A, P);
    const sum = (k: 'conversations' | 'qualified' | 'closed') => r.bySource.reduce((n, s) => n + s[k], 0);
    expect(r.total).toMatchObject({ conversations: 21, qualified: 9, closed: 5, revenue: { KZT: 180000 } });
    expect([sum('conversations'), sum('qualified'), sum('closed')]).toEqual([21, 9, 5]);
    expect(r.bySource.reduce((n, s) => n + (s.revenue.KZT ?? 0), 0)).toBe(180000);
    expect(r.bySource.reduce((n, s) => n + s.share, 0)).toBeCloseTo(1, 2);
  });
  it('реклама / органика / другое', async () => {
    const r = await sourceBreakdown(TENANT_A, P);
    const by = Object.fromEntries(r.bySource.map((s) => [s.source, s]));
    expect(by.ad).toMatchObject({ conversations: 14, qualified: 8, closed: 4, revenue: { KZT: 130000 }, closedRate: 0.286 });
    expect(by.organic).toMatchObject({ conversations: 5, qualified: 1, closed: 1, revenue: { KZT: 50000 } });
    expect(by.other).toMatchObject({ conversations: 2, qualified: 0, closed: 0, revenue: {} });
    expect(by.other.lowData).toBe(true);
    expect(by.ad.lowData).toBe(false);
  });
  it('подписи этапов зависят от типа проекта: CRM и салон', async () => {
    expect((await sourceBreakdown(TENANT_A, P)).stageLabels).toEqual({ qualified: 'Квалифицированы', closed: 'Продажи' });
    expect((await sourceBreakdown(TENANT_S, P)).stageLabels).toEqual({ qualified: 'Записались', closed: 'Пришли' });
  });
});

describe('метка «Сайт»: корзина, фильтр, кампания', () => {
  // Сайтовые переписки добавляются к общему сиду изолированно: числа остальных тестов не трогаем.
  const siteConv = (id: string, siteSource: string | null, siteCampaign: string | null = null, phone = '+77000009901'): MemConv => ({
    id, tenantId: TENANT_A, contactPhone: phone,
    firstMessageAt: t('22', '10:00'), lastMessageAt: t('22', '10:05'), messagesCount: 2,
    sourceAdId: null, sourceAdName: null, sourceCampaignId: null, sourceCampaignName: null,
    ctwaClid: null, attributionType: null, siteSource, siteCampaign,
    qualifiedAt: null, saleCompleted: false, saleRecordedAt: null, saleAmount: null, saleCurrency: 'KZT',
    amoLeadId: null, bitrixContactId: null,
  });
  beforeEach(() => {
    db.convs.push(siteConv('w01', 'google', 'poisk'), siteConv('w02', 'site'));
  });

  it('корзина site в сводке, органика её не захватывает, сумма корзин = всего', async () => {
    const s = await salesSummary(TENANT_A, P);
    const by = Object.fromEntries(s.sources.map((r) => [r.source, r]));
    expect(by.site.conversations).toBe(2);
    expect(by.organic.conversations).toBe(5);   // как в пустом сиде: сайты в органику не упали
    expect(s.sources.reduce((n, r) => n + r.conversations, 0)).toBe(s.totals.conversations);
  });

  it('фильтр source=site отдаёт те же переписки, что строка сводки', async () => {
    const s = await salesSummary(TENANT_A, P);
    const row = s.sources.find((r) => r.source === 'site')!;
    const list = await listConversations(TENANT_A, { ...P, source: 'site', limit: 100 });
    expect(list.total).toBe(row.conversations);
    expect(list.items.map((i) => i.id).sort()).toEqual(['w01', 'w02']);
  });

  it('у сайтовой переписки кампания из заявки (id=null), без кампании — null', async () => {
    const list = await listConversations(TENANT_A, { ...P, source: 'site', limit: 100 });
    expect(list.items.find((i) => i.id === 'w01')!.campaign).toEqual({ id: null, name: 'poisk' });
    expect(list.items.find((i) => i.id === 'w02')!.campaign).toBeNull();
  });
});

describe('сводка: конверсия по скорости ответа и флаги качества', () => {
  it('корзины скорости x закрытия (рабочие часы): ответили быстрее, закрылись чаще', async () => {
    const s = await salesSummary(TENANT_A, P);
    const by = Object.fromEntries(s.bySpeed.map((b) => [b.bucket, b]));
    expect(by.under5).toMatchObject({ conversations: 11, qualified: 8, closed: 5, qualifiedRate: 0.727, closedRate: 0.455, lowData: false });
    expect(by.min5to15).toMatchObject({ conversations: 3, qualified: 1, closed: 0, closedRate: 0, lowData: true });
    expect(by.min15to60).toMatchObject({ conversations: 1, closed: 0, lowData: true });
    expect(by.over60).toMatchObject({ conversations: 1, closed: 0, lowData: true });
    expect(by.no_reply).toMatchObject({ conversations: 1, closed: 0, lowData: true });
    expect(s.bySpeed.map((b) => b.label)).toEqual(['До 5 мин', 'От 5 до 15 мин', 'От 15 до 60 мин', 'Позже часа', 'Без ответа']);
  });
  it('корзины в календарных минутах: ночной ответ уходит в «позже часа»', async () => {
    const s = await salesSummary(TENANT_A, { ...P, clock: 'calendar' });
    expect(s.bySpeed.map((b) => b.conversations)).toEqual([11, 1, 2, 2, 1]);
  });
  it('корзины + «ещё не просрочено» дают все переписки с определённой скоростью', async () => {
    const s = await salesSummary(TENANT_A, P);
    expect(s.bySpeed.reduce((n, b) => n + b.conversations, 0)).toBe(s.speed.overall.workHours.total);
    expect(s.totals.pending).toBe(1);
  });
  it('итоги: исходы, квалы, выручка', async () => {
    const s = await salesSummary(TENANT_A, P);
    expect(s.totals).toMatchObject({
      conversations: 21, withIncoming: 19, qualified: 9, pending: 1,
      outcomes: { closed: 5, lost: 1, open: 15 }, revenue: { KZT: 180000 },
    });
  });
  it('флаги качества: счётчики и доли (рабочие часы)', async () => {
    const s = await salesSummary(TENANT_A, P);
    const by = Object.fromEntries(s.flags.map((f) => [f.flag, f]));
    expect(by.no_reply).toMatchObject({ conversations: 1, base: 17, share: 0.059 });
    expect(by.slow_15).toMatchObject({ conversations: 2, base: 17 });
    expect(by.slow_60).toMatchObject({ conversations: 1 });
    expect(by.waiting).toMatchObject({ conversations: 2, base: 19, share: 0.105 });
    expect(by.no_followup).toMatchObject({ conversations: 11, base: 19 });
    expect(by.no_result).toMatchObject({ conversations: 9, base: 19 });
  });
  it('подписи флагов зависят от типа проекта', async () => {
    const crm = await salesSummary(TENANT_A, P);
    const salon = await salesSummary(TENANT_S, P);
    expect(crm.flags.map((f) => f.label)).toEqual([
      'Нет ответа', 'Первый ответ позже 15 мин', 'Первый ответ позже часа', 'Клиент написал последним и ждёт больше часа',
      'Клиент молчит больше суток, менеджер не написал повторно', 'Закончилась без квала и продажи',
    ]);
    expect(salon.flags[5].label).toBe('Закончилась без записи и визита');
  });
  it('флаги качества в календарных минутах: медленных ответов больше', async () => {
    const s = await salesSummary(TENANT_A, { ...P, clock: 'calendar' });
    const by = Object.fromEntries(s.flags.map((f) => [f.flag, f.conversations]));
    expect([by.slow_15, by.slow_60]).toEqual([4, 2]);
  });
  it('флаги по каждой переписке', async () => {
    const r = await listConversations(TENANT_A, { ...P, limit: 100 });
    const flags = Object.fromEntries(r.items.map((i) => [i.id, i.flags]));
    expect(flags).toMatchObject({
      a01: [], a02: ['no_followup'],
      a03: ['slow_15', 'no_followup', 'no_result'],
      a04: ['slow_15', 'slow_60', 'no_followup', 'no_result'],
      a05: ['no_reply', 'waiting', 'no_result'],
      a06: ['no_followup', 'no_result'],
      a07: ['waiting', 'no_result'],
      a08: [], a09: ['no_followup', 'no_result'], a10: ['no_followup', 'no_result'],
      a11: [], a12: [], a13: [],
    });
  });
});

describe('список переписок: каждый фильтр = цифра сводки', () => {
  const countOf = async (f: Record<string, unknown>) => (await listConversations(TENANT_A, { ...P, ...f, limit: 100 })).total;

  it('без фильтров список = все обращения периода', async () => {
    expect(await countOf({})).toBe(21);
  });
  it('speed = корзины сводки, и «ещё не просрочено»', async () => {
    const s = await salesSummary(TENANT_A, P);
    for (const b of s.bySpeed) expect(await countOf({ speed: b.bucket }), b.bucket).toBe(b.conversations);
    expect(await countOf({ speed: 'pending' })).toBe(s.totals.pending);
  });
  it('speed + outcome / qualified = закрытия и квалы корзины', async () => {
    const s = await salesSummary(TENANT_A, P);
    for (const b of s.bySpeed) {
      expect(await countOf({ speed: b.bucket, outcome: 'closed' }), `${b.bucket} closed`).toBe(b.closed);
      expect(await countOf({ speed: b.bucket, qualified: true }), `${b.bucket} qualified`).toBe(b.qualified);
    }
  });
  it('source = строки источников', async () => {
    const s = await salesSummary(TENANT_A, P);
    for (const r of s.sources) {
      expect(await countOf({ source: r.source }), r.source).toBe(r.conversations);
      expect(await countOf({ source: r.source, outcome: 'closed' }), r.source).toBe(r.closed);
    }
  });
  it('outcome = исходы сводки', async () => {
    const s = await salesSummary(TENANT_A, P);
    for (const o of OUTCOMES) expect(await countOf({ outcome: o }), o).toBe(s.totals.outcomes[o]);
  });
  it('flag = счётчики флагов сводки (в обоих вариантах часов)', async () => {
    for (const clock of ['work', 'calendar'] as const) {
      const s = await salesSummary(TENANT_A, { ...P, clock });
      for (const f of s.flags) expect(await countOf({ flag: f.flag, clock }), `${clock} ${f.flag}`).toBe(f.conversations);
    }
  });
  it('кампания фильтрует список', async () => {
    expect(await countOf({ campaignId: 'C3' })).toBe(8);
  });
  it('постраничная выдача: страницы без повторов и пропусков, новые сверху', async () => {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await listConversations(TENANT_A, { ...P, limit: 5, cursor });
      ids.push(...r.items.map((i) => i.id));
      cursor = r.nextCursor ?? undefined;
    } while (cursor);
    expect(ids).toHaveLength(21);
    expect(new Set(ids).size).toBe(21);
    expect(ids[0]).toBe('a11'); // 23 октября, самая свежая
  });
  it('неверный фильтр и чужой курсор: понятная ошибка, а не пустой список', async () => {
    await expect(listConversations(TENANT_A, { ...P, speed: 'fast' })).rejects.toThrow(/speed/);
    await expect(listConversations(TENANT_A, { ...P, flag: 'bad' })).rejects.toThrow(/flag/);
    await expect(listConversations(TENANT_A, { ...P, cursor: 'b01' })).rejects.toThrow(/cursor/);
  });
  it('строка списка: источник, кампания, скорость, исход, флаги', async () => {
    const r = await listConversations(TENANT_A, { ...P, limit: 100 });
    const a04 = r.items.find((i) => i.id === 'a04')!;
    expect(a04).toMatchObject({
      source: 'ad', campaign: { id: 'C1', name: 'Кампания C1' }, ad: { id: 'ad_C1', name: 'Объявление C1' },
      status: 'new', qualified: false, outcome: 'lost', speed: 'over60', firstResponseMin: 90,
      firstMessageAt: '2026-10-19T12:00:00+05:00',
    });
    expect(r.items.find((i) => i.id === 'a09')!.source).toBe('other');
    expect(r.items.find((i) => i.id === 'a01')).toMatchObject({ status: 'sale', outcome: 'closed', qualified: true });
  });
});

describe('«требуют внимания»', () => {
  it('нет ответа, ответ позже часа, клиент ждёт: сначала те, кто ждёт сейчас, дольше ждёт выше', async () => {
    const r = await attentionList(TENANT_A, P);
    expect(r.total).toBe(3);
    expect(r.items.map((i) => [i.id, i.reasons, i.waitMin])).toEqual([
      ['a05', ['no_reply', 'waiting'], 2760],
      ['a07', ['waiting'], 2250],
      ['a04', ['slow_60'], 90],
    ]);
    expect(r.items[0]).toMatchObject({ source: 'ad', campaign: { id: 'C1' } });
  });
  it('лимит 50', async () => {
    expect((await attentionList(TENANT_A, { ...P, limit: 500 })).items.length).toBeLessThanOrEqual(50);
  });
});

describe('карточка переписки', () => {
  it('сообщения по времени: кто, когда (Almaty), тип; метрики те же, что в списке', async () => {
    const c = (await getConversation(TENANT_A, 'a04', { now: NOW }))!;
    expect(c.messages).toEqual([
      { id: 'a04_m1', at: '2026-10-19T12:00:00+05:00', from: 'client', mediaType: 'text', text: 'Здравствуйте' },
      { id: 'a04_m2', at: '2026-10-19T13:30:00+05:00', from: 'manager', mediaType: 'text', text: 'Добрый день' },
    ]);
    const inList = (await listConversations(TENANT_A, { ...P, limit: 100 })).items.find((i) => i.id === 'a04');
    expect(c.conversation).toEqual(inList);
    expect(c.nextCursor).toBeNull();
  });
  it('тип медиа и страницы по курсору', async () => {
    db.msgs.find((m) => m.id === 'a04_m1')!.type = 'audioMessage';
    const p1 = (await getConversation(TENANT_A, 'a04', { limit: 1, now: NOW }))!;
    expect(p1.messages.map((m) => [m.id, m.mediaType])).toEqual([['a04_m1', 'audio']]);
    const p2 = (await getConversation(TENANT_A, 'a04', { limit: 1, cursor: p1.nextCursor!, now: NOW }))!;
    expect(p2.messages.map((m) => m.id)).toEqual(['a04_m2']);
    expect(p2.nextCursor).toBeNull();
  });
  it('несуществующий id и id другого проекта неотличимы: null', async () => {
    expect(await getConversation(TENANT_A, 'nope')).toBeNull();
    expect(await getConversation(TENANT_A, 'b01')).toBeNull();
    expect(await getConversation(TENANT_B, 'a01')).toBeNull();
  });
});

describe('проект-салон: записался / пришёл / не пришёл', () => {
  it('статусы и исходы по записям Altegio', async () => {
    const r = await listConversations(TENANT_S, { ...P, limit: 100 });
    const by = Object.fromEntries(r.items.map((i) => [i.id, [i.status, i.outcome, i.qualified]]));
    expect(by).toEqual({
      s01: ['booked', 'open', true],
      s02: ['came', 'closed', true],
      s03: ['no_show', 'lost', true],
      s04: ['cancelled', 'lost', true],
      s05: ['new', 'open', false],
    });
  });
  it('сводка салона: записались 4, пришли 1', async () => {
    const s = summarizeSales(await analyzeWindow(TENANT_S, P));
    expect(s.totals).toMatchObject({ conversations: 5, qualified: 4, outcomes: { closed: 1, lost: 2, open: 2 } });
  });
});

describe('изоляция проектов', () => {
  it('A не видит данные B ни в одной функции; каждый запрос шёл в скоупе своего тенанта', async () => {
    const a = await salesSummary(TENANT_A, P);
    expect(a.totals.conversations).toBe(21);
    expect(a.totals.revenue).toEqual({ KZT: 180000 });          // 999999 из B не попали
    const b = await salesSummary(TENANT_B, P);
    expect(b.totals).toMatchObject({ conversations: 2, revenue: { KZT: 999999 } });
    const listA = await listConversations(TENANT_A, { ...P, limit: 100 });
    expect(listA.items.some((i) => i.id.startsWith('b'))).toBe(false);
    expect(new Set(db.scopes)).toEqual(new Set([TENANT_A, TENANT_B]));
  });
  it('пустой tenantId запрещён (пустой контекст RLS пускает ко всем)', async () => {
    await expect(salesSummary('', P)).rejects.toThrow(/tenantId/);
  });
  it('все константы сводки заполнены: корзины, источники, флаги', async () => {
    const s = await salesSummary(TENANT_A, P);
    expect(s.bySpeed.map((b) => b.bucket)).toEqual([...SPEED_BUCKETS]);
    expect(s.sources.map((r) => r.source)).toEqual([...SOURCE_KINDS]);
    expect(s.flags.map((f) => f.flag)).toEqual([...QUALITY_FLAGS]);
  });
});

describe('crmUrlOf: ссылка «Открыть в CRM»', () => {
  const H = { amoSubdomain: 'orbita.amocrm.ru', bitrixDomain: 'orbita.bitrix24.kz' };
  it('amoCRM: сделка по amoLeadId; адрес без протокола и с протоколом, слэш в конце не мешает', () => {
    expect(crmUrlOf('amocrm', { amoLeadId: '123' }, H)).toBe('https://orbita.amocrm.ru/leads/detail/123');
    expect(crmUrlOf('amocrm', { amoLeadId: '123' }, { ...H, amoSubdomain: 'https://Orbita.amocrm.ru/' })).toBe('https://orbita.amocrm.ru/leads/detail/123');
  });
  it('Bitrix24: карточка контакта по bitrixContactId', () => {
    expect(crmUrlOf('bitrix24', { bitrixContactId: '45' }, H)).toBe('https://orbita.bitrix24.kz/crm/contact/details/45/');
  });
  it('пустые поля, Altegio и чужой тип: null', () => {
    expect(crmUrlOf('amocrm', { amoLeadId: null }, H)).toBeNull();
    expect(crmUrlOf('amocrm', { amoLeadId: '123' }, { ...H, amoSubdomain: null })).toBeNull();
    expect(crmUrlOf('bitrix24', { bitrixContactId: null }, H)).toBeNull();
    expect(crmUrlOf('bitrix24', { bitrixContactId: '45' }, { ...H, bitrixDomain: '' })).toBeNull();
    expect(crmUrlOf('bitrix24', { amoLeadId: '123' }, H)).toBeNull();   // у Bitrix сделку amo не берём
    expect(crmUrlOf('altegio', { amoLeadId: '123', bitrixContactId: '45' }, H)).toBeNull();
    expect(crmUrlOf('other', { amoLeadId: '123' }, H)).toBeNull();
  });
  it('только https и обычное имя хоста: чужая схема, путь, порт, пробелы дают null; id экранируется', () => {
    for (const bad of ['http://orbita.amocrm.ru', 'javascript:alert(1)', '//evil.ru', 'orbita.amocrm.ru/path', 'orbita.amocrm.ru:8080', 'orbita amocrm.ru', 'localhost', 'evil.ru@orbita.amocrm.ru', 'https://a.ru/?x=1']) {
      expect(crmUrlOf('amocrm', { amoLeadId: '1' }, { ...H, amoSubdomain: bad }), bad).toBeNull();
    }
    expect(crmUrlOf('amocrm', { amoLeadId: '1/../x?y#z' }, H)).toBe('https://orbita.amocrm.ru/leads/detail/1%2F..%2Fx%3Fy%23z');
  });
});
