#!/usr/bin/env bash
set -euo pipefail

# Hex secrets keep Compose-built MongoDB URIs unambiguous without URL escaping.
declare -A worksphere_seen_secrets=()
for worksphere_name in MONGO_INITDB_ROOT_PASSWORD AUDIT_DB_PASSWORD AUDIT_MIGRATION_PASSWORD AUDIT_DB_REPLICA_KEY; do
  worksphere_value="${!worksphere_name:-}"
  if [[ ! "$worksphere_value" =~ ^[a-f0-9]{64,128}$ ]]; then
    printf 'Audit database credentials require random hex secrets of 64-128 characters.\n' >&2
    exit 1
  fi
  if [[ -n "${worksphere_seen_secrets[$worksphere_value]:-}" ]]; then
    printf 'Audit database credentials must be distinct.\n' >&2
    exit 1
  fi
  worksphere_seen_secrets[$worksphere_value]=1
done
umask 077
worksphere_key=/data/db/audit-replica.key
if [[ -e "$worksphere_key" ]]; then
  if [[ "$(cat "$worksphere_key")" != "$AUDIT_DB_REPLICA_KEY" ]]; then
    printf 'Audit replica key differs from the retained volume; follow the rotation runbook.\n' >&2
    exit 1
  fi
else
  printf '%s' "$AUDIT_DB_REPLICA_KEY" > "$worksphere_key"
fi
chmod 600 "$worksphere_key"
# The upstream entrypoint initializes users only for a fresh volume. Retained
# credentials/history are never reset by changing the environment on restart.
exec /usr/local/bin/docker-entrypoint.sh mongod --replSet audit-rs --bind_ip_all --keyFile "$worksphere_key"
