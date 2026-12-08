const usage = `Usage: node scripts/migrate-audit-history.js [--dry-run | --verify | --check | --apply --quiesced] [--rollback] [--bootstrap-empty]

Defaults to a read-only inspection. Uses AUDIT_LEGACY_MONGO_URI and
AUDIT_MIGRATION_MONGO_URI; neither connection falls back to application credentials.
Stop every API, worker, and Audit receiver before --apply. --rollback copies from
Audit back to legacy storage with the same verification and quiescence requirements.
--check gates deployment on a verified checkpoint; --bootstrap-empty permits only
an empty first deployment. See docs/audit-cutover.md for backup/cutover/rollback.`;

async function main(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const modes = args.filter((arg) => ["--dry-run", "--verify", "--check", "--apply"].includes(arg));
  if (new Set(args).size !== args.length || modes.length > 1 ||
      args.some((arg) => !["--dry-run", "--verify", "--check", "--apply", "--quiesced", "--rollback", "--bootstrap-empty"].includes(arg)) ||
      (args.includes("--apply") !== args.includes("--quiesced")) ||
      (args.includes("--bootstrap-empty") && !args.includes("--check"))) throw new Error("Invalid audit migration arguments.");
  require("dotenv").config();
  const { MongoClient } = require("mongoose").mongo;
  const { createAuditHistoryMigration } = require("../src/modules/audit");
  const uris = [process.env.AUDIT_LEGACY_MONGO_URI, process.env.AUDIT_MIGRATION_MONGO_URI];
  if (uris.some((uri) => typeof uri !== "string" || /\s/.test(uri) || !/^mongodb(?:\+srv)?:\/\/[^/?#]+\/[^/?#]+(?:\?[^#]*)?$/.test(uri)) || uris[0] === uris[1])
    throw new Error("Explicit distinct audit migration connection strings are required.");
  const clients = uris.map((uri) => new MongoClient(uri, { serverSelectionTimeoutMS: 5000, socketTimeoutMS: 10000 }));
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const topologies = [];
    for (const client of clients) {
      const hello = await client.db().admin().command({ hello: 1 });
      if (!hello.setName && hello.msg !== "isdbgrid") throw new Error("Audit migration requires majority-capable databases.");
      topologies.push(hello);
    }
    const databases = clients.map((client) => client.db());
    const producerDb = databases[0]; // Outboxes stay in business storage in both directions.
    // Different credentials/URI aliases must not accidentally turn a copy into
    // a checkpoint on the source database itself.
    if (databases[0].databaseName === databases[1].databaseName && topologies[0].setName &&
        topologies[0].setName === topologies[1].setName && topologies[0].hosts?.some((host) => topologies[1].hosts?.includes(host)))
      throw new Error("Migration databases must be distinct.");
    if (args.includes("--rollback")) databases.reverse();
    const migration = createAuditHistoryMigration(...databases, { producerDb });
    const mode = modes[0] || "--dry-run";
    const result = mode === "--apply" ? await migration.apply({ quiesced: true }) :
      mode === "--verify" ? await migration.verify() : mode === "--check" ?
        await migration.check({ bootstrapEmpty: args.includes("--bootstrap-empty") }) : await migration.inspect();
    console.log(JSON.stringify({ mode: mode.slice(2), direction: args.includes("--rollback") ? "rollback" : "forward", ...result }));
    if (mode === "--verify" && !result.ready) process.exitCode = 1;
  } finally { await Promise.all(clients.map((client) => client.close())); }
}

if (require.main === module) main().catch((error) => {
  const codes = ["AUDIT_MIGRATION_REQUIRED", "AUDIT_MIGRATION_REQUIRES_QUIESCENCE", "AUDIT_MIGRATION_CONFLICT", "AUDIT_MIGRATION_SOURCE_CHANGED"];
  // Operational output is aggregate-only. Never print native errors, URIs, PII,
  // credentials, or failed documents, including during startup/auth failures.
  console.error(JSON.stringify({ status: "ERROR", code: codes.includes(error.code) ? error.code : "AUDIT_MIGRATION_FAILED", ...(error.report ? { report: error.report } : {}) }));
  process.exitCode = 1;
});

module.exports = { main };
