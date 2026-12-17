#!/usr/bin/env bash
# Disposable, internal-only PostGIS/Redis check of the final image, with synthetic credentials.
set -euo pipefail
image="$1"
suffix="$$-$RANDOM"
network="trovan-render-smoke-$suffix"
pg="trovan-render-pg-$suffix"
redis="trovan-render-redis-$suffix"
api="trovan-render-api-$suffix"
fixture_password=local-smoke-only
container() { docker run --platform linux/amd64 "$@"; }

container --rm --entrypoint sh "$image" -ec '
  test "$(id -u)" -ne 0
  test -f dist/backend/src/main.js
  test -f dist/shared/contracts/index.js
  test -f run-migration.js
  test -f migration-runtime.js
  test ! -f .env
  node -e "require(\"bcrypt\").hashSync(\"ci-only\", 4)"
'

tls_dir=$(mktemp -d)
cleanup() {
  docker rm -f -v "$api" "$redis" "$pg" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -f -- "$tls_dir/db.key" "$tls_dir/db.crt"
  rmdir -- "$tls_dir"
}
trap cleanup EXIT
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj "/CN=$pg" -addext "subjectAltName=DNS:$pg" \
  -keyout "$tls_dir/db.key" -out "$tls_dir/db.crt" 2>/dev/null
docker network create --internal "$network" >/dev/null
container -d --name "$pg" --network "$network" \
  --mount "type=bind,src=$tls_dir,dst=/fixture-tls,readonly" \
  -e POSTGRES_DB=trovan_fixture -e "POSTGRES_PASSWORD=$fixture_password" \
  --entrypoint sh postgis/postgis:15-3.5 -ec '
    install -m 0600 -o postgres -g postgres /fixture-tls/db.key /tmp/fixture.key
    install -m 0644 -o postgres -g postgres /fixture-tls/db.crt /tmp/fixture.crt
    exec docker-entrypoint.sh postgres -c ssl=on \
      -c ssl_cert_file=/tmp/fixture.crt -c ssl_key_file=/tmp/fixture.key
  ' >/dev/null
container -d --name "$redis" --network "$network" redis:7-alpine >/dev/null

pg_ready=false
for ((i=0; i<40; i++)); do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres -d trovan_fixture >/dev/null 2>&1; then
    pg_ready=true
    break
  fi
  sleep 1
done
if ! "$pg_ready"; then docker logs "$pg"; exit 1; fi

db_url="postgresql://postgres:$fixture_password@$pg:5432/trovan_fixture"
ca_mount="type=bind,src=$tls_dir/db.crt,dst=/fixture-ca.crt,readonly"
container --rm --network "$network" --mount "$ca_mount" \
  -e "DATABASE_URL=$db_url" -e DB_SSL_CA_PATH=/fixture-ca.crt "$image" node run-migration.js
container -d --name "$api" --network "$network" --mount "$ca_mount" \
  -e "DATABASE_URL=$db_url" -e DB_SSL_CA_PATH=/fixture-ca.crt \
  -e "REDIS_URL=redis://$redis:6379" -e QUEUE_REQUIRED=true \
  -e JWT_SECRET=fixture-signing-key-local-smoke-only -e CORS_ORIGINS=https://portal.example.test \
  -e METRICS_TOKEN=fixture-metrics-only -e ROUTING_SERVICE_INTERNAL_TOKEN=fixture-routing-only \
  -e ERROR_MONITORING_WEBHOOK_URL=https://alerts.example.test/fixture \
  -e TROVAN_OPERATOR_ORGANIZATION_ID=org_fixture -e TROVAN_OPERATOR_WORKOS_USER_IDS=user_fixture \
  -e POSTMARK_SERVER_TOKEN=fixture -e POSTMARK_FROM_EMAIL=dispatch@example.test \
  -e LEAD_INTAKE_EMAIL=leads@example.test -e LEAD_INTAKE_FROM_EMAIL=dispatch@example.test \
  -e POSTMARK_WEBHOOK_USERNAME=fixture -e POSTMARK_WEBHOOK_PASSWORD=fixture \
  -e POSTMARK_BOUNCE_HASH_KEY=fixture-bounce-hash-key-32-characters \
  -e ACCESS_CODE_ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000001 \
  -e GEOCODING_PROVIDER=mapbox -e GEOCODING_API_KEY=fixture \
  -e GEOCODING_PERMANENT_ENABLED=true -e GEOCODING_MONTHLY_REQUEST_LIMIT=1 \
  -e STORAGE_MODE=r2 -e R2_ENDPOINT=https://storage.example.test -e R2_BUCKET=trovan-fixture \
  -e R2_ACCESS_KEY_ID=fixture -e R2_SECRET_ACCESS_KEY=fixture \
  -e AUTH_PROVIDER=workos -e ALLOW_LOCAL_AUTH=false \
  -e WORKOS_CLIENT_ID=client_fixture -e WORKOS_API_KEY=sk_test_fixture \
  -e WORKOS_REDIRECT_URI=https://portal.example.test/auth/callback \
  -e WORKOS_LOGOUT_REDIRECT_URI=https://portal.example.test/login "$image" >/dev/null

api_ready=false
for ((i=0; i<35; i++)); do
  if [ "$(docker inspect --format '{{.State.Running}}' "$api")" != true ]; then break; fi
  if docker exec "$api" node -e 'fetch("http://127.0.0.1:3000/health",{signal:AbortSignal.timeout(900)}).then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})' >/dev/null 2>&1; then
    api_ready=true
    break
  fi
  sleep 1
done
if ! "$api_ready"; then docker logs "$api" 2>&1 | tail -55; exit 1; fi

docker exec "$api" node -e '
  const assert = require("node:assert/strict");
  (async () => {
    for (const [path, status] of [["/health", 200], ["/api/auth/config", 200], ["/api/health/readiness", 503]]) {
      const response = await fetch("http://127.0.0.1:3000" + path, {signal: AbortSignal.timeout(10000)});
      assert.equal(response.status, status, path);
      if (path === "/api/auth/config") {
        const json = await response.json();
        const auth = (json.data ?? json).auth;
        assert.equal(auth.preferredProvider, "workos");
        assert.equal(auth.enabled, true);
        assert.equal(auth.localLoginAllowed, false);
      }
      console.log(path, response.status);
    }
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
'
