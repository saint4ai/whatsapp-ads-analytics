// Tenant-эндпоинт «Рекомендации ИИ» для дашборда. Авторизация как у остальных /api/tenant/*:
// X-API-Key или cookie-сессия серверного дашборда (requireTenantApiKey).
//
//   GET /api/tenant/ai-recommendations?from&to  - рекомендации нейросети за период (YYYY-MM-DD, Almaty)
//
// Формат ответа (его рисует Index.html — renderAiRec; описание полей и лимитов там же, у loadAiRec):
//   { period: { from, to }, generatedAt: ISO | null, model?: string,
//     groups: [ { key: 'ads' | 'leads' | 'issues',
//                 items: [ { id, priority: 'high' | 'medium' | 'low', title, text, effect: string | null,
//                            kk?: { title, text, effect } } ] } ] }
//
// Генерации пока нет: эндпоинт отдаёт пустой список групп, и блоки на «Обзоре» и в «Продажах» скрыты.
// Генерация по цифрам периода для реальных клиентов — отдельной задачей (сюда же, без смены формата).

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireTenantApiKey } from '../lib/tenant-context.ts';

const MAX_PERIOD_DAYS = 400;

export type AiRecPriority = 'high' | 'medium' | 'low';
export interface AiRecItem {
  id: string;
  priority: AiRecPriority;
  title: string;
  text: string;
  effect: string | null;
  kk?: { title: string; text: string; effect: string | null };
}
export interface AiRecResponse {
  period: { from: string; to: string };
  generatedAt: string | null;
  model?: string;
  groups: Array<{ key: 'ads' | 'leads' | 'issues'; items: AiRecItem[] }>;
}

const rateOpts = {
  config: {
    rateLimit: {
      max: 100,
      timeWindow: '1 minute',
      keyGenerator: (req: any) => {
        const k = req.headers['x-api-key'];
        return typeof k === 'string' && k ? `key:${k}` : `ip:${req.ip}`;
      },
    },
  },
};

export async function registerTenantAiRecommendations(app: FastifyInstance) {
  app.get('/api/tenant/ai-recommendations', rateOpts, async (req, reply) => {
    const ctx = await requireTenantApiKey(req, reply);
    if (!ctx) return;
    const Q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
    const r = Q.safeParse(req.query);
    if (!r.success) return reply.code(400).send({ error: 'bad query', issues: r.error.issues });
    const spanDays = (Date.parse(`${r.data.to}T00:00:00Z`) - Date.parse(`${r.data.from}T00:00:00Z`)) / 86_400_000;
    if (!(spanDays >= 0) || spanDays + 1 > MAX_PERIOD_DAYS) {
      return reply.code(400).send({ error: `bad period: from <= to, не больше ${MAX_PERIOD_DAYS} дней` });
    }
    const body: AiRecResponse = { period: { from: r.data.from, to: r.data.to }, generatedAt: null, groups: [] };
    return body;
  });
}
