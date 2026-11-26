#!/usr/bin/env bash
# Проверки перед деплоем feat/multi-tenant на прод (см. documents/MULTITENANT_DEPLOY.md).
# Запуск: ./scripts/preflight-multi-tenant.sh
# Exit 0 = всё OK, можно катить. Exit 1 = что-то не так, читай вывод.

set -uo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_HOST="orbita-fra"
ERRORS=0

red()    { printf "\033[31m%s\033[0m\n" "$*"; }
green()  { printf "\033[32m%s\033[0m\n" "$*"; }
yellow() { printf "\033[33m%s\033[0m\n" "$*"; }

echo "=== Multi-tenant pre-flight ==="
echo ""

# 1. Локальный backup существует и свежий (≤24ч)
echo "[1/8] Свежий backup БД…"
LATEST_DUMP=$(ls -t "${PROJECT_DIR}/_server-backup/dumps"/orbita_app-*.sql.gz 2>/dev/null | head -1)
if [ -z "${LATEST_DUMP}" ]; then
  red "  ❌ Нет ни одного дампа orbita_app в _server-backup/dumps/"
  red "     Запустите: ./scripts/backup-server.sh"
  ERRORS=$((ERRORS + 1))
else
  AGE_HOURS=$(( ($(date +%s) - $(stat -f%m "${LATEST_DUMP}" 2>/dev/null || stat -c%Y "${LATEST_DUMP}")) / 3600 ))
  if [ "${AGE_HOURS}" -gt 24 ]; then
    yellow "  ⚠️  Последний дамп — ${AGE_HOURS}ч назад. Рекомендую свежий: ./scripts/backup-server.sh"
  else
    green "  ✅ ${LATEST_DUMP} (${AGE_HOURS}ч назад)"
  fi
fi

# 2. tsc clean
echo "[2/8] TypeScript compiles clean…"
cd "${PROJECT_DIR}/microservice"
TSC_OUT=$(npx tsc --noEmit 2>&1)
TSC_ERRORS=$(echo "${TSC_OUT}" | grep -c "error TS" || true)
if [ "${TSC_ERRORS}" -gt 0 ]; then
  red "  ❌ ${TSC_ERRORS} tsc-ошибок:"
  echo "${TSC_OUT}" | grep "error TS" | head -5
  ERRORS=$((ERRORS + 1))
else
  green "  ✅ 0 ошибок"
fi

# 3. На ветке feat/multi-tenant
echo "[3/8] Текущая ветка…"
BRANCH=$(git -C "${PROJECT_DIR}" rev-parse --abbrev-ref HEAD)
if [ "${BRANCH}" != "feat/multi-tenant" ]; then
  yellow "  ⚠️  Сейчас на '${BRANCH}', не на feat/multi-tenant. Перед deploy: git checkout feat/multi-tenant"
else
  green "  ✅ ${BRANCH}"
fi

# 4. SQL-миграция в репо
echo "[4/8] SQL-миграция…"
MIGRATION="${PROJECT_DIR}/microservice/prisma/migrations/001_multi_tenant_init.sql"
if [ ! -f "${MIGRATION}" ]; then
  red "  ❌ ${MIGRATION} не найден"
  ERRORS=$((ERRORS + 1))
else
  green "  ✅ ${MIGRATION} ($(wc -l <"${MIGRATION}") строк)"
fi

# 5. SSH доступ к прод
echo "[5/8] SSH доступ к ${SSH_HOST}…"
if ssh -o BatchMode=yes -o ConnectTimeout=5 "${SSH_HOST}" "echo ok" >/dev/null 2>&1; then
  green "  ✅ SSH работает"
else
  red "  ❌ SSH к ${SSH_HOST} не работает (BatchMode без passphrase)"
  red "     Проверьте ключ ~/.ssh/orbita_do, see memory: feedback_ssh_passphrase_keys.md"
  ERRORS=$((ERRORS + 1))
fi

# 6. .env прода: что есть, что нет (через ssh)
echo "[6/8] Прод-.env: критичные переменные…"
if [ "${ERRORS}" -eq 0 ] || ssh -o BatchMode=yes -o ConnectTimeout=5 "${SSH_HOST}" "echo ok" >/dev/null 2>&1; then
  ENV_VARS=$(ssh "${SSH_HOST}" "grep -E '^(DATABASE_URL|SESSION_SECRET|MASTER_ENCRYPTION_KEY|DEFAULT_TENANT_ID|AMOCRM_OAUTH_REDIRECT_URI)=' /opt/orbita/.env | cut -d= -f1 | sort" 2>/dev/null || echo "")
  for var in DATABASE_URL SESSION_SECRET; do
    if echo "${ENV_VARS}" | grep -q "^${var}$"; then
      green "  ✅ ${var}"
    else
      red "  ❌ ${var} ОТСУТСТВУЕТ — критично, прод сейчас должен его иметь"
      ERRORS=$((ERRORS + 1))
    fi
  done
  for var in MASTER_ENCRYPTION_KEY DEFAULT_TENANT_ID AMOCRM_OAUTH_REDIRECT_URI; do
    if echo "${ENV_VARS}" | grep -q "^${var}$"; then
      green "  ✅ ${var}"
    else
      yellow "  ⚠️  ${var} ОТСУТСТВУЕТ — добавьте в .env прода ПЕРЕД deploy:"
      case "${var}" in
        MASTER_ENCRYPTION_KEY) yellow "     openssl rand -base64 32 → MASTER_ENCRYPTION_KEY=<вывод>" ;;
        DEFAULT_TENANT_ID)     yellow "     DEFAULT_TENANT_ID=tenant_orbita" ;;
        AMOCRM_OAUTH_REDIRECT_URI) yellow "     AMOCRM_OAUTH_REDIRECT_URI=https://<домен>/amo/oauth/callback (нужен для Amo OAuth новых клиентов)" ;;
      esac
    fi
  done
fi

# 7. Health прод-сервиса
# Домен берём ИЗ ОДНОГО МЕСТА (Makefile) — раньше здесь были захардкожены домены другого проекта
# (api.orbita.example + IP снесённого сервера), поэтому шаг всегда падал в «недоступен» и дезинформировал.
echo "[7/8] Health прод-сервиса…"
DOMAIN="$(make -s -C "$(dirname "$0")/.." print-domain 2>/dev/null || echo '')"
if [ -z "$DOMAIN" ]; then
  yellow "  ⚠️  не смог получить DOMAIN из Makefile — пропускаю"
elif curl -sf -m 5 "$DOMAIN/health" >/dev/null 2>&1; then
  green "  ✅ $DOMAIN/health отвечает 200"
else
  yellow "  ⚠️  $DOMAIN/health недоступен — проверь DNS/Caddy"
fi

# 8. Orbita Apps Script: secret в .env
echo "[8/8] Apps Script API key в проде…"
if [ "${ERRORS}" -eq 0 ] || ssh -o BatchMode=yes -o ConnectTimeout=5 "${SSH_HOST}" "echo ok" >/dev/null 2>&1; then
  if ssh "${SSH_HOST}" "grep -q '^APPS_SCRIPT_API_KEY=' /opt/orbita/.env" 2>/dev/null; then
    green "  ✅ APPS_SCRIPT_API_KEY задан (Orbita Apps Script авторизуется)"
  else
    red "  ❌ APPS_SCRIPT_API_KEY НЕ задан — Orbita Apps Script сломается после deploy"
    ERRORS=$((ERRORS + 1))
  fi
fi

echo ""
echo "=== Итого ==="
if [ "${ERRORS}" -eq 0 ]; then
  green "✅ Pre-flight passed. Можно катить (см. documents/MULTITENANT_DEPLOY.md)"
  exit 0
else
  red "❌ ${ERRORS} критичных проблем. Исправьте и запустите снова."
  exit 1
fi
