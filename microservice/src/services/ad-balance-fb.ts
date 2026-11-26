// Чтение рекламного кабинета Meta для алерта о депозите: статус, задолженность, журнал пополнений/
// списаний, расход за неделю → остаток (services/ad-balance.ts). ОДНА функция для крона
// (jobs/ad-balance-alert.ts) и вкладки админки «Баланс кабинета»: цифры в админке и в алерте
// обязаны совпадать (AGENTS §4 — не плодить параллельные реализации).

import { config } from '../lib/config.ts';
import { getFbAccessToken } from './tenant-fb.ts';
import { computeRemaining, isFundsOutEvent, type FbActivity, type RemainingResult } from './ad-balance.ts';

const JOURNAL_DAYS = 90;   // окно журнала activities: в нём должно найтись последнее обнуление депозита
const MAX_PAGES = 30;

export interface AdBalanceSnapshot {
  status: number;          // account_status Meta (1 — активен, 3/8/9 — проблемы оплаты)
  balanceCents: number;    // расход, ещё не списанный с баланса («Задолженность» в Ads Manager)
  currency: string;
  perDayCents: number;     // средний расход в день за последние 7 дней
  remaining: RemainingResult;
}

async function graph(path: string, token: string): Promise<any> {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`https://graph.facebook.com/${config.FACEBOOK_API_VERSION}/${path}${sep}access_token=${encodeURIComponent(token)}`,
    { signal: AbortSignal.timeout(20_000) });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`FB Graph HTTP ${res.status}: ${String(j.error?.message ?? '').slice(0, 200)}`);
  return j;
}

export async function readAdBalance(tenantId: string, adAccount: string): Promise<AdBalanceSnapshot> {
  const token = await getFbAccessToken(tenantId);
  const acct = await graph(`${adAccount}?fields=account_status,balance,currency`, token);
  const since = Math.floor(Date.now() / 1000) - JOURNAL_DAYS * 86400;
  const activities: FbActivity[] = [];
  let next: string | null = `${adAccount}/activities?fields=event_type,event_time,extra_data&limit=200&since=${since}`;
  for (let page = 0; next && page < MAX_PAGES; page++) {
    const j: any = await graph(next, token);
    const data: FbActivity[] = j.data ?? [];
    activities.push(...data);
    // Журнал идёт от новых к старым. Нашли обнуление депозита — всё нужное для расчёта уже собрано:
    // у Luma это 1–2 страницы вместо 10+ (иначе вкладка «Баланс кабинета» грузилась ~20 с).
    if (data.some(isFundsOutEvent)) break;
    const n: string | undefined = j.paging?.next;
    // paging.next — полный URL с токеном; берём путь+query без токена, graph() подставит свой
    if (n) {
      const u = new URL(n);
      u.searchParams.delete('access_token');
      next = `${u.pathname.replace(/^\/v[\d.]+\//, '')}?${u.searchParams.toString()}`;
    } else next = null;
  }
  const ins = await graph(`${adAccount}/insights?fields=spend&date_preset=last_7d`, token);
  const weekSpendCents = Math.round((Number(ins.data?.[0]?.spend) || 0) * 100);
  const balanceCents = Number(acct.balance) || 0;
  return {
    status: Number(acct.account_status),
    balanceCents,
    currency: String(acct.currency || 'USD'),
    perDayCents: Math.round(weekSpendCents / 7),
    remaining: computeRemaining(activities, balanceCents),
  };
}
