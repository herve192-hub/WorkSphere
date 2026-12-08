/** Producer-owned storage and delivery; Audit is reached only through an injected transport. */
module.exports = {
  createAuditOutbox: require("./storage").createAuditOutbox,
  // Offline cutover checks may inspect producer state without guessing names.
  outboxCollections: require("./storage").outboxCollections,
  ...require("./worker"),
  ...require("./monitor"),
};
