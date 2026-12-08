# CI checks and security gates

The `CI` workflow runs on every pull request and on pushes to `main` or `develop`.
It calls the backend, frontend, container, and security workflows. There are no
path filters, so changes to shared files or documentation cannot leave the
required check pending or accidentally bypass checks. Each child workflow can
also be run manually. Security CI additionally runs every Monday at 05:23 UTC
to catch new advisories without waiting for a code change.

## Tests and reports

| Check | Coverage | Local command |
| --- | --- | --- |
| Backend unit | Payload/query validation, audit event contracts, error handling, and domain import boundaries; no database | `cd backend && npm run test:unit` |
| Backend integration | Auth, employee and audit APIs, private Audit HTTP service, MongoDB persistence/transactions, migrations, numbering, hierarchy, transactional outbox storage, idempotent audit delivery, security controls, OpenAPI contracts, and two-process concurrency | `cd backend && npm run test:integration` |
| Frontend unit/component | API adapters, auth state/forms, employee directory, and audit history using Vitest/Testing Library | `cd frontend && npm run test:ci` |
| Production build | React compilation and ESLint warnings as errors | `cd frontend && CI=true npm run build` |
| Production container smoke | Non-root MongoDB, YAML parsing, backup/restore round trip, readiness, standalone audit worker and private HTTP service, built assets, SPA routes, protected endpoints, and production CSP | `bash .github/scripts/verify-containers.sh` |
| Browser end-to-end/regression | Real frontend/API/MongoDB in separate Chromium, Firefox, and WebKit jobs | `cd frontend && npm run test:e2e` |

Backend test commands discover every top-level `tests/*.test.js` file. The four
pure unit files are explicitly classified; other files, including newly added
tests, default to integration. Tests are partitioned rather than running the same
suite repeatedly under different labels. `npm test` still runs the full backend
suite for local use.

The two-process integration fixture launches independent API workers against one
disposable replica set. It checks reciprocal manager assignments, concurrent
manager deletion/deactivation, guard rollback, shared authentication and operations
rate limits with independent budgets, and expiration before MongoDB TTL cleanup.
Operations regressions also prove throttling and storage failures stop requests
before authentication and health queries. These tests must use separate processes
so an in-memory lock or counter cannot accidentally satisfy the assertions.

Outbox contract tests reject sensitive/unexpected fields and invalid envelopes.
The storage tests use two independent MongoDB clients to verify atomic commit and
rollback with a synthetic business write, concurrent per-resource sequences,
session ownership, duplicate IDs, and persistence after reconnecting. They test
the storage foundation independently of live API behavior.
Consumer tests use independent clients to exercise concurrent duplicate delivery,
conflicting event identities/stream positions, failed initialization and writes,
lost acknowledgments, trusted source matching, and persistence after reconnecting.
Audit API regressions ensure internal delivery metadata stays hidden while legacy
history remains readable. The integration runner discovers the consumer file
automatically; no workflow change is needed to include it.

Live producer regressions compare all employee/authentication envelopes against
immediate history and replay them without extra rows. They inject outbox and
history failures to prove employee/account/session changes and sequence allocation
roll back together; transient transaction errors prove retrying callbacks retain
one committed intent and issue only the committed session's cookies. Reconnect
tests require fresh producer initialization. Independent API processes also
exercise shared-resource event ordering alongside the hierarchy/rate-limit checks.

Worker integration tests use independent clients and killed child processes to
verify atomic claims, stream blocking, expired lease recovery, fencing of late
acknowledgments, bounded retry/backoff, delivery deadlines, and explicit replay.
They cover failures before/after receiver persistence and before/after outbox
acknowledgment, requiring one retained history record. CLI checks cover both
producers without API credentials and graceful SIGTERM. Container smoke verifies
the deployed worker using `node scripts/audit-status.js --check` with production dependencies.
See [the delivery runbook](audit-delivery.md) for command semantics and limits.

Async API regressions prove receiver failures defer history while employee and
session changes commit, outbox failures still roll back, and worker restarts recover
each event once. Health checks cover administrator access, server-clock heartbeat
staleness before TTL cleanup, and retained aggregate backlog/failure state. The
synchronous rollback path keeps its transaction and concurrent-writer coverage.
Audit storage-boundary tests additionally use an authenticated replica set with
Audit-only writer/read-only credentials and a separate business database. They
prove isolation, unchanged query contracts, legacy history, internal-field hiding,
and reconnect/replay behavior without opening the API's default database connection.
Private Audit HTTP tests launch two independent CLI processes with Audit-scoped
credentials and no API signing secret. They check signed service identities,
producer/role permissions, concurrent deduplication, shared request budgets,
unavailable storage, response projections, slow headers, sanitized logs, and
SIGTERM/restart replay. `npm run openapi:check` validates both browser and private
service contracts. Production container smoke starts the same entry point against
a separate disposable database and verifies auth, ingestion, duplicate ACKs, reads,
and shutdown with production dependencies only.
Remote-delivery tests use separately scoped producer/Audit database credentials
and real CLI processes. They verify signed producer calls, validated/bounded ACKs,
outages, lost responses, deadlines, redirects, retry hints, conflicts, competing
workers, crash recovery, and active-request shutdown. Container smoke launches the
actual HTTP worker for both producers against another disposable producer database
and verifies that it creates no local Audit history. Compose/CI also run the real
independent receiver against authenticated private storage, with HTTP delivery/reads.
Query-forwarding tests launch an API and private Audit runtime against separately
scoped databases. They verify compatible filters/pagination, live session and role
checks, API-only identity assertions, no browser credential forwarding or local
history initialization/fallback, dependency outages with continued business writes,
restart recovery, response projections, redirects, decoded-body limits/deadlines,
and cancellation when the browser disconnects. The new test file is discovered by
the existing integration job. History migration tests verify full BSON records,
legacy/delivery identities, immutable source/counters, resumable copies, conflicts,
source changes, startup checkpoints, and reverse-copy rollback. Compose supplies
per-runtime credentials and separate business/HTTP/Audit database networks.
Its gate initializes only a genuinely empty deployment; retained history needs the
explicit offline copy/verification described in [the runbook](audit-cutover.md).
Container checks verify actual HTTP delivery/forwarding and network/database role
isolation, including absence of extra credentials and local history.
Browser regressions stop/restart both the actual worker and receiver, checking
continued business writes, sanitized query failures, and recovered history.
Only the harness supplies `WORKSPHERE_E2E_AUDIT_WORKER` and
`WORKSPHERE_E2E_AUDIT_SERVICE`; the application exposes no process-control endpoint.

The Playwright regression file is tagged `@regression` and checks:

- Immutable generated numbers and no reuse after deletion.
- Missing managers, self-management, reporting cycles, and handling reports
  before deletion or deactivation.
- Escaped employee content and literal search.
- Trusted-Origin enforcement, HttpOnly/SameSite cookie settings, and API
  documentation security headers.

Each browser gets its own disposable Compose project/database and one worker,
which keeps test data and login rate limits isolated. Local runs default to
Chromium; run `WORKSPHERE_E2E_BROWSER=firefox npm run test:e2e` or the corresponding
`webkit` command after installing that browser. CI runs browsers in Microsoft's
`mcr.microsoft.com/playwright:v1.64.0-noble` image, pinned by immutable digest in
`.github/scripts/run-browser-tests.sh`. It already contains browsers and system
libraries, avoiding Ubuntu mirror downloads that can exhaust the job timeout
during `playwright install --with-deps`. Image preparation and `npm ci` each have
a five-minute step limit; the browser matrix and required-check policy remain blocking.
The installed Playwright package must match the image's exact version, and the
runner mounts the repository's pinned Node runtime instead of using bundled Node.
Generated JWT keys and seeded accounts belong only to the test stack, which is cleaned up on
success and failure.

On Linux with a local Docker socket, reproduce CI after `npm ci` and selecting
the `.nvmrc` runtime:

```sh
WORKSPHERE_E2E_RUNNER=container npm run test:e2e
```

The test container runs as the host UID/GID, writes reports into the workspace,
and uses host networking to reach the disposable stack's loopback ports. Its
Docker CLI/socket access supports the trusted test harness's real worker/receiver
stop/restart scenarios; no application signing secret is passed as an environment
variable. The harness removes the browser container and Compose stack on success or failure. Default
local runs continue using host-installed browsers.

Browser coverage also verifies Swagger asset loading in WebKit. The API disables
CSP's HTTPS-upgrade directive for local HTTP development and retains it in
production. Container smoke checks verify that policy in both environments.

Backend jobs upload JUnit and LCOV reports. Frontend jobs upload Vitest JSON,
JUnit, and coverage reports. Playwright uploads HTML/JUnit reports and failure traces,
screenshots, and videos. Reports are retained for 14 days, including failed runs.
Coverage is recorded; no arbitrary coverage target has been added.

The frontend uses Vite for development/production builds and Vitest with jsdom
for unit/component tests. `npm test` runs the frontend suite once;
`npm run test:watch` starts watch mode. `npm run build` first runs ESLint with
zero warnings allowed, including React Hooks dependency checks, then compiles
the app into `frontend/build` for the existing Nginx image. JSX source and tests
use `.jsx`; Vitest collects only `src/**/*.test.{js,jsx}`, keeping Playwright
tests in their separate browser jobs. Test setup installs DOM matchers and
cleans the rendered DOM after every test.

`frontend/index.html` is Vite's entry point; `frontend/public` contains static
assets. The existing `REACT_APP_API_URL` setting still works in local environment
files and as a Docker build argument. Vite defines only this public value in
browser code; it does not expose the entire environment. Development still
listens on port `3000` with `npm start`.

## Security scans

| Scan | Scope | Failure policy |
| --- | --- | --- |
| npm audit | Both complete lockfiles, including test/build dependencies | High/critical advisories or audit/registry errors |
| CodeQL security-extended | Production JavaScript/TypeScript and CI JavaScript helpers | Source security scores of 7 or higher; analysis errors |
| Gitleaks | All reachable Git history with output redacted | Any detected secret or scanner error |
| Repository file policy | Tracked paths against Git ignore rules; environment files and shared npm configuration | Ignored/generated files in Git, real environment files, or npm configuration beyond the exact version policy |
| actionlint | Workflow syntax, expressions, action inputs, and shell steps | Any lint error |
| Trivy configuration | Docker/infrastructure configuration | High/critical misconfigurations or scanner errors |
| Trivy images | Built API/web images and the MongoDB image; OS and application packages | High/critical advisories, including unfixed issues, or scanner errors |

Reports are uploaded even when scans fail. CodeQL publishes results to GitHub's
code scanning view for trusted events. Fork pull requests still run analysis and
the local SARIF gate, but do not attempt an authenticated SARIF upload. CodeQL
works with this public repository; a private repository needs GitHub Code
Security enabled. Scanning jobs receive only the permissions they need, and
checkout does not leave Git credentials available to subsequent commands.

Dependency audits print severity counts, blocking packages, and advisory links
in the job log, then return the original npm audit exit status. The complete
JSON report is still uploaded as `dependency-audit-backend` or
`dependency-audit-frontend`. An audit failure is not a failure to create the
report directory. Registry/command errors and invalid reports also fail the job.

Trivy configuration and image jobs also render their saved JSON reports as
tables in the job log before returning the scanner's original exit status. The
JSON artifacts retain full details; scanner/report errors still block CI.

Secret scanning also prints only each finding's file, line, rule, and original
commit, then retains the scanner's failing exit status. Match/Secret fields and
source excerpts are never printed. The exact invalid API-key placeholder in
`backend/tests/audit-query-forwarding.test.js` is allowlisted only in that file;
it is a rejection-test fixture already present in Git history. Other values in
the file remain scanned. Fixing a full-history false positive requires the
reviewed exact fixture exception, not just editing its latest source occurrence.

The workflow uses commit-pinned GitHub Actions. CLI security tools are downloaded
from their official release URLs and verified against the checked-in SHA-256
hashes in `.github/security/tools.json`; no unpinned install script is executed.
Dependabot checks npm, Docker, and GitHub Actions dependencies weekly. Review
tool version/checksum updates together. `.gitleaks.toml` allows only the exact
public fixture values in their specific test files; it does not exempt whole
directories from secret scanning.

The repository file check also catches ignored files that were previously
tracked or force-added; `.gitignore` alone cannot remove them from Git. Only the
two reviewed `.env.example` templates may be tracked, with placeholders and
local URLs. Shared `.npmrc` files may contain only `save-exact=true`; registry
credentials stay in untracked local/user configuration. Environment files,
private keys, cloud credentials, database backups, employee exports/uploads,
generated builds/reports, and editor state are excluded by the ignore rules.

Before committing, run `git diff --cached --name-only` and
`node .github/scripts/check-repository-files.mjs` from the repository root.
The script checks the Git index; stage the intended files before running it.
Use the pinned Gitleaks tool to scan changed content with `--redact=100` as well.
CI rejects violations after a commit; these checks do not install a local hook
or prevent someone from forcing files into Git.

## Stable version pins

All workflows use the explicit `ubuntu-24.04` runner release. Node.js is pinned
to `26.10.0` in `.nvmrc`; the Node Docker build/runtime variants, Nginx `1.30.7`
(the [stable release](https://nginx.org/en/download.html)), and MongoDB `7.0.45`
also have immutable image digests. Compose and the MongoDB security job build
the same patched image from `containers/mongo/Dockerfile`. All image scan jobs
build directly from their Docker contexts, so they need neither local
environment files nor runtime JWT credentials.

Direct npm dependencies use exact versions with committed lockfiles.
Both projects set `save-exact=true` so future installs preserve this policy.
Frontend tooling pins Vite `8.3.4`, React plugin `6.1.2`, Vitest and its V8
coverage provider `5.0.4`, jsdom `30.1.2`, ESLint `10.12.0`, and the React lint
plugin `5.26.5`. Release versions,
integrities, engines, and peer compatibility were checked against the official
npm registry before updating the lockfile.
Use `npm ci` and `npx --no-install` for project tools. External Actions retain
their full commit hashes and exact release annotations; scanner versions and
checksums stay in `.github/security/tools.json`. Update pins through reviewed
changes, including security fixes. The repository instructions in `AGENTS.md`
record this policy for future work.

GitHub maintains the software on hosted runners within each OS release;
`ubuntu-24.04` fixes the OS selection, not every preinstalled utility version.

## Existing security findings

The security gates deliberately report pre-existing findings. The frontend's
React Scripts/Jest/Webpack toolchain brought in high-severity advisories,
including dependencies without patched releases. It has been replaced with
Vite/Vitest, retaining the existing tests and production container contract.
The former frontend overrides are removed with the dependency tree they
patched. The backend still pins `proxy-addr` to `2.0.8` through an exact override
to resolve its [critical advisory](https://github.com/advisories/GHSA-jqcg-44mw-7w3h).
Continue scanning the complete lockfiles, including build/test dependencies;
new advisories must fail CI until reviewed and remediated.
The migrated frontend lockfile initially reported zero vulnerabilities across
runtime, lint, build, and test dependencies. The December 7 security review clears
all high/critical dependency findings; five moderate frontend lint-tool findings
through minimatch remain for a coordinated ESLint/tooling update. They remain
visible in the complete audit report and are below the current blocking threshold.
These automated scans complement the auth/authorization/CSRF regression tests;
they do not replace a manual security review or authenticated penetration test.

The backend and frontend toolchains' transitive `follow-redirects` dependency is
locked to `1.16.3`. This compatible release fixes credential-header disclosure issues
in [GHSA-q3jh-wrc6-jgq8](https://github.com/advisories/GHSA-q3jh-wrc6-jgq8) and
[GHSA-8r9p-f939-6h3c](https://github.com/advisories/GHSA-8r9p-f939-6h3c), plus
[GHSA-mrwp-f3q8-3g9p](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p).
The version and integrity hash were verified against the official npm registry;
the complete lockfile audit remains blocking, including development dependencies.

The API pins Mongoose `8.24.10` for the inherited-property, sanitizeFilter, and
sanitizeProjection advisories (`CVE-2026-125117`, `CVE-2026-125119`, and
`CVE-2026-142596`). The exact `body-parser=2.4.0` override patches the decompression
error denial of service (`CVE-2026-111181`) while retaining Express 5's supported
dependency range. Both versions and their integrity hashes were verified against
the official npm registry before regenerating the lockfile. Backend/OpenAPI and
private-service regressions cover the updated parser/storage dependencies.
Compatible toolchain lockfile updates also patch Undici (`8.14.1`), backend
fast-uri (`3.1.9`), and frontend cross-spawn (`7.1.2`). React Router DOM is pinned
to `7.18.5` for its route-manifest/deserializer advisories. Direct dependencies
remain exact, and upstream compatibility ranges stay in lockfile metadata.

Runtime image gates scan OS packages and installed application dependencies,
including unfixed advisories. Findings are remediated in the deployed image.
The API installs production
dependencies in a separate Docker build stage and removes npm/npx from the
final Node runtime. This removes the unused package manager's vulnerable
`brace-expansion`, `http-cache-semantics`, and `undici` dependency copies from the
deployed filesystem. Application dependencies and the pinned Node runtime are
still scanned, including unfixed advisories. Container smoke checks also require
the API to run without root and reject images that expose npm/npx commands.
Run operational scripts directly with `node scripts/<script>.js` inside the
API container; install and audit dependencies in local/CI build environments.

The frontend's former `DS-0002` finding
is resolved: Nginx runs as its existing `nginx` user, writes its PID in `/tmp`,
and listens on container port `8080`. Compose port mappings, health checks, and
smoke checks use that port. Container verification also checks that both the
configured runtime user and Nginx master process have non-zero user IDs.

Both Alpine runtimes install exact releases of BusyBox (`1.37.0-r32`),
OpenSSL libraries (`3.5.10-r0`), musl (`1.2.6-r3`), and zlib (`1.4-r0`), including
their shipped companion packages. These patch the image findings for
`CVE-2026-140044`, `CVE-2026-107494`, `CVE-2026-124709`, `CVE-2026-107891`, and
`CVE-2026-85091`. Availability is verified against Alpine's official signed 3.24
indexes during fresh builds; base image digests remain pinned.

The Nginx runtime uses the officially verified `1.30.7-alpine3.24` tag and its
immutable manifest digest for the Nginx critical/high findings. It additionally
pins brotli-libs (`1.2.1-r0`), curl/libcurl (`8.23.0-r0`), libxml2 (`2.13.9-r5`),
and libxslt (`1.1.43-r4`) to patch the remaining image libraries. It also retains
exact releases of `libexpat=2.11.0-r0`, `libx11=1.8.14-r0`, `pcre2=10.49-r0`, and
`tiff=4.7.2-r0`. These address `CVE-2026-93990`, `CVE-2026-88806`,
`CVE-2026-103111`, and `CVE-2026-4775` respectively. The
Nginx image tag/digest stays pinned; package versions were verified against its
official Alpine release repositories. Review these pins with future image and
security updates. Full image scanning remains blocking for high/critical
findings, including unfixed advisories.

Alpine's release repositories replace superseded packages. The former
libexpat pins (`2.8.5-r0`, then `2.9.0-r0`) disappeared as newer releases were
published, causing fresh builds to fail while local builds reused successful layers.
When reviewing package pin changes, verify availability against the base image's
signed Alpine indexes and build the frontend with `docker build --pull --no-cache
--build-arg CI=true --build-arg REACT_APP_API_URL=http://localhost:5000/api/v1
frontend` before running container/browser checks. Keep versions exact; do not
remove security patches or loosen the scan gate to make a build pass.
The same fresh-image review found the bundled `libx11=1.8.13-r0` vulnerability;
its patched version was confirmed in [Alpine's security database](https://secdb.alpinelinux.org/v3.24/main.json)
and signed release index before updating the exact pin.

MongoDB stays on the 7.0 release line, using the official `7.0.45-jammy` image
as its checksum-pinned base. Its bundled helper components are patched too:
OpenSSL `libssl3=3.0.2-0ubuntu1.31`, compatible `js-yaml 3.15.2`, and `gosu 1.19`
plus database tools `100.19.1` rebuilt with Go `1.26.10`. Database tools also use
`golang.org/x/net v0.62.0`. Source archives and the Go builder have fixed
checksums/digests; module downloads are checked against upstream Go checksums.
The database tools retain the upstream Kerberos build tags. Build dependencies
and source archives stay in the builder stage.

The MongoDB runtime also pins `apt` and `libapt-pkg6.0` to
`2.4.15ubuntu0.1` for [CVE-2026-109518](https://ubuntu.com/security/CVE-2026-109518)
and `libbrotli1` to `1.0.9-2ubuntu0.1` for
[CVE-2026-111497](https://ubuntu.com/security/CVE-2026-111497). Availability is
verified in the pinned base image after refreshing Ubuntu's signed Jammy indexes.
APT retries are disabled while installing the APT fix because the old client's
hard-link vulnerability requires retries. The retained package manager is patched
alongside its runtime libraries, with exact releases rather than a blanket upgrade.

`x/net v0.62.0` addresses
[CVE-2026-78661 / GO-2026-6860](https://pkg.go.dev/vuln/GO-2026-6860). The version,
Go compatibility, and module/archive checksums were verified with the official Go
proxy and checksum database. All eight database tools are rebuilt; the build checks
each binary's embedded `x/net` version before copying it into the runtime. A source
or checksum edit alone does not establish which version a shipped executable uses.
Trivy still scans every shipped binary, and the disposable container checks exercise
the tools and a real backup/restore round trip.

Ubuntu's signed Jammy indexes also replace superseded security packages: the
former `libssl3=3.0.2-0ubuntu1.30` pin no longer resolves. The replacement was
verified with `apt-cache policy` inside the checksum-pinned MongoDB base after
`apt-get update`. Keep it exact and validate the complete disposable stack;
a successful standalone web build cannot detect a later MongoDB build failure.

Go `1.26.10` fixes the embedded `crypto/x509` vulnerability
[`CVE-2026-111943` / `GO-2026-6809`](https://pkg.go.dev/vuln/GO-2026-6809).
The exact Bookworm builder release and immutable digest are verified against
Docker's official Go repository. All eight database tools and `gosu` must be
rebuilt; runtime OS package updates alone cannot replace their embedded standard
library. Container verification checks each shipped binary's reported Go version
as well as backup/restore behavior. Trivy's available-version notice is informational;
the high/critical vulnerability findings determine this CI failure.

The runtime uses the existing `mongodb` UID/GID `999`, with the upstream
entrypoint, `mongosh`, database tools, replica-set setup, and named volume.
The shell has a writable home at `/home/mongodb` so caches previously created
by root inside an older database volume do not cause permission warnings.
Container verification checks non-root execution, YAML parsing, all tool
executables, and a synthetic dump/restore round trip inside its disposable
database. Existing application data volumes are not used by verification.

## Require checks before merging

In GitHub branch protection or a ruleset, make **Required CI checks** a required
status check. It succeeds only when all four called workflows succeed. A failed,
cancelled, or skipped dependency fails the combined gate. This repository change
defines the gate; branch protection is a separate GitHub setting.

The final gate prints each called workflow's result and writes a summary with
links to the current run's jobs and artifacts. `security: failure` means at least
one security job failed; open that job's first failed step for the scanner error
or finding. A passing build/browser suite does not override a failed audit or
scan. Rerunning an existing GitHub run uses its original commit; local fixes
must be committed and pushed before a new run can include them.

No production credentials or deployment are required for these workflows. The
security scans are blocking, so discovering an existing vulnerability can cause
CI to fail even when every application test passes.

References: [Playwright CI](https://playwright.dev/docs/ci),
[Vite environment settings](https://vite.dev/guide/env-and-mode),
[Vitest migration](https://vitest.dev/guide/migration/),
[CodeQL setup](https://docs.github.com/en/code-security/code-scanning/creating-an-advanced-setup-for-code-scanning/configuring-an-advanced-setup-for-code-scanning),
[Trivy 0.75.0](https://github.com/aquasecurity/trivy/tree/v0.75.0/docs), and
[Gitleaks](https://github.com/gitleaks/gitleaks).
