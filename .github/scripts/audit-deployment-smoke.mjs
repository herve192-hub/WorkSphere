// Only verify-containers.sh's disposable stack may run these synthetic fixtures.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
const require = createRequire(`${process.cwd()}/package.json`);
const { MongoClient, ObjectId } = require("mongoose").mongo;
const jwt = require("jsonwebtoken");
const { createAuditOutbox } = require("./src/outbox");

assert.equal(process.env.AUDIT_QUERY_TRANSPORT, "http");
assert.equal(process.env.AUDIT_MONGO_URI, undefined);
for (const name of ["AUDIT_SERVICE_KEYS", "AUDIT_DB_PASSWORD", "AUDIT_MIGRATION_PASSWORD", "AUDIT_EMPLOYEES_KEY", "AUDIT_IDENTITY_KEY"])
  assert.equal(process.env[name], undefined, `API must not receive ${name}.`);
const business = new MongoClient(process.env.MONGO_URI);
await business.connect();
const db = business.db(), actor = new ObjectId(), sessionId = new ObjectId(), resource = new ObjectId();
try {
  assert.equal(await db.collection("accounts").countDocuments(), 0, "Deployment fixtures require a fresh disposable stack.");
  const retainedLegacy = await db.collection("auditevents").find().sort({ _id: 1 }).toArray();
  await db.collection("accounts").insertOne({ _id: actor, firstName: "Deployment", lastName: "Fixture", email: "deployment@example.com", role: "ADMIN", passwordHash: randomBytes(32).toString("hex") });
  await db.collection("sessions").insertOne({ _id: sessionId, account: actor, tokenHash: randomBytes(32).toString("hex"), expiresAt: new Date(Date.now() + 60000) });
  const cookie = `ws_access=${jwt.sign({ sid: sessionId.toHexString() }, process.env.JWT_ACCESS_SECRET, {
    algorithm: "HS256", issuer: "worksphere", audience: "worksphere-web", subject: actor.toHexString(), expiresIn: 60 })}`;
  const outbox = createAuditOutbox(db, "employees"); await outbox.initialize();
  const session = business.startSession();
  try {
    await session.withTransaction(() => outbox.enqueue({ action: "EMPLOYEE_UPDATED",
      actor: { id: actor.toHexString(), firstName: "Deployment", lastName: "Fixture", email: "deployment@example.com", role: "ADMIN" },
      resource: { type: "EMPLOYEE", id: resource.toHexString(), label: "Deployment fixture" },
      changes: [], requestId: "deployed-audit-smoke" }, { session }), { writeConcern: { w: "majority" } });
  } finally { await session.endSession(); }
  let result, deliveredCount = 0;
  for (let attempt = 0; attempt < 80; attempt++) {
    const response = await fetch(`http://127.0.0.1:5000/api/v1/audit?resourceId=${resource}`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200); result = await response.json();
    // Receiver history is visible before its HTTP acknowledgment is settled in
    // business storage. Wait for both commits; observing history is not a receipt.
    deliveredCount = await db.collection("employee_audit_outbox").countDocuments({ "event.resource.id": resource.toHexString(), status: "DELIVERED" });
    if (result.pagination.totalItems === 1 && deliveredCount === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(result.pagination.totalItems, 1);
  assert.equal(result.data[0].requestId, "deployed-audit-smoke");
  assert.equal(result.data[0]._delivery, undefined);
  assert.equal(deliveredCount, 1, "The worker must settle the visible event's delivery receipt within the polling budget.");
  assert.deepEqual(await db.collection("auditevents").find().sort({ _id: 1 }).toArray(), retainedLegacy);
  const isolated = new MongoClient("mongodb://audit-mongo:27017/worksphere_audit", { serverSelectionTimeoutMS: 1000, connectTimeoutMS: 500 });
  try { await assert.rejects(isolated.connect()); } finally { await isolated.close(); }
  console.log("Verified deployed HTTP ingestion/query forwarding, retained intent, no local history, and private database isolation.");
} finally {
  await db.collection("accounts").deleteOne({ _id: actor });
  await db.collection("sessions").deleteOne({ _id: sessionId });
  await business.close();
}
