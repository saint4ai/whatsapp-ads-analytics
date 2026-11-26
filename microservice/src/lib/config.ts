import 'dotenv/config';
import { z } from 'zod';

const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3010),
  HOST: z.string().default('127.0.0.1'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DATABASE_URL: z.string().url(),
  EVOLUTION_API_URL: z.string().url(),
  EVOLUTION_API_KEY: z.string().min(1),
  WEBHOOK_PUBLIC_URL: z.string().url(),
  // Общий секрет входящего Evolution-вебхука (SEC, shadow-mode): не задан → /webhook принимает всё
  // (прежнее поведение; единственная защита — 403 от Caddy снаружи). Задан → принимаются только
  // запросы с секретом в пути (/webhook/<secret>, URL инстанса строит webhookCallbackUrl) или в
  // заголовке x-webhook-secret. Минимум 16 симв. случайности (openssl rand -hex 16).
  WEBHOOK_SECRET: z.string().min(16).optional(),
  // Пароль входа в админку (POST /admin/login). Дашбордом пользуется только команда — короткий ок.
  ADMIN_PASSWORD: z.string().min(1),
  // Единственный секрет, на котором держится кросс-тенант-изоляция (подпись cookie dash_session) И
  // вход в админку. Каждый залогиненный тенант = офлайн-оракул на этот ключ, поэтому ≥32 символа
  // истинной случайности (openssl rand -base64 32). Прод: 64 симв. НЕ понижать.
  SESSION_SECRET: z.string().min(32),
  COOKIE_NAME: z.string().default('orbita_admin'),
  APPS_SCRIPT_API_KEY: z.string().min(8),
  FACEBOOK_API_VERSION: z.string().default('v25.0'),
  // FACEBOOK_ACCESS_TOKEN, AMOCRM_* — удалены: теперь per-tenant в БД (Tenant.*).
  // Backwards-compat: оставляем optional на время Phase 9 миграции, потом удалим.
  FACEBOOK_ACCESS_TOKEN: z.string().optional(),
  AMOCRM_ACCESS_TOKEN: z.string().optional(),
  AMOCRM_DOMAIN: z.string().optional(),
  // AmoCRM OAuth integration — параметры самой интеграции (одни на платформу;
  // редирект-URL общий, идентификация tenant'а — через state-параметр)
  AMOCRM_OAUTH_CLIENT_ID: z.string().optional(),
  AMOCRM_OAUTH_REDIRECT_URI: z.string().url().optional(),
  // Мастер-ключ для шифрования чувствительных полей Tenant (FB/Amo токены).
  // Required в production; в dev — optional, чтобы можно было поднять микросервис
  // без encryption (но обращение к Tenant.fbAccessTokenEnc упадёт).
  MASTER_ENCRYPTION_KEY: z.string().optional(),
  // Fallback tenant для legacy-путей (webhook'и/handlers, где tenant-context
  // ещё не пробросился — например, старый Orbita Apps Script, не знающий про
  // X-API-Key с tenant-mapping'ом). На проде = 'tenant_orbita'.
  // В БД на этих же колонках стоит SQL DEFAULT 'tenant_orbita' (см. миграцию 001).
  DEFAULT_TENANT_ID: z.string().default('tenant_orbita'),
  // Telegram alerts. Все опционально — если токена нет, вся фича отключена.
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_BOT_USERNAME: z.string().optional(), // без @, для генерации deep-link
  // Публичный URL микросервиса — от него строятся ВСЕ внешние ссылки: setWebhook у Telegram,
  // /wa/connect/:token клиенту, destination amo-вебхука, ссылка на дашборд.
  // ⚠️ optional + фолбэк на внутренний WEBHOOK_PUBLIC_URL (http://microservice:3010) = тихий капкан:
  // не задан/опечатка → сервис поднимется здоровым, но выдаст наружу НЕРАБОЧИЕ внутренние ссылки и
  // подпишет amo на внутренний адрес. Поэтому на старте кричим (assertPublicBaseUrl ниже).
  PUBLIC_BASE_URL: z.string().url().optional(),
  // Хост АДМИНКИ, если он отдельный (admin-dash.example.kz). От него строятся админские ссылки
  // (/tenants в алёртах). Не задан → фолбэк на PUBLIC_BASE_URL = прежнее поведение (один хост).
  ADMIN_BASE_URL: z.string().url().optional(),
  // Клиентский бот отчётов по таргету — ОТДЕЛЬНЫЙ токен/бот от ops-алёртов выше.
  // Опционально: нет токена → фича report-бота отключена (сервис поднимается как обычно).
  REPORT_BOT_TOKEN: z.string().optional(),
  REPORT_BOT_USERNAME: z.string().optional(), // без @, для deep-link t.me/<bot>?start=
  // Ключ Anthropic для оценки качества переписок (services/conversation-quality.ts). Необязателен: нет
  // ключа (в compose пустая строка) → оценка выключена, один warn на старте джоба. Пустая строка = нет ключа.
  ANTHROPIC_API_KEY: z.string().optional().transform((v) => v?.trim() || undefined),
  // Сервис распознавания голосовых orbita-stt (внутренняя сеть docker, например http://stt:9000). Пусто → расшифровка выключена.
  STT_URL: z.string().optional().transform((v) => v?.trim().replace(/\/$/, '') || undefined),
}).superRefine((cfg, ctx) => {
  // MASTER_ENCRYPTION_KEY обязателен в production: без него первый же decrypt() токена
  // (FB/Amo/TikTok) кинет 500 и сервис молча перестанет обслуживать API. В dev — optional.
  if (cfg.NODE_ENV === 'production' && !cfg.MASTER_ENCRYPTION_KEY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['MASTER_ENCRYPTION_KEY'],
      message: 'обязателен в production (шифрование токенов Tenant). Сгенерировать: openssl rand -base64 32',
    });
  }
});

export type Config = z.infer<typeof ConfigSchema>;

const parsed = ConfigSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config: Config = parsed.data;

// Мягкое предупреждение о слабом пароле админки (hard-floor поднять нельзя — уронит прод, если
// текущий короче). Один пароль открывает всю мульти-тенант админку со всеми секретами клиентов —
// ≥16 симв. случайности. Не роняем старт, только сигналим в лог.
if (config.ADMIN_PASSWORD.length < 16) {
  // eslint-disable-next-line no-console
  console.warn(`[config] ⚠️  ADMIN_PASSWORD всего ${config.ADMIN_PASSWORD.length} симв. — слабый пароль на всю админку. Смени на ≥16 симв. истинной случайности (openssl rand -base64 24).`);
}

/** База для ПУБЛИЧНЫХ ссылок (клиенту/во внешние системы): /wa/connect, destination amo, telegram-webhook.
 *  Фолбэк на WEBHOOK_PUBLIC_URL — внутренний http://microservice:3010, снаружи нерабочий (см. assert ниже). */
export const publicBase = (): string => (config.PUBLIC_BASE_URL ?? config.WEBHOOK_PUBLIC_URL).replace(/\/$/, '');

/** База для АДМИНСКИХ ссылок (/tenants в алёртах). Отдельный хост админки (admin-dash.*), если задан;
 *  иначе — публичная база (прежнее поведение: админка на том же хосте). */
export const adminBase = (): string => (config.ADMIN_BASE_URL ?? config.PUBLIC_BASE_URL ?? config.WEBHOOK_PUBLIC_URL).replace(/\/$/, '');

/**
 * Кричит на старте, если публичные ссылки будут строиться от ВНУТРЕННЕГО адреса.
 * Зачем: PUBLIC_BASE_URL — optional, а фолбэк (WEBHOOK_PUBLIC_URL) равен http://microservice:3010.
 * Не задан/опечатка → сервис поднимается ЗДОРОВЫМ, но клиенты получают ссылки вида
 * http://microservice:3010/wa/connect/…, а amo подписывается на внутренний адрес и молча не доставляет.
 * Отдельно опасно при переезде на домен. Не роняем старт (dev/локалка), но делаем провал ГРОМКИМ.
 */
export function assertPublicBaseUrl(log: { error: (o: unknown, m: string) => void; info: (o: unknown, m: string) => void }): void {
  const base = publicBase();
  const internal = /^https?:\/\/(microservice|localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(base);
  if (!config.PUBLIC_BASE_URL || internal) {
    log.error({ publicBase: base, adminBase: adminBase() },
      'PUBLIC_BASE_URL не задан или указывает на ВНУТРЕННИЙ адрес — наружу уйдут нерабочие ссылки ' +
      '(/wa/connect клиенту, destination amo-вебхука, telegram setWebhook). Задай PUBLIC_BASE_URL=https://<домен>');
  } else {
    log.info({ publicBase: base, adminBase: adminBase() }, 'public/admin base URL ok');
  }
}
