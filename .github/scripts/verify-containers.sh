#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$script_dir/../.." && pwd)"

browser_tests=false
if [[ "${1:-}" == "--browser-tests" ]]; then
  browser_tests=true
  shift
fi
if (( $# != 0 )); then
  printf 'Usage: bash %s [--browser-tests]\n' "$0" >&2
  exit 2
fi

command -v docker >/dev/null
command -v openssl >/dev/null
docker compose version >/dev/null
docker info --format '{{.ServerVersion}}' >/dev/null

# Each run owns its containers, network, and MongoDB volume. The CI override
# excludes the application's local .env file; only browser runs publish ports.
project_name="worksphere-ci-$$-${RANDOM}-${RANDOM}"
WORKSPHERE_CI_JWT_ACCESS_SECRET="$(openssl rand -hex 48)"
export WORKSPHERE_CI_JWT_ACCESS_SECRET
# Compose interpolates the base file before merging CI overrides. Supply fresh
# per-runtime credentials without reading an application's real environment file.
JWT_ACCESS_SECRET="$WORKSPHERE_CI_JWT_ACCESS_SECRET"
export JWT_ACCESS_SECRET
for worksphere_secret_name in AUDIT_EMPLOYEES_KEY AUDIT_IDENTITY_KEY AUDIT_API_KEY AUDIT_DB_ROOT_PASSWORD AUDIT_DB_PASSWORD AUDIT_MIGRATION_PASSWORD AUDIT_DB_REPLICA_KEY; do
  printf -v "$worksphere_secret_name" '%s' "$(openssl rand -hex 48)"
  export "$worksphere_secret_name"
done

compose=(
  docker compose --ansi never
  --project-name "$project_name"
  --file "$repo_root/docker-compose.yml"
  --file "$repo_root/docker-compose.ci.yml"
)

if [[ "$browser_tests" == true ]]; then
  command -v npm >/dev/null
  case "${WORKSPHERE_E2E_BROWSER:-chromium}" in
    chromium|firefox|webkit) ;;
    *) printf 'Choose chromium, firefox, or webkit for WORKSPHERE_E2E_BROWSER.\n' >&2; exit 2 ;;
  esac
  case "${WORKSPHERE_E2E_RUNNER:-host}" in
    host|container) ;;
    *) printf 'Choose host or container for WORKSPHERE_E2E_RUNNER.\n' >&2; exit 2 ;;
  esac
  compose+=(--file "$repo_root/docker-compose.e2e.yml")
  WORKSPHERE_E2E_BASE_URL="http://localhost:${WORKSPHERE_E2E_WEB_PORT:-3100}"
  WORKSPHERE_E2E_API_URL="http://localhost:${WORKSPHERE_E2E_API_PORT:-5100}/api/v1"
  export WORKSPHERE_E2E_BASE_URL WORKSPHERE_E2E_API_URL
fi

cleanup() {
  local status=$?
  trap - EXIT INT TERM

  if (( status != 0 )); then
    "${compose[@]}" ps --all || true
    "${compose[@]}" logs --no-color --tail 200 || true
  fi

  if ! "${compose[@]}" down --volumes --remove-orphans --timeout 10; then
    printf 'Failed to clean up container verification project %s\n' "$project_name" >&2
    if (( status == 0 )); then status=1; fi
  fi
  unset WORKSPHERE_CI_JWT_ACCESS_SECRET
  unset JWT_ACCESS_SECRET AUDIT_EMPLOYEES_KEY AUDIT_IDENTITY_KEY AUDIT_API_KEY AUDIT_DB_ROOT_PASSWORD AUDIT_DB_PASSWORD AUDIT_MIGRATION_PASSWORD AUDIT_DB_REPLICA_KEY
  exit "$status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'Verifying containers in isolated project %s\n' "$project_name"
"${compose[@]}" config --quiet
"${compose[@]}" build --pull
# Exercise retained-history cutover across the actual independent replica sets
# before any API, worker, or receiver can write. The fixture leaves verified history.
"${compose[@]}" up --detach --wait --wait-timeout 180 --no-build mongo audit-mongo
"${compose[@]}" run --rm -T --no-deps audit-cutover-check node --input-type=module - \
  < "$script_dir/audit-migration-smoke.mjs"
"${compose[@]}" up --detach --wait --wait-timeout 180 --no-build

"${compose[@]}" exec -T mongo bash -s < "$script_dir/check-mongo-runtime.sh"

"${compose[@]}" exec -T web sh -euc '
  worksphere_web_uid=$(id -u)
  worksphere_master_uid=$(stat -c %u /proc/1)
  test "$worksphere_web_uid" -gt 0
  test "$worksphere_master_uid" -gt 0
'
printf 'Verified frontend container and Nginx master run without root.\n'

node_version="$(tr -d '[:space:]' < "$repo_root/.nvmrc")"
"${compose[@]}" exec -T api node --input-type=module - "$node_version" \
  < "$script_dir/container-smoke.mjs"

# Exercise the independently runnable Audit HTTP entry point from the production
# image, with throwaway service keys and a separate database in this test stack.
"${compose[@]}" exec -T api node --input-type=module - \
  < "$script_dir/audit-service-smoke.mjs"

# Verify the actual independently deployed receiver/worker/query path as well.
"${compose[@]}" exec -T api node --input-type=module - \
  < "$script_dir/audit-deployment-smoke.mjs"
"${compose[@]}" exec -T audit node --input-type=module - \
  < "$script_dir/audit-isolation-smoke.mjs"
"${compose[@]}" exec -T audit-worker node -e '
  const assert = require("node:assert/strict");
  for (const name of ["JWT_ACCESS_SECRET", "AUDIT_API_KEY", "AUDIT_MONGO_URI", "AUDIT_DB_PASSWORD", "AUDIT_MIGRATION_PASSWORD"])
    assert.equal(process.env[name], undefined);
'

# Verify the deployed worker's actual heartbeat/backlog health, not a second
# one-shot worker that could hide a stopped or broken long-running service.
"${compose[@]}" exec -T audit-worker node scripts/audit-status.js --check
printf 'Verified audit worker deployment and delivery health.\n'

printf 'Container verification passed.\n'

if [[ "$browser_tests" == true ]]; then
  "${compose[@]}" exec -T api node - "$(cat "$repo_root/frontend/e2e/fixtures.json")" \
    < "$script_dir/seed-browser.cjs"
  # Browser outage tests control only this disposable project's worker. No
  # production HTTP route or application credential grants process control.
  WORKSPHERE_E2E_AUDIT_WORKER="$("${compose[@]}" ps --quiet audit-worker)"
  WORKSPHERE_E2E_AUDIT_SERVICE="$("${compose[@]}" ps --quiet audit)"
  export WORKSPHERE_E2E_AUDIT_WORKER WORKSPHERE_E2E_AUDIT_SERVICE
  # CI uses preinstalled browser libraries; local host runs retain the existing path.
  if [[ "${WORKSPHERE_E2E_RUNNER:-host}" == "container" ]]; then
    bash "$script_dir/run-browser-tests.sh"
  else
    npm --prefix "$repo_root/frontend" run test:e2e:run -- --project="${WORKSPHERE_E2E_BROWSER:-chromium}"
  fi
  printf 'Browser verification passed.\n'
fi
