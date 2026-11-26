import pino from 'pino';
import { config } from './config.ts';
import { maskPhone } from './phone.ts';

export const logger = pino({
  level: config.LOG_LEVEL,
  // PII: маскируем телефоны во ВСЕХ логах по ключу (оставляем ***last4 для поддержки). Закрывает и
  // текущие точки, и будущие разом — раньше maskPhone стоял вручную лишь в части мест (webhook.ts),
  // а полный номер продолжал течь из admin/jobs/services (inject-ctwa, evolution-monitor, join-nudge,
  // amocrm-leads-fetcher, instance-cleanup).
  redact: {
    paths: ['phone', 'phoneNumber', 'contactPhone', '*.phone', '*.phoneNumber', '*.contactPhone'],
    censor: (v) => (typeof v === 'string' ? (maskPhone(v) ?? '***') : v),
  },
  transport: config.NODE_ENV === 'development'
    ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } }
    : undefined,
});
