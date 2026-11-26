// Лёгкий реестр «пульса» cron-джоб: джоба отмечает время последнего успешного цикла (beat)
// и неуспешный тик (beatFail). /health показывает пульсы (информационно, БЕЗ влияния на
// 200/503 — чтобы Docker не рестартил весь сервис из-за одной зависшей джобы).
//
// Сторож (startHeartbeatWatchdog, ревью DevOps В3): джобы, падавшие МОЛЧА (altegio-sync,
// Bitrix-кроны), алертятся в Telegram — пульс просрочен дольше двух штатных интервалов джобы
// или ошибок подряд ≥3. Раньше падение синка Altegio было видно только grep'ом логов, и
// «записались/пришли» замирали у клиента до жалобы. Таймеру notify подаётся снаружи
// (server.ts подключает Telegram) — модуль без зависимостей и проверяется юнит-тестами.

const beats = new Map<string, number>();
const intervals = new Map<string, number>();   // имя → штатный интервал джобы (мс)
const failStreak = new Map<string, number>();  // подряд идущие неуспешные тики
const alerted = new Set<string>();             // имена, кому уже ушёл алерт в этом эпизоде (до следующего beat)

// Подписка на пульсы (коммит 2, ТЗ §3): server.ts пишет каждый beat/beatFail платформенного
// джоба на диск (integration_status, tenantId='_platform'). Слушатель подаётся снаружи —
// модуль остаётся без зависимостей, сторожа это не касается.
type BeatListener = (name: string, ok: boolean) => void;
let beatListener: BeatListener | null = null;

export function onBeat(listener: BeatListener | null): void {
  beatListener = listener;
}

export function beat(name: string, intervalMs?: number): void {
  beats.set(name, Date.now());
  if (intervalMs) intervals.set(name, intervalMs);
  failStreak.delete(name);
  alerted.delete(name);
  beatListener?.(name, true);
}

export function beatFail(name: string, intervalMs?: number): void {
  if (intervalMs) intervals.set(name, intervalMs);
  failStreak.set(name, (failStreak.get(name) ?? 0) + 1);
  beatListener?.(name, false);
}

export function heartbeats(): Record<string, { lastRunAt: string; ageSec: number }> {
  const now = Date.now();
  const out: Record<string, { lastRunAt: string; ageSec: number }> = {};
  for (const [k, t] of beats) out[k] = { lastRunAt: new Date(t).toISOString(), ageSec: Math.round((now - t) / 1000) };
  return out;
}

export type HeartbeatAlert = {
  name: string;
  reason: 'stale' | 'failing';
  ageSec?: number; // для stale: сколько молчит джоба
  fails?: number;  // для failing: сколько ошибок подряд
};

/** Просроченные/падающие джобы. Чистая функция времени — юнит-тесты гоняют её без часов. */
export function staleHeartbeats(now: number = Date.now()): HeartbeatAlert[] {
  const out: HeartbeatAlert[] = [];
  for (const [name, t] of beats) {
    const iv = intervals.get(name);
    // Молчание дольше ДВУХ штатных интервалов: один пропуск — не повод (сетевая икота),
    // два — джоба, скорее всего, стоит.
    if (iv && now - t > 2 * iv) out.push({ name, reason: 'stale', ageSec: Math.round((now - t) / 1000) });
  }
  for (const [name, n] of failStreak) {
    if (n >= 3) out.push({ name, reason: 'failing', fails: n });
  }
  return out;
}

let watchdogTimer: NodeJS.Timeout | null = null;

/**
 * Сторож пульсов: раз в checkIntervalMs собирает staleHeartbeats() и шлёт алерт через notify.
 * Один алерт на эпизод поломки джобы, будь то молчание или ошибки подряд: повтор только после
 * ожившего beat. Иначе стабильно падающий филиал слал бы алерт каждые 3 тика (~15 мин).
 */
export function startHeartbeatWatchdog(
  notify: (text: string) => Promise<unknown>,
  checkIntervalMs = 5 * 60 * 1000,
): void {
  if (watchdogTimer) return;
  const check = async (): Promise<void> => {
    for (const a of staleHeartbeats()) {
      if (alerted.has(a.name)) continue;
      alerted.add(a.name);
      const what = a.reason === 'stale'
        ? `молчит ${Math.round((a.ageSec ?? 0) / 60)} мин при интервале ${Math.round((intervals.get(a.name) ?? 0) / 60000)} мин`
        : `${a.fails} ошибок подряд`;
      try {
        await notify(`🟠 Cron «${a.name}» стоит: ${what}. Данные этого источника могут не обновляться.`);
      } catch (e) {
        // Сторож не имеет зависимостей и не должен ронять цикл — но молчать совсем нельзя.
        console.error('[heartbeat] watchdog notify failed:', (e as Error).message);
      }
    }
  };
  watchdogTimer = setInterval(() => { void check(); }, checkIntervalMs);
  if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();
}

export function stopHeartbeatWatchdog(): void {
  if (!watchdogTimer) return;
  clearInterval(watchdogTimer);
  watchdogTimer = null;
}
