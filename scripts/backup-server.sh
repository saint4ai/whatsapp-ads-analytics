#!/usr/bin/env bash
# Локальный backup production-сервера (DigitalOcean droplet orbita-fra, FRA).
# Кладёт в _server-backup/ : rsync /opt/orbita/, pg_dump двух БД.
# Запуск: ./scripts/backup-server.sh
# Cron-friendly: можно вызывать раз в сутки.

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${PROJECT_DIR}/_server-backup"
DATE=$(date -u +%Y%m%d-%H%M%S)
SSH_HOST="orbita-fra"

mkdir -p "${BACKUP_DIR}/dumps"

echo "=== [1/3] rsync /opt/orbita/ → ${BACKUP_DIR}/opt-orbita/ ==="
rsync -av --delete \
  --exclude='microservice/node_modules' \
  -e ssh \
  "${SSH_HOST}:/opt/orbita/" \
  "${BACKUP_DIR}/opt-orbita/"

echo ""
echo "=== [2/3] pg_dump orbita_app → ${BACKUP_DIR}/dumps/orbita_app-${DATE}.sql.gz ==="
ssh "${SSH_HOST}" "docker exec orbita-postgres pg_dump -U orbita_app orbita_app | gzip" \
  > "${BACKUP_DIR}/dumps/orbita_app-${DATE}.sql.gz"

echo "=== [3/4] pg_dump evolution → ${BACKUP_DIR}/dumps/evolution-${DATE}.sql.gz ==="
ssh "${SSH_HOST}" "docker exec orbita-evo-postgres pg_dump -U evolution evolution | gzip" \
  > "${BACKUP_DIR}/dumps/evolution-${DATE}.sql.gz"

# .env критичен (содержит MASTER_ENCRYPTION_KEY — без него все Tenant.*_enc нечитабельны).
# rsync выше уже его захватывает, тут — явная safety-копия с timestamp + verify.
echo ""
echo "=== [4/4] env safety-snapshot → ${BACKUP_DIR}/dumps/env-${DATE}.gz ==="
ssh "${SSH_HOST}" "cat /opt/orbita/.env | gzip" > "${BACKUP_DIR}/dumps/env-${DATE}.gz"
ENV_SIZE=$(stat -f%z "${BACKUP_DIR}/dumps/env-${DATE}.gz" 2>/dev/null || stat -c%s "${BACKUP_DIR}/dumps/env-${DATE}.gz" 2>/dev/null || echo 0)
if [ "${ENV_SIZE}" -lt 200 ]; then
  echo "⚠️  .env-snapshot подозрительно маленький (${ENV_SIZE} байт) — проверь что /opt/orbita/.env не пустой!"
fi

# rotate: оставляем последние 14 dump'ов каждой БД и env-снапшотов
ls -t "${BACKUP_DIR}/dumps"/orbita_app-*.sql.gz 2>/dev/null | tail -n +15 | xargs rm -f --
ls -t "${BACKUP_DIR}/dumps"/evolution-*.sql.gz 2>/dev/null | tail -n +15 | xargs rm -f --
ls -t "${BACKUP_DIR}/dumps"/env-*.gz 2>/dev/null | tail -n +15 | xargs rm -f --

echo ""
echo "=== done ==="
du -sh "${BACKUP_DIR}"/* 2>/dev/null
echo ""
echo "Restore БД:    zcat <dump.sql.gz> | docker exec -i <container> psql -U <user> <db>"
echo "Restore .env:  zcat dumps/env-<date>.gz > /opt/orbita/.env"
echo ""
echo "⚠️  MASTER_ENCRYPTION_KEY должен быть отдельно сохранён в безопасном месте"
echo "    (1Password / Bitwarden) — потеря = re-OAuth для всех клиентов."
