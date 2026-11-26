# Дашборд сквозной аналитики рекламы и WhatsApp (публичная копия)

Сквозная аналитика рекламы и WhatsApp для нескольких клиентов: Apps Script дашборд, микросервис на Node.js и Postgres, подключение Evolution API, CRM (amoCRM, Bitrix24, Altegio, Параплан), Meta CAPI, AI-РОП и ночной ассистент.

Снимок рабочей ветки на 20.11.2026, без истории коммитов.

Названия платформы, клиентов, филиалов, адреса и имена сотрудников заменены на вымышленные. Из копии убраны отчёты клиентов, аудиты и планы серверов, скриншоты Центра знаний, файлы `.clasp.json`, ID развёртывания Apps Script, адреса серверов и почта в Caddyfile. Ключей и паролей в коде нет: они берутся из окружения, пример в `microservice/.env.onai.example`.

## Структура

- `apps_script_dashboard/` — дашборд (источник `public/dashboard.html`)
- `microservice/` — API, интеграции, задачи, миграции Prisma
- `stt/` — расшифровка голосовых
- `evolution/` — локальный Evolution API для разработки
- `scripts/`, `deploy/`, `Caddyfile`, `docker-compose.production.yml` — выкладка

## Тесты

```
cd microservice
npm ci
npx prisma generate
npx vitest run --maxWorkers=4
```

Часть тестов дашборда завязана на дату и может падать в другой день. Проверки скриншотов Центра знаний пропущены.

Правила проекта: `AGENTS.md`.
