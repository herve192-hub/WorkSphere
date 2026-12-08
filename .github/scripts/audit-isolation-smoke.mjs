// Invoked only inside the deployed Audit service in the disposable CI stack.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(`${process.cwd()}/package.json`);
const { MongoClient } = require("mongoose").mongo;
for (const name of ["JWT_ACCESS_SECRET", "MONGO_URI", "AUDIT_DB_ROOT_PASSWORD", "AUDIT_MIGRATION_PASSWORD"])
  assert.equal(process.env[name], undefined, `Audit must not receive ${name}.`);
const audit = new MongoClient(process.env.AUDIT_MONGO_URI);
try {
  await audit.connect();
  await assert.rejects(audit.db("worksphere").collection("accounts").findOne(), { code: 13 });
  await assert.rejects(audit.db("admin").command({ usersInfo: 1 }), { code: 13 });
} finally { await audit.close(); }
const business = new MongoClient("mongodb://mongo:27017/worksphere", { serverSelectionTimeoutMS: 1000, connectTimeoutMS: 500 });
try { await assert.rejects(business.connect()); } finally { await business.close(); }
console.log("Verified Audit-only database privileges, no browser/admin credentials, and no business database network access.");
