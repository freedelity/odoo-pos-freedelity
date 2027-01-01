#!/usr/bin/env bash
# Install pos_freedelity on throw-away databases and run its tests, split over parallel shards.
#   dev/run-tests.sh 18.0            # all pos_freedelity tests
#   dev/run-tests.sh 19.0 /pos_freedelity:TestFreedelityUi.test_auto_start
# Point of Sale is installed once in a template database (REBUILD=1 to refresh it), every shard works on
# a copy. Exits with an error when a test fails or when a shard ran no test.
set -euo pipefail
VERSION=${1:?Odoo version, e.g. 18.0}
TAGS=${2:-}
SHARDS=${SHARDS:-4}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
POD=pos-freedelity-${VERSION%%.*}
IMAGE=localhost/pos-freedelity-dev:$VERSION
TEMPLATE=template_pos_$(podman image inspect -f '{{.Id}}' "$IMAGE" | cut -c1-12)
LOGS=${LOGS:-${TMPDIR:-/tmp}/pos_freedelity-$VERSION}
mkdir -p "$LOGS"

if ! podman pod exists "$POD"; then
    podman pod create --name "$POD" >/dev/null
    podman run -d --pod "$POD" --name "$POD-db" -e POSTGRES_USER=odoo -e POSTGRES_PASSWORD=odoo \
        -e POSTGRES_DB=postgres docker.io/library/postgres:16-alpine >/dev/null
else
    podman pod start "$POD" >/dev/null
fi
until podman exec "$POD-db" pg_isready -q -h 127.0.0.1 -U odoo; do sleep 0.5; done
sql() { podman exec -e PGOPTIONS=--client-min-messages=warning "$POD-db" psql -qtAX -v ON_ERROR_STOP=1 -U odoo -d postgres -c "$1"; }

odoo() {
    podman run --rm --init --pod "$POD" -e HOST=127.0.0.1 -e USER=odoo -e PASSWORD=odoo \
        -v "$POD-filestore:/var/lib/odoo" -v "$ROOT:/mnt/extra-addons:ro,z" "$IMAGE" odoo \
        --addons-path=/usr/lib/python3/dist-packages/odoo/addons,/mnt/extra-addons "$@"
}

[ -z "${REBUILD:-}" ] || sql "DROP DATABASE IF EXISTS $TEMPLATE"
filestore() {
    podman run --rm -v "$POD-filestore:/var/lib/odoo" --entrypoint sh "$IMAGE" -c "mkdir -p /var/lib/odoo/filestore && cd /var/lib/odoo/filestore && $1"
}
if [ -z "$(sql "SELECT 1 FROM pg_database WHERE datname = '$TEMPLATE'")" ]; then
    echo "Installing Point of Sale in $TEMPLATE"
    sql "DROP DATABASE IF EXISTS ${TEMPLATE}_new"
    odoo -d "${TEMPLATE}_new" -i point_of_sale --without-demo=all --stop-after-init --no-http >"$LOGS/template.log" 2>&1
    filestore "rm -rf $TEMPLATE && mv ${TEMPLATE}_new $TEMPLATE"
    sql "ALTER DATABASE ${TEMPLATE}_new RENAME TO $TEMPLATE"
fi

if [ -n "$TAGS" ]; then
    SHARDS=1
    SHARD_TAGS=("$TAGS")
else
    mapfile -t TESTS < <(grep -oP '^    def \Ktest_\w+' "$ROOT/pos_freedelity/tests/test_frontend.py")
    SHARD_TAGS=()
    for ((i = 0; i < SHARDS; i++)); do
        tags=""
        for ((j = i; j < ${#TESTS[@]}; j += SHARDS)); do tags+=",/pos_freedelity:TestFreedelityUi.${TESTS[j]}"; done
        [ "$i" -gt 0 ] || tags+=",/pos_freedelity:TestFreedelityBackend"
        SHARD_TAGS+=("${tags#,}")
    done
fi

shard() {
    local db="test_pos_freedelity_$1" log="$LOGS/shard-$1.log"
    odoo -d "$db" -i pos_freedelity --without-demo=all --test-enable --test-tags "${SHARD_TAGS[$1]}" \
        --stop-after-init --log-level=test --http-port=$((8069 + $1 * 10)) --gevent-port=$((8072 + $1 * 10)) >"$log" 2>&1 || true
    sql "DROP DATABASE IF EXISTS $db WITH (FORCE)"
    grep -hE ' (ERROR|CRITICAL) |^(FAIL|ERROR):|^\w*(Error|Exception)\b|failed, .* error\(s\) of' "$log" | cut -c1-400 || true
    grep -qE ' 0 failed, 0 error\(s\) of [1-9][0-9]* tests' "$log"
}
for ((i = 0; i < SHARDS; i++)); do
    sql "DROP DATABASE IF EXISTS test_pos_freedelity_$i WITH (FORCE)"
    sql "CREATE DATABASE test_pos_freedelity_$i TEMPLATE $TEMPLATE"
done
filestore "for i in \$(seq 0 $((SHARDS - 1))); do rm -rf test_pos_freedelity_\$i; cp -r $TEMPLATE test_pos_freedelity_\$i; done"
pids=()
for ((i = 0; i < SHARDS; i++)); do shard "$i" & pids+=($!); done
status=0
for pid in "${pids[@]}"; do wait "$pid" || status=1; done
[ "$status" -eq 0 ] && echo "Odoo $VERSION: all tests passed" || echo "Odoo $VERSION: FAILED, logs in $LOGS"
exit "$status"
