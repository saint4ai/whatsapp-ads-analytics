# Orbita Evo Microservice — operations.
# Все targets можно вызывать с локальной машины: `make deploy`, `make logs`, и т.д.

DEPLOY_HOST := orbita-fra
DEPLOY_PATH := /opt/orbita
BRANCH := $(shell git rev-parse --abbrev-ref HEAD)
SHA := $(shell git rev-parse --short HEAD)
APPS_SCRIPT_DEPLOY_ID := YOUR_APPS_SCRIPT_DEPLOY_ID
# ?= — переопределяется из окружения: `make status DOMAIN=https://dash.example.kz` проверяет новый
# домен ДО переключения, не трогая боевое значение. Один источник правды: scripts/ берут его отсюда
# (раньше в preflight были захардкожены домены другого проекта → шаг всегда врал).
DOMAIN ?= https://dash.example.kz

.PHONY: help print-domain deploy deploy-stt preflight migrate migrate-status migrate-baseline build-dashboard deploy-apps-script \
        logs ps psql restore status backup-now rotate-evo-cert local-up local-down local-logs

help:
	@echo "Orbita microservice ops"
	@echo ""
	@echo "  PROD:"
	@echo "    deploy            — выложить КОММИТ: preflight → git archive → миграции → сборка"
	@echo "    preflight         — гейты деплоя (чистое дерево, push, dashboard.html, tsc+тесты)"
	@echo "    migrate           — применить непринятые миграции по реестру schema_migrations"
	@echo "    migrate-status    — что применено / что ожидает"
	@echo "    migrate-baseline  — пометить все применёнными (БД из db push / накатанная руками)"
	@echo "    deploy-apps-script MSG=...  — clasp push + version + redeploy"
	@echo "    logs              — docker logs -f microservice"
	@echo "    ps                — статус контейнеров"
	@echo "    psql              — открыть psql в БД"
	@echo "    backup-now        — запустить backup-скрипт прямо сейчас"
	@echo "    restore BACKUP=path  — восстановить БД из gzipped dump'а"
	@echo "    status            — health endpoint (curl)"
	@echo "    rotate-evo-cert   — caddy reload (после правок Caddyfile)"
	@echo ""
	@echo "  LOCAL (dev):"
	@echo "    local-up          — docker compose up evolution stack"
	@echo "    local-down        — остановить локальный стек"
	@echo "    local-logs        — лог локального микросервиса (/tmp/orbita-evo.log)"

# Единый источник домена для скриптов (scripts/preflight-multi-tenant.sh).
print-domain:
	@echo $(DOMAIN)

# ─── PROD ─────────────────────────────────────────────────────────────

# Пересобрать серверный public/dashboard.html из Index.html + шим (точка правды — Index.html)
# и демо-страницы public/demo из готовой сборки.
build-dashboard:
	node microservice/scripts/build-dashboard.mjs
	node microservice/scripts/build-demo.mjs

# Деплой выкладывает КОММИТ, а не рабочее дерево. Почему это принципиально: раньше `rsync src/`
# увозил рабочее дерево целиком — на прод уезжал незакоммиченный/чужой WIP (при параллельной работе
# двух агентов это выстрелило дважды за день), и на вопрос «что на проде?» ответа не было.
# Теперь: preflight-гейты → git archive HEAD → миграции по реестру → сборка с отметкой SHA.
preflight:
	@echo ">> preflight 1/5: рабочее дерево чисто (деплоим только коммит)"
	@git diff --quiet && git diff --cached --quiet || { echo "❌ есть незакоммиченные правки — закоммить или спрячь (git status)"; exit 1; }
	@echo ">> preflight 2/5: нет неотслеживаемых файлов в microservice/"
	@# git archive несёт ТОЛЬКО закоммиченное. Забытый git add на новом файле = локально tsc зелёный
	@# (файл на диске), а в архиве его нет → прод падает в рантайме на импорте. Ловим здесь.
	@[ -z "$$(git ls-files --others --exclude-standard microservice/)" ] || { \
		echo "❌ неотслеживаемые файлы в microservice/ — в git archive они НЕ попадут:"; \
		git ls-files --others --exclude-standard microservice/ | sed 's/^/     /'; exit 1; }
	@echo ">> preflight 3/5: HEAD запушен в origin/$(BRANCH) (прод = отревьюенный код)"
	@git fetch -q origin $(BRANCH) 2>/dev/null || true
	@[ "$$(git rev-parse HEAD)" = "$$(git rev-parse origin/$(BRANCH) 2>/dev/null)" ] || { echo "❌ HEAD != origin/$(BRANCH) — сначала git push"; exit 1; }
	@echo ">> preflight 4/5: dashboard.html и demo/ пересобраны из Index.html"
	@node microservice/scripts/build-dashboard.mjs >/dev/null && node microservice/scripts/build-demo.mjs >/dev/null && git diff --quiet microservice/public/dashboard.html microservice/public/demo || { echo "❌ dashboard.html или demo/ устарел — make build-dashboard и закоммить"; exit 1; }
	@echo ">> preflight 5/5: типы + тесты"
	@cd microservice && npx tsc --noEmit && npm test --silent >/dev/null
	@echo "✅ preflight ok — коммит $(SHA)"

deploy: preflight
	@echo ">> выкладываю КОММИТ $(SHA) (git archive; рабочее дерево не участвует)"
	@git archive --format=tar HEAD microservice | ssh $(DEPLOY_HOST) '\
		rm -rf /tmp/deploy && mkdir -p /tmp/deploy && tar -x -C /tmp/deploy && \
		rsync -a --delete /tmp/deploy/microservice/src/ $(DEPLOY_PATH)/microservice/src/ && \
		rsync -a --delete /tmp/deploy/microservice/public/ $(DEPLOY_PATH)/microservice/public/ && \
		rsync -a /tmp/deploy/microservice/prisma/ $(DEPLOY_PATH)/microservice/prisma/ && \
		rsync -a /tmp/deploy/microservice/package.json /tmp/deploy/microservice/package-lock.json \
		         /tmp/deploy/microservice/tsconfig.json /tmp/deploy/microservice/Dockerfile $(DEPLOY_PATH)/microservice/ && \
		rm -rf /tmp/deploy'
	@echo ">> миграции по реестру schema_migrations (без захардкоженных гардов)"
	@./scripts/migrate.sh
	@echo ">> сборка + запуск (health-gated --wait) с отметкой SHA"
	ssh $(DEPLOY_HOST) 'cd $(DEPLOY_PATH) && docker compose build --build-arg BUILD_SHA=$(SHA) microservice && docker compose up -d --wait microservice'
	@echo ">> проверка: /health отдаёт выложенный коммит"
	@curl -fs $(DOMAIN)/health | grep -q '"sha":"$(SHA)"' && echo "✅ deploy ok — на проде $(SHA)" || { echo "❌ health не подтвердил SHA $(SHA)"; exit 1; }

# Миграции по реестру (см. scripts/migrate.sh). Отдельно от деплоя — для ручных прогонов.
migrate:
	@./scripts/migrate.sh
migrate-status:
	@./scripts/migrate.sh --status
migrate-baseline:
	@./scripts/migrate.sh --baseline

# Сервис расшифровки голосовых (stt/): выкладка каталога и сборка контейнера orbita-stt. Отдельно от deploy:
# микросервис работает и без него (STT_URL недоступен → расшифровка на паузе, ИИ-РОП на правилах и тексте).
deploy-stt:
	@git archive --format=tar HEAD stt | ssh $(DEPLOY_HOST) 'rm -rf /tmp/deploy-stt && mkdir -p /tmp/deploy-stt && tar -x -C /tmp/deploy-stt && \
		mkdir -p $(DEPLOY_PATH)/stt && rsync -a --delete /tmp/deploy-stt/stt/ $(DEPLOY_PATH)/stt/ && rm -rf /tmp/deploy-stt'
	ssh $(DEPLOY_HOST) 'cd $(DEPLOY_PATH) && docker compose build stt && docker compose up -d stt'

deploy-apps-script:
	@if [ -z "$(MSG)" ]; then echo "Usage: make deploy-apps-script MSG=\"описание\""; exit 1; fi
	cd apps_script && clasp push -f && \
		clasp version "v$$(date +%s) $(MSG)" && \
		clasp redeploy "$(APPS_SCRIPT_DEPLOY_ID)" --description "v$$(date +%s) $(MSG)"
	@sleep 12
	@echo "✅ apps script deployed"

logs:
	ssh $(DEPLOY_HOST) 'docker logs -f --tail 100 orbita-microservice'

ps:
	ssh $(DEPLOY_HOST) 'docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"'

psql:
	ssh -t $(DEPLOY_HOST) 'docker exec -it orbita-postgres psql -U orbita_app orbita_app'

backup-now:
	ssh $(DEPLOY_HOST) '/opt/orbita/scripts/backup-orbita-db.sh'

restore:
	@if [ -z "$(BACKUP)" ]; then echo "Usage: make restore BACKUP=/opt/orbita/_backups/orbita_app-XXX.sql.gz"; exit 1; fi
	ssh $(DEPLOY_HOST) 'gunzip -c $(BACKUP) | docker exec -i orbita-postgres psql -U orbita_app orbita_app'
	@echo "✅ restored from $(BACKUP)"

status:
	@curl -s $(DOMAIN)/health | python3 -m json.tool || echo "❌ health unreachable"

rotate-evo-cert:
	ssh $(DEPLOY_HOST) 'docker exec orbita-caddy caddy reload --config /etc/caddy/Caddyfile'

# ─── LOCAL ────────────────────────────────────────────────────────────

local-up:
	cd evolution && docker compose up -d
	@echo "Evolution: http://localhost:8080  apikey=evo_local_2134"

local-down:
	cd evolution && docker compose down

local-logs:
	tail -f /tmp/orbita-evo.log
