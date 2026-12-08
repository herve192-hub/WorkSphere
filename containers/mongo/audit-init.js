// Only the upstream entrypoint's temporary localhost initialization server runs
// this script. Each client has privileges on the Audit database alone.
const auditDatabase = db.getSiblingDB("worksphere_audit");
for (const [user, password] of [["audit-runtime", process.env.AUDIT_DB_PASSWORD], ["audit-migration", process.env.AUDIT_MIGRATION_PASSWORD]]) {
  if (typeof password !== "string" || !/^[a-f0-9]{64,128}$/.test(password)) throw new Error("Audit database secret is invalid.");
  auditDatabase.createUser({ user, pwd: password, roles: [{ role: "readWrite", db: "worksphere_audit" }] });
}
