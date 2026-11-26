# Apps Script template — аналитика WhatsApp + FB Ads для нового клиента

Тонкий клиент дашборда: считает ROMI рекламы по связке `Spend (FB Insights) ↔ Conversations / Qualified / Sales (WhatsApp воронка)`.

Вся бизнес-логика — в микросервисе. Apps Script только агрегирует два источника в `Дашборд` лист.

## Что нужно от клиента

1. Доступ к Google-таблице (мы расшариваем мастер-копию)
2. Свой FB system-user token + список ad accounts (вписываем в нашу админку)
3. Свой AmoCRM аккаунт + созданная интеграция (см. `documents/CLIENT_ONBOARDING.md`)

Apps Script ничего секретного у себя не держит — только `MICROSERVICE_URL` и `TENANT_API_KEY`.

## Установка (для оператора платформы)

1. Создать tenant в админке: `<MICROSERVICE_URL>/tenants` → «+ Новый клиент» → скопировать `TENANT_API_KEY` (показывается ОДИН РАЗ).
2. В админке: заполнить FB token + ad accounts; заполнить Amo секреты + пройти OAuth.
3. Скопировать мастер-таблицу (Sheets) клиенту.
4. В копии: `Расширения → Apps Script` → импортировать `Code.js` и `appsscript.json` из этой папки. Можно через `clasp`:
   ```bash
   cd apps_script_template
   clasp clone <SCRIPT_ID_клиента> --rootDir .
   clasp push
   clasp version 'initial setup'
   clasp deploy --description 'tenant: <slug>'
   ```
5. В Apps Script → `Project Settings → Script Properties` добавить:
   - `MICROSERVICE_URL` = `https://<наш-микросервис>` (например `https://api.example.com`)
   - `TENANT_API_KEY` = `tk_xxx` (из шага 1)
6. Запустить функцию `setup()` один раз (Run → setup) — создаст листы и проверит подключение.
7. (Опционально) Запустить `installDailyTrigger()` — поставит cron на 02:00 Asia/Almaty.

## Что увидит клиент

В таблице 5 листов:

- **Параметры** — даты периода (`Дата от`, `Дата до`). Меняйте и жмите «Аналитика → Обновить отчёт».
- **Воронка** — данные WhatsApp за период: разговоры, ответы, квал-лиды, продажи (с микросервиса, joined по `ad_id`).
- **FB Insights** — расходы / impressions / clicks по объявлениям (с FB Graph через прокси микросервиса).
- **Дашборд** — мердж по `ad_id`: spend + conversations + qualified + sales + revenue + CPL + ROMI %.
- **Лог** — что когда обновилось.

Меню «Аналитика»:
- **Обновить отчёт** — основная кнопка, тянет за период из «Параметры».
- **Проверить подключение** — diagnostic.
- **Первичная настройка (setup)** — пересоздать листы.

## Что НЕ в этом template (намеренно)

- Иконки/брендинг клиента — добавляются индивидуально в копии.
- Иные источники (сайт-формы, BI-выгрузки) — позже отдельным `*.js`-файлом, чтобы не раздувать template.
- Telegram-уведомления — управляет микросервис (Tenant.tgAlertChatId).

## Не путать с Orbita Apps Script

Orbita Apps Script (в `apps_script/`) — отдельный, legacy, single-tenant. Он продолжает работать со своим `APPS_SCRIPT_API_KEY` через legacy fallback микросервиса (см. `microservice/src/lib/tenant-context.ts`). Этот template — только для НОВЫХ клиентов.
