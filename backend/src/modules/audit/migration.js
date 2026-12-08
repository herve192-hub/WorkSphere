const { createHash } = require("node:crypto");
const { BSON } = require("mongoose").mongo;
const { ObjectId } = require("mongoose").mongo;
const { AUDIT_COLLECTION, AUDIT_INDEXES, initializeAuditStorage } = require("./storage");
const { auditDocument } = require("./document");
const { outboxCollections } = require("../../outbox");

const CHECKPOINTS = "audit_migration_checkpoints";
const CHECKPOINT_ID = "retained-history-v1";
const read = { readConcern: { level: "majority" }, readPreference: "primary", maxTimeMS: 5000 };
// Preserve BSON numeric types; normal driver promotion could turn int64 into int32.
const historyRead = { ...read, promoteValues: false, promoteLongs: false };
const write = { writeConcern: { w: "majority" } };
function failure(code, report) { return Object.assign(new Error("Audit history migration did not verify."), { code, report }); }

// Canonical Extended JSON retains BSON types and array order while ignoring
// object-key insertion order. Include every private/legacy field in verification.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
function fingerprint(document) {
  return createHash("sha256").update(JSON.stringify(canonical(BSON.EJSON.serialize(document, { relaxed: false })))).digest("hex");
}
function validIdentity(document) {
  const delivery = document._delivery;
  const value = delivery?.sequence;
  const sequence = typeof value === "number" || ["Int32", "Long", "Double"].includes(value?._bsontype) ? Number(value) : NaN;
  return delivery == null || (typeof delivery === "object" && ["employees", "identity"].includes(delivery.producer) &&
    typeof delivery.eventId === "string" && /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/.test(delivery.eventId) &&
    typeof delivery.streamId === "string" && delivery.streamId.length > 0 && Number.isSafeInteger(sequence) && sequence > 0 &&
    typeof delivery.fingerprint === "string" && /^[a-f\d]{64}$/.test(delivery.fingerprint));
}

/**
 * Offline, restartable history copy between explicit databases. Never change
 * producers, outboxes, sequence counters, original history, or retained rows.
 * Operators must stop ALL writers/receivers; cross-database atomicity is absent.
 */
function createAuditHistoryMigration(source, target, { producerDb = source } = {}) {
  if (source.client === target.client && source.databaseName === target.databaseName)
    throw failure("AUDIT_MIGRATION_SAME_DATABASE");
  const from = source.collection(AUDIT_COLLECTION), to = target.collection(AUDIT_COLLECTION);
  const checkpoints = target.collection(CHECKPOINTS);

  async function inspect() {
    const digest = createHash("sha256");
    const report = { sourceCount: 0, legacyCount: 0, deliveryCount: 0, matching: 0, missing: 0, conflicts: 0, invalid: 0 };
    const cursor = from.find({}, historyRead).sort({ _id: 1 }).batchSize(100);
    try {
      for await (const document of cursor) {
        report.sourceCount++;
        if (document._delivery == null) report.legacyCount++; else report.deliveryCount++;
        if (!validIdentity(document)) report.invalid++;
        const hash = fingerprint(document);
        digest.update(hash + "\n");
        const retained = await to.findOne({ _id: document._id }, historyRead);
        if (!retained) report.missing++;
        else if (fingerprint(retained) === hash) report.matching++;
        else report.conflicts++;
      }
    } finally { await cursor.close(); }
    report.sourceDigest = digest.digest("hex");
    report.targetCount = await to.countDocuments({}, read);
    report.producerIntentCount = 0; report.producerSequenceCount = 0;
    report.missingDeliveredCount = 0; report.invalidReceiptCount = 0;
    for (const producer of ["employees", "identity"]) {
      const names = outboxCollections(producer);
      const intents = producerDb.collection(names.events);
      report.producerIntentCount += await intents.countDocuments({}, read);
      report.producerSequenceCount += await producerDb.collection(names.sequences).countDocuments({}, read);
      const receipts = intents.find({ status: "DELIVERED" }, read).batchSize(100);
      try {
        for await (const row of receipts) {
          let expected;
          try {
            if (typeof row.auditId !== "string" || !/^[a-f0-9]{24}$/.test(row.auditId) || row._id !== row.event?.eventId) throw new Error();
            expected = auditDocument(row.event, producer)._delivery;
            if (row.streamId !== expected.streamId) throw new Error();
          } catch { report.invalidReceiptCount++; continue; }
          const retained = await to.findOne({ _id: new ObjectId(row.auditId) }, historyRead);
          if (!retained || !retained._delivery || !Object.entries(expected).every(([key, value]) =>
            key === "sequence" ? Number(retained._delivery[key]) === value : retained._delivery[key] === value)) report.missingDeliveredCount++;
        }
      } finally { await receipts.close(); }
    }
    let indexes;
    try { indexes = await to.listIndexes().toArray(); }
    catch (error) { if (error.code !== 26) throw error; indexes = []; }
    report.targetHasTtl = indexes.some((index) => index.expireAfterSeconds !== undefined);
    // History retention and duplicate identity constraints are part of readiness,
    // including restarts after an operator changes indexes outside the service.
    report.indexesReady = !report.targetHasTtl && AUDIT_INDEXES.every((expected) => {
      const index = indexes.find((item) => item.name === expected.name);
      return index && JSON.stringify(index.key) === JSON.stringify(expected.key) && Boolean(index.unique) === Boolean(expected.unique) &&
        fingerprint(index.partialFilterExpression || {}) === fingerprint(expected.partialFilterExpression || {});
    });
    return report;
  }

  function matches(checkpoint, report) {
    return checkpoint?.version === 1 && checkpoint.sourceDatabase === source.databaseName &&
      checkpoint.targetDatabase === target.databaseName && checkpoint.sourceCount === report.sourceCount &&
      checkpoint.sourceDigest === report.sourceDigest;
  }
  async function checkpoint(report) {
    await checkpoints.replaceOne({ _id: CHECKPOINT_ID }, { _id: CHECKPOINT_ID, version: 1,
      sourceDatabase: source.databaseName, targetDatabase: target.databaseName,
      sourceCount: report.sourceCount, sourceDigest: report.sourceDigest, verifiedAt: new Date() }, { ...write, upsert: true });
  }

  return {
    inspect,
    async verify() {
      const report = await inspect();
      const retained = await checkpoints.findOne({ _id: CHECKPOINT_ID }, read);
      return { ...report, ready: report.indexesReady && !report.missing && !report.conflicts && !report.invalid &&
        !report.missingDeliveredCount && !report.invalidReceiptCount && matches(retained, report) };
    },
    async check({ bootstrapEmpty = false } = {}) {
      let report = await this.verify();
      if (report.ready) return report;
      const retained = await checkpoints.findOne({ _id: CHECKPOINT_ID }, read);
      // Only a genuinely empty first deployment can initialize without an
      // operator-applied copy. Never replace an existing checkpoint with emptiness.
      if (bootstrapEmpty && !retained && report.sourceCount === 0 && report.targetCount === 0 &&
          report.producerIntentCount === 0 && report.producerSequenceCount === 0) {
        await initializeAuditStorage(target);
        await checkpoints.updateOne({ _id: CHECKPOINT_ID }, { $setOnInsert: { version: 1,
          sourceDatabase: source.databaseName, targetDatabase: target.databaseName,
          sourceCount: report.sourceCount, sourceDigest: report.sourceDigest, verifiedAt: new Date() } }, { ...write, upsert: true });
        report = await this.verify();
        if (report.ready) return report;
      }
      throw failure("AUDIT_MIGRATION_REQUIRED", report);
    },
    async apply({ quiesced = false } = {}) {
      if (!quiesced) throw failure("AUDIT_MIGRATION_REQUIRES_QUIESCENCE");
      const before = await inspect();
      const previous = await checkpoints.findOne({ _id: CHECKPOINT_ID }, read);
      // History is append-only. A shortened retained source needs recovery, not
      // a replacement checkpoint that legitimizes its disappearance.
      if (previous?.sourceDatabase === source.databaseName && before.sourceCount < previous.sourceCount)
        throw failure("AUDIT_MIGRATION_SOURCE_CHANGED", before);
      if (before.conflicts || before.invalid || before.targetHasTtl || before.invalidReceiptCount) throw failure("AUDIT_MIGRATION_CONFLICT", before);
      await initializeAuditStorage(target); // Unique indexes fence delivery/sequence conflicts.
      let copied = 0;
      const cursor = from.find({}, historyRead).sort({ _id: 1 }).batchSize(100);
      try {
        for await (const document of cursor) {
          const retained = await to.findOne({ _id: document._id }, historyRead);
          if (retained) {
            if (fingerprint(retained) !== fingerprint(document)) throw failure("AUDIT_MIGRATION_CONFLICT");
            continue;
          }
          try { await to.insertOne(document, write); copied++; }
          catch (error) {
            if (error.code !== 11000) throw error;
            const existing = await to.findOne({ _id: document._id }, historyRead);
            if (!existing || fingerprint(existing) !== fingerprint(document)) throw failure("AUDIT_MIGRATION_CONFLICT");
          }
        }
      } finally { await cursor.close(); }
      const after = await inspect();
      if (after.sourceCount !== before.sourceCount || after.sourceDigest !== before.sourceDigest)
        throw failure("AUDIT_MIGRATION_SOURCE_CHANGED", after);
      if (after.missing || after.conflicts || after.invalid || !after.indexesReady || after.missingDeliveredCount || after.invalidReceiptCount)
        throw failure("AUDIT_MIGRATION_CONFLICT", after);
      await checkpoint(after);
      const verified = await this.verify();
      if (!verified.ready) throw failure("AUDIT_MIGRATION_SOURCE_CHANGED", verified);
      return { ...verified, copied };
    },
  };
}

module.exports = { createAuditHistoryMigration };
