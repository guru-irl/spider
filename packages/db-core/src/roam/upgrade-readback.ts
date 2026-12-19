import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db";
import { assertBatchHeader, batchRecord, isRoamUuid, parseRoamJson, storeScope } from "./codec";
import { canonicalScopedJson, portableEnvelope, readScopedStoreIdentity, scopedHomeDigest, scopedChangeDigest, scopedFileIdentity, type ScopedLedgerRow } from "./scoped-prefix";
import { isLedgerEntity } from "./ledger-codec";
import { LEDGER_DESCRIPTORS, LEDGER_ENTITIES, ledgerOwnerSql } from "./ledger-descriptors";
import { localEntries } from "./local-state";
import * as state from "./upgrade-state";
import type { ScopedPresentReceiver } from "./scoped-types";
import type { BatchHeader, BatchRecord, JsonObject, LedgerChange, MachineId } from "./types";
import type { Completion, Cut, HomeCut, Origin, RootProof, SeedRange, Sha, StoreAck } from "./upgrade-contracts";
import type { StoreKey } from "./types";

function digest(value: unknown): Sha {
  return createHash("sha256").update(canonicalScopedJson(value)).digest("hex") as Sha;
}

const seedColumns = `seq,change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
  writer_session,writer_epoch,schema_version,coalesce(wire_json,body_json) AS portable_json`;

/** A portable snapshot of live rows and their winning versions, including tombstones. */
function seedRows(db: Db, origin: Pick<Completion, "project" | "root" | "home">) {
  verifyCurrentRoot(db, origin);
  const versions = db.prepare(`SELECT c.seq,c.change_id,c.entity,c.row_key,c.op,c.hlc_ms,c.hlc_count,c.origin_machine,c.origin_stream,
    c.writer_session,c.writer_epoch,c.schema_version,coalesce(c.wire_json,c.body_json) AS portable_json,v.deleted
    FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id
    WHERE c.writer_session=? AND v.entity IN (${LEDGER_ENTITIES.map(() => "?").join(",")})`)
    .all(origin.root, ...LEDGER_ENTITIES) as Array<ScopedLedgerRow & { deleted: number }>;
  const rows = versions.map(row => {
    const record = portableEnvelope(row, origin.home.key);
    const { seq: _seq, ...envelope } = record;
    return { entity: row.entity, key: row.row_key, deleted: row.deleted, envelope };
  });
  rows.sort((a, b) => a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return rows;
}

function readSeedHomeIdentity(db: Db): ScopedPresentReceiver {
  if (db.pragma("user_version") !== 14 || !db.raw.inTransaction) return readScopedStoreIdentity(db);
  if (!db.raw.name || db.raw.name === ":memory:") throw new Error("Seed home must be file backed");
  const meta = db.prepare(`SELECT machine_id AS machineId, stream_id AS stream, store_key AS storeKey,
    roamable, importing, problem FROM roam_meta WHERE id=1`).get() as
    { machineId: MachineId; stream: string; storeKey: StoreKey; roamable: number; importing: number; problem: string | null } | undefined;
  if (!meta || !isRoamUuid(meta.machineId) || !isRoamUuid(meta.stream) || storeScope(meta.storeKey) !== "worktree" ||
      meta.roamable !== 1 || meta.importing !== 0 || meta.problem !== null) throw new Error("Seed home is not ready");
  return { kind: "present", store: { machineId: meta.machineId, stream: meta.stream, storeKey: meta.storeKey },
    instance: scopedFileIdentity(db.raw.name).instance };
}

export function describeSeed(db: Db, cut: Extract<HomeCut, { kind: "home" }>, range: SeedRange): Completion {
  const items = new Set(cut.rows.map(row => canonicalScopedJson([row.session, row.uuid])));
  return describeRange(db, cut, range, items.size);
}

function describeRange(db: Db, cut: Origin, range: SeedRange, selectedCount: number): Completion {
  const identity = readSeedHomeIdentity(db);
  if (identity.store.storeKey !== cut.project || cut.home.key !== cut.project || identity.store.machineId !== cut.home.machine ||
      identity.store.stream !== cut.home.stream || identity.instance !== cut.home.instance ||
      !Number.isSafeInteger(range.after) || range.after < cut.home.through || !Number.isSafeInteger(range.through) ||
      range.through < range.after || new Set(range.ids).size !== range.ids.length) throw new Error("Invalid seed identity or range");
  const changes = db.prepare(`SELECT ${seedColumns} FROM roam_changes WHERE seq>? AND seq<=? AND writer_session=? ORDER BY seq`)
    .all(range.after, range.through, cut.root) as ScopedLedgerRow[];
  if (changes.length !== range.ids.length || changes.some((row, i) => row.change_id !== range.ids[i] || row.seq !== range.after + i + 1) ||
      (range.ids.length === 0 ? range.through !== range.after || range.after !== cut.home.through : changes.at(-1)?.seq !== range.through)) {
    throw new Error("Seed range does not match stored changes");
  }
  const envelopes = changes.map(row => {
    const record = portableEnvelope(row, cut.home.key);
    if (!isLedgerEntity(record.entity) || record.schema !== 15 || record.writerEpoch !== cut.epoch ||
        record.clock.machine !== cut.home.machine || record.clock.stream !== cut.home.stream) throw new Error("Invalid seed envelope");
    return scopedChangeDigest(record) as Sha;
  });
  const snapshot = seedRows(db, cut);
  const workCount = (db.prepare("SELECT count(*) AS count FROM ledger_work WHERE project=? AND session_id=?")
    .get(cut.project, cut.root) as { count: number }).count;
  if (workCount !== selectedCount || (workCount === 0 && range.ids.length !== 0) || snapshot.length !== range.ids.length ||
      snapshot.some(entry => !range.ids.includes(entry.envelope.changeId))) throw new Error("Seed rows do not match range");
  const { project, root, input, home, epoch, history } = cut;
  const value = { project, root, input, home, epoch, history, ...range, count: workCount, envelopes, rows: digest(snapshot) };
  return { ...value, result: digest(value) };
}

/** Close the first native seed under the caller's enrollment fence. The
 * persisted stream, not the last page or the old mapping, names its rows. */
export function describeNativeEnrollment(db: Db, project: string, root: string): Completion {
  if (!db.raw.inTransaction || !isAbsolute(project)) throw new Error("Expected a fenced native enrollment");
  const original = state.readRoot(db, project, root);
  if (original.kind !== "native" || original.enrollment || original.owner.project !== project || original.owner.root !== root) {
    throw new SeedHistoryMismatch("Missing original native conversion");
  }
  const { instance, store: { machineId: machine, stream, storeKey: key } } = readScopedStoreIdentity(db);
  const epoch = db.prepare(`SELECT epoch FROM roam_sessions WHERE session_id=? AND state='active'
    AND EXISTS (SELECT 1 FROM roam_meta WHERE id=1 AND capture_enabled=1)`).pluck().get(root);
  const progress = db.prepare("SELECT entity,complete FROM roam_seed_progress WHERE session_id=?").all(root) as
    { entity: string; complete: number }[];
  const complete = new Set(progress.filter(row => row.complete === 1).map(row => row.entity));
  if (storeScope(key) !== "worktree" || typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1 ||
      complete.size !== progress.length || !complete.has("sessions") || LEDGER_ENTITIES.some(entity => !complete.has(entity))) {
    throw new SeedHistoryMismatch("Incomplete native enrollment");
  }
  const changes = db.prepare(`SELECT seq,change_id,entity,op FROM roam_changes WHERE writer_session=?
    AND entity IN (${LEDGER_ENTITIES.map(() => "?").join(",")}) ORDER BY seq`).all(root, ...LEDGER_ENTITIES) as
    { seq: number; change_id: string; entity: string; op: string }[];
  if (changes.some(row => row.op !== "put")) throw new SeedHistoryMismatch("Changed native enrollment");
  const through = changes.at(-1)?.seq ?? db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes WHERE writer_session=?").pluck().get(root) as number;
  const after = through - changes.length;
  const prefix = db.prepare(`SELECT ${seedColumns} FROM roam_changes WHERE seq<=? ORDER BY seq`).iterate(after) as Iterable<ScopedLedgerRow>;
  const hash = createHash("sha256").update("[");
  let seq = 0;
  for (const row of prefix) {
    if (row.seq !== ++seq) throw new SeedHistoryMismatch("Incomplete native prefix");
    if (seq > 1) hash.update(",");
    hash.update(canonicalScopedJson(portableEnvelope(row, key)));
  }
  if (seq !== after) throw new SeedHistoryMismatch("Incomplete native prefix");
  const home = { machine, key, instance, stream, through: after, digest: hash.update("]").digest("hex") as Sha };
  const history = scopedHomeDigest([]) as Completion["history"];
  return describeRange(db, { project: key, root, input: original.owner.input, home, history, epoch },
    { after, through, ids: changes.map(row => row.change_id) }, changes.filter(row => row.entity === "ledger_work").length);
}

export type SeedConflict = {
  version: 1; key: StoreKey; receiver: MachineId; instance: string; stream: string; generation: Sha; root: string;
  result: Sha; rows: Sha; presented: Sha; observed: Sha; reason: string;
};

/** A conflict is durable until an explicit, reviewed reconciliation removes it. */
export function readSeedConflict(db: Db, key: StoreKey, receiver: MachineId, root: string): SeedConflict | undefined {
  const text = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").pluck()
    .get(canonicalScopedJson(["conflict", key, receiver, root])) as string | undefined;
  if (text === undefined) return undefined;
  const value: unknown = parseRoamJson(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid seed conflict");
  const conflict = value as SeedConflict;
  if (Object.keys(conflict).sort().join(",") !== "generation,instance,key,observed,presented,reason,receiver,result,root,rows,stream,version" ||
      conflict.version !== 1 || conflict.key !== key || conflict.receiver !== receiver || conflict.root !== root ||
      !isRoamUuid(conflict.receiver) || !isRoamUuid(conflict.stream) || !root || !conflict.reason?.trim() ||
      [conflict.instance, conflict.generation, conflict.result, conflict.rows, conflict.presented, conflict.observed]
        .some(value => typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) || canonicalScopedJson(conflict) !== text) {
    throw new Error("Invalid seed conflict");
  }
  return conflict;
}

function observedRootDigest(db: Db, result: Completion): Sha {
  const versions = db.prepare(`SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted
    FROM roam_versions WHERE entity=? AND row_key=?`);
  const rows = LEDGER_ENTITIES.flatMap(entity => {
    const descriptor = LEDGER_DESCRIPTORS[entity];
    const columns = descriptor.columns.map(column => `source.${column} AS ${column}`).join(",");
    const bodies = db.prepare(`SELECT ${columns} FROM ${descriptor.table} AS source
      WHERE ${ledgerOwnerSql(descriptor.owner, "source", "project")}=?
        AND ${ledgerOwnerSql(descriptor.owner, "source", "session_id")}=? ORDER BY source.${descriptor.key}`)
      .all(result.project, result.root) as JsonObject[];
    return bodies.map(body => ({ entity, body, version: versions.get(entity, body[descriptor.key]) ?? null }));
  });
  const history = db.prepare(`SELECT change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,body_json,wire_json FROM roam_changes WHERE writer_session=?
    AND entity IN (${LEDGER_ENTITIES.map(() => "?").join(",")}) ORDER BY change_id`).all(result.root, ...LEDGER_ENTITIES);
  return digest({ rows, history });
}

function recordSeedConflict(db: Db, receiver: ScopedPresentReceiver, generation: Sha, result: Completion,
  previous: StoreAck["entries"][number] | undefined, reason: string): SeedConflict {
  const existing = readSeedConflict(db, receiver.store.storeKey, receiver.store.machineId, result.root);
  if (existing) return existing;
  const conflict: SeedConflict = { version: 1, key: receiver.store.storeKey, receiver: receiver.store.machineId,
    instance: receiver.instance, stream: receiver.store.stream, generation, root: result.root,
    result: previous?.result ?? result.result, rows: previous?.kind === "verified" ? previous.rows : result.rows,
    presented: result.result, observed: observedRootDigest(db, result), reason };
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k,proof) VALUES (?,?)")
    .run(canonicalScopedJson(["conflict", conflict.key, conflict.receiver, conflict.root]), canonicalScopedJson(conflict));
  return conflict;
}

export function acknowledgeStore(db: Db, results: readonly Completion[], receiver: ScopedPresentReceiver): StoreAck {
  if (db.raw.inTransaction) throw new Error("Store acknowledgement requires a new transaction");
  return db.raw.transaction(() => {
    const identity = readScopedStoreIdentity(db);
    if (!isDeepStrictEqual(identity, receiver)) throw new Error("Store acknowledgement receiver changed");
    const binding = state.readBinding(db);
    if (!binding) throw new Error("Missing upgrade binding");
    const store = state.readUpgrade(db);
    if ((store.kind !== "upgrade" && store.kind !== "native") || store.instance !== receiver.instance ||
        store.machine !== receiver.store.machineId || store.stream !== receiver.store.stream ||
        store.key !== receiver.store.storeKey && (store.kind !== "native" || !results.length || results.some(value => {
          const root = state.readRoot(db, receiver.store.storeKey, value.root);
          return root.kind !== "native" || root.owner.project !== store.key || !isDeepStrictEqual(root.enrollment, value);
        }))) {
      throw new Error("Store acknowledgement binding changed");
    }
    if (new Set(results.map(result => result.root)).size !== results.length) throw new Error("Duplicate seed roots");
    const previous = state.readAck(db, receiver.store.storeKey, receiver.store.machineId);
    if (previous && (!isDeepStrictEqual(previous.receiver, receiver) || previous.manifest !== store.manifest ||
        previous.generation !== binding.generation)) throw new Error("Saved acknowledgement binding changed");
    const additions = previous ? results.filter(result => !previous.entries.some(entry => entry.root === result.root)) : [];
    if (store.kind !== "native" && previous && (previous.entries.some(entry => !results.some(result => result.root === entry.root)) ||
        additions.some(result => !db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k=?")
          .get(canonicalScopedJson(["post-cut", receiver.store.storeKey, result.root]))))) {
      throw new Error("Saved acknowledgement requires the complete root set");
    }
    const gaps = unresolvedDependencies(db, receiver.store.storeKey);
    // Bulk windows do not identify every root in the remaining input. Hold all
    // roots until that window commits or is explicitly reconciled.
    const pending = localEntries(db, "bulk-apply").length > 0;
    const unresolved = (root: string) => pending || gaps.all || gaps.roots.has(root);
    const entries = results.map(result => {
      const held = (reason: string) => ({ root: result.root, result: result.result, kind: "held" as const, reason });
      try {
        const conflict = readSeedConflict(db, receiver.store.storeKey, receiver.store.machineId, result.root);
        if (conflict) return held(conflict.reason);
        if (result.project !== receiver.store.storeKey || result.home.key !== result.project) return held("Store key differs");
        if (unresolved(result.root)) return held("Unresolved delivery evidence");
        const { result: claimed, ...body } = result;
        if (digest(body) !== claimed) return held("Seed result digest differs");
        verifySeedHistory(db, result);
        if (!previous || additions.includes(result) || store.kind === "native" && db.prepare(
          "SELECT 1 FROM roam_seed_progress WHERE session_id=? AND complete<>1").get(result.root)) {
          const proof = state.readRoot(db, result.project, result.root);
          if (proof.kind === "native" && !isDeepStrictEqual(result, describeNativeEnrollment(db, proof.owner.project, result.root))) {
            return held("Native enrollment differs from the closed seed");
          }
        }
        const snapshot = seedRows(db, result);
        const count = (db.prepare("SELECT count(*) AS count FROM ledger_work WHERE project=? AND session_id=?")
          .get(result.project, result.root) as { count: number }).count;
        const history = db.prepare(`SELECT change_id FROM roam_changes WHERE writer_session=?
          AND entity IN (${LEDGER_ENTITIES.map(() => "?").join(",")})`).all(result.root, ...LEDGER_ENTITIES) as Array<{ change_id: string }>;
        const expected = new Set(result.ids);
        const saved = previous?.entries.find(entry => entry.root === result.root);
        // After the original readback, ordinary authorized edits can replace
        // winners. The pinned seed history and current versions still have to
        // verify; the immutable ack remains the proof of the earlier snapshot.
        const later = history.some(row => !expected.has(row.change_id));
        if (saved?.kind === "verified" && saved.result === result.result && saved.rows === result.rows && later) {
          return { root: result.root, result: result.result, kind: "verified" as const, rows: result.rows };
        }
        if (count !== result.count || digest(snapshot) !== result.rows || snapshot.length !== result.ids.length ||
            snapshot.some(row => !expected.has(row.envelope.changeId)) || history.length !== expected.size || later) {
          return held("Installed rows differ from seed");
        }
        return { root: result.root, result: result.result, kind: "verified" as const, rows: result.rows };
      } catch (error) {
        if (error instanceof SeedHistoryMismatch) return held(error.message);
        throw error;
      }
    });
    // Keep cut order stable when a new session sorts before an older root. A box observes
    // only the hub stream, even when the box was the original home.
    const cuts: Cut[] = [];
    if (binding.hub === receiver.store.machineId) {
      const homes = new Map<MachineId, Cut>();
      for (const { home } of [...results].sort((a, b) => a.root < b.root ? -1 : a.root > b.root ? 1 : 0)) {
        const prior = homes.get(home.machine);
        if (prior && !isDeepStrictEqual(prior, home)) throw new Error("Inconsistent home cuts");
        homes.set(home.machine, home);
      }
      cuts.push(...[...homes.values()].sort((a, b) => a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0));
    } else {
      const cut = binding.hubCut;
      if (!cut || cut.machine !== binding.hub || cut.key !== receiver.store.storeKey) throw new Error("Missing or invalid hub cut");
      cuts.push(cut);
    }
    entries.sort((a, b) => a.root < b.root ? -1 : a.root > b.root ? 1 : 0);
    let ack: StoreAck = { receiver, manifest: store.manifest, generation: binding.generation, cuts, entries };
    if (previous) {
      if (isDeepStrictEqual(previous, ack)) return previous;
      const checked = entries.map(entry => {
        const saved = previous.entries.find(value => value.root === entry.root);
        if (!saved) return entry;
        if (isDeepStrictEqual(saved, entry)) return saved;
        if (saved.kind === "held" && saved.result === entry.result) return saved;
        if (entry.kind === "held" && saved.result === entry.result && unresolved(entry.root)) return entry;
        const result = results.find(value => value.root === entry.root)!;
        const reason = entry.kind === "held" ? entry.reason : "Saved acknowledgement differs";
        const conflict = recordSeedConflict(db, receiver, binding.generation, result, saved, reason);
        return { root: entry.root, result: entry.result, kind: "held" as const, reason: conflict.reason };
      });
      ack = { ...ack, entries: checked };
      if (additions.length) state.saveAck(db, { ...ack,
        entries: checked.filter(entry => additions.some(result => result.root === entry.root)) });
      return ack;
    }
    state.saveAck(db, ack);
    return ack;
  }).immediate();
}

class SeedHistoryMismatch extends Error {}

// Native conversion is keyed by the original project path. Enrollment is
// keyed by the assigned store. Keep both proofs, with distinct row digests.
function nativeAuthority(db: Db, root: Extract<RootProof, { kind: "native" }>, value: Completion, receiver: ScopedPresentReceiver) {
  if (!isAbsolute(root.owner.project) || root.owner.root !== value.root || root.owner.input !== value.input ||
      value.home.machine !== receiver.store.machineId || value.home.instance !== receiver.instance ||
      value.home.stream !== receiver.store.stream || !isDeepStrictEqual(value.history, scopedHomeDigest([]))) return false;
  const original = state.readRoot(db, root.owner.project, value.root);
  return isDeepStrictEqual(original, { ...root, enrollment: null });
}

/** Verify the pinned original envelopes, not mutable current winners. */
export function verifySeedHistory(db: Db, result: Completion): void {
  const receiver = readScopedStoreIdentity(db);
  if (result.project !== receiver.store.storeKey || result.home.key !== result.project) {
    throw new SeedHistoryMismatch("Seed store identity differs from its pin");
  }
  const root = state.readRoot(db, result.project, result.root);
  if (readSeedConflict(db, receiver.store.storeKey, receiver.store.machineId, result.root)) {
    throw new SeedHistoryMismatch("Seed conflict requires reconciliation");
  }
  const pinned = root?.kind === "waiting" ? root.expected : root?.kind === "home" ? root.value : root?.enrollment;
  if (!pinned || !isDeepStrictEqual(pinned, result)) throw new SeedHistoryMismatch("Seed result differs from its pin");
  const { project, root: id, input, home, epoch, history } = result;
  if ((root.kind === "waiting" && !isDeepStrictEqual(root.origin, { project, root: id, input, home, epoch, history })) ||
      (root.kind === "native" && !nativeAuthority(db, root, result, receiver))) {
    throw new SeedHistoryMismatch("Seed authority differs from its pin");
  }
  const { result: claimed, ...description } = result;
  if (digest(description) !== claimed || !Number.isSafeInteger(result.count) || result.count < 0 ||
      !Number.isSafeInteger(result.after) || result.after < 0 || result.after < result.home.through ||
      !Number.isSafeInteger(result.through) || result.through < result.after || result.ids.length !== result.envelopes.length ||
      result.through - result.after !== result.ids.length ||
      new Set(result.ids).size !== result.ids.length || result.ids.some(id => !id) ||
      result.envelopes.some(digest => !/^[a-f0-9]{64}$/.test(digest))) {
    throw new SeedHistoryMismatch("Invalid seed result");
  }
  if (result.count === 0) {
    if (result.ids.length !== 0 || result.after !== result.through || result.after !== result.home.through ||
        result.rows !== "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945") {
      throw new SeedHistoryMismatch("Invalid zero seed result");
    }
    return;
  }
  if (!result.ids.length) throw new SeedHistoryMismatch("Missing original seed IDs");
  const find = db.prepare(`SELECT seq,change_id,entity,row_key,op,hlc_ms,hlc_count,origin_machine,origin_stream,
    writer_session,writer_epoch,schema_version,coalesce(wire_json,body_json) AS portable_json
    FROM roam_changes WHERE change_id=?`);
  const work = new Set<string>();
  for (const [index, id] of result.ids.entries()) {
    const row = find.get(id) as ScopedLedgerRow | undefined;
    if (!row) throw new SeedHistoryMismatch("Missing original seed envelope");
    let record;
    try { record = portableEnvelope(row, receiver.store.storeKey); }
    catch { throw new SeedHistoryMismatch("Invalid original seed envelope"); }
    if (record.schema !== 15 || !isLedgerEntity(record.entity) || record.writerSession !== result.root ||
        record.writerEpoch !== result.epoch || record.clock.machine !== result.home.machine ||
        record.clock.stream !== result.home.stream || scopedChangeDigest(record) !== result.envelopes[index]) {
      throw new SeedHistoryMismatch("Original seed envelope differs from its pin");
    }
    if (record.entity === "ledger_work" && record.op === "put") {
      if (work.has(record.rowKey)) throw new SeedHistoryMismatch("Duplicate original seed work");
      work.add(record.rowKey);
    }
  }
  if (work.size !== result.count) throw new SeedHistoryMismatch("Seed item count differs from original history");
}

function verifyCurrentRoot(db: Db, result: Pick<Completion, "project" | "root" | "home">): void {
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new SeedHistoryMismatch("Invalid Ledger references");
  const version = db.prepare(`SELECT v.change_id AS version_id,v.hlc_ms AS version_ms,v.hlc_count AS version_count,
      v.origin_machine AS version_machine,v.origin_stream AS version_stream,v.deleted,
      c.seq,c.change_id,c.entity,c.row_key,c.op,c.hlc_ms,c.hlc_count,c.origin_machine,c.origin_stream,
      c.writer_session,c.writer_epoch,c.schema_version,coalesce(c.wire_json,c.body_json) AS portable_json
    FROM roam_versions v LEFT JOIN roam_changes c ON c.change_id=v.change_id WHERE v.entity=? AND v.row_key=?`);
  const live = new Set<string>();
  for (const entity of LEDGER_ENTITIES) {
    const descriptor = LEDGER_DESCRIPTORS[entity];
    const columns = descriptor.columns.map(column => `source.${column} AS ${column}`).join(",");
    const rows = db.prepare(`SELECT ${columns} FROM ${descriptor.table} AS source
      WHERE ${ledgerOwnerSql(descriptor.owner, "source", "project")}=?
        AND ${ledgerOwnerSql(descriptor.owner, "source", "session_id")}=?`).all(result.project, result.root) as JsonObject[];
    for (const body of rows) {
      const key = body[descriptor.key];
      if (typeof key !== "string") throw new SeedHistoryMismatch("Invalid Ledger row key");
      const row = version.get(entity, key) as (ScopedLedgerRow & { version_id: string; version_ms: number; version_count: number;
        version_machine: string; version_stream: string; deleted: number }) | undefined;
      if (!row || row.deleted !== 0 || !row.change_id || row.version_id !== row.change_id || row.entity !== entity ||
          row.row_key !== key || row.writer_session !== result.root || row.version_ms !== row.hlc_ms ||
          row.version_count !== row.hlc_count || row.version_machine !== row.origin_machine || row.version_stream !== row.origin_stream) {
        throw new SeedHistoryMismatch("Unproved Ledger row version");
      }
      let record;
      try { record = portableEnvelope(row, result.home.key); }
      catch { throw new SeedHistoryMismatch("Invalid Ledger winning envelope"); }
      if (record.schema !== 15 || record.op !== "put" || !isDeepStrictEqual(record.body, body)) {
        throw new SeedHistoryMismatch("Ledger row differs from its winning envelope");
      }
      live.add(canonicalScopedJson([entity, key]));
    }
  }
  const missingWinner = db.prepare(`SELECT 1 FROM roam_versions v LEFT JOIN roam_changes c ON c.change_id=v.change_id
    WHERE c.change_id IS NULL AND v.entity IN (${LEDGER_ENTITIES.map(() => "?").join(",")}) LIMIT 1`).get(...LEDGER_ENTITIES);
  if (missingWinner) throw new SeedHistoryMismatch("Missing Ledger winning envelope");
  const winners = db.prepare(`SELECT v.entity,v.row_key,v.deleted FROM roam_versions v
    JOIN roam_changes c ON c.change_id=v.change_id WHERE c.writer_session=?`).all(result.root) as
      Array<{ entity: string; row_key: string; deleted: number }>;
  for (const winner of winners) {
    if (!isLedgerEntity(winner.entity)) continue;
    if (winner.deleted !== 0 && winner.deleted !== 1) throw new SeedHistoryMismatch("Invalid Ledger tombstone");
    const row = version.get(winner.entity, winner.row_key) as (ScopedLedgerRow & { version_id: string; version_ms: number;
      version_count: number; version_machine: string; version_stream: string; deleted: number }) | undefined;
    if (!row || row.change_id !== row.version_id || row.entity !== winner.entity || row.row_key !== winner.row_key ||
        row.writer_session !== result.root || row.version_ms !== row.hlc_ms || row.version_count !== row.hlc_count ||
        row.version_machine !== row.origin_machine || row.version_stream !== row.origin_stream ||
        (winner.deleted === 1) !== (row.op === "delete")) throw new SeedHistoryMismatch("Unproved Ledger winning envelope");
    try {
      if (portableEnvelope(row, result.home.key).schema !== 15) throw new Error("Wrong schema");
    } catch { throw new SeedHistoryMismatch("Invalid Ledger winning envelope"); }
    const present = live.has(canonicalScopedJson([winner.entity, winner.row_key]));
    if ((winner.deleted === 0) !== present) throw new SeedHistoryMismatch("Missing or extra Ledger winner");
    if (winner.deleted === 1) {
      const descriptor = LEDGER_DESCRIPTORS[winner.entity];
      if (db.prepare(`SELECT 1 FROM ${descriptor.table} WHERE ${descriptor.key}=?`).get(winner.row_key)) {
        throw new SeedHistoryMismatch("Ledger tombstone has a live row");
      }
    }
  }
}

// Contradictory pins cannot admit a seed or narrow a gap to just one root.
function importRoot(db: Db, key: string, session: string): RootProof | undefined {
  try { return state.readRoot(db, key, session); }
  catch (error) {
    if (error instanceof state.InvalidRootProof) return undefined;
    throw error;
  }
}

export function assessSeedImport(db: Db, change: LedgerChange, sender: MachineId): "seed" | "verified" | "hold" {
  const store = state.readUpgrade(db);
  const receiver = readScopedStoreIdentity(db);
  const key = receiver.store.storeKey;
  if (readSeedConflict(db, key, receiver.store.machineId, change.writerSession)) return "hold";
  if (!("manifest" in store)) return "verified";
  const binding = state.readBinding(db);
  if (!binding) return "hold";
  const root = importRoot(db, key, change.writerSession);
  if (!root) return "hold";
  const expected = root.kind === "waiting" ? root.expected : root.kind === "home" ? root.value : root.enrollment;
  if (!expected || expected.project !== key || expected.root !== change.writerSession || expected.home.key !== key) return "hold";
  const origin = { project: expected.project, root: expected.root, input: expected.input, home: expected.home,
    epoch: expected.epoch, history: expected.history };
  if (root.kind === "waiting" && !isDeepStrictEqual(root.origin, origin)) return "hold";
  if (root.kind === "native" && !nativeAuthority(db, root, expected, receiver)) return "hold";
  const ack = state.readAck(db, key, receiver.store.machineId);
  const atHub = binding.hub === receiver.store.machineId;
  const cut = atHub ? expected.home : binding.hubCut;
  if (ack && cut && cut.key === key && (atHub || cut.machine === binding.hub && ack.cuts.length === 1) &&
      isDeepStrictEqual(ack.receiver, receiver) && ack.generation === binding.generation &&
      ack.manifest === store.manifest && ack.cuts.some(saved => isDeepStrictEqual(saved, cut)) &&
      ack.entries.some(entry => entry.kind === "verified" && entry.root === expected.root &&
        entry.result === expected.result && entry.rows === expected.rows)) {
    try { verifySeedHistory(db, expected); verifyCurrentRoot(db, expected); return "verified"; }
    catch (error) { if (error instanceof SeedHistoryMismatch) return "hold"; throw error; }
  }
  const index = expected.ids.indexOf(change.changeId);
  if (index < 0 || expected.ids.lastIndexOf(change.changeId) !== index || expected.envelopes.length !== expected.ids.length ||
      expected.home.machine !== change.clock.machine || expected.home.stream !== change.clock.stream ||
      expected.epoch !== change.writerEpoch || (sender !== binding.hub && sender !== expected.home.machine) ||
      scopedChangeDigest({ ...change, seq: 1 }) !== expected.envelopes[index]) return "hold";
  return "seed";
}

export function checkSeedImport(db: Db, change: LedgerChange, sender: MachineId): "accept" | "hold" {
  return assessSeedImport(db, change, sender) === "hold" ? "hold" : "accept";
}

function gapKey(header: BatchHeader, seq: number): string {
  return canonicalScopedJson(["gap", header.senderMachine, header.senderStream, seq]);
}

function gapFor(header: BatchHeader, row: BatchRecord, reason: string) {
  assertBatchHeader(header);
  const checked = batchRecord(row, header.storeKey);
  if (checked.seq <= header.after || checked.seq > header.through || !reason.trim()) throw new Error("Invalid gap evidence");
  // A relay reference is not an envelope. Its original must be proved before it
  // can be classified; do not turn an unexplained reference into a receipt.
  if ("relayedChangeId" in checked) throw new Error("Gap requires the original roaming envelope");
  return { version: 1, sender: header.senderMachine, stream: header.senderStream, seq: checked.seq,
    id: checked.changeId, digest: scopedChangeDigest(checked),
    root: checked.entity === "session_homes" ? checked.rowKey : checked.writerSession, reason };
}

export function includeGapDependency(db: Db, result: { all: boolean; roots: Set<string> }, key: string, dependency: string | null): void {
  if (dependency === null) { result.all = true; return; }
  if (result.roots.has(dependency)) return;
  const tuple = canonicalScopedJson(["root", key, dependency]);
  if (!db.prepare("SELECT 1 FROM main.roam_ledger_upgrade WHERE k IN (?,?)")
      .get(tuple, canonicalScopedJson(["post-cut", key, dependency])) || !importRoot(db, key, dependency)) {
    result.all = true;
    return;
  }
  result.roots.add(dependency);
}

export function unresolvedDependencies(db: Db, key: string): { all: boolean; roots: Set<string> } {
  const result = { all: false, roots: new Set<string>() };
  const rows = db.prepare("SELECT k,proof FROM main.roam_ledger_upgrade WHERE substr(k,1,7)=?")
    .iterate('["gap",') as IterableIterator<{ k: string; proof: string }>;
  for (const row of rows) {
    let value: unknown;
    try { value = parseRoamJson(row.proof); } catch { throw new Error("Invalid gap evidence"); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid gap evidence");
    const gap = value as Record<string, unknown>;
    if (Object.keys(gap).sort().join(",") !== "digest,id,reason,root,sender,seq,stream,version" ||
        gap.version !== 1 || !isRoamUuid(gap.sender) || !isRoamUuid(gap.stream) ||
        typeof gap.seq !== "number" || !Number.isSafeInteger(gap.seq) || gap.seq < 1 ||
        typeof gap.id !== "string" || !gap.id || typeof gap.reason !== "string" || !gap.reason.trim() ||
        typeof gap.digest !== "string" || !/^[a-f0-9]{64}$/.test(gap.digest) ||
        !(gap.root === null || typeof gap.root === "string" && !!gap.root) ||
        row.k !== canonicalScopedJson(["gap", gap.sender, gap.stream, gap.seq]) || row.proof !== canonicalScopedJson(gap)) {
      throw new Error("Invalid gap evidence");
    }
    includeGapDependency(db, result, key, gap.root as string | null);
  }
  return result;
}

export function assertRecordedGap(db: Db, header: BatchHeader, row: BatchRecord): boolean {
  const existing = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").pluck()
    .get(gapKey(header, row.seq)) as string | undefined;
  if (existing === undefined) return false;
  let parsed: unknown;
  try { parsed = parseRoamJson(existing); } catch { throw new Error("Invalid gap evidence"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      typeof (parsed as { reason?: unknown }).reason !== "string") throw new Error("Invalid gap evidence");
  const gap = gapFor(header, row, (parsed as { reason: string }).reason);
  if (!isDeepStrictEqual(parsed, gap) || existing !== canonicalScopedJson(gap)) throw new Error("Conflicting gap evidence");
  return true;
}

export function recordUnresolved(db: Db, header: BatchHeader, row: BatchRecord, reason: string): void {
  if (!db.raw.inTransaction) throw new Error("Gap evidence requires the merge transaction");
  const gap = gapFor(header, row, reason);
  const key = gapKey(header, row.seq);
  const existing = db.prepare("SELECT proof FROM main.roam_ledger_upgrade WHERE k=?").pluck().get(key) as string | undefined;
  if (existing !== undefined) {
    if (existing !== canonicalScopedJson(gap)) throw new Error("Conflicting gap evidence");
    return;
  }
  db.prepare("INSERT INTO main.roam_ledger_upgrade(k,proof) VALUES (?,?)").run(key, canonicalScopedJson(gap));
}
