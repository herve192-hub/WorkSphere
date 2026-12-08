const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, statSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const mongoose = require("mongoose");
const { MongoClient, ObjectId, BSON } = mongoose.mongo;
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { createAuditHistoryMigration, createAuditConsumer } = require("../src/modules/audit");
const { prepareAuditEvent } = require("../src/contracts/auditEvent");
const { createComposeEnv } = require("../scripts/create-compose-env");

const sourceName = "legacy_history", targetName = "private_history";
const passwords = Object.fromEntries(["root", "reader", "migration"].map((name) => [name, randomBytes(32).toString("hex")]));
let mongo, root, reader, writer, source, target;
function uri(user, database) {
  const url = new URL(mongo.getUri(database));
  url.username = user; url.password = passwords[user]; url.searchParams.set("authSource", "admin");
  return url.href;
}
const legacy = () => ({ _id: new ObjectId(), action: "AUTH_LOGIN_FAILED", actor: null,
  resource: { type: "ACCOUNT", id: null, label: "" }, changes: [], requestId: "retained-legacy-fixture",
  occurredAt: new Date("2025-01-01T00:00:00.000Z"), privateLegacy: { value: new BSON.Long(42), bytes: Buffer.from("fixture") } });
async function seed() {
  const db = root.db(sourceName);
  const old = legacy(); await db.collection("auditevents").insertOne(old);
  const receiver = createAuditConsumer(db); await receiver.initialize();
  const event = { ...prepareAuditEvent({ action: "EMPLOYEE_UPDATED", requestId: "retained-delivery-fixture",
    actor: { id: new ObjectId().toHexString(), firstName: "Jamie", lastName: "Morgan", email: "fixture@example.com", role: "ADMIN" },
    resource: { type: "EMPLOYEE", id: new ObjectId().toHexString(), label: "EMP-000001" },
    changes: [{ field: "department", before: "Engineering", after: "Platform" }] }, { producer: "employees" }), sequence: 1 };
  const acknowledgment = await receiver.consume(event, { producer: "employees" });
  const row = await db.collection("auditevents").findOne({ _id: new ObjectId(acknowledgment.auditId) });
  for (const collection of ["employee_audit_outbox", "identity_audit_outbox", "employee_audit_sequences", "identity_audit_sequences"])
    await db.collection(collection).insertOne({ _id: collection, retained: true, auditId: acknowledgment.auditId, sequence: 900 });
  return { old, row, event, acknowledgment };
}
before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, auth: { enable: true, customRootName: "root",
    customRootPwd: passwords.root, keyfileContent: randomBytes(32).toString("hex") } } });
  root = new MongoClient(uri("root", "admin")); await root.connect();
  for (const [user, database, role] of [["reader", sourceName, "read"], ["migration", targetName, "readWrite"]])
    await root.db("admin").command({ createUser: user, pwd: passwords[user], roles: [{ role, db: database }] });
  reader = new MongoClient(uri("reader", sourceName)); writer = new MongoClient(uri("migration", targetName));
  await Promise.all([reader.connect(), writer.connect()]); source = reader.db(); target = writer.db();
});
beforeEach(async () => { await root.db(sourceName).dropDatabase(); await root.db(targetName).dropDatabase(); });
after(async () => { await Promise.all([reader?.close(), writer?.close(), root?.close()]); if (mongo) await mongo.stop(); });

test("dry runs are read-only and preserve producer counters/outboxes even with read-only source credentials", async () => {
  await seed();
  const migration = createAuditHistoryMigration(source, target);
  const report = await migration.inspect();
  assert.equal(report.sourceCount, 2); assert.equal(report.legacyCount, 1); assert.equal(report.deliveryCount, 1);
  assert.equal(report.missing, 2); assert.equal(report.matching, 0); assert.match(report.sourceDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(await target.listCollections().toArray(), []);
  await assert.rejects(reader.db(targetName).collection("auditevents").findOne(), { code: 13 });
  await assert.rejects(writer.db(sourceName).collection("employee_audit_outbox").findOne(), { code: 13 });
  await assert.rejects(migration.apply(), { code: "AUDIT_MIGRATION_REQUIRES_QUIESCENCE" });
  assert.deepEqual(await target.listCollections().toArray(), []);
});

test("copy retains full BSON/legacy/private fields, IDs and deduplication identities, and replays without duplication", async () => {
  const fixture = await seed();
  const migration = createAuditHistoryMigration(source, target);
  assert.equal((await migration.verify()).ready, false);
  const report = await migration.apply({ quiesced: true });
  assert.equal(report.ready, true); assert.equal(report.copied, 2);
  const all = (db) => db.collection("auditevents").find().sort({ _id: 1 }).toArray();
  assert.deepEqual(await all(target), await all(source));
  const raw = await target.collection("auditevents").findOne({ _id: fixture.old._id }, { promoteValues: false });
  assert.equal(raw.privateLegacy.value._bsontype, "Long");
  assert.equal((await migration.apply({ quiesced: true })).copied, 0);
  const receiver = createAuditConsumer(target); await receiver.initialize();
  assert.deepEqual(await receiver.consume(fixture.event, { producer: "employees" }), { ...fixture.acknowledgment, duplicate: true });
  assert.equal(await target.collection("auditevents").countDocuments(), 2);
  for (const name of ["employee_audit_outbox", "identity_audit_outbox", "employee_audit_sequences", "identity_audit_sequences"])
    assert.deepEqual(await source.collection(name).findOne(), { _id: name, retained: true, auditId: fixture.acknowledgment.auditId, sequence: 900 });
  assert.equal(mongoose.connection.readyState, 0);
  await target.collection("auditevents").updateOne({ _id: fixture.old._id }, { $set: { "privateLegacy.value": 42 } });
  const changedType = await migration.verify();
  assert.equal(changedType.ready, false); assert.equal(changedType.conflicts, 1);
});

test("deployment gate refuses retained history until migration verifies; only an empty first deployment bootstraps", async () => {
  let migration = createAuditHistoryMigration(source, target);
  assert.equal((await migration.check({ bootstrapEmpty: true })).ready, true);
  await root.db(sourceName).collection("auditevents").insertOne(legacy());
  await assert.rejects(migration.check({ bootstrapEmpty: true }), { code: "AUDIT_MIGRATION_REQUIRED" });
  await migration.apply({ quiesced: true });
  assert.equal((await migration.check()).ready, true);
  // Losing the legacy source after cutover must not silently replace its checkpoint.
  await root.db(sourceName).collection("auditevents").deleteMany({});
  await assert.rejects(migration.check({ bootstrapEmpty: true }), { code: "AUDIT_MIGRATION_REQUIRED" });
  await assert.rejects(migration.apply({ quiesced: true }), { code: "AUDIT_MIGRATION_SOURCE_CHANGED" });
  await root.db(targetName).dropDatabase();
  await target.collection("auditevents").insertOne(legacy());
  migration = createAuditHistoryMigration(source, target);
  await assert.rejects(migration.check({ bootstrapEmpty: true }), { code: "AUDIT_MIGRATION_REQUIRED" });
});

test("same-ID data conflicts and reused delivery identities never overwrite retained history", async () => {
  const fixture = await seed();
  await target.collection("auditevents").insertOne({ ...fixture.old, requestId: "conflicting-history" });
  const migration = createAuditHistoryMigration(source, target);
  await assert.rejects(migration.apply({ quiesced: true }), { code: "AUDIT_MIGRATION_CONFLICT" });
  assert.equal((await target.collection("auditevents").findOne({ _id: fixture.old._id })).requestId, "conflicting-history");
  await root.db(targetName).dropDatabase();
  await target.collection("auditevents").insertOne({ ...fixture.row, _id: new ObjectId() });
  await assert.rejects(migration.apply({ quiesced: true }), { code: "AUDIT_MIGRATION_CONFLICT" });
  assert.equal(await target.collection("audit_migration_checkpoints").countDocuments(), 0);
});

test("invalid delivery metadata blocks copy without clearing legacy records or indexes", async () => {
  await root.db(sourceName).collection("auditevents").insertOne({ ...legacy(), _delivery: { producer: "unknown", fingerprint: "invalid" } });
  const migration = createAuditHistoryMigration(source, target);
  assert.equal((await migration.inspect()).invalid, 1);
  await assert.rejects(migration.apply({ quiesced: true }), { code: "AUDIT_MIGRATION_CONFLICT" });
  assert.deepEqual(await target.listCollections().toArray(), []);
});

test("history TTLs and missing deduplication indexes block deployment readiness", async () => {
  await seed();
  const migration = createAuditHistoryMigration(source, target);
  await target.collection("auditevents").createIndex({ temporaryAt: 1 }, { expireAfterSeconds: 86400 });
  await assert.rejects(migration.apply({ quiesced: true }), { code: "AUDIT_MIGRATION_CONFLICT" });
  await target.collection("auditevents").dropIndex("temporaryAt_1");
  await migration.apply({ quiesced: true });
  await target.collection("auditevents").dropIndex("audit_delivery_identity");
  assert.equal((await migration.verify()).ready, false);
  await assert.rejects(migration.check(), { code: "AUDIT_MIGRATION_REQUIRED" });
});

test("lost destination data cannot masquerade as a fresh deployment when producer delivery receipts remain", async () => {
  const migration = createAuditHistoryMigration(source, target);
  await migration.check({ bootstrapEmpty: true });
  const checkpoint = await target.collection("audit_migration_checkpoints").findOne();
  const fixture = await seed();
  await root.db(sourceName).collection("auditevents").deleteMany({});
  const receiver = createAuditConsumer(target); await receiver.initialize();
  const delivered = await receiver.consume(fixture.event, { producer: "employees" });
  await root.db(sourceName).collection("employee_audit_outbox").insertOne({ _id: fixture.event.eventId, event: fixture.event,
    status: "DELIVERED", auditId: delivered.auditId, streamId: `${fixture.event.resource.type}:${fixture.event.resource.id}` });
  assert.equal((await migration.verify()).ready, true);
  await root.db(targetName).dropDatabase();
  await assert.rejects(migration.check({ bootstrapEmpty: true }), { code: "AUDIT_MIGRATION_REQUIRED" });
  await receiver.initialize();
  await target.collection("audit_migration_checkpoints").insertOne(checkpoint);
  const report = await migration.verify();
  assert.equal(report.ready, false); assert.equal(report.missingDeliveredCount, 1);
  await assert.rejects(migration.apply({ quiesced: true }), { code: "AUDIT_MIGRATION_CONFLICT" });
});

test("real CLI apply and verification use separate credentials and reject aliases of the same database", async () => {
  await seed();
  const options = { cwd: require("node:path").resolve(__dirname, ".."), encoding: "utf8", timeout: 15000,
    env: { ...process.env, AUDIT_LEGACY_MONGO_URI: uri("reader", sourceName), AUDIT_MIGRATION_MONGO_URI: uri("migration", targetName) } };
  const applied = spawnSync(process.execPath, ["scripts/migrate-audit-history.js", "--apply", "--quiesced"], options);
  assert.equal(applied.status, 0, applied.stderr); assert.equal(JSON.parse(applied.stdout).copied, 2);
  const verified = spawnSync(process.execPath, ["scripts/migrate-audit-history.js", "--verify"], options);
  assert.equal(verified.status, 0); assert.equal(JSON.parse(verified.stdout).ready, true);
  const sourceUri = uri("root", sourceName);
  const alias = new URL(sourceUri); alias.searchParams.set("appName", "same-database-alias");
  const rejected = spawnSync(process.execPath, ["scripts/migrate-audit-history.js", "--apply", "--quiesced"], {
    ...options, env: { ...options.env, AUDIT_LEGACY_MONGO_URI: sourceUri, AUDIT_MIGRATION_MONGO_URI: alias.href } });
  assert.equal(rejected.status, 1); assert.doesNotMatch(rejected.stdout + rejected.stderr, /mongodb:\/\//);
});

test("an interrupted copy resumes without duplicates or a prematurely ready checkpoint", async () => {
  await seed();
  const prototype = target.collection("auditevents").constructor.prototype;
  const original = prototype.insertOne;
  let attempts = 0;
  const injected = mock.method(prototype, "insertOne", async function (...args) {
    if (this.collectionName === "auditevents" && ++attempts === 2) throw new Error("synthetic interrupted copy");
    return original.apply(this, args);
  });
  const migration = createAuditHistoryMigration(source, target);
  try { await assert.rejects(migration.apply({ quiesced: true })); } finally { injected.mock.restore(); }
  assert.equal(await target.collection("auditevents").countDocuments(), 1);
  assert.equal((await migration.verify()).ready, false);
  assert.equal((await migration.apply({ quiesced: true })).copied, 1);
  assert.equal((await migration.verify()).ready, true);
});

test("source changes during copying prevent activation and retain recoverable progress", async () => {
  await seed();
  const prototype = target.collection("auditevents").constructor.prototype;
  const original = prototype.insertOne;
  let inserted = false;
  const injected = mock.method(prototype, "insertOne", async function (...args) {
    const result = await original.apply(this, args);
    if (this.collectionName === "auditevents" && !inserted) {
      inserted = true; await root.db(sourceName).collection("auditevents").insertOne(legacy());
    }
    return result;
  });
  const migration = createAuditHistoryMigration(source, target);
  try { await assert.rejects(migration.apply({ quiesced: true }), { code: "AUDIT_MIGRATION_SOURCE_CHANGED" }); }
  finally { injected.mock.restore(); }
  assert.equal((await migration.verify()).ready, false);
  assert.equal((await migration.apply({ quiesced: true })).ready, true);
});

test("rollback copies new remote history back with the same IDs and safe replay", async () => {
  await seed();
  await createAuditHistoryMigration(source, target).apply({ quiesced: true });
  const extra = legacy(); await target.collection("auditevents").insertOne(extra);
  const rollback = createAuditHistoryMigration(target, root.db(sourceName));
  const report = await rollback.apply({ quiesced: true });
  assert.equal(report.ready, true); assert.equal(report.copied, 1);
  assert.deepEqual(await root.db(sourceName).collection("auditevents").findOne({ _id: extra._id }), await target.collection("auditevents").findOne({ _id: extra._id }));
  assert.equal((await rollback.apply({ quiesced: true })).copied, 0);
});

test("CLI help needs no credentials and invalid arguments/configuration never print secrets", () => {
  const options = { cwd: require("node:path").resolve(__dirname, ".."), encoding: "utf8", timeout: 5000,
    env: { ...process.env, AUDIT_LEGACY_MONGO_URI: "mongodb://never-log-user:never-log-password@127.0.0.1:1/legacy", AUDIT_MIGRATION_MONGO_URI: "" } };
  const help = spawnSync(process.execPath, ["scripts/migrate-audit-history.js", "--help"], options);
  assert.equal(help.status, 0); assert.match(help.stdout, /quiesced/);
  for (const args of [[], ["--apply"], ["--quiesced"], ["--apply", "--quiesced", "--dry-run"], ["--bootstrap-empty"]]) {
    const failure = spawnSync(process.execPath, ["scripts/migrate-audit-history.js", ...args], options);
    assert.equal(failure.status, 1); assert.doesNotMatch(failure.stdout + failure.stderr, /never-log|mongodb:\/\//);
  }
});

test("fresh Compose configuration is private and never rotates an existing file's secrets", () => {
  const directory = mkdtempSync(join(tmpdir(), "worksphere-env-fixture-"));
  const path = join(directory, ".env");
  try {
    createComposeEnv(path);
    const before = readFileSync(path, "utf8");
    const names = ["JWT_ACCESS_SECRET", "AUDIT_EMPLOYEES_KEY", "AUDIT_IDENTITY_KEY", "AUDIT_API_KEY", "AUDIT_DB_ROOT_PASSWORD", "AUDIT_DB_PASSWORD", "AUDIT_MIGRATION_PASSWORD", "AUDIT_DB_REPLICA_KEY"];
    const values = names.map((name) => before.match(new RegExp(`^${name}=(.*)$`, "m"))[1]);
    assert.equal(new Set(values).size, names.length);
    assert.ok(values.every((value) => /^[a-f0-9]{96}$/.test(value)));
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(() => createComposeEnv(path), { code: "EEXIST" });
    assert.ok(readFileSync(path, "utf8") === before);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
