# Implementation Plan — интеграция AI-targetolog в Orbita Dashboard

> Активная задача: внедрить Evolution API через AI-targetolog на существующий Yandex-сервер,
> чтобы Apps Script-дашборд показывал ROMI по креативу с учётом WhatsApp-воронки.

Статус: ПЛАНИРОВАНИЕ (код не пишем до подтверждения)
Принято решение: AI-targetolog как база Evolution API (вердикт 2026-04-28).

---

## Цель и определение успеха

**Цель.** В существующем дашборде "Аналитика рекламы" видеть по каждому FB-креативу:
- сколько потрачено
- сколько разговоров в WhatsApp пришло (CTWA)
- сколько лидов / квал-лидов / продаж
- ROMI и окупается ли креатив

**Definition of Done:**
1. AI-targetolog работает на Yandex-сервере, доступен по subdomain с HTTPS
2. Админ-страница (создание Evolution-инстансов, pair по номеру телефона) защищена паролем `2134`
3. Тестовый WhatsApp подключён через phone-code, события идут в БД
4. FB Click-to-WhatsApp клик → в AI-targetolog появляется Lead с `sourceAdId`
5. Apps Script тянет агрегаты по REST с API-key, в Google Sheet появляются строки метрик `WA-разговоры`, `TTFR`, `Продажи WA`
6. В UI дашборда видно per-creative ROMI с учётом WhatsApp-воронки

---

## Целевая архитектура

```
┌──────────────────────────── YANDEX CLOUD SERVER ───────────────────────────┐
│                                                                            │
│  ┌─────────────────────────┐   ┌─────────────────────────────────────────┐ │
│  │ Existing dashboard      │   │ AI-targetolog stack (Docker)            │ │
│  │ infra (что лежит — TBD) │   │ ─ Next.js          :3000  (UI + API)    │ │
│  │                         │   │ ─ Postgres         :5432                │ │
│  │ Existing unused service │   │ ─ Redis            :6379                │ │
│  │ ⇒ декомиссия            │   │ ─ evolution-api    :8080  (WhatsApp)    │ │
│  └─────────────────────────┘   │ ─ creative-service :8085                │ │
│                                └────────────┬────────────────────────────┘ │
│                                             │                              │
│      Admin page (auth: password 2134)       │                              │
│      ai.<domain> ──────────────────────► /admin/whatsapp/instances         │
│      • create instance                                                     │
│      • pair-by-phone-code                                                  │
│                                             │                              │
└──────────────────────────────────────────── │ ──────────────────────────── ┘
                                              │
                                              ▼ webhooks (sourceAdId+ctwa_clid)
                              ┌─────────────────────────────────┐
                              │  WhatsApp клиента (CTWA-клик)   │
                              └─────────────────────────────────┘

      ┌──────────────── Apps Script Web App (Orbita Dashboard) ─────────────────┐
      │                                                                      │
      │  fetchFbInsights_      ──── FB Graph API   (как раньше)              │
      │  fetchAmoData_         ──── AmoCRM API     (как раньше)              │
      │  fetchAITargetologData_ ─── REST AI-targetolog (НОВОЕ)               │
      │                              GET /api/external/funnel                │
      │                                  ?from&to&group_by=ad_name           │
      │                                  X-API-Key: ...                      │
      │                                                                      │
      │  buildRows_ → merge → Google Sheet "Аналитика рекламы"               │
      │                       + новые строки метрик per-ad:                  │
      │                          • WA-разговоры                              │
      │                          • TTFR (среднее)                            │
      │                          • Продажи WA (KZT)                          │
      └──────────────────────────────────────────────────────────────────────┘
```

## Workflow данных

```
  1. FB Ad (Click-to-WhatsApp)  ──► utm_source=fb, utm_medium=<Camp>,
                                    utm_campaign=<AdSet>, utm_content=<Ad>
  2. Клик ─► wa.me/<Orbita-номер>?text=...
  3. WhatsApp прикрепляет externalAdReply { sourceAdId, ctwa_clid, ... }
  4. Evolution API ловит сообщение → POST webhook → AI-targetolog
  5. AI-targetolog:
       • upsert Lead { phone, sourceAdId, ctwa_clid, firstResponseAt }
       • резолв атрибуции Ad → AdSet → Campaign → Creative
       • sync с AmoCRM по phone (на матч/создание сделки)
       • запись в WhatsAppConversation, DialogAnalysis
  6. Apps Script (по cron утром):
       a. fetchFbInsights_   — как сейчас
       b. fetchAmoData_      — как сейчас
       c. fetchAITargetologData_  — НОВОЕ: GET /api/external/funnel
                                   → { ad_name: { conv, ttfr, qual, sales_cnt, sales_kzt } }
       d. merge в long-pivot Google Sheet по ключу Campaign|||AdSet|||Ad
  7. UI дашборда:
       • per-ad spend / leads / qualified / sales / ROMI
       • видно: какой креатив окупается, какой нет
```

---

## Этапы

### Этап 0 — Discovery (БЛОКЕР, требует SSH к серверу)

- [ ] SSH-доступ к Яндекс-серверу (host, user, key или способ)
- [ ] Аудит сервера:
  - что за "дэш" уже лежит (HTML/Node/что-то ещё)
  - что за "сервис без дела" — название, чем кормить
  - ресурсы: RAM, CPU, disk (ориентир: AI-targetolog stack ≈ 6 ГБ RAM, 20 ГБ disk)
  - какой Docker, какие порты заняты
- [ ] Аудит существующей БД: тип (Postgres/MySQL?), есть ли свободная схема, можно ли подселить Prisma schema AI-targetolog (~80 моделей) или поднимать отдельный Postgres
- [ ] DNS: какой домен, есть ли свободный поддомен под admin
- [ ] Аудит локального `/Users/miso/AI-targetolog`: чистота `.env.example`, есть ли git-remote, состояние node_modules/Prisma

### Этап 1 — Подготовка сервера

- [ ] Бэкап неиспользуемого сервиса (на случай отката)
- [ ] Освободить ресурсы (stop + remove)
- [ ] Обновить Docker, docker-compose, проверить swap
- [ ] Настроить subdomain `ai.<orbita-domain>` + Let's Encrypt (через nginx или Caddy)
- [ ] Открыть нужные порты в группе безопасности Yandex Cloud

### Этап 2 — Деплой AI-targetolog

- [ ] Перенести репозиторий на сервер: `git push` через приватный remote или `rsync` с локального
- [ ] Заполнить production `.env` (см. `.env.example` 7330 байт):
  - DB connection (Postgres из шага 0)
  - Redis (либо локальный, либо Upstash)
  - FB App credentials (переиспользуем из текущей Apps Script установки или новые)
  - AmoCRM OAuth (после ротации текущего токена)
  - OpenAI / Anthropic ключи
  - JWT secret, encryption key
  - EVOLUTION_API_URL=http://evolution-api:8080
  - EVOLUTION_API_KEY=<сгенерировать>
- [ ] `docker-compose -f docker-compose.production.yml up -d`
- [ ] Прогнать Prisma migrations
- [ ] Healthcheck: `/api/health`, `evolution-api/manager`, Redis ping, Postgres select
- [ ] Smoke: открыть admin UI снаружи, увидеть приветствие

### Этап 3 — Admin gate (пароль 2134)

Решение: добавить Next.js middleware в AI-targetolog (нативно, не ломает существующий UI).

- [ ] `src/middleware.ts`: на путях `/admin/**`, `/api/whatsapp/**` проверять cookie `admin_pass`
- [ ] Страница `/admin/login`: одно поле, проверка `password === '2134'`, set-cookie httpOnly secure 30 дней
- [ ] (опц.) IP-whitelist на уровне nginx как второй слой
- [ ] Тест: без cookie — редирект на login, с cookie — пускает

### Этап 4 — Pair WhatsApp по номеру телефона

Поток (как реально работает Evolution API):
1. Админ вводит номер клиента в форме
2. AI-targetolog: `GET /instance/connect/{name}?number=<phone>` → Evolution отдаёт 8-значный код
3. Админка показывает код
4. Клиент: WhatsApp → Связанные устройства → "Связать по номеру телефона" → вводит код
5. WhatsApp подтверждает → Evolution шлёт `connection.update` (state=open)

(Уточнение: код мы получаем от Evolution и показываем клиенту, никакой SMS, никакого "код приходит нам" — это особенность WhatsApp pairing.)

- [ ] Проверить что AI-targetolog UI уже умеет phone-pairing (вероятно да, иначе допилить)
- [ ] Тест: подключить мой/тестовый номер по 8-значному коду
- [ ] Получить от Orbita production-номер для боевого инстанса

### Этап 5 — REST мост Apps Script ↔ AI-targetolog

В AI-targetolog:
- [ ] Middleware `requireApiKey` (читает `X-API-Key`, сверяет с env `APPS_SCRIPT_API_KEY`)
- [ ] `GET /api/external/funnel?from=YYYY-MM-DD&to=YYYY-MM-DD&group_by=ad_name|campaign|creative`
  - Возвращает массив:
    ```json
    [{
      "ad_name": "...", "adset": "...", "campaign": "...",
      "conversations": 12, "replied": 10, "ttfr_sec": 87,
      "qualified": 4, "sales_count": 1, "sales_kzt": 89000
    }]
    ```
  - Источники: WhatsApp Conversation + Lead + ReceiptRecord + AmoCRM-sync (всё в Prisma)
- [ ] (опц.) `GET /api/external/conversations?from&to&ad_id` — детализация для drill-down

В Apps Script (`apps_script/Код.js`):
- [ ] Добавить в Script Properties: `AITARGETOLOG_URL`, `AITARGETOLOG_KEY`
- [ ] `fetchAITargetologData_(start, end)` — параллель с `fetchAmoData_`
- [ ] Расширить `buildRows_`: 3 новых строки метрик per-ad (WA-разговоры, TTFR, Продажи WA)
- [ ] В Index.html: добавить колонки в `COLUMNS`, обновить `metricKeyOf` и `decorate`
- [ ] Sanity check: `Σ sales_kzt из AI-targetolog ≤ Σ sales_kzt из Amo` (WA-канал — подмножество)

### Этап 6 — End-to-end тест

- [ ] FB тест-кампания: 1 креатив, $5, ведёт на тест-WhatsApp
- [ ] Кликнуть → проверить:
  - в Evolution прилетел webhook с externalAdReply
  - в AI-targetolog Postgres: Lead с sourceAdId
  - резолв до Campaign/AdSet/Ad сработал
  - AmoCRM-sync (если включён) создал сделку
- [ ] Запустить `runFetchAdsAnalytics` в Apps Script
- [ ] Открыть Index дашборда → увидеть тестовый креатив со строкой "Продажи WA"

### Этап 7 — Production rollout

- [ ] Подключить реальный Orbita WhatsApp-номер
- [ ] Перевести FB CTWA-кампании на этот номер
- [ ] Time-trigger Apps Script: ежедневно 08:00 Almaty
- [ ] Telegram-алёрты AI-targetolog (есть готовые) на disconnect Evolution
- [ ] Финальное ревью данных за первую неделю — корректность ROMI

---

## Открытые вопросы (нужны ответы перед стартом Этапа 0)

| # | Вопрос | Зачем |
|---|--------|-------|
| 1 | SSH к Яндекс-серверу: host, user, ключ/пароль | Без этого Этап 0 не стартует |
| 2 | Что за "дэш" на сервере сейчас? | Понять что не сломать |
| 3 | Что за "сервис без дела"? | Корректно остановить и забэкапить |
| 4 | Какая БД на сервере и сколько свободно? | Решить — подселять Prisma schema или поднимать отдельный Postgres |
| 5 | Orbita WhatsApp-номер для production-инстанса | Есть выделенный или брать новый |
| 6 | AmoCRM JWT-токен в `apps_script/тест.js` — ротировать сейчас или вместе с переездом? | Безопасность |
| 7 | Subdomain или путь для admin? (`ai.orbita.example` vs `orbita.example/admin`) | DNS-настройка |
| 8 | Кто такие "клиенты" в твоём описании — это лиды Orbita или арендаторы сервиса? | Понять multi-tenant модель |
| 9 | OpenAI / Anthropic ключи под AI-targetolog есть, или брать новые? | .env конфиг |
| 10 | Какие каналы FB CTWA уже запущены, или только планируется? | Объём тест-данных для Этапа 6 |

---

## Риски и митигации

| Риск | Вероятность | Митигация |
|------|-------------|-----------|
| WhatsApp банит инстанс за подозрительную активность | Средняя | Не делать массовых рассылок с pair-инстансов; держать только receive + ответы реального оператора |
| AmoCRM токен утечёт через `тест.js` | Высокая (уже хардкод) | **Срочно ротировать токен в AmoCRM**, удалить файл, переложить в Script Properties |
| Существующая БД на сервере не поддерживает Prisma schema | Средняя | Поднять отдельный Postgres-контейнер, не трогать чужие данные |
| Apps Script 6-мин лимит исчерпывается после добавления AI-targetolog source | Низкая | Уже есть continuation-trigger; если нужно — выносить fetch в backend, Apps Script тянет один JSON |
| Evolution API форк vs upstream несовместимости | Низкая (AI-targetolog на upstream) | Не использовать форк-only фичи |
| Phone collisions: один телефон = разные кампании в разное время | Высокая | Дедуп по `phone + ctwa_clid` (не по phone), хранить полную историю Lead |
| Время простоя из-за миграций | Низкая | Backup перед каждой prod-миграцией |

---

## Что НЕ делаем в этой итерации

- Не трогаем существующий "дэш" на сервере (изоляция)
- Не разрабатываем UI поверх AI-targetolog (используем имеющийся)
- Не меняем формат Google Sheet "Аналитика рекламы" — только добавляем строки метрик
- Не строим свой fact-warehouse — Prisma AI-targetolog уже им является
- Не перепиливаем атрибуцию — берём как есть из AI-targetolog

---

## Следующее действие

Жду ответов на 10 вопросов выше + SSH к серверу.
После этого иду по Этапу 0 (Discovery), и только после Discovery — апдейт плана и старт Этапа 1.
