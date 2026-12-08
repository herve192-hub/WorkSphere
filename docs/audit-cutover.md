# Private Audit deployment and retained-history cutover

Compose runs a private Audit HTTP service, authenticated Audit MongoDB replica set,
HTTP delivery worker, and forwarding API. Business MongoDB and its existing
`worksphere-data` volume remain in place. Audit has its own `worksphere-audit-data`
volume. Neither database publishes a host port. The business, Audit HTTP, and Audit
database networks are separate; only the maintenance client can reach both stores.

The API receives its browser signing secret and one Audit query key. The worker
receives only the two producer keys. Audit receives the three service keys and its
Audit-only database credential. Runtime and migration database users have
`readWrite` on `worksphere_audit` alone; they have no administrator privileges.
The migration client uses a separate credential, never the runtime password.
Local single-node replica sets and private HTTP are development/CI topology;
production needs secured business storage, TLS, resilient replica sets, backups,
and injected secrets appropriate to its deployment boundary.

## Fresh setup

From the repository root, select `.nvmrc`, install with `npm ci` in each app, then:

```sh
node backend/scripts/create-compose-env.js
docker compose --env-file backend/.env up --build --wait
```

The helper creates only a new `backend/.env`, with mode `0600` and distinct random
48-byte hex secrets. It never prints secrets or overwrites an existing file.
Keep this untracked file securely with the retained volumes. Existing deployments
must preserve their JWT/database settings and add the new fields from the shared
template, generating each new secret independently with `openssl rand -hex 48`.
Do not regenerate credentials when reusing an initialized Audit volume.

The `audit-cutover-check` service automatically initializes a checkpoint only when
both history collections, producer audit intent/counters, and the destination
checkpoint are absent/empty. It
never auto-copies retained history or replaces an old checkpoint with emptiness.
Audit, API, and worker start only after the check succeeds. Existing history
instead produces `AUDIT_MIGRATION_REQUIRED` and blocks activation until the offline
procedure below verifies it. Normal restarts verify the frozen source against its
checkpoint and retained destination records; later Audit events may coexist.

## Existing history: offline forward migration

This procedure requires a maintenance window. Stop **all** API replicas, local and
remote workers, Audit receivers, manual writers, and migrations that can write
either history store. `--quiesced` is an operator assertion, not a distributed lock.
The tool detects source changes during copying, but cannot make two independent
databases atomic or replace stopping external writers.

Use the same Compose project name and original business volume as before. Preserve
the existing environment file, then configure its additional independent secrets.
Take verified, access-controlled backups of both database volumes outside Git.
Prove backup restoration in a disposable environment before proceeding. Never use
`down --volumes`, delete history, clear outboxes, or reset counters as a shortcut.

```sh
compose=(docker compose --env-file backend/.env)
"${compose[@]}" stop api audit-worker audit
"${compose[@]}" up --detach --wait --build mongo audit-mongo
"${compose[@]}" build audit-cutover-check
"${compose[@]}" run --rm --no-deps audit-cutover-check node scripts/migrate-audit-history.js --dry-run
"${compose[@]}" run --rm --no-deps audit-cutover-check node scripts/migrate-audit-history.js --apply --quiesced
"${compose[@]}" run --rm --no-deps audit-cutover-check node scripts/migrate-audit-history.js --verify
"${compose[@]}" up --detach --wait --build
```

Outside Compose, explicitly set `AUDIT_LEGACY_MONGO_URI` and
`AUDIT_MIGRATION_MONGO_URI`, including their database names, then use
`npm run migrate:audit-history -- ...` from `backend/`. There is no fallback to
application or runtime database credentials. Default/dry-run and `--verify` never
write data or indexes. `--verify` exits unsuccessfully without a matching checkpoint.
`--check --bootstrap-empty` is the narrowly scoped empty-deployment initializer.

The copy streams full BSON records, retaining `_id`, occurrence time, null actors,
legacy/private fields, numeric types, all delivery IDs, sequences, and fingerprints.
It writes with majority durability and builds the existing query/unique delivery
indexes in the destination. A matching existing record is skipped. A different
record with the same history ID or reused delivery/stream identity stops the copy;
the tool never overwrites or resolves a conflict by deleting history.

Verification compares canonical full-document hashes, not just counts. It checks
the source manifest before/after copying and every retained destination record
before writing a checkpoint. Outboxes, sequence counters, worker state, and the
legacy source collection remain unchanged. New receiver IDs are never allocated
for copied records. Delivered outbox `auditId` references remain valid, and a
replayed envelope deduplicates against its original history ID.
The gate also verifies delivered producer receipts against destination IDs and
fingerprints, rejects history TTLs/missing deduplication indexes, and refuses an
empty replacement volume when producer state proves an earlier deployment existed.

An interruption retains copied rows without a prematurely ready checkpoint.
Keep writers stopped and rerun the inspection/apply/verify sequence. If the source
changed or a conflict appears, keep activation blocked and investigate using the
backups; automatic reconciliation would invent an authority rule for retained
history. Output contains counts and digests only, with sanitized failures. Do not
commit reports, database exports, or credentials.

After activation, check readiness and administrator-only `/api/v1/operations/audit`,
query representative legacy/anonymous events through `/api/v1/audit`, and check
new employee/auth activity. History remains eventually consistent; receiver outages
preserve business writes and durable intent. Repair the receiver/configuration and
explicitly replay exhausted failed heads using the existing delivery runbook.

## Offline rollback

Restarting local transport alone would hide history created after cutover. First
stop every API, worker, and receiver, preserve both volumes/secrets, and take fresh
verified backups. Keep both databases running. Copy in the reverse direction:

```sh
compose=(docker compose --env-file backend/.env)
"${compose[@]}" stop api audit-worker audit
"${compose[@]}" run --rm --no-deps audit-cutover-check node scripts/migrate-audit-history.js --rollback --dry-run
"${compose[@]}" run --rm --no-deps audit-cutover-check node scripts/migrate-audit-history.js --rollback --apply --quiesced
"${compose[@]}" run --rm --no-deps audit-cutover-check node scripts/migrate-audit-history.js --rollback --verify
docker compose --env-file backend/.env -f docker-compose.yml -f docker-compose.audit-rollback.yml up --detach --wait api audit-worker web mongo
```

The reverse copy preserves all post-cutover history/deduplication identities in the
legacy database. The rollback override selects local reads and local async worker
delivery, removes private-service startup dependencies, and retains the private
Audit volume. It deliberately keeps async business intent; cross-service sync
transactions do not exist. Confirm old/new history and recovery of remaining
producer intent before ending maintenance. Re-entering the private deployment
requires the forward inspection/apply/verify procedure again, with writers stopped.

## Credential and replica-key lifecycle

Audit database users are initialized only on a fresh volume. Editing environment
passwords does not rotate retained users; it causes authentication/readiness failure.
Perform coordinated authenticated user rotation and restart consumers, preserving
the credentials needed to recover backups. The replica key is created privately
inside the Audit volume. A changed environment key is rejected on restart; use a
documented database maintenance rotation rather than deleting the key or volume.
Service-key rotation still requires coordinated caller/receiver configuration and
restart because the current token contract has no overlapping-key window.

## Verification evidence

`audit-history-migration.test.js` uses authenticated source-reader and destination
maintenance credentials. It covers exact BSON/legacy retention, checkpoints,
interrupted copies, changing sources, conflicts, counter/outbox preservation,
reverse copy, and replay. Container smoke exercises the actual deployed HTTP
path and a real cross-replica-set retained-history forward/reverse copy before
starting application writers. It verifies startup refusal before migration,
BSON/ID preservation, and duplicate replay in both directions. It also checks the
worker/query path, role/network isolation, and absence of new local history or excess
credentials. Browser regressions stop/restart the actual worker and private Audit
service while checking continued business writes and recovered, deduplicated history.
