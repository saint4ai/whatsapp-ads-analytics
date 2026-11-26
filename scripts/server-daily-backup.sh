#!/usr/bin/env bash
# Серверный ежедневный бэкап (cron на orbita-do). pg_dump обеих БД → /opt/orbita/_backups/, gzip, ротация 14д.
# Off-site копию снимает scripts/backup-server.sh (rsync на машину оператора) — держать оба.
#
# FIX (RLS): orbita_app — владелец FORCE-RLS-таблиц и НЕ superuser (superuser в кластере отсутствует),
# поэтому pg_dump основной БД отказывался на FORCE-таблицах → ночной бэкап падал (Telegram-алерт).
# Временно снимаем FORCE на время дампа orbita_app и ГАРАНТИРОВАННО возвращаем через trap EXIT (даже при
# падении/прерывании). Изоляция тенантов в это окно (~секунды) держится app-level tenantId-фильтром.
set -euo pipefail

BACKUP_DIR="/opt/orbita/_backups"
KEEP_DAYS=14
DATE=$(date -u +%Y%m%d-%H%M%S)
mkdir -p "${BACKUP_DIR}"

notify() {
  local msg="$1" token
  token=$(grep -E '^TELEGRAM_BOT_TOKEN=' /opt/orbita/.env 2>/dev/null | cut -d= -f2- | tr -d '"'\''')
  [ -z "${token:-}" ] && return 0
  docker exec orbita-postgres psql -U orbita_app -d orbita_app -tAc "SELECT chat_id FROM telegram_subscribers" 2>/dev/null | while read -r chat; do
    [ -n "$chat" ] && curl -s -m 10 -o /dev/null "https://api.telegram.org/bot${token}/sendMessage" \
      --data-urlencode "chat_id=${chat}" --data-urlencode "text=${msg}" || true
  done
}

# RLS: список таблиц с включённым row-level security; вернуть им FORCE (идемпотентно).
RLS_TABLES=$(docker exec orbita-postgres psql -U orbita_app -d orbita_app -tAc "SELECT relname FROM pg_class WHERE relrowsecurity" 2>/dev/null || true)
force_on() { for t in ${RLS_TABLES:-}; do docker exec orbita-postgres psql -U orbita_app -d orbita_app -qc "ALTER TABLE \"$t\" FORCE ROW LEVEL SECURITY" >/dev/null 2>&1 || true; done; }
trap 'force_on' EXIT   # вернуть FORCE при ЛЮБОМ выходе (успех/ошибка/прерывание)
trap 'notify "🔴 Бэкап orbita УПАЛ ($(date -u +%FT%TZ)). Проверь /opt/orbita/_backups/backup.log на дроплете."' ERR

echo "[$(date -u +%FT%TZ)] daily backup start"

# 1) Основная БД (снимаем FORCE на время дампа → возвращаем через trap/явно)
for t in ${RLS_TABLES}; do docker exec orbita-postgres psql -U orbita_app -d orbita_app -qc "ALTER TABLE \"$t\" NO FORCE ROW LEVEL SECURITY" >/dev/null; done
docker exec orbita-postgres pg_dump -U orbita_app orbita_app | gzip > "${BACKUP_DIR}/orbita_app-${DATE}.sql.gz"
force_on
echo "  ✓ orbita_app → orbita_app-${DATE}.sql.gz ($(du -h "${BACKUP_DIR}/orbita_app-${DATE}.sql.gz" | cut -f1))"

# 2) Evolution БД (сессии WhatsApp) — без RLS
docker exec orbita-evo-postgres pg_dump -U evolution evolution | gzip > "${BACKUP_DIR}/evolution-${DATE}.sql.gz"
echo "  ✓ evolution → evolution-${DATE}.sql.gz ($(du -h "${BACKUP_DIR}/evolution-${DATE}.sql.gz" | cut -f1))"

# 3) Ротация
find "${BACKUP_DIR}" -name '*.sql.gz' -type f -mtime "+${KEEP_DAYS}" -delete
echo "  ✓ rotation: держим ${KEEP_DAYS} дней; сейчас $(ls -1 "${BACKUP_DIR}"/*.sql.gz 2>/dev/null | wc -l | tr -d ' ') дампов, всего $(du -sh "${BACKUP_DIR}" | cut -f1)"

# 4) Санити: дампы не пусты (мин. 100 КБ для orbita_app — раньше 1КБ пропускал усечённый RLS-дамп)
if [ "$(stat -c%s "${BACKUP_DIR}/orbita_app-${DATE}.sql.gz" 2>/dev/null || echo 0)" -lt 102400 ]; then echo "  ✗ orbita_app дамп подозрительно мал"; exit 1; fi
if [ "$(stat -c%s "${BACKUP_DIR}/evolution-${DATE}.sql.gz" 2>/dev/null || echo 0)" -lt 1024 ]; then echo "  ✗ evolution дамп подозрительно мал"; exit 1; fi

echo "[$(date -u +%FT%TZ)] daily backup OK"
