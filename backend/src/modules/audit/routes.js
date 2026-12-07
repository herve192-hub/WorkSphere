/**
 * Audit event routes.
 *
 * Requires the caller to be authenticated and to have either the ADMIN or
 * HR_MANAGER role. These endpoints expose audit trail data for listing all
 * events or retrieving a single event by its id.
 */
const router = require("express").Router();
const { authenticate, allow } = require("../identity/index");
const { auditQuery } = require("../../config/env");
const audit = auditQuery.transport === "http" ? require("./httpReader").createAuditHttpReader(auditQuery) : require("./service");

router.use(authenticate, allow("ADMIN", "HR_MANAGER"));
// Only the freshly authenticated identity grants query access. Abort remote work
// when the browser leaves; do not forward browser cookies, headers, or role input.
function read(detail) {
  return async (req, res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once("close", abort);
    // Authentication may finish after a disconnected browser's close event.
    if (res.destroyed) abort();
    try {
      const context = { actorId: req.user.id, role: req.user.role, requestId: req.requestId, signal: controller.signal };
      const result = detail ? { data: await audit.getEvent(req.params.id, context) } : await audit.listEvents(req.query, context);
      res.set("Cache-Control", "no-store").json(result);
    } finally { res.off("close", abort); }
  };
}
router.get("/", read(false));
router.get("/:id", read(true));

module.exports = router;
