// amo-site-resolver: метка «Сайт» из локального зеркала crm_leads, БЕЗ запросов к amo,
// матч по нормализованному телефону, лимит 300, рекламные переписки не берутся.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY);

type Row = Record<string, any>;
let tenants: Row[] = [];
let convs: Row[] = [];
let leads: Row[] = [];
let leadQueries: any[] = [];

vi.mock('../lib/prisma.ts', () => ({
  prisma: {
    tenant: { findMany: async () => tenants },
    conversation: {
      findMany: async (arg: any) => convs.filter((c) => matches(c, arg.where)).slice(0, arg.take),
      update: async ({ where, data }: any) => {
        const c = convs.find((x) => x.id === where.id);
        if (c) Object.assign(c, data);
      },
    },
    crmLead: {
      findMany: async (arg: any) => { leadQueries.push(arg); return leads.filter((l) => arg.where.contactPhone.in.includes(l.contactPhone)); },
    },
  },
}));

// Мини-интерпретатор where — те же операторы, что у bitrix-site-resolver.test.ts.
function matches(r: Row, w: any): boolean {
  for (const [k, cond] of Object.entries(w)) {
    if (k === 'OR') { if (!(cond as any[]).some((c) => matches(r, c))) return false; }
    else if (k === 'AND') { if (!(cond as any[]).every((c) => matches(r, c))) return false; }
    else if (cond === null) { if (r[k] != null) return false; }
    else if (typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Record<string, any>;
      if ('not' in c && (c.not === null ? r[k] == null : r[k] === c.not)) return false;
      if ('in' in c && !c.in.includes(r[k])) return false;
      if ('gte' in c && new Date(r[k]) < c.gte) return false;
      if ('lt' in c && !(new Date(r[k]) < c.lt)) return false;
    } else if (r[k] !== cond) return false;
  }
  return true;
}

vi.mock('../lib/heartbeat.ts', () => ({ beat: vi.fn(), beatFail: vi.fn() }));

import { runAmoSiteResolve } from './amo-site-resolver.ts';

const row = (id: string, over: Row = {}): Row => ({
  id, tenantId: 'ta', contactPhone: '8 700 000 12 34',   // как пишут люди; нормализуется в +77000001234
  firstMessageAt: ago(2), sourceAdId: null, ctwaClid: null,
  siteSource: null, siteCampaign: null, siteCheckedAt: null, ...over,
});
const lead = (over: Row = {}): Row => ({
  contactPhone: '+77000001234', createdAtAmo: ago(3), utmSource: 'yandex', utmCampaign: 'poisk-kz', source: 'site', ...over,
});

let fetchSpy: any;

beforeEach(() => {
  tenants = [{ id: 'ta', slug: 'alpha' }];
  convs = [];
  leads = [];
  leadQueries = [];
  fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runAmoSiteResolve', () => {
  it('заявка с сайта в окне, телефон нормализуется: метка, кампания, siteCheckedAt', async () => {
    convs.push(row('c1'));
    leads.push(lead());
    const r = await runAmoSiteResolve();
    expect(r).toEqual({ tenants: 1, scanned: 1, matched: 1 });
    expect(convs[0].siteSource).toBe('yandex');
    expect(convs[0].siteCampaign).toBe('poisk-kz');
    expect(convs[0].siteCheckedAt).toBeInstanceOf(Date);
  });

  it('без UTM, но source=site → siteSource = site', async () => {
    convs.push(row('c1'));
    leads.push(lead({ utmSource: null, utmCampaign: null }));
    const r = await runAmoSiteResolve();
    expect(r.matched).toBe(1);
    expect(convs[0].siteSource).toBe('site');
    expect(convs[0].siteCampaign).toBeNull();
  });

  it('заявки нет или она за окном → siteSource NULL, siteCheckedAt стоит', async () => {
    convs.push(row('c1'), row('c2'));
    leads.push(lead({ contactPhone: '+77000001234', createdAtAmo: ago(20) }));   // за окном второй переписки нет
    convs[1].contactPhone = '+7 999 444 33 22';
    const r = await runAmoSiteResolve();
    expect(r.matched).toBe(0);
    expect(convs[0].siteSource).toBeNull();   // заявка 20 дней назад: за окном (−14 дней)
    expect(convs[0].siteCheckedAt).toBeInstanceOf(Date);
    expect(convs[1].siteCheckedAt).toBeInstanceOf(Date);
  });

  it('Meta-UTM в заявке метку «Сайт» не даёт', async () => {
    convs.push(row('c1'));
    leads.push(lead({ utmSource: 'facebook', source: 'untagged' }));
    const r = await runAmoSiteResolve();
    expect(r.matched).toBe(0);
    expect(convs[0].siteSource).toBeNull();
  });

  it('только база: ни одного запроса наружу, лиды одного тенанта одним запросом', async () => {
    convs.push(row('c1'), row('c2', { contactPhone: '+77000009999' }));
    leads.push(lead(), lead({ contactPhone: '+77000009999', utmSource: 'google', utmCampaign: 'display' }));
    await runAmoSiteResolve();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(leadQueries).toHaveLength(1);
    expect(leadQueries[0].where.tenantId).toBe('ta');
    expect(leadQueries[0].where.contactPhone.in.sort()).toEqual(['+77000001234', '+77000009999']);
  });

  it('лимит 300; рекламные и кликовые не берутся', async () => {
    for (let i = 0; i < 320; i++) convs.push(row(`c${i}`));
    convs.push(row('ad1', { sourceAdId: 'a1' }), row('cw', { ctwaClid: 'clid' }));
    const r = await runAmoSiteResolve();
    expect(r.scanned).toBe(300);
    expect(r.matched).toBe(0);
  });
});
