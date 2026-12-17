#!/usr/bin/env bash
set -euo pipefail

target="${1:-}"
phase="${2:-}"
case "$target" in
  staging) wrangler_flags=(--env staging --json) ;;
  production) wrangler_flags=(--json) ;;
  *) echo "Expected staging or production" >&2; exit 1 ;;
esac

case "$phase" in
  before) evidence_dir=rollback-targets ;;
  after) evidence_dir=release-evidence ;;
  *) echo "Expected before or after" >&2; exit 1 ;;
esac

[[ "${RELEASE_SHA:-}" =~ ^[a-f0-9]{40}$ ]] || { echo "Expected exact release SHA" >&2; exit 1; }
: "${RENDER_API_KEY:?Render credential not configured}"
for service_id in "${RENDER_BACKEND_SERVICE_ID:-}" "${RENDER_ROUTING_SERVICE_ID:-}"; do
  [[ "$service_id" =~ ^srv-[a-z0-9]+$ ]] || { echo "Expected a valid Render service ID" >&2; exit 1; }
done
[[ "$RENDER_BACKEND_SERVICE_ID" != "$RENDER_ROUTING_SERVICE_ID" ]] ||
  { echo "Expected distinct Render API and optimizer services" >&2; exit 1; }

if [[ "$phase" == before ]]; then
  [[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]{0,19}$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]{0,9}$ ]] ||
    { echo "Expected GitHub run ID and attempt for rollback evidence" >&2; exit 1; }
  # Do not mix results from a stale or partially written directory.
  mkdir "$evidence_dir"
  # Failed deploys can hide the live deploy from a short unfiltered history.
  render_query='limit=2&status=live'
else
  mkdir -p "$evidence_dir"
  render_query='limit=5'
fi
npx wrangler@4.114.0 deployments list --config wrangler.customer.toml "${wrangler_flags[@]}" |
  node scripts/project-release-version-history.mjs cloudflare > "$evidence_dir/cloudflare-${phase}.json"
npx wrangler@4.114.0 deployments list --config wrangler.staff.toml "${wrangler_flags[@]}" |
  node scripts/project-release-version-history.mjs cloudflare > "$evidence_dir/cloudflare-staff-${phase}.json"
for surface in backend routing; do
  if [ "$surface" = backend ]; then service_id="$RENDER_BACKEND_SERVICE_ID"; else service_id="$RENDER_ROUTING_SERVICE_ID"; fi
  curl -fsS --max-time 30 -H "Authorization: Bearer $RENDER_API_KEY" \
    "https://api.render.com/v1/services/$service_id/deploys?$render_query" |
    node scripts/project-release-version-history.mjs render > "$evidence_dir/render-${surface}-${phase}.json"
done
printf '%s\n' "$RELEASE_SHA" > "$evidence_dir/release-sha.txt"
if [[ "$phase" == before ]]; then
  node scripts/rollback-evidence.mjs --capture "$evidence_dir" "$target" "$RELEASE_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT"
fi
