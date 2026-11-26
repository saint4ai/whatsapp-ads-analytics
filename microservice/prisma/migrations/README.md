# Миграции — модель применения (реестр `schema_migrations`)

Проект НЕ использует managed `prisma migrate`. Состояние БД — **факт в таблице `schema_migrations`**,
а не «на глаз» и не по захардкоженному гарду.

## Источник истины схемы
**`schema.prisma`** — единственный источник истины для структуры. Чистая БД поднимается из него
(`npm run db:push`), затем помечается забейзлайненной (`make migrate-baseline`).

## `migrations/NNN_*.sql` — что это
Инкрементальные **дельты для уже живой БД**, применяются **по порядку** и **автоматически** —
`make migrate` (внутри `make deploy`). Пишутся идемпотентно (`ADD COLUMN IF NOT EXISTS`, DO-guard'ы).
Каждая применённая записывается в `schema_migrations(version, applied_at)`.

| Команда | Что делает |
|---|---|
| `make migrate` | применяет все непринятые по порядку (идемпотентно, no-op если нечего) |
| `make migrate-status` | показывает применённые / ожидающие, ничего не меняет |
| `make migrate-baseline` | помечает ВСЕ применёнными **не запуская** — для БД из `db push` или накатанной руками |

Упала миграция → в реестр не попадает → следующий прогон повторит её. Файлы обёрнуты в
`BEGIN/COMMIT`, поэтому частичного применения не остаётся.

## `001_multi_tenant_init.sql` — bootstrap, НЕ реплеить
`001` — одноразовый bootstrap (местами `CREATE TABLE`/`ADD COLUMN` без `IF NOT EXISTS`), на непустой
БД упадёт. Поэтому чистая БД = `db push` + `make migrate-baseline`, а не реплей с нуля.

## Перенос сервера
Через **`pg_dump` restore** (полный DDL+data) — реестр переезжает вместе с данными, `make migrate`
на новом сервере просто доедет недостающие. После restore **обязательно**:
`ALTER ROLE orbita_app NOSUPERUSER NOBYPASSRLS;` — роли не входят в per-DB дамп, иначе RLS = no-op
(ловит boot-ассерт `checkRlsRole` + `/health.rls_bypassable`).

NB: сырой `pg_dump` падает на `FORCE ROW LEVEL SECURITY` — используй `/opt/orbita/scripts/backup-orbita-db.sh`
(снимает FORCE на время дампа) или `make backup-now`.

## Деплой применяет миграции сам
`make deploy` = preflight (чистое дерево · нет неотслеживаемых в `microservice/` · HEAD запушен ·
dashboard.html пересобран · tsc+тесты) → `git archive HEAD` (рабочее дерево не участвует) →
**`make migrate`** → сборка с `--build-arg BUILD_SHA` → сверка `/health.sha`.

Захардкоженного гарда «проверь колонку X последней миграции» больше нет — его роль выполняет реестр.

## Текущие миграции
`001` init · `002` crm_leads · `003` crm_closed_at · `004` report_bot · `005` dashboard_access ·
`006` rls · `007` rls_read_only (+ роль NOSUPERUSER) · `008` cohort_tables · `009` tiktok_multi_advertiser ·
`010` currency (мультивалюта) · `011` api_key_hmac · `012` drop_api_key_plaintext · `013` platform_settings.
