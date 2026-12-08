const { readFileSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { randomBytes } = require("node:crypto");

/** Fresh checkouts only: exclusive creation preserves an existing deployment's secrets. */
function createComposeEnv(destination = resolve(__dirname, "../.env")) {
  let template = readFileSync(resolve(__dirname, "../.env.example"), "utf8");
  for (const name of ["JWT_ACCESS_SECRET", "AUDIT_EMPLOYEES_KEY", "AUDIT_IDENTITY_KEY", "AUDIT_API_KEY",
    "AUDIT_DB_ROOT_PASSWORD", "AUDIT_DB_PASSWORD", "AUDIT_MIGRATION_PASSWORD", "AUDIT_DB_REPLICA_KEY"]) {
    const pattern = new RegExp(`^${name}=.*$`, "m");
    if (!pattern.test(template)) throw new Error("Required Compose template field is missing.");
    template = template.replace(pattern, `${name}=${randomBytes(48).toString("hex")}`);
  }
  writeFileSync(destination, template, { flag: "wx", mode: 0o600 });
}
if (require.main === module) {
  try { createComposeEnv(); console.log("Created private backend/.env configuration. Keep it with the retained database volumes."); }
  catch (error) {
    console.error(error.code === "EEXIST" ? "backend/.env already exists; preserve it and add the required fields from .env.example." : "Could not create Compose configuration.");
    process.exitCode = 1;
  }
}
module.exports = { createComposeEnv };
