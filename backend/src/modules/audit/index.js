/** Public audit boundary. Callers submit safe events and queries without accessing audit collections. */
module.exports = {
  ...require("./service"),
  ...require("./consumer"),
  createAuditReader: require("./reader").createAuditReader,
  createAuditHistoryMigration: require("./migration").createAuditHistoryMigration,
  async initialize() {
    // Remote readers need no local history model/indexes or Audit DB credentials.
    // Producer outboxes are initialized separately by their owning domains.
    if (require("../../config/auditQuery").loadAuditQueryConfig().transport === "local")
      await require("./AuditEvent").init();
  },
  get router() { return require("./routes"); },
};
