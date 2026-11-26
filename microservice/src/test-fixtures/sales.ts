// Синтетические переписки для тестов раздела «Продажи»: два проекта-CRM (A и B) и один салон (S) в
// памяти + мок prisma, который ведёт себя как БД в части, нужной сервису conversation-analytics.
// Телефоны вымышленные (+7700000xxxx), имён нет. Не тест: сам по себе ничего не запускает.
//
// «Сейчас» для сводок — NOW (2026-10-23 12:00 Almaty). Рабочее окно 09:00–21:00.
// Мок строг в двух местах: where без tenantId отдаёт строки ВСЕХ проектов (как настоящий Prisma, поэтому
// забытый фильтр в коде проявится утечкой в тесте), а каждый запрос сверяет ALS-контекст тенанта с tenantId
// в where (как RLS: контекст и фильтр обязаны совпадать).

import { getTenantContext } from '../lib/tenant-store.ts';

export const NOW = new Date('2026-10-23T12:00:00+05:00');
const at = (day: string, hm: string) => new Date(`2026-10-${day}T${hm}:00+05:00`);

export interface MemConv {
  id: string; tenantId: string; contactPhone: string | null;
  firstMessageAt: Date | null; lastMessageAt: Date | null; messagesCount: number;
  sourceAdId: string | null; sourceAdName: string | null; sourceCampaignId: string | null; sourceCampaignName: string | null;
  ctwaClid: string | null; attributionType: string | null;
  siteSource: string | null; siteCampaign: string | null;
  qualifiedAt: Date | null; saleCompleted: boolean; saleRecordedAt: Date | null;
  saleAmount: number | null; saleCurrency: string;
  amoLeadId: string | null; bitrixContactId: string | null;
}
export interface MemMsg { id: string; tenantId: string; conversationId: string; fromMe: boolean; type: string; text: string | null; timestamp: Date }
export interface MemSalon { tenantId: string; conversationId: string; attendance: number; deleted: boolean; won: boolean }
export interface MemTenant {
  id: string; slug: string; name: string; crmType: string; active: boolean; deletedAt: null;
  dashboardAccessCodeHash: string; shortName: null;
  amoSubdomain: string | null; bitrixDomain: string | null;
}

export const db = {
  tenants: [] as MemTenant[],
  convs: [] as MemConv[],
  msgs: [] as MemMsg[],
  salon: [] as MemSalon[],
  /** tenantId каждого запроса к данным — проверка, что всё шло в тенант-скоупе. */
  scopes: [] as string[],
};

type Msg = [fromMe: 'in' | 'out', day: string, hm: string, text?: string];
interface ConvSpec {
  id: string; tenantId: string; phone?: string | null;
  src?: 'ad' | 'manual' | 'ctwa' | 'organic'; campaign?: string;
  /** Метка «Сайт» (ставит фоновый резолвер): source и кампания из UTM заявки с сайта. */
  site?: { source: string; campaign?: string };
  qualified?: boolean; sale?: number; lost?: boolean; first?: [string, string]; msgs: Msg[];
  amoLead?: string; bitrixContact?: string;
}

function addConv(s: ConvSpec): void {
  const times = s.msgs.map((m) => at(m[1], m[2]).getTime());
  const first = s.first ? at(s.first[0], s.first[1]) : times.length ? new Date(Math.min(...times)) : at('19', '08:00');
  const ad = s.src === 'ad' || s.src === 'manual';
  db.convs.push({
    id: s.id, tenantId: s.tenantId, contactPhone: s.phone === undefined ? `+7700000${String(db.convs.length + 1).padStart(4, '0')}` : s.phone,
    firstMessageAt: first, lastMessageAt: times.length ? new Date(Math.max(...times)) : first, messagesCount: s.msgs.length,
    sourceAdId: ad ? `ad_${s.campaign ?? 'C1'}` : null, sourceAdName: ad ? `Объявление ${s.campaign ?? 'C1'}` : null,
    sourceCampaignId: ad ? s.campaign ?? 'C1' : null, sourceCampaignName: ad ? `Кампания ${s.campaign ?? 'C1'}` : null,
    ctwaClid: s.src === 'ctwa' ? 'clid_1' : null, attributionType: s.src === 'manual' ? 'manual' : ad ? 'ad' : null,
    siteSource: s.site?.source ?? null, siteCampaign: s.site?.campaign ?? null,
    qualifiedAt: s.qualified || s.sale ? first : null, saleCompleted: !!s.sale, saleRecordedAt: s.sale || s.lost ? first : null,
    saleAmount: s.sale ?? null, saleCurrency: 'KZT',
    amoLeadId: s.amoLead ?? null, bitrixContactId: s.bitrixContact ?? null,
  });
  s.msgs.forEach((m, i) => db.msgs.push({
    id: `${s.id}_m${i + 1}`, tenantId: s.tenantId, conversationId: s.id, fromMe: m[0] === 'out',
    type: 'conversation', text: m[3] ?? (m[0] === 'in' ? 'Здравствуйте' : 'Добрый день'), timestamp: at(m[1], m[2]),
  }));
}

export const TENANT_A = 'tenantA';
export const TENANT_B = 'tenantB';
export const TENANT_S = 'tenantS';
/** Хеши кода доступа для cookie-сессии (в тестах важно только, что они непустые и разные). */
export const CODE_HASH: Record<string, string> = { [TENANT_A]: 'hashA', [TENANT_B]: 'hashB', [TENANT_S]: 'hashS' };

export function seed(): void {
  db.tenants = [
    { id: TENANT_A, slug: 'alpha', name: 'Альфа', crmType: 'amocrm', amoSubdomain: 'alpha.amocrm.ru', bitrixDomain: null },
    { id: TENANT_B, slug: 'beta', name: 'Бета', crmType: 'bitrix24', amoSubdomain: null, bitrixDomain: 'beta.bitrix24.kz' },
    { id: TENANT_S, slug: 'salon', name: 'Салон', crmType: 'altegio', amoSubdomain: null, bitrixDomain: null },
  ].map((t) => ({ ...t, active: true, deletedAt: null, dashboardAccessCodeHash: CODE_HASH[t.id], shortName: null }));
  db.convs = []; db.msgs = []; db.salon = []; db.scopes = [];
  const A = TENANT_A;

  // Реклама, кампания C1
  addConv({ id: 'a01', tenantId: A, src: 'ad', sale: 100000, amoLead: '555', msgs: [['in', '19', '10:00'], ['out', '19', '10:02']] });
  addConv({ id: 'a02', tenantId: A, src: 'ad', qualified: true, msgs: [['in', '19', '10:10', 'Мой номер 8 700 000 12 34, перезвоните'], ['out', '19', '10:20']] });
  addConv({ id: 'a03', tenantId: A, src: 'ad', msgs: [['in', '19', '11:00'], ['out', '19', '11:30']] });
  addConv({ id: 'a04', tenantId: A, src: 'ad', lost: true, msgs: [['in', '19', '12:00'], ['out', '19', '13:30']] });
  addConv({ id: 'a05', tenantId: A, src: 'ad', msgs: [['in', '19', '14:00']] });
  // Органика
  addConv({ id: 'a06', tenantId: A, src: 'organic', msgs: [['in', '19', '23:30'], ['out', '20', '09:10']] });
  addConv({ id: 'a07', tenantId: A, src: 'organic', msgs: [['out', '20', '10:00'], ['in', '20', '10:30']] }); // менеджер написал первым
  addConv({ id: 'a08', tenantId: A, src: 'organic', sale: 50000, msgs: [['in', '20', '09:30'], ['out', '20', '09:35']] });
  // Другое: ручная атрибуция и клик без распознанного объявления
  addConv({ id: 'a09', tenantId: A, src: 'manual', msgs: [['in', '20', '20:50'], ['out', '20', '21:20']] });
  addConv({ id: 'a10', tenantId: A, src: 'ad', campaign: 'C2', msgs: [['in', '20', '22:00'], ['out', '20', '22:05']] });
  addConv({ id: 'a11', tenantId: A, src: 'organic', msgs: [['in', '23', '11:55']] }); // написал 5 минут назад
  addConv({ id: 'a12', tenantId: A, src: 'ctwa', msgs: [['out', '21', '10:00']] });  // входящих нет
  addConv({ id: 'a13', tenantId: A, src: 'organic', first: ['22', '10:00'], msgs: [] }); // сообщений в базе нет
  // 8 быстрых ответов (1 мин) по кампании C3: g01-g06 с квалом, g01-g03 ещё и с продажей
  for (let i = 1; i <= 8; i++) {
    const m = String(i).padStart(2, '0');
    addConv({
      id: `g${m}`, tenantId: A, src: 'ad', campaign: 'C3', qualified: i <= 6, sale: i <= 3 ? 10000 : undefined,
      msgs: [['in', '21', `10:${m}`], ['out', '21', `10:${String(i + 1).padStart(2, '0')}`]],
    });
  }

  // Проект B: те же даты, другие данные. Видеть их проект A не должен.
  addConv({ id: 'b01', tenantId: TENANT_B, src: 'ad', campaign: 'CB', sale: 999999, bitrixContact: '77', msgs: [['in', '20', '12:00'], ['out', '20', '12:01']] });
  addConv({ id: 'b02', tenantId: TENANT_B, src: 'organic', msgs: [['in', '21', '12:00']] });

  // Салон S: записи Altegio
  const S = TENANT_S;
  addConv({ id: 's01', tenantId: S, src: 'ad', qualified: true, amoLead: '999', msgs: [['in', '20', '10:00'], ['out', '20', '10:03']] });
  addConv({ id: 's02', tenantId: S, src: 'ad', sale: 15000, msgs: [['in', '20', '11:00'], ['out', '20', '11:04']] });
  addConv({ id: 's03', tenantId: S, src: 'organic', qualified: true, msgs: [['in', '20', '12:00'], ['out', '20', '12:02']] });
  addConv({ id: 's04', tenantId: S, src: 'organic', qualified: true, msgs: [['in', '20', '13:00'], ['out', '20', '13:02']] });
  addConv({ id: 's05', tenantId: S, src: 'organic', msgs: [['in', '20', '14:00'], ['out', '20', '14:02']] });
  db.salon = [
    { tenantId: S, conversationId: 's01', attendance: 0, deleted: false, won: false },   // записан, ждёт визита
    { tenantId: S, conversationId: 's02', attendance: 1, deleted: false, won: true },    // пришёл
    { tenantId: S, conversationId: 's03', attendance: -1, deleted: false, won: false },  // не пришёл
    { tenantId: S, conversationId: 's04', attendance: 0, deleted: true, won: false },    // отменил запись
  ];
}

// ───────────── мок prisma: ровно те операции и формы where, что использует сервис ─────────────

function guardScope(tenantId: unknown): void {
  const ctx = getTenantContext();
  if (!ctx || ctx !== tenantId) throw new Error(`tenant scope mismatch: контекст=${ctx} where.tenantId=${String(tenantId)}`);
  db.scopes.push(ctx);
}

type ConvWhere = { tenantId?: string; id?: string; firstMessageAt?: { gte?: Date; lte?: Date } };

function convMatches(c: MemConv, w: ConvWhere): boolean {
  if (w.tenantId !== undefined && c.tenantId !== w.tenantId) return false;
  if (w.id !== undefined && c.id !== w.id) return false;
  const f = w.firstMessageAt;
  if (f && (!c.firstMessageAt || (f.gte && c.firstMessageAt < f.gte) || (f.lte && c.firstMessageAt > f.lte))) return false;
  return true;
}

const dec = (n: number | null) => (n === null ? null : { toString: () => String(n) });

export const memPrisma = {
  tenant: {
    findUnique: async ({ where }: any) => {
      // Вход по сессии резолвит тенанта ДО установки скоупа (как в проде); внутри скоупа читать можно только свой.
      const ctx = getTenantContext();
      if (ctx && ctx !== where.id) throw new Error(`tenant scope mismatch: контекст=${ctx} читает тенанта ${where.id}`);
      return db.tenants.find((x) => x.id === where.id) ?? null;
    },
  },
  conversation: {
    findMany: async ({ where, take }: any) => {
      guardScope(where.tenantId);
      const rows = db.convs.filter((c) => convMatches(c, where))
        .sort((a, b) => (b.firstMessageAt?.getTime() ?? 0) - (a.firstMessageAt?.getTime() ?? 0) || b.id.localeCompare(a.id));
      return rows.slice(0, take).map((c) => ({ ...c, saleAmount: dec(c.saleAmount) }));
    },
  },
  message: {
    groupBy: async ({ where }: any) => {
      guardScope(where.tenantId);
      const ids = new Set(db.convs.filter((c) => convMatches(c, where.conversation)).map((c) => c.id));
      const g = new Map<string, { conversationId: string; fromMe: boolean; _min: { timestamp: Date }; _max: { timestamp: Date } }>();
      for (const m of db.msgs) {
        if (!ids.has(m.conversationId) || (where.tenantId !== undefined && m.tenantId !== where.tenantId)) continue;
        const k = `${m.conversationId}|${m.fromMe}`;
        const e = g.get(k);
        if (!e) g.set(k, { conversationId: m.conversationId, fromMe: m.fromMe, _min: { timestamp: m.timestamp }, _max: { timestamp: m.timestamp } });
        else { if (m.timestamp < e._min.timestamp) e._min.timestamp = m.timestamp; if (m.timestamp > e._max.timestamp) e._max.timestamp = m.timestamp; }
      }
      return [...g.values()];
    },
    findMany: async ({ where, take, cursor, skip }: any) => {
      guardScope(where.tenantId);
      let rows = db.msgs.filter((m) => m.conversationId === where.conversationId && (where.tenantId === undefined || m.tenantId === where.tenantId))
        .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime() || a.id.localeCompare(b.id));
      if (cursor) rows = rows.slice(rows.findIndex((m) => m.id === cursor.id) + (skip ?? 0));
      return rows.slice(0, take);
    },
  },
  altegioRecord: {
    findMany: async ({ where }: any) => {
      guardScope(where.tenantId);
      const ids = new Set(db.convs.filter((c) => convMatches(c, where.conversation)).map((c) => c.id));
      return db.salon.filter((r) => ids.has(r.conversationId) && (where.tenantId === undefined || r.tenantId === where.tenantId));
    },
  },
};
