// Run before application startup, only in verify-containers.sh's disposable stack.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
const require = createRequire(`${process.cwd()}/package.json`);
const { MongoClient, ObjectId, BSON } = require("mongoose").mongo;
const { createAuditConsumer } = require("./src/modules/audit");
const { createAuditOutbox } = require("./src/outbox");
assert.equal(process.env.WORKSPHERE_CONTAINER_VERIFICATION, "true");
const source = new MongoClient(process.env.AUDIT_LEGACY_MONGO_URI);
const target = new MongoClient(process.env.AUDIT_MIGRATION_MONGO_URI);
const run = promisify(execFile);
async function cli(args) {
  const { stdout } = await run(process.execPath, ["scripts/migrate-audit-history.js", ...args], { timeout: 30000,
    env: { AUDIT_LEGACY_MONGO_URI: process.env.AUDIT_LEGACY_MONGO_URI, AUDIT_MIGRATION_MONGO_URI: process.env.AUDIT_MIGRATION_MONGO_URI } });
  return JSON.parse(stdout);
}
try {
  await Promise.all([source.connect(), target.connect()]);
  const legacy = source.db(), audit = target.db();
  assert.equal(await legacy.collection("accounts").countDocuments(), 0);
  assert.equal(await legacy.collection("auditevents").countDocuments(), 0);
  assert.equal(await audit.collection("auditevents").countDocuments(), 0);
  const old = { _id: new ObjectId(), action: "AUTH_LOGIN_FAILED", actor: null,
    resource: { type: "ACCOUNT", id: null, label: "" }, changes: [], requestId: "legacy-cutover-smoke",
    occurredAt: new Date("2025-01-01T00:00:00.000Z"), privateLegacy: BSON.Long.fromNumber(42) };
  await legacy.collection("auditevents").insertOne(old);
  const local = createAuditConsumer(legacy); await local.initialize();
  const remote = createAuditConsumer(audit); await remote.initialize();
  async function deliver(producer, consumer) {
    const outbox = createAuditOutbox(legacy, producer); await outbox.initialize();
    const session = source.startSession();
    let event;
    try {
      await session.withTransaction(async () => {
        event = await outbox.enqueue(producer === "employees" ? { action: "EMPLOYEE_UPDATED", requestId: "migration-replay-smoke",
          actor: { id: new ObjectId().toHexString(), firstName: "Migration", lastName: "Fixture", email: "migration@example.com", role: "ADMIN" },
          resource: { type: "EMPLOYEE", id: new ObjectId().toHexString(), label: "Migration fixture" }, changes: [] } :
          { action: "AUTH_LOGIN_FAILED", requestId: "post-cutover-smoke", actor: null, resource: { type: "ACCOUNT", id: null, label: "" } }, { session });
      }, { writeConcern: { w: "majority" } });
    } finally { await session.endSession(); }
    const acknowledgment = await consumer.consume(event, { producer });
    await legacy.collection(producer === "employees" ? "employee_audit_outbox" : "identity_audit_outbox").updateOne({ _id: event.eventId },
      { $set: { status: "DELIVERED", auditId: acknowledgment.auditId, attempts: 1, totalAttempts: 1, deliveredAt: new Date() } }, { writeConcern: { w: "majority" } });
    return { event, acknowledgment };
  }
  const original = await deliver("employees", local);
  const inspection = await cli(["--dry-run"]);
  assert.equal(inspection.sourceCount, 2); assert.equal(inspection.missing, 2);
  await assert.rejects(cli(["--check", "--bootstrap-empty"]), (error) => error.code === 1 && error.stderr.includes("AUDIT_MIGRATION_REQUIRED"));
  assert.equal((await cli(["--apply", "--quiesced"])).copied, 2);
  assert.equal((await cli(["--verify"])).ready, true);
  assert.equal((await audit.collection("auditevents").findOne({ _id: old._id }, { promoteValues: false })).privateLegacy._bsontype, "Long");
  assert.deepEqual(await remote.consume(original.event, { producer: "employees" }), { ...original.acknowledgment, duplicate: true });
  const added = await deliver("identity", remote);
  assert.equal((await cli(["--rollback", "--apply", "--quiesced"])).copied, 1);
  assert.equal((await cli(["--rollback", "--verify"])).ready, true);
  assert.deepEqual(await local.consume(added.event, { producer: "identity" }), { ...added.acknowledgment, duplicate: true });
  assert.equal((await cli(["--apply", "--quiesced"])).copied, 0);
  assert.equal((await cli(["--check"])).ready, true);
  assert.equal(await legacy.collection("auditevents").countDocuments(), 3);
  assert.equal(await audit.collection("auditevents").countDocuments(), 3);
  console.log("Verified retained-history startup refusal, cross-replica-set migration, BSON/ID retention, replay, and reverse-copy rollback.");
} finally { await Promise.all([source.close(), target.close()]); }
