#!/usr/bin/env bash
# Серверный disk-guard (cron на orbita-do). Если свободного места на / меньше THRESHOLD%,
# самоочистка: docker prune + ужать бэкап-дампы до 7 дней. Предотвращает «тихий отказ» БД
# при переполнении диска (Postgres перестаёт писать → дашборд/webhook молча ломаются).
#
# Установка (один раз):
#   scp scripts/server-disk-guard.sh orbita-do:/opt/orbita/scripts/
#   ssh orbita-do 'chmod +x /opt/orbita/scripts/server-disk-guard.sh'
#   ssh orbita-do 'crontab -l 2>/dev/null | grep -q disk-guard || (crontab -l 2>/dev/null; echo "23 */6 * * * /opt/orbita/scripts/server-disk-guard.sh") | crontab -'

set -uo pipefail

THRESHOLD=15 # % свободного, ниже которого запускаем очистку
LOG="/opt/orbita/_backups/disk-guard.log"
mkdir -p /opt/orbita/_backups

used_pct() { df --output=pcent / | tail -1 | tr -dc '0-9'; }
ts() { date -u +%FT%TZ; }

# Алерт в Telegram (M-9): если самоочистка НЕ помогла — нужна ручная реакция, а раньше это уходило
# только в лог (тихий отказ, ровно то, от чего disk-guard защищает).
notify() {
  local msg="$1" token
  token=$(grep -E '^TELEGRAM_BOT_TOKEN=' /opt/orbita/.env 2>/dev/null | cut -d= -f2- | tr -d '"'\''')
  [ -z "${token:-}" ] && return 0
  docker exec orbita-postgres psql -U orbita_app -d orbita_app -tAc "SELECT chat_id FROM telegram_subscribers" 2>/dev/null | while read -r chat; do
    [ -n "$chat" ] && curl -s -m 10 -o /dev/null "https://api.telegram.org/bot${token}/sendMessage" \
      --data-urlencode "chat_id=${chat}" --data-urlencode "text=${msg}" || true
  done
}

FREE=$((100 - $(used_pct)))
if [ "$FREE" -ge "$THRESHOLD" ]; then
  echo "[$(ts)] disk OK: свободно ${FREE}%" >> "$LOG"
  exit 0
fi

echo "[$(ts)] ⚠ disk LOW: свободно ${FREE}% (<${THRESHOLD}%) — самоочистка" >> "$LOG"
docker system prune -af >> "$LOG" 2>&1 || true
find /opt/orbita/_backups -name '*.sql.gz' -type f -mtime +7 -delete 2>/dev/null || true

FREE2=$((100 - $(used_pct)))
echo "[$(ts)] после очистки свободно ${FREE2}%" >> "$LOG"
if [ "$FREE2" -lt "$THRESHOLD" ]; then
  echo "[$(ts)] ✗ ВСЁ ЕЩЁ МАЛО (${FREE2}%) — нужна ручная чистка или увеличение диска (см. DISASTER_RECOVERY §5)" >> "$LOG"
  notify "🔴 Диск orbita ${FREE2}% свободно ПОСЛЕ автоочистки (<${THRESHOLD}%). Нужна ручная чистка/увеличение диска — Postgres встанет в read-only при переполнении."
fi
