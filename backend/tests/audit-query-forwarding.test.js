const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { gzipSync } = require("node:zlib");
const { spawn, spawnSync, fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoClient, ObjectId } = mongoose.mongo;
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { createAuditReader } = require("../src/modules/audit");
const { createAuditHttpReader } = require("../src/modules/audit/httpReader");
const { loadAuditQueryConfig } = require("../src/config/auditQuery");
const { ISSUER, AUDIENCE } = require("../src/contracts/auditService");
const { loadContract, assertResponse } = require("./helpers/contract");

const backend = path.resolve(__dirname, "..");
const businessName = "query_business", auditName = "query_audit";
const origin = "http://localhost:3000", password = "query fixture passphrase";
const keys = Object.fromEntries(["employees", "identity", "api", "browser"].map((name) => [name, randomBytes(32).toString("hex")]));
const passwords = Object.fromEntries(["root", "business", "audit"].map((name) => [name, randomBytes(32).toString("hex")]));
const actors = Object.fromEntries(["ADMIN", "HR_MANAGER", "EMPLOYEE"].map((role) => [role, new ObjectId()]));
const resourceId = new ObjectId(), eventIds = [new ObjectId(), new ObjectId(), new ObjectId()];
const children = new Set(), cookies = {};
const seen = [];
let mongo, root, business, audit, service, apiProcess, apiUrl, proxy, proxyUrl, handler, passwordHash;

const jsonValue = (value) => JSON.parse(JSON.stringify(value));
const json = (res, status, body, headers = {}) => res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
function uri(user, database) {
  const url = new URL(mongo.getUri(database));
  url.username = user; url.password = passwords[user]; url.searchParams.set("authSource", "admin");
  return url.href;
}
async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  if (!server) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
async function withServer(callback, run) {
  const server = http.createServer(callback);
  try { return await run(await listen(server)); } finally { await close(server); }
}
async function stop(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode) { children.delete(child); return; }
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 16000);
  child.kill(signal);
  try { await exited; } finally { clearTimeout(timer); children.delete(child); }
}
async function ready(child, event, accept) {
  children.add(child); child.output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { child.output = (child.output + chunk).slice(-40000); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Query fixture startup timeout")), 20000);
    const finish = (error) => { clearTimeout(timer); error ? reject(error) : resolve(); };
    child.once("error", finish);
    child.once("exit", () => finish(new Error("Query fixture exited before readiness")));
    child.on(event, (value) => {
      if (accept(value)) finish();
    });
  });
  return child;
}
async function startService(port = 0) {
  const child = spawn(process.execPath, ["scripts/audit-service.js"], { cwd: backend, env: {
    ...process.env, JWT_ACCESS_SECRET: "", AUDIT_MONGO_URI: uri("audit", auditName), AUDIT_SERVICE_KEYS: JSON.stringify({
      employees: keys.employees, identity: keys.identity, api: keys.api }), AUDIT_HOST: "127.0.0.1", AUDIT_PORT: String(port),
  }, stdio: ["ignore", "pipe", "pipe"] });
  // Reuse readiness handling for both a pipe-based service and an IPC API fixture.
  child.stdout.on("data", (chunk) => {
    child.lines = (child.lines || "") + chunk;
    const lines = child.lines.split("\n"); child.lines = lines.pop();
    for (const line of lines) { try { child.emit("ready-log", JSON.parse(line)); } catch {} }
  });
  await ready(child, "ready-log", (entry) => {
    if (entry.message !== "audit_service_ready") return false;
    child.endpoint = `http://127.0.0.1:${entry.port}`; return true;
  });
  return child;
}
async function api(route = "/audit", role = "ADMIN", options = {}) {
  const response = await fetch(apiUrl + "/api/v1" + route, { ...options, headers: {
    ...(role ? { Cookie: cookies[role] } : {}), "X-Request-Id": "query-forwarding-test", ...options.headers,
  }, signal: AbortSignal.timeout(12000) });
  return { status: response.status, body: await response.json(), headers: response.headers };
}
function event(index = 0) {
  return { _id: eventIds[index], action: "EMPLOYEE_UPDATED",
    actor: { id: actors.ADMIN, firstName: "Jamie", lastName: "Morgan", email: "admin@example.com", role: "ADMIN" },
    resource: { type: "EMPLOYEE", id: resourceId, label: "EMP-000001 .*" },
    changes: [{ field: "department", before: "Engineering", after: "Platform" }], requestId: "historical-request",
    occurredAt: new Date(index < 2 ? "2026-01-01T23:59:59.999Z" : "2026-01-02T00:00:00.000Z") };
}
const context = { actorId: actors.ADMIN.toHexString(), role: "ADMIN", requestId: "query-forwarding-test" };

before(async () => {
  await loadContract(); passwordHash = await bcrypt.hash(password, 12);
  // Real authentication is required to prove the API cannot read Audit's DB and
  // the private receiver cannot look up business sessions to authorize queries.
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, auth: { enable: true,
    customRootName: "root", customRootPwd: passwords.root, keyfileContent: randomBytes(32).toString("hex") } } });
  root = new MongoClient(uri("root", "admin")); await root.connect();
  for (const [user, database] of [["business", businessName], ["audit", auditName]])
    await root.db("admin").command({ createUser: user, pwd: passwords[user], roles: [{ role: "readWrite", db: database }] });
  business = new MongoClient(uri("business", businessName)); audit = new MongoClient(uri("audit", auditName));
  await Promise.all([business.connect(), audit.connect()]);
  service = await startService();
  proxy = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    Promise.resolve().then(async () => {
      if (handler) return handler(req, res);
      const response = await fetch(service.endpoint + req.url, { headers: {
        Authorization: req.headers.authorization, "X-Request-Id": req.headers["x-request-id"],
      }, signal: AbortSignal.timeout(10000) });
      res.writeHead(response.status, { "Content-Type": response.headers.get("content-type") });
      res.end(Buffer.from(await response.arrayBuffer()));
    }).catch(() => res.destroy());
  });
  proxyUrl = await listen(proxy);
  apiProcess = fork(path.join(__dirname, "helpers/api-process.cjs"), [], { env: { ...process.env,
    JWT_ACCESS_SECRET: keys.browser, CLIENT_ORIGIN: origin, MONGO_URI: uri("business", businessName),
    AUDIT_DELIVERY_MODE: "async", AUDIT_QUERY_TRANSPORT: "http", AUDIT_SERVICE_URL: proxyUrl, AUDIT_API_KEY: keys.api,
    // These credentials belong only to the separate service/worker processes.
    AUDIT_MONGO_URI: "", AUDIT_SERVICE_KEYS: "", AUDIT_EMPLOYEES_KEY: "", AUDIT_IDENTITY_KEY: "",
  }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  await ready(apiProcess, "message", ({ port }) => { apiUrl = `http://127.0.0.1:${port}`; return true; });
});
beforeEach(async () => {
  handler = undefined; seen.length = 0;
  for (const name of ["accounts", "sessions", "authratelimits", "identity_audit_outbox", "identity_audit_sequences", "users", "employee_audit_outbox", "employee_audit_sequences"])
    await business.db().collection(name).deleteMany({});
  await audit.db().collection("auditevents").deleteMany({});
  await audit.db().collection("audit_request_budgets").deleteMany({});
  await audit.db().collection("auditevents").insertMany([event(0), event(1), { ...event(2), actor: null }]);
  for (const role of Object.keys(actors)) {
    const email = `${role.toLowerCase()}@example.com`;
    await business.db().collection("accounts").insertOne({ _id: actors[role], firstName: "Jamie", lastName: "Morgan", email, role, passwordHash });
    const login = await api("/auth/login", null, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
    assert.equal(login.status, 200);
    cookies[role] = login.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
  }
  assert.equal(mongoose.connection.readyState, 0);
});
after(async () => {
  await Promise.all([...children].map((child) => stop(child)));
  await close(proxy);
  await Promise.all([business?.close(), audit?.close(), root?.close()]);
  if (mongo) await mongo.stop();
});

test("query configuration is opt-in and rejects invalid URLs, secrets, and sync mode before database access", () => {
  assert.deepEqual(loadAuditQueryConfig({}), { transport: "local" });
  const valid = { AUDIT_QUERY_TRANSPORT: "http", AUDIT_SERVICE_URL: proxyUrl, AUDIT_API_KEY: keys.api, JWT_ACCESS_SECRET: keys.browser };
  assert.equal(loadAuditQueryConfig(valid).url, proxyUrl);
  for (const overrides of [{ AUDIT_QUERY_TRANSPORT: "" }, { AUDIT_QUERY_TRANSPORT: "remote" },
    { AUDIT_SERVICE_URL: undefined }, { AUDIT_SERVICE_URL: "ftp://127.0.0.1" },
    { AUDIT_SERVICE_URL: "http://user:never-log-password@127.0.0.1" }, { AUDIT_SERVICE_URL: `${proxyUrl}/internal` },
    { AUDIT_SERVICE_URL: `${proxyUrl}?secret=never-log` }, { AUDIT_SERVICE_URL: `${proxyUrl}#fragment` },
    { AUDIT_API_KEY: undefined }, { AUDIT_API_KEY: "short" }, { AUDIT_API_KEY: "replace-with-an-api-secret-at-least-32-bytes" },
    { AUDIT_API_KEY: keys.browser }, { AUDIT_EMPLOYEES_KEY: keys.api }, { AUDIT_IDENTITY_KEY: keys.api }, { AUDIT_DELIVERY_MODE: "sync" }])
    assert.throws(() => loadAuditQueryConfig({ ...valid, ...overrides }));
  const invalid = spawnSync(process.execPath, ["-e", "require('./src/config/env')"], { cwd: backend,
    env: { ...process.env, ...valid, AUDIT_SERVICE_URL: "http://never-log-user:never-log-password@127.0.0.1", MONGO_URI: "mongodb://127.0.0.1:1/private" },
    encoding: "utf8", timeout: 5000 });
  assert.equal(invalid.status, 1); assert.doesNotMatch(invalid.stdout + invalid.stderr, /never-log|mongodb:\/\//);
  assert.equal(seen.length, 0);
});

test("real forwarded reads preserve filters, inclusive dates, ordering, pagination, legacy/null actors, and detail errors", async () => {
  const local = createAuditReader(audit.db());
  const queries = [{}, { action: "EMPLOYEE_UPDATED", actorId: actors.ADMIN.toHexString().toUpperCase(), resourceId: resourceId.toHexString(),
    resourceType: "EMPLOYEE", from: "2026-01-01", to: "2026-01-01", search: ".*", limit: "1" },
  { from: "2026-01-01", to: "2026-01-01", page: "2", limit: "1" }, { search: "^.*$" }, { page: "10" }];
  for (const role of ["ADMIN", "HR_MANAGER"]) {
    for (const query of queries) {
      const result = await api(`/audit?${new URLSearchParams(query)}`, role);
      assert.equal(result.status, 200); assert.deepEqual(result.body, jsonValue(await local.listEvents(query)));
      assert.equal(result.headers.get("cache-control"), "no-store");
      assertResponse(result, "/api/v1/audit", "get");
    }
    for (const id of eventIds) {
      const result = await api(`/audit/${id.toHexString().toUpperCase()}`, role);
      assert.equal(result.status, 200); assert.deepEqual(result.body, { data: jsonValue(await local.getEvent(id.toHexString())) });
      assertResponse(result, "/api/v1/audit/{id}", "get");
    }
  }
  const missing = await api(`/audit/${new ObjectId()}`);
  assert.equal(missing.status, 404); assert.equal(missing.body.error.code, "AUDIT_NOT_FOUND");
  assert.equal(missing.body.requestId, "query-forwarding-test"); assertResponse(missing, "/api/v1/audit/{id}", "get");
});

test("only current live browser identities become short-lived API assertions; cookies and caller headers stay at the API", async () => {
  assert.equal((await api("/audit", "HR_MANAGER", { headers: { Authorization: "Bearer never-forward-this", "X-Role": "ADMIN", "X-Actor-Id": actors.ADMIN.toHexString() } })).status, 200);
  const outbound = seen.at(-1);
  assert.equal(outbound.headers.cookie, undefined); assert.equal(outbound.headers["x-role"], undefined);
  assert.equal(outbound.headers["x-actor-id"], undefined); assert.equal(outbound.headers["x-request-id"], "query-forwarding-test");
  const claims = jwt.verify(outbound.headers.authorization.slice(7), keys.api, { algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE, subject: "api" });
  assert.equal(claims.actorId, actors.HR_MANAGER.toHexString()); assert.equal(claims.role, "HR_MANAGER");
  assert.equal(claims.exp - claims.iat, 60);
  await business.db().collection("accounts").updateOne({ _id: actors.ADMIN }, { $set: { role: "HR_MANAGER" } });
  assert.equal((await api()).status, 200);
  assert.equal(jwt.verify(seen.at(-1).headers.authorization.slice(7), keys.api).role, "HR_MANAGER");
  seen.length = 0;
  for (const route of ["/audit", `/audit/${eventIds[0]}`]) {
    assert.equal((await api(route, null)).status, 401);
    assert.equal((await api(route, "EMPLOYEE")).status, 403);
    await business.db().collection("accounts").updateOne({ _id: actors.ADMIN }, { $set: { role: "EMPLOYEE" } });
    assert.equal((await api(route)).status, 403);
    await business.db().collection("accounts").updateOne({ _id: actors.ADMIN }, { $set: { role: "ADMIN" } });
  }
  await business.db().collection("sessions").updateMany({ account: actors.ADMIN }, { $set: { expiresAt: new Date(0) } });
  assert.equal((await api()).status, 401);
  await business.db().collection("sessions").deleteMany({ account: actors.HR_MANAGER });
  assert.equal((await api("/audit", "HR_MANAGER")).status, 401);
  assert.equal(seen.length, 0);
});

test("malformed browser queries/IDs never reach Audit and browser mutations cannot invoke private ingestion", async () => {
  for (const query of ["unknown=true", "page=0", "limit=101", "limit=1&limit=2", "actorId=invalid", "resourceId=invalid",
    "action=not-an-action", "from=2026-02-31", "from=2030-01-01&to=2020-01-01", `search=${"x".repeat(255)}`]) {
    const response = await api(`/audit?${query}`);
    assert.equal(response.status, 400, query); assert.equal(response.body.error.code, "VALIDATION_ERROR");
  }
  assert.equal((await api("/audit/bad-id")).body.error.code, "INVALID_AUDIT_ID");
  for (const method of ["POST", "PATCH", "DELETE"])
    assert.equal((await api("/audit", "ADMIN", { method, headers: { Origin: origin } })).status, 404);
  assert.equal(seen.length, 0);
});

test("forwarding owns no Audit database access or local history, and outages preserve writes and recover after restart", async () => {
  assert.equal((await api()).status, 200);
  assert.deepEqual(await business.db().listCollections({ name: "auditevents" }).toArray(), []);
  await assert.rejects(business.db(auditName).collection("auditevents").findOne(), { code: 13 });
  await assert.rejects(audit.db(businessName).collection("sessions").findOne(), { code: 13 });
  // A stale local history row must never become an outage fallback.
  await business.db().collection("auditevents").insertOne({ _id: eventIds[0], privateNote: "never-return-local-history" });
  const port = Number(new URL(service.endpoint).port);
  await stop(service);
  try {
    for (const route of ["/audit", `/audit/${eventIds[0]}`]) {
      const result = await api(route); assert.equal(result.status, 503); assertResponse(result, route === "/audit" ? "/api/v1/audit" : "/api/v1/audit/{id}", "get");
      assert.doesNotMatch(JSON.stringify(result.body), /never-return|mongodb|Bearer|fetch|127\.0\.0\.1/);
    }
    assert.equal((await fetch(apiUrl + "/health/ready")).status, 200);
    const created = await api("/employees", "ADMIN", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ firstName: "Outage", lastName: "Fixture", email: "outage@example.com", department: "Engineering" }) });
    assert.equal(created.status, 201);
    assert.equal(await business.db().collection("employee_audit_outbox").countDocuments({ status: "PENDING" }), 1);
  } finally {
    await business.db().collection("auditevents").drop();
    service = await startService(port);
  }
  assert.equal((await api()).body.pagination.totalItems, 3);
  assert.deepEqual(await business.db().listCollections({ name: "auditevents" }).toArray(), []);
});

test("dependency redirects, authentication/rate failures, unknown 404s, and remote messages become sanitized 503s", async () => {
  let redirected = 0;
  await withServer((_req, res) => { redirected++; json(res, 200, {}); }, async (sink) => {
    for (const status of [301, 302, 307, 308, 401, 403, 429, 500, 503, 404]) {
      handler = (_req, res) => json(res, status, { error: { code: "NOT_FOUND", message: "never-return-remote-credentials" } },
        { Location: sink, "Set-Cookie": "never-return-service-cookie", "WWW-Authenticate": "never-return-private-realm" });
      const result = await api(); assert.equal(result.status, 503, String(status));
      assert.equal(result.headers.get("set-cookie"), null); assert.equal(result.headers.get("www-authenticate"), null);
      assert.equal(result.body.requestId, "query-forwarding-test");
      assert.doesNotMatch(JSON.stringify(result.body), /never-return|AUDIT_FORBIDDEN|INVALID_SERVICE_TOKEN/);
    }
    assert.equal(redirected, 0);
  });
  assert.doesNotMatch(apiProcess.output, /never-return|Bearer /);
});

test("successes are validated and projected before public output, including nested private fields", async () => {
  const value = jsonValue(event());
  value.privateNote = "never-return-private"; value._delivery = { fingerprint: "never-return-private" };
  value.actor.privateNote = "never-return-private"; value.resource.privateNote = "never-return-private";
  value.changes[0].privateNote = "never-return-private";
  const page = { data: [value], pagination: { page: 1, limit: 20, totalItems: 1, totalPages: 1, privateNote: "never-return-private" }, privateNote: "never-return-private" };
  handler = (_req, res) => json(res, 200, page);
  let result = await api(); assert.equal(result.status, 200); assertResponse(result, "/api/v1/audit", "get");
  assert.doesNotMatch(JSON.stringify(result.body), /privateNote|_delivery|never-return/);
  handler = (_req, res) => json(res, 200, { data: value, privateNote: "never-return-private" });
  result = await api(`/audit/${eventIds[0]}`); assert.equal(result.status, 200); assertResponse(result, "/api/v1/audit/{id}", "get");
  assert.doesNotMatch(JSON.stringify(result.body), /privateNote|_delivery|never-return/);
  for (const body of [null, [], {}, { ...page, data: {} }, { ...page, pagination: { ...page.pagination, page: 2 } },
    { ...page, pagination: { ...page.pagination, totalItems: -1 } }, { ...page, pagination: { ...page.pagination, totalPages: 99 } },
    { ...page, data: [{ ...value, actor: {} }] }, { ...page, data: [{ ...value, action: "unknown" }] },
    { ...page, data: [{ ...value, occurredAt: "2026-02-31" }] },
    { ...page, data: [{ ...value, changes: [{ field: "department", before: { secret: "never-return" }, after: null }] }] }]) {
    handler = (_req, res) => json(res, 200, body);
    assert.equal((await api()).status, 503);
  }
  handler = (_req, res) => json(res, 200, { data: { ...value, _id: new ObjectId().toHexString() } });
  assert.equal((await api(`/audit/${eventIds[0]}`)).status, 503);
  handler = (_req, res) => json(res, 404, { error: { code: "NOT_FOUND", message: "never-return" } });
  assert.equal((await api(`/audit/${eventIds[0]}`)).status, 503);
});

test("HTTP reads bound headers/body time and decoded size, reject malformed JSON, and make one attempt", async () => {
  let attempts = 0;
  for (const mode of ["headers", "body", "length", "chunked", "compressed", "html", "json"]) {
    await withServer((_req, res) => {
      attempts++;
      if (mode === "headers") return;
      if (mode === "body") { res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"data":'); return; }
      if (mode === "length") return res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 8 * 1024 * 1024 + 1 }).end();
      if (["chunked", "compressed"].includes(mode)) {
        const large = JSON.stringify({ data: "x".repeat(8 * 1024 * 1024) });
        res.writeHead(200, { "Content-Type": "application/json", ...(mode === "compressed" ? { "Content-Encoding": "gzip" } : {}) });
        return res.end(mode === "compressed" ? gzipSync(large) : large);
      }
      res.writeHead(200, { "Content-Type": mode === "html" ? "text/html" : "application/json" }).end("never-return-invalid-json");
    }, async (url) => {
      const reader = createAuditHttpReader({ url, key: keys.api, timeoutMs: ["headers", "body"].includes(mode) ? 100 : 8000 });
      const start = Date.now();
      await assert.rejects(reader.listEvents({}, context), { status: 503, code: "AUDIT_UNAVAILABLE" });
      assert.ok(Date.now() - start < 4000, mode);
    });
  }
  assert.equal(attempts, 7);
  await withServer((_req, res) => json(res, 200, {}), async (url) => {
    const reader = createAuditHttpReader({ url, key: keys.api });
    await assert.rejects(reader.listEvents({}, { ...context, role: "EMPLOYEE" }), { status: 403 });
    await assert.rejects(reader.getEvent("invalid", context), { status: 400 });
    const controller = new AbortController(); controller.abort();
    await assert.rejects(reader.listEvents({}, { ...context, signal: controller.signal }), { status: 503 });
    for (const timeoutMs of [0, -1, 8001, 1.5]) assert.throws(() => createAuditHttpReader({ url, key: keys.api, timeoutMs }));
  });
});

test("browser disconnects cancel the API's in-flight Audit request", async () => {
  let received, closed;
  const receiving = new Promise((resolve) => { received = resolve; });
  const closing = new Promise((resolve) => { closed = resolve; });
  handler = (_req, res) => { res.once("close", closed); received(); };
  const request = http.get(apiUrl + "/api/v1/audit", { headers: { Cookie: cookies.ADMIN } });
  request.on("error", () => {}); // Destroying the browser socket is intentional.
  const timer = setTimeout(() => request.destroy(), 3000);
  try {
    await receiving;
    request.destroy();
    await Promise.race([closing, new Promise((_, reject) => setTimeout(() => reject(new Error("Audit work was not cancelled")), 2000).unref())]);
  } finally { clearTimeout(timer); request.destroy(); }
});
