// Сторож пульсов cron-джоб (ревью DevOps В3): алерт, когда джоба молчит дольше двух своих
// интервалов или падает 3 раза подряд. Логика — чистая функция staleHeartbeats + сборка текста,
// поэтому тестируется без часов и без реального Telegram (notify — стаб).

import { describe, it, expect, vi, afterEach } from 'vitest';
import { beat, beatFail, staleHeartbeats, heartbeats, startHeartbeatWatchdog, stopHeartbeatWatchdog } from './lib/heartbeat.ts';

const TICK = 5 * 60 * 1000; // как TICK_MS у altegio-sync
// база времени — В МОМЕНТ теста: beat() пишет Date.now(), значит и «будущее» считаем от него
const base = () => Date.now();

describe('staleHeartbeats', () => {
  it('свежий beat — не алерт', () => {
    beat('job-ok', TICK);
    expect(staleHeartbeats()).toEqual([]);
  });

  it('молчание дольше ДВУХ интервалов → stale', () => {
    const t0 = base();
    beat('job-stale', TICK);
    const alerts = staleHeartbeats(t0 + 2 * TICK + 1);
    expect(alerts).toContainEqual({ name: 'job-stale', reason: 'stale', ageSec: Math.round((2 * TICK + 1) / 1000) });
  });

  it('один пропущенный интервал — ещё не алерт (сетевая икота)', () => {
    const t0 = base();
    beat('job-late', TICK);
    expect(staleHeartbeats(t0 + TICK + 60_000)).toEqual([]);
  });

  it('джоба без зарегистрированного интервала не алертится (старые beat(name) живут как раньше)', () => {
    const t0 = base();
    beat('job-no-interval');
    // чужие имена из соседних тестов на +24ч законно stale — проверяем только своё
    expect(staleHeartbeats(t0 + 24 * 60 * 60 * 1000).filter((a) => a.name === 'job-no-interval')).toEqual([]);
  });

  it('3 ошибки подряд → failing; beat после ошибок сбрасывает серию', () => {
    beatFail('job-fail', TICK);
    beatFail('job-fail', TICK);
    expect(staleHeartbeats(base())).toEqual([]); // 2 подряд — молчим
    beatFail('job-fail', TICK);
    expect(staleHeartbeats(base())).toContainEqual({ name: 'job-fail', reason: 'failing', fails: 3 });
    beat('job-fail', TICK);                   // джоба ожила
    expect(staleHeartbeats(base())).toEqual([]);
  });

  it('beat очищает и stale-память: heartbeats() показывает свежий пульс', () => {
    beat('job-health', TICK);
    expect(heartbeats()['job-health'].ageSec).toBeLessThan(5);
  });
});

describe('startHeartbeatWatchdog', () => {
  afterEach(() => { stopHeartbeatWatchdog(); vi.useRealTimers(); });

  it('стабильно падающая джоба — один алерт на эпизод; после beat новый эпизод алертит снова', async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    startHeartbeatWatchdog(async (t) => { sent.push(t); }, TICK);
    const mine = () => sent.filter((t) => t.includes('job-flaky'));

    for (let i = 0; i < 9; i++) {           // 9 неудачных тиков подряд = 45 мин поломки
      beatFail('job-flaky', TICK);
      await vi.advanceTimersByTimeAsync(TICK);
    }
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toContain('3 ошибок подряд');

    beat('job-flaky', TICK);                // ожила — эпизод закрыт
    for (let i = 0; i < 3; i++) {
      beatFail('job-flaky', TICK);
      await vi.advanceTimersByTimeAsync(TICK);
    }
    expect(mine()).toHaveLength(2);
  });
});
