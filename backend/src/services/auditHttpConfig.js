/** Trusted runtime configuration only; browser/event input never chooses a target. */
function auditServiceOrigin(input) {
  let url;
  try { url = new URL(input); } catch { throw new TypeError("AUDIT_SERVICE_URL must be an absolute HTTP(S) origin."); }
  if (typeof input !== "string" || input !== input.trim() || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new TypeError("AUDIT_SERVICE_URL must be an HTTP(S) origin without credentials, path, query, or fragment.");
  return url.origin;
}

function auditServiceKey(key) {
  if (typeof key !== "string" || Buffer.byteLength(key) < 32 || /^replace-/i.test(key))
    throw new TypeError("Audit service credentials must be random secrets of at least 32 bytes.");
  return key;
}

module.exports = { auditServiceOrigin, auditServiceKey };
