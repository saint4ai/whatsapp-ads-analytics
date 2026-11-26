# Tech Stack — Дашборд Таргет Радар

> Какие технологии и почему. Версии. Принципы выбора.

## Frontend

- Framework: _(например, Next.js 15 / React 19)_
- UI: _(shadcn/ui, Tailwind CSS)_
- Стейт: _(Zustand / TanStack Query)_
- Графики: _(Recharts / ECharts)_

## Backend

- Runtime: _(Node.js / Bun / Python)_
- Framework: _(FastAPI / Express / Hono)_
- ORM: _(Prisma / SQLAlchemy)_

## База данных

- Основная: _(PostgreSQL)_
- Time-series: _(TimescaleDB)_
- Кеш: _(Redis)_

## Инфраструктура

- Хостинг: _(Vercel / VPS)_
- CI/CD: _(GitHub Actions)_
- Мониторинг: _(Sentry / Grafana)_

## Внешние интеграции

- _(API Яндекс.Директ / VK Ads / Meta Ads / GA4)_

## Принципы

- Glue Coding: переиспользуем готовые модули из `libs/`
- Не добавляем зависимости без явной необходимости
- Каждый выбор технологии — обоснован
