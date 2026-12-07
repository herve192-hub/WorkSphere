const jwt = require("jsonwebtoken");
const { AUDIT_ACTIONS } = require("../../contracts/auditEvent");
const { ISSUER, AUDIENCE, MAX_TOKEN_AGE_SECONDS } = require("../../contracts/auditService");
const { auditServiceOrigin, auditServiceKey } = require("../../services/auditHttpConfig");
const AppError = require("../../utils/AppError");
const { queryOptions, validateAuditId } = require("./reader");

const QUERY_TIMEOUT_MS = 8000;
// A 100-event page can contain 100 maximum-sized (64 KiB) envelopes plus metadata.
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const OBJECT_ID = /^[a-f0-9]{24}$/;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string";
const nullableText = (value) => value === null || text(value);
const nullableId = (value) => value === null || (text(value) && OBJECT_ID.test(value));
// MongoDB Dates serialize as canonical UTC; Date.parse alone normalizes invalid dates.
const timestamp = (value) => text(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const unavailable = () => new AppError(503, "AUDIT_UNAVAILABLE", "Audit history is unavailable. Retry later.");

/** Rebuild the public shape; service metadata and future private fields stay private. */
function publicEvent(event) {
  if (!object(event) || !text(event._id) || !OBJECT_ID.test(event._id) || !AUDIT_ACTIONS.includes(event.action) ||
      !object(event.resource) || !["EMPLOYEE", "ACCOUNT"].includes(event.resource.type) ||
      !nullableId(event.resource.id) || !text(event.resource.label) || !Array.isArray(event.changes) ||
      !text(event.requestId) || !timestamp(event.occurredAt)) throw unavailable();
  let actor = null;
  if (event.actor !== null) {
    const value = event.actor;
    if (!object(value) || !text(value.id) || !OBJECT_ID.test(value.id) ||
        !["firstName", "lastName", "email"].every((field) => text(value[field])) ||
        !["ADMIN", "HR_MANAGER", "EMPLOYEE"].includes(value.role)) throw unavailable();
    actor = { id: value.id, firstName: value.firstName, lastName: value.lastName, email: value.email, role: value.role };
  }
  const changes = event.changes.map((change) => {
    if (!object(change) || !text(change.field) || !nullableText(change.before) || !nullableText(change.after)) throw unavailable();
    return { field: change.field, before: change.before, after: change.after };
  });
  return { _id: event._id, action: event.action, actor,
    resource: { type: event.resource.type, id: event.resource.id, label: event.resource.label },
    changes, requestId: event.requestId, occurredAt: event.occurredAt };
}

/** Limit decoded bytes, including chunked/compressed bodies, within the same deadline. */
async function readJson(response) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") || "") ||
      Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) throw unavailable();
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw unavailable();
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * One authorized read, with no retries or local fallback. The API validates the
 * live browser session/role before passing this identity assertion; cookies and
 * browser bearer tokens never leave it. This adapter owns no database connection.
 */
function createAuditHttpReader({ url, key, timeoutMs = QUERY_TIMEOUT_MS }) {
  const endpoint = `${auditServiceOrigin(url)}/internal/v1/events`;
  auditServiceKey(key);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > QUERY_TIMEOUT_MS)
    throw new TypeError("Audit query deadline must be between 1 and 8000 milliseconds.");

  async function query(path, context = {}, options) {
    const { actorId, role, requestId } = context;
    if (!text(actorId) || !OBJECT_ID.test(actorId) || !["ADMIN", "HR_MANAGER"].includes(role))
      throw new AppError(403, "AUDIT_FORBIDDEN", "An authorized API principal is required.");
    const controller = new AbortController();
    const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(), timeoutMs).unref();
    try {
      const token = jwt.sign({ actorId, role }, key, { algorithm: "HS256", issuer: ISSUER, audience: AUDIENCE,
        subject: "api", expiresIn: MAX_TOKEN_AGE_SECONDS });
      const response = await fetch(endpoint + path, { method: "GET", redirect: "error", credentials: "omit", signal,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json",
          ...(text(requestId) && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId) ? { "X-Request-Id": requestId } : {}) } });
      if (response.status !== 200 && !(response.status === 404 && !options)) throw unavailable();
      const body = await readJson(response);
      if (response.status === 404) {
        if (body?.error?.code === "AUDIT_NOT_FOUND") throw new AppError(404, "AUDIT_NOT_FOUND", "Audit event not found.");
        throw unavailable();
      }
      if (!object(body)) throw unavailable();
      if (!options) {
        const event = publicEvent(body.data);
        if (event._id !== path.slice(1).toLowerCase()) throw unavailable();
        return event;
      }
      const pagination = body.pagination;
      if (!Array.isArray(body.data) || body.data.length > options.limit || !object(pagination) ||
          pagination.page !== options.page || pagination.limit !== options.limit ||
          !Number.isSafeInteger(pagination.totalItems) || pagination.totalItems < 0 ||
          pagination.totalPages !== Math.ceil(pagination.totalItems / options.limit)) throw unavailable();
      return { data: body.data.map(publicEvent), pagination: { page: pagination.page, limit: pagination.limit,
        totalItems: pagination.totalItems, totalPages: pagination.totalPages } };
    } catch (error) {
      if (error instanceof AppError && error.code === "AUDIT_NOT_FOUND") throw error;
      // Raw network errors, remote messages, and credentials must never reach the
      // API error handler/logs. Dependency auth/rate failures are not browser 401s.
      throw unavailable();
    } finally {
      clearTimeout(timer);
      controller.abort(); // Release unread/error bodies as well as active requests.
    }
  }

  return {
    async listEvents(input, context) {
      const options = queryOptions(input);
      // Normalize only after validation. In particular, an inclusive date-only
      // upper bound becomes end-of-day UTC rather than a lossy Date.toString().
      const params = new URLSearchParams(Object.entries(options).map(([name, value]) =>
        [name, value instanceof Date ? value.toISOString() : String(value)]));
      return query(`?${params}`, context, options);
    },
    async getEvent(id, context) { return query(`/${validateAuditId(id)}`, context); },
  };
}

module.exports = { createAuditHttpReader };
