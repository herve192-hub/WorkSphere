const { auditServiceOrigin, auditServiceKey } = require("../services/auditHttpConfig");

/** Validate before database startup; local remains the explicit migration default. */
function loadAuditQueryConfig(input = process.env) {
  const transport = input.AUDIT_QUERY_TRANSPORT ?? "local";
  if (!["local", "http"].includes(transport)) throw new TypeError("AUDIT_QUERY_TRANSPORT must be local or http.");
  if (transport === "local") return Object.freeze({ transport });
  if ((input.AUDIT_DELIVERY_MODE ?? "async") !== "async")
    throw new TypeError("Remote Audit queries require async delivery; synchronous history needs colocated storage.");
  const url = auditServiceOrigin(input.AUDIT_SERVICE_URL);
  const key = auditServiceKey(input.AUDIT_API_KEY);
  if ([input.JWT_ACCESS_SECRET, input.AUDIT_EMPLOYEES_KEY, input.AUDIT_IDENTITY_KEY].includes(key))
    throw new TypeError("The Audit API key must be separate from browser and producer signing secrets.");
  return Object.freeze({ transport, url, key });
}

module.exports = { loadAuditQueryConfig };
