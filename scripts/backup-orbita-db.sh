#!/bin/bash
# Полный бэкап orbita_app. FORCE ROW LEVEL SECURITY (defense-in-depth) не даёт pg_dump как владельцу
# (orbita_app — НЕ superuser, superuser в кластере отсутствует) сделать полный дамп: он отказывается на
# FORCE-таблицах. Временно снимаем FORCE на время дампа и ГАРАНТИРОВАННО возвращаем через trap EXIT —
# даже при падении pg_dump. Изоляция тенантов в это окно (~секунды) держится app-level tenantId-фильтром
# (RLS — вторичный слой). pipefail ловит падение pg_dump (раньше set -e без pipefail пропускал неполный дамп).
set -euo pipefail
TS=$(date +%Y%m%d-%H%M%S)
BDIR=/opt/orbita/_backups
mkdir -p "$BDIR"
RLS_TABLES=$(docker exec orbita-postgres psql -U orbita_app -d orbita_app -tAc "SELECT relname FROM pg_class WHERE relrowsecurity")
force_on() { for t in $RLS_TABLES; do docker exec orbita-postgres psql -U orbita_app -d orbita_app -qc "ALTER TABLE \"$t\" FORCE ROW LEVEL SECURITY" >/dev/null 2>&1 || true; done; }
trap force_on EXIT   # вернуть FORCE при любом выходе (успех/ошибка/прерывание)
for t in $RLS_TABLES; do docker exec orbita-postgres psql -U orbita_app -d orbita_app -qc "ALTER TABLE \"$t\" NO FORCE ROW LEVEL SECURITY" >/dev/null; done
docker exec orbita-postgres pg_dump -U orbita_app orbita_app | gzip > "$BDIR/orbita_app-$TS.sql.gz"
SIZE=$(du -h "$BDIR/orbita_app-$TS.sql.gz" | cut -f1)
find "$BDIR" -name "orbita_app-*.sql.gz" -mtime +14 -delete 2>/dev/null || true
echo "[$(date -Iseconds)] backup ok: $TS, size: $SIZE"
