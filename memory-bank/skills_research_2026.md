# Skills & MCP Research 2026 — Orbita Dashboard стек

> Дата исследования: 2026-04-29
> Стек: Apps Script + Fastify + Prisma + PostgreSQL + Redis + BullMQ + Evolution API (WhatsApp) + amoCRM + Meta Ads
> Цель: подобрать skills, MCP-серверы и зафиксировать best-practices 2026 для грамотной архитектуры

---

## 1. Summary

**Просканировано:**
- skillsmp.com — 8 поисковых запросов (fastify, prisma, bullmq, redis, security oauth, whatsapp, sentry; loading-страницы) — каталог из 1.1M skills.
- github.com/anthropics/skills (17 официальных skills) через `gh api`.
- Репо `mcollina/skills` (от создателя Fastify), `bobmatnyc/claude-mpm-skills` (161 skill, multi-stack), `VoltAgent/awesome-agent-skills`, `hesreallyhim/awesome-claude-code` (под реорганизацией).
- WebSearch best-practices 2026: BullMQ, Redis, Fastify security, Prisma migrations, Evolution API webhook scalability, amoCRM rate limit, Sentry Fastify, Apps Script clasp CI/CD.
- Context7 README через context7.com/docs/resources/all-clients (точные команды установки получены).

**Ключевые находки:**
- Для нашего стека есть высококачественные skills с тысячами звёзд: **mcollina/skills** (Fastify), **sickn33/antigravity-awesome-skills** (Prisma, BullMQ, WhatsApp Cloud API, Sentry — все 35.5k★), **getsentry/sentry** (3 official skills, 43.7k★), **blader/Claudeception** (Prisma connection pool exhaustion), **upstash/redis-js** (944★).
- Найдено **активно эксплуатируемое CVE Fastify 5.x (CVE-2026-33806)** — обязательный апгрейд до 5.8.5+.
- Anthropic skills (`anthropics/skills`) фокусируются на документах (docx/pptx/pdf/xlsx) и agent-инфраструктуре (mcp-builder, skill-creator, webapp-testing) — для нашего бэкенд-стека минимум полезных.
- Что **не нашлось**: skills для Evolution API (это новая ниша), skills для amoCRM, skills для Yandex Cloud. Для них — официальная документация.

---

## 2. Must-have skills (8) — установить сразу

### 2.1. `mcollina/skills` — Fastify, Node, OAuth, TypeScript
- **Источник:** [github.com/mcollina/skills](https://github.com/mcollina/skills) — от Matteo Collina, **создателя Fastify**.
- **Что внутри:** `fastify`, `node`, `nodejs-core`, `oauth` (Fastify-integrated, RFC 6749/7636), `typescript-magician`, `linting-neostandard-eslint9`, `octocat` (gh CLI), `documentation` (Diátaxis).
- **Зачем нам:** базовый авторитет по Fastify-микросервису. Покрывает routes, plugins, JSON Schema, Pino logging, hooks, OAuth 2.1 со ссылками на RFC.
- **Установка:** клонировать репо в `~/.claude/skills/`:
  ```bash
  git clone https://github.com/mcollina/skills.git /tmp/mcollina-skills
  for d in fastify oauth node nodejs-core typescript-magician linting-neostandard-eslint9 octocat; do
    cp -r /tmp/mcollina-skills/$d ~/.claude/skills/
  done
  ```
- Триггер: автоматически по описанию (frontmatter в SKILL.md) либо `/fastify`, `/oauth`.

### 2.2. `bobmatnyc/claude-mpm-skills` — production Fastify + Prisma + Vitest + OpenTelemetry
- **Источник:** [github.com/bobmatnyc/claude-mpm-skills](https://github.com/bobmatnyc/claude-mpm-skills) — 161 skill, multi-stack production-grade.
- **Релевантно:** Fastify (production patterns: schema validation, plugins, security hardening, graceful shutdown, testing с `inject`), Prisma (schema/migrations), Zod, Vitest, Docker, GitHub Actions, OpenTelemetry, Security threat modeling (STRIDE).
- **Зачем нам:** дополнение к mcollina — даёт production-практики и observability-skills, которых нет у Matteo.
- **Установка:** через MPM-команды в Claude Code:
  ```bash
  /mpm-init
  /mpm-auto-configure  # автоопределение стека
  ```
  Либо вручную клонировать нужные skills из репо в `~/.claude/skills/`.

### 2.3. `sickn33/antigravity-awesome-skills` — BullMQ + Prisma + WhatsApp Cloud API + Sentry
- **Источник:** [skillsmp.com/search?q=bullmq](https://skillsmp.com/search?q=bullmq) — 35.5k★ за весь репо. Cписок включает: `bullmq-specialist`, `prisma-expert`, `whatsapp-cloud-api`, `sentry-automation`.
- **Зачем нам:** один автор покрывает 4 ключевые точки нашего стека. Особенно ценен **whatsapp-cloud-api** (HMAC-SHA256 webhook validation, Node.js boilerplates) и **bullmq-specialist** (Redis-backed queues, idempotency).
- **Установка:** GitHub URL `sickn33/antigravity-awesome-skills`. Для каждой нужной skill — копировать в `~/.claude/skills/<name>/SKILL.md`.

### 2.4. `getsentry/sentry` — sentry-javascript-bugs, sentry-backend-bugs, sentry-security
- **Источник:** [github.com/getsentry/sentry/tree/master/agents/skills](https://github.com/getsentry/sentry) — официальные от Sentry, 43.7k★.
- **Что внутри:** `sentry-javascript-bugs.md` (review React/TS), `sentry-backend-bugs.md` (review Python/Django), `sentry-security.md` (vulnerability patterns: IDOR, org scoping, cross-org).
- **Зачем нам:** для PR-ревью и security-аудита микросервиса.
- **Установка:**
  ```bash
  git clone --depth=1 https://github.com/getsentry/sentry.git /tmp/sentry
  cp -r /tmp/sentry/agents/skills/* ~/.claude/skills/
  ```

### 2.5. `blader/Claudeception` — `prisma-connection-pool-exhaustion`
- **Источник:** [skillsmp.com](https://skillsmp.com/skills/blader-claudeception-examples-prisma-connection-pool-exhaustion-skill-md) — 2.3k★.
- **Зачем нам:** **точечная skill** под боль "P2024: Timed out fetching a new connection from the pool" (риск в production на Yandex Cloud Postgres — упомянут в наших best-practices).
- **Установка:** клонировать `blader/Claudeception`, скопировать `examples/prisma-connection-pool-exhaustion/SKILL.md` в `~/.claude/skills/prisma-connection-pool-exhaustion/`.

### 2.6. `RightNow-AI/openfang` → `redis-expert`
- **Источник:** [skillsmp.com](https://skillsmp.com/skills/rightnow-ai-openfang-crates-openfang-skills-bundled-redis-expert-skill-md) — 17.1k★.
- **Зачем нам:** Redis data structures, caching patterns, Lua scripting, cluster ops. У нас Redis под BullMQ + кэш-слой.
- **Установка:** clone `RightNow-AI/openfang`, copy `crates/openfang/skills/bundled/redis-expert.md` → `~/.claude/skills/redis-expert/SKILL.md`.

### 2.7. `doccker/cc-use-exp` → `redis-safety`
- **Источник:** [skillsmp.com](https://skillsmp.com/skills/doccker-cc-use-exp-claude-skills-redis-safety-skill-md) — 648★.
- **Зачем нам:** ловит запрет KEYS-команд (production blocker), форсит SCAN, big-key control, pipeline batching, TTL-нормы. Это ровно то, что должно стоять для нашего Redis в роли BullMQ-бэка + кэша.
- **Установка:** `git clone https://github.com/doccker/cc-use-exp.git`, скопировать `claude-skills/redis-safety` в `~/.claude/skills/`.

### 2.8. `anthropics/skills` → `mcp-builder`, `skill-creator`, `webapp-testing`
- **Источник:** [github.com/anthropics/skills](https://github.com/anthropics/skills) — официальные от Anthropic.
- **Что использовать:** `mcp-builder` (если будем писать свой MCP), `skill-creator` (для своих skills проекта), `webapp-testing` (Playwright-based тесты Apps Script Web App UI).
- **Установка:**
  ```bash
  /plugin marketplace add anthropics/skills
  /plugin install document-skills@anthropic-agent-skills   # docx/pdf/pptx/xlsx если нужно
  /plugin install example-skills@anthropic-agent-skills
  ```

---

## 3. Nice-to-have skills (8)

| Skill | Источник | Звёзды | Use case |
|-------|----------|--------|----------|
| `civitai/redis-inspect` | [skillsmp.com](https://skillsmp.com/skills/civitai-civitai-claude-skills-redis-inspect-skill-md) | 7.1k | Read-only debug Redis keys/TTL/values для prod |
| `upstash/redis-js` | [skillsmp.com](https://skillsmp.com/skills/upstash-redis-js-skills-skill-md) | 944 | Если перейдём на serverless Upstash вместо локального Redis |
| `rohitg00/awesome-claude-code-toolkit` → `redis-patterns` | [skillsmp.com](https://skillsmp.com/skills/rohitg00-awesome-claude-code-toolkit-skills-redis-patterns-skill-md) | 1.5k | pub/sub, streams, Lua, data structures |
| `richgo/auto-reviewer` → `security-oauth-misconfiguration` | [skillsmp.com](https://skillsmp.com/skills/richgo-auto-reviewer-skills-security-oauth-misconfiguration-skill-md) | 0★ но конкретный | Diff-review: state validation, redirect URIs, JWT signatures |
| `wgpsec/AboutSecurity` → `redis-attack`, `redis-pentesting` | [skillsmp.com](https://skillsmp.com/skills/wgpsec-aboutsecurity-skills-exploit-network-service-redis-attack-skill-md) | 1.2k | Понять угрозы — для hardening Yandex-инстанса Redis |
| `Expensify/App` → `sentry` | [skillsmp.com](https://skillsmp.com/skills/expensify-app-claude-skills-sentry-skill-md) | 4.8k | Анализ Sentry issues/spans/crashes |
| `openai/skills` → `sentry` | [skillsmp.com](https://skillsmp.com/skills/openai-skills-skills-curated-sentry-skill-md) | 17.8k | Read-only Sentry CLI queries |
| `openclaw/skills` → `openclaw-whatsapp` (4.4k★) | [skillsmp.com](https://skillsmp.com/skills/openclaw-skills-skills-0xs4m1337-openclaw-whatsapp-skill-md) | 4.4k | Альтернативный взгляд на WhatsApp bridge с QR pairing |

---

## 4. MCP-серверы к подключению

### 4.1. Context7 (must-have) — up-to-date docs всех библиотек
- **Что даёт:** инструменты `resolve-library-id` и `query-docs`. Вместо устаревших docs из training data — текущая дока Fastify, Prisma, BullMQ, Evolution API и т.д. Источник: [github.com/upstash/context7](https://github.com/upstash/context7), [context7.com/docs](https://context7.com/docs/resources/all-clients).
- **Регистрация:** [context7.com/dashboard](https://context7.com/dashboard) → бесплатный API key.
- **Установка (рекомендуется local stdio):**
  ```bash
  claude mcp add --scope user context7 -- npx -y @upstash/context7-mcp --api-key YOUR_API_KEY
  ```
- **Альтернатива (remote HTTP):**
  ```bash
  claude mcp add --scope user --header "CONTEXT7_API_KEY: YOUR_API_KEY" --transport http context7 https://mcp.context7.com/mcp
  ```
- После установки спрашивать у Claude: «дай актуальный пример BullMQ FlowProducer» — он позовёт Context7.

### 4.2. Уже установленные у пользователя
- `MCP_DOCKER` — Docker MCP gateway (✓ Connected). Через него доступны browser-инструменты Playwright, мы уже их использовали.
- `claude.ai Google Drive` — нужна авторизация (⚠).
- `ai-targetolog` — кастомный MCP проекта AI-targetolog (`list_tables`, `execute_sql`, `search_docs`, `get_advisors`, `list_migrations`). Полезен для интроспекции Prisma БД.
- `supabase-traffic-dashboard`, `supabase-old-ai-target` — Supabase MCP.

### 4.3. Опционально (есть готовые в каталогах, но мы пока не нуждаемся)
- **Sentry MCP** — для `sentry mcp` через ComposioHQ (`composio mcp install sentry`) или официальный [docs.sentry.io/product/sentry-mcp](https://docs.sentry.io/product/sentry-mcp/). Подключим, когда заведём боевой Sentry-проект.
- **PostgreSQL MCP** — официальный `@modelcontextprotocol/server-postgres` либо CrystalDBA `postgres-mcp` (production-grade). Использовать **только read-only** для анализа БД.
- **Playwright MCP** — для UI-тестов Apps Script Web App (мы уже используем через MCP_DOCKER).

---

## 5. Архитектурные best-practices 2026 по нашему стеку

### 5.1. BullMQ
- **Concurrency:** 100–300 на worker для IO-задач (вызовы Prisma/REST), 1–5 для CPU-bound. ([BullMQ docs](https://docs.bullmq.io/guide/workers/concurrency))
- **Изоляция процесса:** worker и API — разные процессы. Падение worker'а не должно ронять Fastify. ([dev.to](https://dev.to/young_gao/background-job-processing-in-nodejs-bullmq-queues-and-worker-patterns-31d4))
- **Идемпотентность:** job с одним ключом не должен дублировать sale/lead-event. Ключ = `evolution-msg-id` или `amocrm-lead-id`.
- **Cleanup:** `removeOnComplete: { age: 86400, count: 1000 }`, `removeOnFail: { age: 7*86400 }` — иначе Redis раздуется.
- **Rate-limit на воркере:** обязательно для amoCRM-sync (есть в обёртке, см. ниже).
- **Skill:** [`sickn33/antigravity-awesome-skills` → bullmq-specialist](#23-sickn33antigravity-awesome-skills--bullmq--prisma--whatsapp-cloud-api--sentry).

### 5.2. Redis
- **Cache-aside (lazy load)** — основной паттерн. App пишет/инвалидирует кэш сам, не через write-through. ([redis.io](https://redis.io/tutorials/howtos/solutions/microservices/caching/))
- **Multi-layer:** in-memory LRU (короткий TTL ~30 сек) → Redis (минуты-часы) → Postgres. ([oneuptime.com](https://oneuptime.com/blog/post/2026-01-25-multi-layer-caching-redis-nodejs/view))
- **TTL-стратегия:** Conversation/Lead-кэш — 60–300 сек; AdMeta (FB ad_id → ad_name) — 24 часа; user-сессии — 30 дней.
- **Запрет `KEYS`** в production — только `SCAN` с `COUNT 1000`. ([redis-safety skill](https://skillsmp.com/skills/doccker-cc-use-exp-claude-skills-redis-safety-skill-md))
- **Persistence:** включить AOF + RDB снапшоты для нашего BullMQ-инстанса (BullMQ хранит state в Redis — потеря = потеря очередей).
- **Skills:** [redis-expert](#26-rightnow-aiopenfang--redis-expert), [redis-safety](#27-docckerсc-use-exp--redis-safety).

### 5.3. Fastify
- **🚨 CRITICAL: CVE-2026-33806** — body schema validation bypass через лидирующий пробел в Content-Type. **Обязательно `fastify@>=5.8.5`**. ([advisory](https://github.com/advisories/GHSA-247c-9743-5963))
- **Стандартный набор плагинов:**
  - `@fastify/helmet` (security headers, CSP) — [github.com/fastify/fastify-helmet](https://github.com/fastify/fastify-helmet)
  - `@fastify/rate-limit` (per-route rate limiting)
  - `@fastify/cors` если открываем какие-то endpoints наружу
  - `@fastify/sensible` (HTTP errors, утилиты)
- **JSON Schema validation на каждый endpoint** — компилируется при старте, отклоняет malformed до бизнес-логики. Особенно для `/api/external/funnel` и webhook-handler'а.
- **Pino logging** с reqId — стандарт. Для нашего проекта — стримить в Sentry breadcrumbs.
- **Graceful shutdown:** `app.close()` + дренаж BullMQ workers + `prisma.$disconnect()`.
- **Skill:** [`mcollina/fastify`](#21-mcollinaskills--fastify-node-oauth-typescript), [`bobmatnyc/.../fastify`](#22-bobmatnycclaude-mpm-skills--production-fastify--prisma--vitest--opentelemetry).

### 5.4. Prisma + PostgreSQL
- **Один экземпляр PrismaClient** на процесс, синглтон. Создание нового клиента на каждом запросе → connection-pool exhaustion.
- **Two connection strings:** `DATABASE_URL` (pooled, через PgBouncer/builtin pooler) для runtime + `DIRECT_URL` для `prisma migrate` (PgBouncer не поддерживает session-state). ([prisma.io](https://www.prisma.io/docs/postgres/database/connection-pooling))
- **Production migrations:** `prisma migrate deploy` (не `dev`). В CI — отдельный шаг через `DIRECT_URL`.
- **PgBouncer + Prisma:** добавить `?pgbouncer=true&connection_limit=1` в URL для serverless. Для нашего долгоживущего Fastify — `connection_limit=10` (по числу воркеров).
- **Lock timeouts:** `statement_timeout=30s` в connection string для предотвращения залипания long-running queries.
- **Skill:** [`prisma-expert`](#23-sickn33antigravity-awesome-skills--bullmq--prisma--whatsapp-cloud-api--sentry), [`prisma-connection-pool-exhaustion`](#25-bladerclaudeception--prisma-connection-pool-exhaustion).

### 5.5. Evolution API + WhatsApp webhook scalability
- **Webhook-receiver делает минимум:** проверка HMAC → push в Redis Stream / BullMQ → ack 200 за <100ms. ([chatarchitect.com](https://www.chatarchitect.com/news/building-a-scalable-webhook-architecture-for-custom-whatsapp-solutions))
- **Idempotency key 24h:** Redis SET `idempotency:<message_id>` с TTL 86400. Worker проверяет перед обработкой. ([wasenderapi.com](https://wasenderapi.com/blog/how-to-build-a-scalable-whatsapp-notification-system-for-saas-architecture-guide))
- **Не блокировать webhook ответ работой с Postgres** — иначе при бурсте 1000+ сообщений упрётся в connection pool и Evolution начнёт ретраить (до нескольких дней backoff).
- **Multi-protocol event streaming Evolution v2.3.7:** поддерживает Kafka/RabbitMQ/NATS/SQS/WebSocket/Webhooks/Pusher — у нас webhook + BullMQ через Redis достаточно. ([evolutionapi/evolution-api](https://github.com/EvolutionAPI/evolution-api))
- **Disconnect-monitoring:** Telegram-алерты при `connection.update state=closed` (готово в AI-targetolog).
- **Skill:** [`whatsapp-cloud-api`](#23-sickn33antigravity-awesome-skills--bullmq--prisma--whatsapp-cloud-api--sentry) — даёт HMAC-SHA256 verification boilerplate.

### 5.6. amoCRM API + rate limiting
- **429 + `Retry-After` header** — обязательно читать заголовок, не использовать фиксированный delay.
- **Exponential backoff с jitter:** базовый 1s → 2s → 4s → 8s + random(0..1)*delay. ([dev.to backoff article](https://dev.to/andreparis/queue-based-exponential-backoff-a-resilient-retry-pattern-for-distributed-systems-37f3))
- **Webhooks вместо polling:** amoCRM отдаёт `lead.created`, `lead.status_changed` push-событиями. Заменить наш текущий poller на webhook-handler в микросервисе → создать `cf_ctwa_clid` поле + подписаться на amoCRM webhook.
- **Pagination + `If-Modified-Since`:** для backfill-job'ов с `updated_at` фильтром, по 250 leads/page.
- **Skill:** не нашлось — использовать общий `api-rate-limiting` подход + Context7 для свежей доки amoCRM.

### 5.7. Apps Script + clasp CI/CD
- **Refresh token из `.clasprc.json` → GitHub Secret** `CLASP_RC` (sensitive, ротировать periodic). ([dev.to clasp ci/cd](https://dev.to/gkukurin/how-to-automate-google-apps-script-deployments-with-github-actions-36dk))
- **gas-fakes** для unit-тестов в Node.js без реального Apps Script runtime → запускать в GitHub Actions матрицей. ([medium.com/google-cloud kanshi-tanaike](https://medium.com/google-cloud/mastering-google-apps-script-ci-cd-seamless-github-actions-integration-with-gas-fakes-f81684fad36e))
- **Workflow:** PR → lint + test (Node 20 + gas-fakes) → merge to main → deploy job → `npx @google/clasp push --force` + `version` + `redeploy "$DEPLOYMENT_ID"`. URL не меняется.
- **Multi-env:** разные `.clasp.json` per env → `CLASP_JSON_DEV/STAGING/PROD` в Secrets.
- **Уже есть в memory:** [`feedback_apps_script_clasp.md`](/Users/miso/.claude/projects/-Users-miso-----------------------/memory/feedback_apps_script_clasp.md) — наш регламент.

### 5.8. Sentry
- **Setup для Fastify:**
  ```ts
  import * as Sentry from '@sentry/node';
  Sentry.init({ dsn, integrations: [Sentry.fastifyIntegration()], tracesSampleRate: 0.2 });
  Sentry.setupFastifyErrorHandler(app);
  ```
  ([docs.sentry.io/fastify](https://docs.sentry.io/platforms/javascript/guides/fastify/))
- **Profiling:** `@sentry/profiling-node` — добавить для CPU-hotspot анализа BullMQ-воркеров. ([sentry profiling fastify](https://docs.sentry.dev/platforms/javascript/guides/fastify/profiling/))
- **Tracing:** автоматически через `fastifyIntegration` (через `@opentelemetry/instrumentation-fastify`). Для BullMQ — нужно добавить вручную трейсинг job'ов.
- **Breadcrumbs:** добавлять reqId, lead_id, ctwa_clid в scope для корреляции.
- **Skills:** [getsentry official skills](#24-getsentrysentry--sentry-javascript-bugs-sentry-backend-bugs-sentry-security).

### 5.9. Security общее
- **Секреты:** для микросервиса — `.env` локально + Yandex Lockbox для prod. **Не хардкодить в `apps_script/тест.js`** (текущий риск, см. план melodic-rolling-phoenix).
- **JWT amoCRM:** ротация раз в 90 дней, токен только в env микросервиса после миграции.
- **Webhook validation:** HMAC-SHA256 на Evolution webhook (есть в whatsapp-cloud-api skill).
- **Rate limiting на `/api/external/funnel`:** через `@fastify/rate-limit`, 60 req/min per X-API-Key.
- **OWASP Top 10 review:** `mcollina/oauth` skill + Sentry security skill при PR.

---

## 6. Что НЕ покрыто skills/MCP — где брать знания

| Тема | Источник истины |
|------|-----------------|
| **Evolution API v2.3.7 (WhatsApp)** | [doc.evolution-api.com/v2/en](https://doc.evolution-api.com/v2/en/configuration/webhooks) — webhook events, instance lifecycle, multi-protocol streaming. **Нет skills**, использовать Context7 для актуальной доки. |
| **amoCRM API v4** | [amocrm.ru/developers](https://www.amocrm.ru/developers/content/crm_platform/leads-api) — leads-api, custom_fields_values, webhook events. **Нет skills**. |
| **Meta Graph API CTWA attribution** | [developers.facebook.com/docs/whatsapp/cloud-api/reference/messages](https://developers.facebook.com/docs/whatsapp/cloud-api) и [marketing-api/insights](https://developers.facebook.com/docs/marketing-api/insights). **Нет skills для CTWA**, только общие FB Ads. |
| **Yandex Cloud (Compute, Lockbox, Container Registry)** | [cloud.yandex.ru/docs](https://cloud.yandex.ru/docs) — нет skills для русскоязычных облаков. Использовать собственные runbook'и. |
| **Apps Script CTWA-specific patterns** | Наш собственный feedback `feedback_apps_script_clasp.md` + WebSearch. |
| **Orbita-доменная логика (pipelines, qualifiedStatusIds)** | `apps_script/Код.js:56-73` + наша memory `project_orbita_dashboard.md`. |

---

## 7. Порядок установки (рекомендуемый)

```bash
# 1. Создать каталог пользовательских skills (если не существует)
mkdir -p ~/.claude/skills

# 2. Установить Context7 MCP (предварительно зарегистрироваться на context7.com/dashboard)
claude mcp add --scope user context7 -- npx -y @upstash/context7-mcp --api-key YOUR_API_KEY

# 3. Клонировать ключевые skill-репо во временный каталог и копировать нужные
TMP=/tmp/skills-install && mkdir -p $TMP
git clone --depth=1 https://github.com/mcollina/skills.git $TMP/mcollina
git clone --depth=1 https://github.com/getsentry/sentry.git $TMP/sentry
git clone --depth=1 https://github.com/sickn33/antigravity-awesome-skills.git $TMP/sickn33
git clone --depth=1 https://github.com/blader/Claudeception.git $TMP/claudeception
git clone --depth=1 https://github.com/RightNow-AI/openfang.git $TMP/openfang
git clone --depth=1 https://github.com/doccker/cc-use-exp.git $TMP/cc-use-exp

# 4. Скопировать конкретные skills
cp -r $TMP/mcollina/{fastify,oauth,node,nodejs-core,typescript-magician,linting-neostandard-eslint9,octocat,documentation} ~/.claude/skills/
cp -r $TMP/sentry/agents/skills/{sentry-javascript-bugs,sentry-backend-bugs,sentry-security} ~/.claude/skills/  # путь уточнить
# ... аналогично для sickn33, blader, RightNow, doccker

# 5. Установить Anthropic plugin marketplace
# В сессии Claude Code:
# /plugin marketplace add anthropics/skills

# 6. Проверить
claude mcp list
ls ~/.claude/skills/
```

После установки — попросить Claude: «какие skills сейчас доступны?» — он перечислит. Для проектных skills (только этот проект) использовать `.claude/skills/` в корне `/Users/miso/Дашборд Таргет Радар/`.

---

## 8. Источники

**Skills marketplaces & каталоги:**
- [skillsmp.com](https://skillsmp.com/) — 1.1M skills
- [github.com/anthropics/skills](https://github.com/anthropics/skills) — официальные
- [github.com/VoltAgent/awesome-agent-skills](https://github.com/VoltAgent/awesome-agent-skills) — awesome-list
- [code.claude.com/docs/en/skills](https://code.claude.com/docs/en/skills) — спецификация Skills

**Best-practices 2026:**
- BullMQ: [docs.bullmq.io](https://docs.bullmq.io/guide/workers/concurrency), [oneuptime.com BullMQ](https://oneuptime.com/blog/post/2026-01-21-bullmq-worker-concurrency/view)
- Redis: [redis.io tutorials](https://redis.io/tutorials/howtos/solutions/microservices/caching/), [oneuptime multi-layer caching](https://oneuptime.com/blog/post/2026-01-25-multi-layer-caching-redis-nodejs/view)
- Fastify security: [@fastify/helmet](https://github.com/fastify/fastify-helmet), [CVE-2026-33806](https://github.com/advisories/GHSA-247c-9743-5963)
- Prisma: [prisma.io connection-pooling](https://www.prisma.io/docs/postgres/database/connection-pooling), [pgbouncer config](https://www.prisma.io/docs/orm/prisma-client/setup-and-configuration/databases-connections/pgbouncer)
- Evolution API: [doc.evolution-api.com](https://doc.evolution-api.com/v2/en/configuration/webhooks), [chatarchitect webhook architecture](https://www.chatarchitect.com/news/building-a-scalable-webhook-architecture-for-custom-whatsapp-solutions)
- amoCRM rate-limit: [getknit api rate limiting 2026](https://www.getknit.dev/blog/10-best-practices-for-api-rate-limiting-and-throttling)
- Sentry Fastify: [docs.sentry.io fastify](https://docs.sentry.io/platforms/javascript/guides/fastify/)
- Apps Script clasp CI/CD: [dev.to clasp + GH Actions](https://dev.to/gkukurin/how-to-automate-google-apps-script-deployments-with-github-actions-36dk), [medium.com gas-fakes](https://medium.com/google-cloud/mastering-google-apps-script-ci-cd-seamless-github-actions-integration-with-gas-fakes-f81684fad36e)

**Context7:**
- [github.com/upstash/context7](https://github.com/upstash/context7)
- [context7.com/docs/resources/all-clients](https://context7.com/docs/resources/all-clients)
- [context7.com/dashboard](https://context7.com/dashboard) — регистрация API key
