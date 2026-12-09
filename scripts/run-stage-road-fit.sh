#!/usr/bin/env bash
set -euo pipefail

# Disposable local sizing only. All traffic stays inside a single isolated
# network namespace, with no published ports or live provider credentials.
[[ $# == 3 ]] || { echo "Usage: bash scripts/run-stage-road-fit.sh LOCAL_OSRM_IMAGE LOCAL_OPTIMIZER_IMAGE LOCAL_NODE_24_IMAGE" >&2; exit 2; }
road_image=$1
optimizer_image=$2
node_image=$3
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
token='synthetic-local-road-sizing-token'
network_id=''
road_id=''
optimizer_id=''
cleanup() {
  if [[ -n "$optimizer_id" ]]; then docker stop --time 3 "$optimizer_id" >/dev/null 2>&1 || true; fi
  if [[ -n "$road_id" ]]; then docker stop --time 3 "$road_id" >/dev/null 2>&1 || true; fi
  if [[ -n "$network_id" ]]; then docker network rm "$network_id" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker_endpoint="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$(docker context show)")}"
[[ "$docker_endpoint" == unix:///* ]] || { echo 'Refusing to run a sizing fixture on a nonlocal Docker endpoint' >&2; exit 2; }

for stage_image in "$road_image" "$optimizer_image" "$node_image"; do
  docker image inspect "$stage_image" --format 'Test artifact {{.Id}} ({{.Os}}/{{.Architecture}})' |
    grep -E '^Test artifact sha256:[a-f0-9]{64} \(linux/amd64\)$'
done
[[ "$(docker image inspect "$road_image" --format '{{index .Config.Labels "com.trovan.testing.role"}}')" == staging-road-fixture ]]
network_id="$(docker network create --internal "trovan-road-fit-$$-$RANDOM")"
common=(--detach --rm --pull never --platform linux/amd64
  --cpus 0.5 --memory 512m --memory-swap 512m --cap-drop ALL --security-opt no-new-privileges)
road_id="$(docker run "${common[@]}" --network "$network_id" "$road_image")"
optimizer_settings=(-e ROUTING_SERVICE_ENV=staging -e ROUTING_SERVICE_INTERNAL_TOKEN="$token"
  -e ROUTING_MATRIX_PROVIDER=osrm -e ROUTING_MATRIX_BASE_URL=http://127.0.0.1:5000
  -e ROUTING_MATRIX_PROVIDER_LABEL=private-kc-osrm-ch -e ROUTING_MATRIX_ALLOW_FALLBACK=false
  -e 'ROUTING_MATRIX_PROBE_COORDINATES=39.0997,-94.5786;39.1068,-94.5704')
optimizer_id="$(docker run "${common[@]}" --network "container:$road_id" "${optimizer_settings[@]}" "$optimizer_image")"

probe_args=(--rm --pull never --platform linux/amd64 --network "container:$road_id"
  --entrypoint node
  --mount "type=bind,src=$here/verify-stage-road-fixture.mjs,dst=/proof/verify-stage-road-fixture.mjs,readonly"
  --mount "type=bind,src=$here/staging-smoke-contracts.mjs,dst=/proof/staging-smoke-contracts.mjs,readonly"
  -e LOCAL_OSRM_URL=http://127.0.0.1:5000 -e LOCAL_OPTIMIZER_URL=http://127.0.0.1:8000
  -e LOCAL_ROAD_FIXTURE_TOKEN="$token")
if ! docker run "${probe_args[@]}" "$node_image" /proof/verify-stage-road-fixture.mjs; then
  docker logs --tail 12 "$road_id" >&2 || true
  docker logs --tail 12 "$optimizer_id" >&2 || true
  exit 1
fi

check_memory() {
  local name=$1 container=$2 summary cap peak cpu_quota cpu_period oom
  summary="$(docker exec "$container" sh -ec '
    printf "%s %s %s %s\n" "$(cat /sys/fs/cgroup/memory.max)" "$(cat /sys/fs/cgroup/memory.peak)" \
      "$(cat /sys/fs/cgroup/cpu.max)" "$(awk "/^oom_kill / { print \$2 }" /sys/fs/cgroup/memory.events)"')"
  read -r cap peak cpu_quota cpu_period oom <<<"$summary"
  [[ "$cap" == 536870912 && "$cpu_quota" == 50000 && "$cpu_period" == 100000 && "$oom" == 0 && "$peak" =~ ^[1-9][0-9]*$ ]]
  printf '%s: cgroup peak %s bytes of %s; half CPU; no OOM kills\n' "$name" "$peak" "$cap"
  # Require at least 10% of this local envelope to remain unused.
  (( peak * 10 < cap * 9 ))
}
check_memory OSRM "$road_id"
check_memory optimizer "$optimizer_id"
