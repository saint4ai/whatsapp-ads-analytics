#!/usr/bin/env bash
# Архивный бэкап сервера ПЕРЕД выводом из эксплуатации.
#
# Отличается от backup-server.sh: тот снимает боевой по расписанию и перетирает предыдущий срез
# (rsync --delete), а этот делает ОДИН слепок уходящего сервера в отдельную папку с датой и больше
# к ней не возвращается. Папка называется по хосту — чтобы через полгода было понятно, что это.
#
# Запуск: ./scripts/decommission-backup.sh <ssh-host>
# Пример: ./scripts/decommission-backup.sh orbita-do

set -euo pipefail

SSH_HOST="${1:?укажи ssh-host, например: ./scripts/decommission-backup.sh orbita-do}"
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATE=$(date -u +%Y%m%d-%H%M%S)
DEST="${PROJECT_DIR}/_server-backup/decommissioned/${SSH_HOST}-${DATE}"

mkdir -p "${DEST}/dumps"

echo "=== хост, который снимаем ==="
ssh "${SSH_HOST}" 'hostname; hostname -I | awk "{print \$1}"' | tee "${DEST}/HOST.txt"

echo ""
echo "=== [1/6] инвентарь: контейнеры, тома, образы, cron ==="
{
  echo "# снято $(date -u +%Y-%m-%dT%H:%M:%SZ) с ${SSH_HOST}"
  echo "## containers"; ssh "${SSH_HOST}" 'docker ps -a --format "{{.Names}}\t{{.Image}}\t{{.Status}}"'
  echo "## volumes";    ssh "${SSH_HOST}" 'docker volume ls --format "{{.Name}}"'
  echo "## crontab";    ssh "${SSH_HOST}" 'crontab -l 2>/dev/null || echo "(пусто)"'
  echo "## disk";       ssh "${SSH_HOST}" 'df -h /'
} > "${DEST}/INVENTORY.txt"

echo "=== [2/6] rsync /opt/orbita/ ==="
# --stats, а не --info=stats2: в macOS штатный rsync 2.6.9, второй флаг он не знает.
rsync -a --stats --exclude='microservice/node_modules' \
  -e ssh "${SSH_HOST}:/opt/orbita/" "${DEST}/opt-orbita/"

echo ""
echo "=== [3/6] pg_dump orbita_app ==="
# orbita_app — владелец FORCE-RLS-таблиц и НЕ superuser (superuser в кластере отсутствует), поэтому
# pg_dump отказывается на них с «query would be affected by row-level security policy» и отдаёт
# ОБРЕЗАННЫЙ дамп, не падая целиком. Снимаем FORCE на время дампа и возвращаем через trap EXIT —
# тот же приём, что в боевом /opt/orbita/scripts/server-daily-backup.sh.
ssh "${SSH_HOST}" 'bash -s' <<'REMOTE' > "${DEST}/dumps/orbita_app-${DATE}.sql.gz"
set -euo pipefail
# Без -i: скрипт приходит на удалённый bash через stdin, и `docker exec -i` забрал бы этот же
# stdin себе — remote-скрипт обрывался бы на середине, а дамп уходил в файл усечённым.
PSQL="docker exec orbita-postgres psql -U orbita_app -d orbita_app"
RLS=$($PSQL -tAc "SELECT relname FROM pg_class WHERE relrowsecurity" 2>/dev/null || true)
force_on(){ for t in ${RLS:-}; do $PSQL -qc "ALTER TABLE \"$t\" FORCE ROW LEVEL SECURITY" >/dev/null 2>&1 || true; done; }
trap force_on EXIT
for t in ${RLS:-}; do $PSQL -qc "ALTER TABLE \"$t\" NO FORCE ROW LEVEL SECURITY" >/dev/null; done
docker exec orbita-postgres pg_dump -U orbita_app orbita_app | gzip
REMOTE

echo "=== [4/6] pg_dump evolution ==="
ssh "${SSH_HOST}" 'docker exec orbita-evo-postgres pg_dump -U evolution evolution | gzip' \
  > "${DEST}/dumps/evolution-${DATE}.sql.gz"

echo "=== [5/6] .env ==="
ssh "${SSH_HOST}" 'cat /opt/orbita/.env | gzip' > "${DEST}/dumps/env-${DATE}.gz"

echo "=== [6/6] проверка целостности ==="
FAIL=0
for f in "${DEST}"/dumps/*.gz; do
  if gzip -t "$f" 2>/dev/null; then
    SIZE=$(du -h "$f" | cut -f1)
    LINES=$(gzip -dc "$f" | wc -l | tr -d ' ')
    printf "  ✅ %-40s %6s  %s строк\n" "$(basename "$f")" "$SIZE" "$LINES"
  else
    printf "  ❌ %-40s архив битый или оборван\n" "$(basename "$f")"; FAIL=1
  fi
done
# Дамп обязан заканчиваться маркером конца — так ловится обрыв на середине выгрузки.
# tail -20, а не -5: в PG 15+ после маркера идёт ещё строка \unrestrict и пустые строки.
for f in "${DEST}"/dumps/*.sql.gz; do
  if gzip -dc "$f" | tail -20 | grep -q "PostgreSQL database dump complete"; then
    echo "  ✅ $(basename "$f") — маркер конца дампа на месте"
  else
    echo "  ❌ $(basename "$f") — НЕТ маркера конца: дамп оборван"; FAIL=1
  fi
done

echo ""
if [ "$FAIL" = "0" ]; then
  echo "✅ бэкап целый: ${DEST}"
  du -sh "${DEST}"
else
  echo "❌ бэкап НЕ прошёл проверку — сервер удалять НЕЛЬЗЯ"; exit 1
fi
