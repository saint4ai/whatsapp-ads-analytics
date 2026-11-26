// bitrix-site-resolver: метка «Сайт» ставится по сделкам контакта (только ЧТЕНИЯ из Bitrix),
// лимит 300 на тенанта, проверенное не дёргается повторно, рекламные переписки не берутся.

import { describe, it, expect, beforeEach, vi } from 'vitest';

const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY);

type Row = Record<string, any>;
let tenants: Row[] = [];
let convs: Row[] = [];
let findArgs: any[] = [];
let adapterDown = false;

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findMany: async () => tenants },
    conversation: {
      findMany: async (arg: any) => { findArgs.push(arg); return convs.filter((c) => matches(c, arg.where)).slice(0, arg.take); },
      updateMany: async ({ where, data }: any) => {
        for (const c of convs) if (where.id.in.includes(c.id)) Object.assign(c, data);
      },
      update: async ({ where, data }: any) => {
        const c = convs.find((x) => x.id === where.id);
        if (c) Object.assign(c, data);
      },
    },
  },
}));

// Мини-интерпретатор where: ровно операторы запроса джобы (null, not, gte, lt, OR, AND).
function matches(r: Row, w: any): boolean {
  for (const [k, cond] of Object.entries(w)) {
    if (k === 'OR') { if (!(cond as any[]).some((c) => matches(r, c))) return false; }
    else if (k === 'AND') { if (!(cond as any[]).every((c) => matches(r, c))) return false; }
    else if (cond === null) { if (r[k] != null) return false; }
    else if (typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Record<string, any>;
      if ('not' in c && (c.not === null ? r[k] == null : r[k] === c.not)) return false;
      if ('gte' in c && new Date(r[k]) < c.gte) return false;
      if ('lt' in c && !(new Date(r[k]) < c.lt)) return false;
    } else if (r[k] !== cond) return false;
  }
  return true;
}

// Мок-адаптер: только чтения, методы записи в нём вообще отсутствуют. Контакт находим только
// для «знакомого» номера — на остальных честно отвечаем «не нашли».
const calls: string[] = [];
const KNOWN = '77000001234';   // phoneDigits от +77000001234
const DEAL = {
  id: 'D1', contactId: 'C1', utmSource: 'google', statusId: 'NEW', pipelineId: '0', price: 0,
  createdAt: ago(3), utmCampaign: 'poisk', sourceId: 'WEB',   // заявка в окне переписки (−2 дня)
};
let dealsOverride: typeof DEAL[] | null = null;
let sourceNames: Map<string, string> | null = null;
vi.mock('../connectors/bitrix-adapter.ts', () => ({
  createBitrixAdapter: async () => {
    if (adapterDown) throw new Error('bitrix down');
    calls.push('createBitrixAdapter');
    return {
      async findContactIdsByPhone(phones: string[]) {
        calls.push('findContactIdsByPhone');
        return new Map(phones.filter((p) => p === KNOWN).map((p) => [p, ['C1']]));
      },
      async findDealsByContact(ids: string[]) {
        calls.push('findDealsByContact');
        return ids.includes('C1') ? (dealsOverride ?? [DEAL]) : [];
      },
      ...(sourceNames ? { async fetchSourceNames() { calls.push('fetchSourceNames'); return sourceNames; } } : {}),
    };
  },
}));
vi.mock('../lib/heartbeat.ts', () => ({ beat: vi.fn(), beatFail: vi.fn() }));

import { runBitrixSiteResolve } from './bitrix-site-resolver.ts';

const row = (id: string, over: Row = {}): Row => ({
  id, tenantId: 'tb', contactPhone: '+77000001234', bitrixContactId: null,
  firstMessageAt: ago(2), sourceAdId: null, ctwaClid: null,
  siteSource: null, siteCampaign: null, siteCheckedAt: null, ...over,
});

beforeEach(() => {
  tenants = [{ id: 'tb', slug: 'beta' }];
  convs = [];
  findArgs = [];
  calls.length = 0;
  adapterDown = false;
  dealsOverride = null;
  sourceNames = null;
});

describe('runBitrixSiteResolve', () => {
  it('заявка с сайта в окне → метка и кампания; из Bitrix только чтения', async () => {
    convs.push(row('c1'));
    const r = await runBitrixSiteResolve();
    expect(r).toEqual({ tenants: 1, scanned: 1, matched: 1 });
    expect(convs[0].siteSource).toBe('google');
    expect(convs[0].siteCampaign).toBe('poisk');
    expect(convs[0].siteCheckedAt).toBeInstanceOf(Date);
    expect(convs[0].bitrixContactId).toBe('C1');
    expect(calls).toEqual(['createBitrixAdapter', 'findContactIdsByPhone', 'findDealsByContact']);
  });

  it('контакта/заявки нет → siteSource NULL, но siteCheckedAt стоит (повтор не пересчитывает сразу)', async () => {
    convs.push(row('c1', { contactPhone: '+79995556677' }));
    const r = await runBitrixSiteResolve();
    expect(r.matched).toBe(0);
    expect(convs[0].siteSource).toBeNull();
    expect(convs[0].siteCheckedAt).toBeInstanceOf(Date);
  });

  it('готовый bitrixContactId переиспользуется: findbycomm не дёргается', async () => {
    convs.push(row('c1', { bitrixContactId: 'C1' }));
    await runBitrixSiteResolve();
    expect(calls).toEqual(['createBitrixAdapter', 'findDealsByContact']);
  });

  it('лимит 300 переписок на тенанта за прогон; отбор только без рекламы', async () => {
    for (let i = 0; i < 320; i++) convs.push(row(`c${i}`));
    await runBitrixSiteResolve();
    expect(findArgs[0].take).toBe(300);
    expect(findArgs[0].where.sourceAdId).toBeNull();
    expect(findArgs[0].where.ctwaClid).toBeNull();
  });

  it('рекламные и кликовые переписки не берутся (у них своё правило)', async () => {
    convs.push(row('ad1', { sourceAdId: 'a1' }), row('cw', { ctwaClid: 'clid' }));
    const r = await runBitrixSiteResolve();
    expect(r.scanned).toBe(0);
    expect(calls).toEqual([]);
  });

  it('проверенное с меткой повторно Bitrix не дёргает', async () => {
    convs.push(row('c1'));
    await runBitrixSiteResolve();
    calls.length = 0;
    const r = await runBitrixSiteResolve();
    expect(r.scanned).toBe(0);
    expect(calls).toEqual([]);
  });

  it('проверенная без метки младше 3 дней перепроверяется через час; с меткой — нет', async () => {
    const checked = ago(2);   // одно значение: два вызова ago() дают разные миллисекунды (тест мигал)
    convs.push(
      row('c1', { siteCheckedAt: checked }),                       // метки нет, час прошёл → перепроверить
      row('c2', { siteSource: 'google', siteCheckedAt: checked }), // метка стоит → не трогать
    );
    const r = await runBitrixSiteResolve();
    expect(r.scanned).toBe(1);
    expect(convs[1].siteCheckedAt).toEqual(checked);   // c2 не переписывался
  });

  it('ошибка Bitrix не роняет джобу и не ставит siteCheckedAt (недопроверенное доедет в следующий прогон)', async () => {
    convs.push(row('c1'));
    adapterDown = true;
    const r = await runBitrixSiteResolve();
    expect(r).toEqual({ tenants: 0, scanned: 0, matched: 0 });
    expect(convs[0].siteCheckedAt).toBeNull();
  });

  it('источник без UTM решает НАЗВАНИЕ из CRM: «Форма на сайте (…)» — сайт, переименованный WEB «Электронная почта» — нет', async () => {
    sourceNames = new Map([['24', 'Форма на сайте (курс «Супер бухгалтер»)'], ['WEB', 'Электронная почта']]);
    dealsOverride = [{ ...DEAL, utmSource: '', utmCampaign: '', sourceId: '24' }];
    convs.push(row('c1'));
    await runBitrixSiteResolve();
    expect(convs[0].siteSource).toBe('site');
    expect(convs[0].siteCampaign).toBe('Форма на сайте (курс «Супер бухгалтер»)');
    expect(calls).toContain('fetchSourceNames');

    convs.length = 0; calls.length = 0;
    dealsOverride = [{ ...DEAL, utmSource: '', utmCampaign: '', sourceId: 'WEB' }];
    convs.push(row('c2'));
    await runBitrixSiteResolve();
    expect(convs[0].siteSource).toBeNull();
  });
});
