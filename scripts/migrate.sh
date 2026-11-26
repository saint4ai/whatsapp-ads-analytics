#!/usr/bin/env bash
# Применение миграций по РЕЕСТРУ (таблица schema_migrations), а не «на глаз».
#
# Зачем: раньше ledger'а не было — миграции применялись руками, а deploy-гард захардкоженно проверял
# ОДНУ колонку последней миграции и обновлялся вручную. Это врало при рассинхроне (код уже выкатан,
# миграция забыта → 500 в рантайме) и требовало помнить порядок. Теперь состояние БД — факт в таблице.
#
#   ./scripts/migrate.sh            — применить все НЕпринятые миграции по порядку (идемпотентно)
#   ./scripts/migrate.sh --status   — показать применённые/ожидающие, ничего не менять
#   ./scripts/migrate.sh --baseline — пометить ВСЕ применёнными, НЕ запуская (для БД, поднятой
#                                     через `prisma db push` или где миграции уже накатаны руками)
#
# Каждая миграция применяется с ON_ERROR_STOP: упала — реестр не пополняется, следующий запуск
# повторит её. Файлы сами обёрнуты в BEGIN/COMMIT, поэтому частичного применения не остаётся.
set -euo pipefail

HOST="${DEPLOY_HOST:-orbita-fra}"
MIGDIR="$(cd "$(dirname "$0")/../microservice/prisma/migrations" && pwd)"
PSQL="docker exec -i orbita-postgres psql -U orbita_app -d orbita_app -v ON_ERROR_STOP=1 -tAq"

sql() { ssh -o ConnectTimeout=15 "$HOST" "$PSQL"; }   # stdin → psql на сервере

MODE="${1:-apply}"

# 0) Bootstrap реестра. Сам реестр — ops-таблица, не часть schema.prisma: Prisma её не знает и не должна.
echo "CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      );" | sql >/dev/null

APPLIED="$(echo 'SELECT version FROM schema_migrations ORDER BY version;' | sql || true)"

pending=0; done_n=0
for f in "$MIGDIR"/*.sql; do
  v="$(basename "$f" .sql)"
  if grep -qx -- "$v" <<<"$APPLIED"; then
    [ "$MODE" = "--status" ] && echo "  ✅ $v"
    continue
  fi
  pending=$((pending+1))

  case "$MODE" in
    --status)
      echo "  ⏳ $v — ОЖИДАЕТ" ;;
    --baseline)
      echo "INSERT INTO schema_migrations(version) VALUES ('$v') ON CONFLICT DO NOTHING;" | sql >/dev/null
      echo "  ~ $v — помечена применённой (baseline, НЕ запускалась)"
      done_n=$((done_n+1)) ;;
    apply)
      echo "  + $v — применяю..."
      ssh -o ConnectTimeout=15 "$HOST" "$PSQL" < "$f"
      echo "INSERT INTO schema_migrations(version) VALUES ('$v');" | sql >/dev/null
      echo "    ✅ применена и записана в реестр"
      done_n=$((done_n+1)) ;;
  esac
done

case "$MODE" in
  --status)   [ "$pending" = 0 ] && echo "  → всё применено" || echo "  → ОЖИДАЮТ: $pending" ;;
  --baseline) echo "  → baseline: помечено $done_n" ;;
  apply)      [ "$done_n" = 0 ] && echo "  → нечего применять (БД в актуальном состоянии)" || echo "  → применено: $done_n" ;;
esac
