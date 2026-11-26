// Тонкий клиент для admin UI: загрузить список пайплайнов и их статусов из Amo.
// Используется ИСКЛЮЧИТЕЛЬНО для отображения в /admin/amo/pipelines — Amo-логика основного
// pipeline (атрибуция/качества) живёт в Apps Script, микросервис только хранит конфиг.

import { config } from '../lib/config.ts';
import { logger } from '../lib/logger.ts';

const log = logger.child({ component: 'amocrm-client' });

export interface AmoStatus {
  id: number;
  name: string;
  type: number;       // 0 = обычный, 1 = won/closed-paid (рекомендованный won), 2 = lost/closed-not-paid
  sort: number;
  color: string;
}

export interface AmoPipeline {
  id: number;
  name: string;
  is_main: boolean;
  is_archive: boolean;
  sort: number;
  statuses: AmoStatus[];
}

/**
 * Тянет /api/v4/leads/pipelines с _embedded.statuses для каждого пайплайна.
 * Возвращает массив пайплайнов со встроенными статусами (с автодетектом won/lost по type).
 *
 * Бросает Error если AMOCRM_ACCESS_TOKEN не задан или Amo вернул не-200.
 */
export async function fetchAmoPipelines(): Promise<AmoPipeline[]> {
  if (!config.AMOCRM_ACCESS_TOKEN) {
    throw new Error('AMOCRM_ACCESS_TOKEN не задан в .env');
  }
  const url = `https://${config.AMOCRM_DOMAIN}/api/v4/leads/pipelines`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${config.AMOCRM_ACCESS_TOKEN}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    log.warn({ status: res.status, body: body.slice(0, 200) }, 'amo pipelines fetch failed');
    throw new Error(`Amo HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json() as any;
  const pipelines: AmoPipeline[] = (data._embedded?.pipelines || []).map((p: any) => ({
    id: p.id,
    name: p.name,
    is_main: !!p.is_main,
    is_archive: !!p.is_archive,
    sort: p.sort || 0,
    statuses: (p._embedded?.statuses || []).map((s: any) => ({
      id: s.id,
      name: s.name,
      type: s.type || 0,
      sort: s.sort || 0,
      color: s.color || '',
    })),
  }));
  log.info({ count: pipelines.length, totalStatuses: pipelines.reduce((a, p) => a + p.statuses.length, 0) }, 'amo pipelines fetched');
  return pipelines;
}
