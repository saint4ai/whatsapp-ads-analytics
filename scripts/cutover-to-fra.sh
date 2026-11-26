#!/usr/bin/env bash
# CUTOVER: перенос прода NYC (orbita-do) → FRA (orbita-fra, 203.0.113.10).
#
# Заранее (репетиция, повторять не надо): Docker, конфиги, чистый Caddyfile, сертификаты
# dash/admin-dash, образ прода 816b95e, прогретые образы, дерево кода. Здесь — доливка данных и старт.
#
# ПОЧЕМУ НЕЛЬЗЯ БЫЛО «поднять новый и потом переключить DNS» (проверено аудитом на живом коде):
#   1) evolution-api ПРИ СТАРТЕ САМ коннектится к WhatsApp, если Instance.connectionStatus='open'
#      (декомпиляция v2.3.7: WAMonitoringService.setInstance → connectToWhatsapp). Два сокета с одними
#      creds → WhatsApp вытесняет живой → в худшем случае 401 loggedOut → пере-паринг по QR.
#   2) `docker compose up -d microservice` тянет evolution-api через depends_on (compose.yml:137-141).
#   3) tenant-amo-reconcile через 4 мин удвоит нагрузку на amoCRM → риск 403-бана.
#   4) report-scheduler в 08:00 Almaty отправит клиентам ВТОРОЙ экземпляр отчёта.
# → writer'ы старого гасим ДО старта новых. Простой: шаги 2–7, ожидаемо 5–10 мин.
#
# ОТКАТ до шага 8 бесплатный (DNS всё ещё на старом): см. хвост скрипта.

set -euo pipefail

OLD=orbita-do
NEW=orbita-fra
SQLDIR="$(cd "$(dirname "$0")" && pwd)/cutover-sql"
TS=$(date +%Y%m%d-%H%M%S)

say()  { echo ""; echo "━━━━━━ $* ━━━━━━"; }
psql_old() { ssh -o ConnectTimeout=20 $OLD 'docker exec -i orbita-postgres psql -U orbita_app -d orbita_app -tAf -'; }
psql_new() { ssh -o ConnectTimeout=20 $NEW 'docker exec -i orbita-postgres psql -U orbita_app -d orbita_app -tAf -'; }
evo_old()  { ssh -o ConnectTimeout=20 $OLD 'docker exec -i orbita-evo-postgres psql -U evolution -d evolution -tAf -'; }
evo_new()  { ssh -o ConnectTimeout=20 $NEW 'docker exec -i orbita-evo-postgres psql -U evolution -d evolution -tAf -'; }

say "0. ПРЕДПОЛЁТНАЯ (простоя ещё нет — можно прервать безнаказанно)"
ssh -o ConnectTimeout=20 $NEW 'docker image inspect orbita-prod-microservice:latest -f "  образ ok: {{.Id}}"' | cut -c1-40
ssh $NEW 'docker ps --format "{{.Names}}" | grep -q "^orbita-postgres$"'     && echo "  orbita-postgres на новом: поднят"
ssh $NEW 'docker ps --format "{{.Names}}" | grep -q "^orbita-evo-postgres$"' && echo "  evo-postgres на новом:  поднят"
echo "  --- эталон (СТАРЫЙ, живой):"
psql_old < "$SQLDIR/verify-data.sql" | sed 's/^/    /'
evo_old  < "$SQLDIR/verify-wa.sql"   | sed 's/^/    /'

say "1. ⚠️  НАЧИНАЕТСЯ ПРОСТОЙ — гасим writer'ы на СТАРОМ"
# Caddy на старом НЕ трогаем: отдаст 502 (понятнее таймаута). Postgres нужен для дампа.
ssh $OLD 'cd /opt/orbita && docker compose stop microservice evolution-api'
ssh $OLD 'docker ps --format "  ещё живы: {{.Names}}"'

say "2. Финальный дамп (writer'ы молчат → снимок консистентен)"
ssh $OLD '/opt/orbita/scripts/backup-orbita-db.sh'
ssh $OLD "docker exec orbita-evo-postgres pg_dump -U evolution -d evolution | gzip > /opt/orbita/_backups/evolution-final-$TS.sql.gz"
ORBITA_DUMP=$(ssh $OLD 'ls -t /opt/orbita/_backups/orbita_app-*.sql.gz | head -1')
echo "  orbita_app : $ORBITA_DUMP ($(ssh $OLD "du -h $ORBITA_DUMP | cut -f1"))"
echo "  evolution: evolution-final-$TS.sql.gz ($(ssh $OLD "du -h /opt/orbita/_backups/evolution-final-$TS.sql.gz | cut -f1"))"

say "3. Переносим дампы старый → новый (+ сверка md5)"
ssh $OLD "cat $ORBITA_DUMP"                                        | ssh $NEW "cat > /opt/orbita/_backups/orbita_app-final.sql.gz"
ssh $OLD "cat /opt/orbita/_backups/evolution-final-$TS.sql.gz"     | ssh $NEW "cat > /opt/orbita/_backups/evolution-final.sql.gz"
A1=$(ssh $OLD "md5sum $ORBITA_DUMP | cut -d' ' -f1"); B1=$(ssh $NEW "md5sum /opt/orbita/_backups/orbita_app-final.sql.gz | cut -d' ' -f1")
A2=$(ssh $OLD "md5sum /opt/orbita/_backups/evolution-final-$TS.sql.gz | cut -d' ' -f1"); B2=$(ssh $NEW "md5sum /opt/orbita/_backups/evolution-final.sql.gz | cut -d' ' -f1")
[ "$A1" = "$B1" ] && echo "  ✅ orbita_app  md5 совпал" || { echo "  ❌ orbita_app md5 РАЗОШЁЛСЯ — СТОП"; exit 1; }
[ "$A2" = "$B2" ] && echo "  ✅ evolution md5 совпал" || { echo "  ❌ evolution md5 РАЗОШЁЛСЯ — СТОП"; exit 1; }

say "4. Чистим репетиционные данные на НОВОМ (иначе restore ляжет на дубликатах)"
ssh $NEW 'docker exec -i orbita-postgres psql -U orbita_app -d orbita_app -q'          < "$SQLDIR/drop-schema.sql"
ssh $NEW 'docker exec -i orbita-evo-postgres psql -U evolution -d evolution -q'    < "$SQLDIR/drop-schema.sql"
echo "  схемы пересозданы"

say "5. Заливаем финальные данные"
ssh $NEW 'gunzip -c /opt/orbita/_backups/orbita_app-final.sql.gz | docker exec -i orbita-postgres psql -U orbita_app -d orbita_app -q' 2>&1 | grep -iE "^ERROR|^FATAL" | head -3 || true
ssh $NEW 'gunzip -c /opt/orbita/_backups/evolution-final.sql.gz | docker exec -i orbita-evo-postgres psql -U evolution -d evolution -q' 2>&1 | grep -iE "^ERROR|^FATAL" | head -3 || true
echo "  залито"

say "6. Чиним RLS — ДВЕ независимые молчаливые дыры (обе подтверждены на репетиции)"
# Дыра 1: FORCE снят бэкап-скриптом перед pg_dump → в дампе его нет. Без FORCE политики
#         не действуют на ВЛАДЕЛЬЦА таблиц (orbita_app) → изоляция выключена.
# Дыра 2: атрибуты роли живут в КЛАСТЕРЕ, не в дампе → на свежем контейнере orbita_app =
#         SUPERUSER+BYPASSRLS → обходит RLS мимо политик.
# Порядок: сперва FORCE (нужны права), потом снятие суперюзера — обратно его не вернуть.
echo "  --- было:"; psql_new < "$SQLDIR/check-rls.sql" | sed 's/^/  /'
ssh $NEW 'docker exec -i orbita-postgres psql -U orbita_app -d orbita_app -q' < "$SQLDIR/force-rls.sql"
ssh $NEW 'docker exec -i orbita-postgres psql -U orbita_app -d orbita_app -q' < "$SQLDIR/nosuper.sql"
echo "  --- стало (ЖДЁМ: 12 с RLS, 12 с FORCE · super=f bypassrls=f):"
psql_new < "$SQLDIR/check-rls.sql" | sed 's/^/  /'

say "7. Сверяем данные: НЕ числом строк, а контрольной суммой содержимого"
# Аудит поймал ловушку: daily_metrics 938=938 строк, но 203 строки отличались содержимым.
echo "  --- строки:"
echo "    старый: $(psql_old < "$SQLDIR/verify-data.sql" | tr -d '\n')"
echo "    новый : $(psql_new < "$SQLDIR/verify-data.sql" | tr -d '\n')"
echo "  --- контрольные суммы содержимого:"
CS_OLD=$(psql_old < "$SQLDIR/verify-checksum.sql" | tr '\n' ' ')
CS_NEW=$(psql_new < "$SQLDIR/verify-checksum.sql" | tr '\n' ' ')
echo "    старый: $CS_OLD"
echo "    новый : $CS_NEW"
[ "$CS_OLD" = "$CS_NEW" ] && echo "  ✅ СОДЕРЖИМОЕ ИДЕНТИЧНО" || { echo "  ❌ СОДЕРЖИМОЕ РАЗОШЛОСЬ — СТОП, разбираться"; exit 1; }
echo "  --- WhatsApp:"
echo "    старый: $(evo_old < "$SQLDIR/verify-wa.sql" | tr '\n' ' ')"
echo "    новый : $(evo_new < "$SQLDIR/verify-wa.sql" | tr '\n' ' ')"

say "8. Поднимаем стек на НОВОМ (WhatsApp приконнектится сам — старый уже погашен)"
ssh $NEW 'cd /opt/orbita && docker compose up -d --wait 2>&1 | tail -6'
ssh $NEW 'docker ps --format "  {{.Names}}: {{.Status}}"'

say "9. ПРОВЕРКА до переключения DNS (снаружи домен ещё смотрит на старый → идём туннелем)"
ssh -f -N -L 13010:localhost:3010 $NEW 2>/dev/null || true
sleep 5
echo "  --- /health нового сервера:"
curl -fs --max-time 20 http://localhost:13010/health 2>/dev/null | python3 -m json.tool 2>/dev/null | head -14 | sed 's/^/    /' || echo "    ❌ health не ответил"
echo ""
echo "  ЖДЁМ: ok=true · db.ok=true · evolution.ok=true · rls_bypassable=false · sha=816b95e"

say "10. WhatsApp приконнектился?"
for i in 1 2 3 4 5 6; do
  ST=$(evo_new < "$SQLDIR/verify-wa.sql" 2>/dev/null | head -1)
  echo "  попытка $i: $ST"
  echo "$ST" | grep -q "open" && { echo "  ✅ WhatsApp ONLINE"; break; }
  [ $i -lt 6 ] && sleep 20
done

cat <<'EOF'

━━━━━━ ГОТОВО ━━━━━━

Если ВСЁ зелёное (health ok · rls_bypassable=false · 12 FORCE · WhatsApp open · суммы совпали) —
Александр переключает DNS:
    dash.example.kz        A → 203.0.113.10
    admin-dash.example.kz  A → 203.0.113.10
Сертификаты уже перенесены → TLS без провала.

ОТКАТ (пока DNS на старом — бесплатный, ~1 мин):
    ssh orbita-fra 'cd /opt/orbita && docker compose stop microservice evolution-api'
    ssh orbita-do  'cd /opt/orbita && docker compose start evolution-api microservice'
    # WhatsApp вернётся на старый сам (Instance.connectionStatus='open' → авто-коннект)

ТОЧКА НЕВОЗВРАТА — переключение DNS: после него клиенты и вебхуки amo/Bitrix идут на новый,
и данные копятся ТАМ. Откат после этого = повторный перенос в обратную сторону.
EOF
