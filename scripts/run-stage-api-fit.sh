#!/usr/bin/env bash
set -euo pipefail

# No registry pulls, public listeners, real secrets, persisted DB or migrations.
use_packaged=false
expected_args=6
if [[ "${1:-}" == --packaged ]]; then use_packaged=true; expected_args=5; shift; fi
if [[ $# != "$expected_args" ]]; then
  echo "Usage: bash scripts/run-stage-api-fit.sh LOCAL_API LOCAL_OSRM LOCAL_OPTIMIZER LOCAL_POSTGIS LOCAL_REDIS /absolute/cloudflared" >&2
  echo "   or: bash scripts/run-stage-api-fit.sh --packaged LOCAL_STAGING_API LOCAL_OSRM LOCAL_OPTIMIZER LOCAL_POSTGIS LOCAL_REDIS" >&2
  exit 2
fi
api_image=$1
road_image=$2
optimizer_image=$3
db_image=$4
redis_image=$5
connector="${6:-}"
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
fixture="$here/stage-api-fit-fixture.mjs"
token='synthetic-route-api-sizing-only'
db_password='synthetic-api-fit-db-only'
redis_password='synthetic-api-fit-queue-only'
network_id=''
fixture_ids=()
api_id=''
scratch=''

cleanup() {
  local i
  for ((i=${#fixture_ids[@]} - 1; i >= 0; i--)); do
    docker stop --time 3 "${fixture_ids[i]}" >/dev/null 2>&1 || true
    docker rm -v "${fixture_ids[i]}" >/dev/null 2>&1 || true
  done
  if [[ -n "$network_id" ]]; then docker network rm "$network_id" >/dev/null 2>&1 || true; fi
  if [[ -n "$scratch" ]]; then
    rm -f -- "$scratch/db.key" "$scratch/db.crt" "$scratch/resolv.conf"
    rmdir -- "$scratch"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

endpoint="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$(docker context show)")}"
[[ "$endpoint" == unix:///* ]] || { echo 'A local Docker socket is required' >&2; exit 2; }
if ! "$use_packaged"; then
  [[ "$connector" == /* && -f "$connector" && -x "$connector" ]] || exit 2
  digest="$(shasum -a 256 "$connector" | awk '{ print $1 }')"
  [[ "$digest" == 97bb3b02d23a5980fc9c15a1a270e692da1923f103f920d5b16d4931d5ab55e7 ]] || {
    echo 'Unexpected cloudflared 2026.11.1 Linux amd64 checksum' >&2
    exit 2
  }
fi
for image in "$api_image" "$road_image" "$optimizer_image" "$db_image" "$redis_image"; do
  docker image inspect --platform linux/amd64 "$image" --format 'Local image {{.Id}} ({{.Os}}/{{.Architecture}})' |
    grep -E '^Local image sha256:[a-f0-9]{64} \(linux/amd64\)$'
done
[[ "$(docker image inspect "$road_image" --format '{{index .Config.Labels "com.trovan.testing.role"}}')" == staging-road-fixture ]]
scratch="$(mktemp -d)"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj '/CN=fit-db' -addext 'subjectAltName=DNS:fit-db' \
  -keyout "$scratch/db.key" -out "$scratch/db.crt" 2>/dev/null
network_id="$(docker network create --internal "trovan-api-fit-$$-$RANDOM")"
[[ "$(docker network inspect --format '{{.Internal}}' "$network_id")" == true ]]
container() { docker run --pull never --platform linux/amd64 "$@"; }
start() {
  started_id="$(container --detach --network "$network_id" "$@")"
  [[ "$started_id" =~ ^[a-f0-9]{64}$ ]]
  fixture_ids+=("$started_id")
}
ip_of() {
  docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1" |
    grep -Ex '([0-9]{1,3}\.){3}[0-9]{1,3}'
}

start --network-alias fit-db --tmpfs /var/lib/postgresql/data --tmpfs /docker-entrypoint-initdb.d \
  --mount "type=bind,src=$scratch,dst=/fixture-tls,readonly" \
  -e POSTGRES_DB=trovan_fit -e "POSTGRES_PASSWORD=$db_password" --entrypoint sh "$db_image" -ec '
    install -m 0600 -o postgres -g postgres /fixture-tls/db.key /tmp/fixture.key
    install -m 0644 -o postgres -g postgres /fixture-tls/db.crt /tmp/fixture.crt
    exec docker-entrypoint.sh postgres -c ssl=on \
      -c ssl_cert_file=/tmp/fixture.crt -c ssl_key_file=/tmp/fixture.key
  '
db_id=$started_id
start --network-alias fit-redis --tmpfs /data "$redis_image" \
  redis-server --save '' --appendonly no --requirepass "$redis_password"
redis_id=$started_id
start --network-alias fit-osrm --cpus 0.5 --memory 512m --memory-swap 512m "$road_image"
start --network-alias fit-optimizer --cpus 0.5 --memory 512m --memory-swap 512m \
  -e ROUTING_SERVICE_ENV=staging -e "ROUTING_SERVICE_INTERNAL_TOKEN=$token" \
  -e ROUTING_MATRIX_PROVIDER=osrm -e ROUTING_MATRIX_BASE_URL=http://fit-osrm:5000 \
  -e ROUTING_MATRIX_PROVIDER_LABEL=private-kc-osrm-ch -e ROUTING_MATRIX_ALLOW_FALLBACK=false \
  -e 'ROUTING_MATRIX_PROBE_COORDINATES=39.0997,-94.5786;39.1068,-94.5704' "$optimizer_image"
optimizer_id=$started_id
fixture_mount="type=bind,src=$fixture,dst=/fixture/stage-api-fit-fixture.mjs,readonly"
start --user 0 --cap-drop ALL --cap-add NET_BIND_SERVICE \
  --mount "$fixture_mount" --entrypoint node "$api_image" /fixture/stage-api-fit-fixture.mjs dns
dns_id=$started_id
# Bypass embedded DNS: only the explicit isolated fixture may answer external
# names, while peer services resolve to the addresses of our own containers.
printf 'nameserver %s\noptions timeout:1 attempts:1\n' "$(ip_of "$dns_id")" > "$scratch/resolv.conf"

db_ready=false
for ((i=0; i<30; i++)); do
  if docker exec "$db_id" pg_isready -h 127.0.0.1 -U postgres -d trovan_fit >/dev/null 2>&1; then
    db_ready=true
    break
  fi
  sleep 1
done
if ! "$db_ready"; then docker logs --tail 20 "$db_id" >&2; exit 1; fi
public_tables() {
  docker exec "$db_id" psql -At -U postgres -d trovan_fit \
    -c "select count(*) from pg_tables where schemaname='public'"
}
installed_app_extensions() {
  docker exec "$db_id" psql -At -U postgres -d trovan_fit \
    -c "select count(*) from pg_extension where extname in ('postgis', 'uuid-ossp')"
}
[[ "$(public_tables)" == 0 ]]

db_config=(-e "DATABASE_URL=postgresql://postgres:$db_password@fit-db:5432/trovan_fit"
  -e DB_SSL_CA_PATH=/fixture/ca.crt
  -e TROVAN_STAGING_DB_EXPECTED_TARGET=postgresql://postgres@fit-db:5432/trovan_fit
  -e TROVAN_STAGING_DB_EXPECTED_ROLE=postgres)
api_options=(--mount "$fixture_mount" --mount "type=bind,src=$connector,dst=/fixture/cloudflared,readonly" --entrypoint node)
api_args=(/fixture/stage-api-fit-fixture.mjs supervise)
if "$use_packaged"; then
  [[ "$(docker image inspect "$api_image" --format '{{index .Config.Labels "com.trovan.runtime"}}')" == protected-staging ]]
  [[ "$(installed_app_extensions)" == 0 ]]
  fixture_tunnel_token="$(container --rm --network none --mount "$fixture_mount" --entrypoint node \
    "$api_image" /fixture/stage-api-fit-fixture.mjs token)"
  start --cpus 0.5 --memory 512m --memory-swap 512m --cap-drop ALL --security-opt no-new-privileges \
    --add-host "fit-db:$(ip_of "$db_id")" --mount "type=bind,src=$scratch/db.crt,dst=/fixture/ca.crt,readonly" \
    "${db_config[@]}" -e "TUNNEL_TOKEN=$fixture_tunnel_token" "$api_image"
  bootstrap_id="$started_id"
  if ! container --rm --network "container:$bootstrap_id" --entrypoint node --mount "$fixture_mount" \
    "$api_image" /fixture/stage-api-fit-fixture.mjs probe-bootstrap; then
    docker logs --tail 15 "$bootstrap_id" >&2 || true
    exit 1
  fi
  docker logs "$bootstrap_id" 2>&1 | grep -E '^\{"phase":"bootstrap","ok":true,"readOnly":true,"tlsVerified":true,"serverVersionNum":[0-9]+\}$'
  fixture_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  plan="$(docker exec -e "RENDER_GIT_COMMIT=$fixture_sha" -e TROVAN_STAGING_MIGRATION_SCHEMA_MODE=fresh \
    "$bootstrap_id" node staging-migration.cjs --plan)"
  printf '%s\n' "$plan" | docker exec -i "$bootstrap_id" node -e '
    const assert = require("node:assert/strict");
    const receipt = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    assert.equal(receipt.ok, true);
    assert.equal(receipt.readOnly, true);
    assert.equal(receipt.tlsVerified, true);
    assert.equal(receipt.alreadyApplied, 0);
    assert.equal(receipt.sha, "a".repeat(40));
    assert.equal(receipt.pending[0], "InitialSchema1700000000000");
    assert.equal(new Set(receipt.pending).size, receipt.pending.length);
    console.log("Packaged read-only migration plan: " + receipt.pending.length + " pending migrations.");
  '
  if bad_plan="$(docker exec -e "RENDER_GIT_COMMIT=$fixture_sha" -e TROVAN_STAGING_MIGRATION_SCHEMA_MODE=fresh \
    -e TROVAN_STAGING_DB_EXPECTED_ROLE=wrong_role "$bootstrap_id" node staging-migration.cjs --plan 2>&1)"; then
    echo 'Packaged migration plan accepted an unexpected server role' >&2
    exit 1
  fi
  [[ "$bad_plan" == '{"ok":false,"error":"STAGING_DB_IDENTITY_MISMATCH"}' ]]
  docker stop --time 9 "$bootstrap_id" >/dev/null
  [[ "$(docker inspect --format '{{.State.ExitCode}}' "$bootstrap_id")" == 0 ]]
  [[ "$(public_tables)" == 0 ]]
  [[ "$(installed_app_extensions)" == 0 ]]
  api_options=(-e TROVAN_STAGE_PHASE=serve -e "TUNNEL_TOKEN=$fixture_tunnel_token"
    -e TROVAN_STAGING_CALLBACK_ORIGIN=https://callbacks.stage.invalid
    -e WORKOS_WEBHOOK_SECRET=fixture-workos-callback-only
    -e STRIPE_SECRET_KEY=sk_test_fixture -e STRIPE_WEBHOOK_SECRET=whsec_fixture)
  api_args=()
fi

start --cpus 0.5 --memory 512m --memory-swap 512m --cap-drop ALL --security-opt no-new-privileges \
  --add-host "fit-db:$(ip_of "$db_id")" --add-host "fit-redis:$(ip_of "$redis_id")" \
  --add-host "fit-optimizer:$(ip_of "$optimizer_id")" \
  --mount "type=bind,src=$scratch/db.crt,dst=/fixture/ca.crt,readonly" \
  --mount "type=bind,src=$scratch/resolv.conf,dst=/etc/resolv.conf,readonly" \
  "${db_config[@]}" \
  -e "REDIS_URL=redis://:$redis_password@fit-redis:6379" -e QUEUE_REQUIRED=true \
  -e ENABLE_SCHEDULER=1 -e LAUNCH_PROFILE=assisted-pilot -e STRICT_ENV_VALIDATION=true \
  -e JWT_SECRET=fixture-signing-key-local-smoke-only -e CORS_ORIGINS=https://portal.example.test \
  -e METRICS_TOKEN=fixture-metrics-only -e "ROUTING_SERVICE_INTERNAL_TOKEN=$token" \
  -e ROUTING_SERVICE_URL=http://fit-optimizer:8000 -e ERROR_MONITORING_WEBHOOK_URL=https://alerts.example.test/fixture \
  -e TROVAN_OPERATOR_ORGANIZATION_ID=org_fixture -e TROVAN_OPERATOR_WORKOS_USER_IDS=user_fixture \
  -e POSTMARK_SERVER_TOKEN=fixture -e POSTMARK_FROM_EMAIL=dispatch@example.test \
  -e LEAD_INTAKE_EMAIL=leads@example.test -e LEAD_INTAKE_FROM_EMAIL=dispatch@example.test \
  -e POSTMARK_WEBHOOK_USERNAME=fixture -e POSTMARK_WEBHOOK_PASSWORD=fixture \
  -e POSTMARK_BOUNCE_HASH_KEY=fixture-bounce-hash-key-32-characters \
  -e ACCESS_CODE_ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000001 \
  -e GEOCODING_PROVIDER=mapbox -e GEOCODING_API_KEY=fixture -e GEOCODING_PERMANENT_ENABLED=true \
  -e GEOCODING_MONTHLY_REQUEST_LIMIT=1 -e STORAGE_MODE=r2 -e R2_ENDPOINT=https://storage.example.test \
  -e R2_BUCKET=trovan-fixture -e R2_ACCESS_KEY_ID=fixture -e R2_SECRET_ACCESS_KEY=fixture \
  -e AUTH_PROVIDER=workos -e ALLOW_LOCAL_AUTH=false -e WORKOS_CLIENT_ID=client_fixture -e WORKOS_API_KEY=sk_test_fixture \
  -e WORKOS_REDIRECT_URI=https://portal.example.test/auth/callback -e WORKOS_LOGOUT_REDIRECT_URI=https://portal.example.test/login \
  "${api_options[@]}" "$api_image" ${api_args[@]+"${api_args[@]}"}
api_id=$started_id

# Probe in the same isolated network namespace, but a different CPU/memory cgroup.
if ! container --rm --network "container:$api_id" --entrypoint node --mount "$fixture_mount" \
  "$api_image" /fixture/stage-api-fit-fixture.mjs probe; then
  docker logs --tail 45 "$api_id" >&2 || true
  docker logs --tail 12 "$optimizer_id" >&2 || true
  exit 1
fi
[[ "$(public_tables)" == 0 ]]
if "$use_packaged"; then
  container --rm --network "container:$api_id" --entrypoint node --mount "$fixture_mount" \
    "$api_image" /fixture/stage-api-fit-fixture.mjs probe-callbacks
fi
# Match over the short fixture lifetime, not a tail that application logs can
# rotate out before the queue probe completes.
connector_log="$(docker logs "$api_id" 2>&1 | awk '/INF Starting tunnel|connection refused|Retrying connection|Unable to establish|edge discovery/')"
if ! grep -Eq '127\.0\.0\.[2-5]:7844.*connection refused' <<<"$connector_log"; then
  echo 'Connector did not demonstrate a closed loopback-edge retry' >&2
  printf '%s\n' "$connector_log" | tail -12 >&2
  exit 1
fi
summary="$(docker exec "$api_id" sh -ec '
  printf "%s %s %s %s %s\n" "$(cat /sys/fs/cgroup/memory.max)" "$(cat /sys/fs/cgroup/memory.peak)" \
    "$(cat /sys/fs/cgroup/memory.swap.max)" "$(cat /sys/fs/cgroup/cpu.max)" \
    "$(awk "/^oom_kill / { print \$2 }" /sys/fs/cgroup/memory.events)"')"
read -r cap peak swap quota period oom <<<"$summary"
[[ "$cap" == 536870912 && "$swap" == 0 && "$quota" == 50000 && "$period" == 100000 &&
   "$oom" == 0 && "$peak" =~ ^[1-9][0-9]*$ ]]
printf 'API + retrying connector cgroup: peak %s bytes of %s; half CPU; no swap or OOM kills\n' "$peak" "$cap"
(( peak * 10 < cap * 9 ))
if "$use_packaged"; then
  [[ "$(installed_app_extensions)" == 0 ]]
  docker stop --time 9 "$api_id" >/dev/null
  [[ "$(docker inspect --format '{{.State.ExitCode}}' "$api_id")" == 0 ]]
  echo 'Both packaged phases stopped cleanly without installing any database extensions.'
fi
echo 'Disposable database had zero public tables before and after; no migrations executed.'
