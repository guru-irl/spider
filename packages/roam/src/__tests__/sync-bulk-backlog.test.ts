import { createHash } from "node:crypto";
import nodeFs, { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync, type WriteStream } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { openDb, SCHEMA_VERSION, type Db } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it, onTestFinished, vi } from "vitest";
import { exportBatch } from "@spider/db-core/roam/export";
import type { JsonObject } from "@spider/db-core/roam/types";
import { handleAgentOperation } from "../agent";
import { pullArtifact, stageArtifact, transferArtifact } from "../artifacts";
import { parseConfig } from "../config";
import { loadPeerState, savePeerState } from "../peer-state";
import type { ArtifactJournal } from "../journal";
import { createV0ArtifactTransport, createV0SyncTransport, handleRelocateAgent, type RelocateAgentRequest } from "../relocate/remote";
import { scheduleOldMoveCopies } from "../relocate/move-copies";
import type { CallOptions } from "../contracts";
import type { RelocateAdapterOptions } from "../relocate/types";
import { acquireSweepLease, acquireTransferLease, manifestDigest, openOutgoingStaging, openStaging, readPrivate, sourceChunk } from "../staging";
import { createStorePort, sweepBatchFiles } from "../stores";
import { createSync } from "../sync";
import { deferred } from "./relocate-fakes";
import { BOX, HUB, network } from "./sync-fixture";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const insert = "INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight',?,1)";
const ids = "SELECT uuid FROM global_memory ORDER BY uuid";

it("accepts lower bulk limits but refuses to raise the hard byte and transaction caps", () => {
  const config = { role: "box", machineId: BOX, hubMachineId: HUB, coreUnit: "fixture.service" };
  expect(parseConfig(config).limits).toMatchObject({ bulkCutoffBytes: 8 * 1024 * 1024, bulkMaxBytes: 512 * 1024 * 1024, bulkApplyRows: 20_000 });
  const limits = { bulkCutoffBytes: 1024, bulkMaxBytes: 16_384, bulkApplyRows: 3 };
  expect(parseConfig({ ...config, limits }).limits).toMatchObject(limits);
  expect(() => parseConfig({ ...config, limits: { bulkMaxBytes: 512 * 1024 * 1024 + 1 } })).toThrow(/bulk limit/i);
  expect(() => parseConfig({ ...config, limits: { bulkApplyRows: 20_001 } })).toThrow(/bulk limit/i);
});

function fixture(legacy = false, beforeBulkApply?: (db: Db) => void) {
  const f = network();
  const remote = f.remotes.get(BOX)!;
  Object.assign(f.config.limits, { targetBatchBytes: 800, bulkCutoffBytes: 1800, bulkMaxBytes: 512 * 1024, bulkApplyRows: 2 });
  const stores = createStorePort(f.config, f.global.db, { stagingRoot: f.root });
  onTestFinished(() => { stores.close(); f.close(); });
  const outbound: string[] = [], inbound: string[] = [], pushedChunks: number[] = [], pushedRanges: number[] = [];
  const unexpected = (): never => { throw new Error("Unexpected operation in the replication fixture"); };
  const git = { run: unexpected, journal: remote.ports.journal, limits: f.config.limits, scratch: remote.global.root, worktreeCommand: null };
  const options: RelocateAdapterOptions = {
    root: remote.global.root, globalDb: remote.global.db, config: remote.ports.config, limits: f.config.limits,
    journal: remote.ports.journal, clock: f.clock, transport: f.transport, git,
    homes: { read: unexpected, initialize: unexpected, compareAndSwap: unexpected, list: unexpected },
    sync: { start: unexpected, stop: unexpected, sync: unexpected, barriers: unexpected },
    workspaceImport: { ...git, resolveCommonRepository: unexpected, lastExportedSnapshot: unexpected, verifiedArtifactPath: unexpected },
  };
  const hooks: {
    read?: typeof f.transport.read;
    capacity?: number | null;
    before?: (request: RelocateAgentRequest, call: CallOptions) => void | Promise<void>;
    after?: (request: RelocateAgentRequest, value: JsonObject | undefined) => void;
    override?: (request: RelocateAgentRequest) => unknown;
  } = {};
  const wire = createV0SyncTransport(createV0ArtifactTransport({ ...f.transport, async read(peer, file, call) {
    return (hooks.read ?? f.transport.read)(peer, file, call);
  }, async exec(_peer, argv, call) {
    expect(argv).toEqual(["roam", "agent", "--v0"]);
    const request = JSON.parse(call.stdin!.toString()) as RelocateAgentRequest;
    const old = legacy || hooks.capacity === null;
    const input = request.kind === "artifact" ? request.input as { action: string; index: number; from: number; operation: { args: { kind: string } } } : undefined;
    if (input?.action === "begin") {
      outbound.push(input.operation.args.kind);
      if (old && outbound.at(-1) !== "batch") throw new Error("Legacy peer does not accept a new artifact kind");
    }
    if (input?.operation.args.kind === "bulk-batch") {
      if (input.action === "chunk") pushedChunks.push(input.index);
      if (input.action === "missing") pushedRanges.push(input.from);
    }
    if (old && request.kind === "data" && ("bulkStoreV1" in request.operation.args || "bulk" in request.operation.args))
      throw new Error("Legacy peer rejects bulk operation arguments");
    if (hooks.before) await hooks.before(request, call);
    const reply = (hooks.override?.(request) ?? await handleRelocateAgent(request, options)) as { ok: boolean; value?: { outcome?: { value?: JsonObject } } };
    const value = reply.value?.outcome?.value;
    if (value && "bulkStoreV1" in value) {
      if (old) delete value.bulkStoreV1;
      else if (hooks.capacity !== undefined) value.bulkStoreV1 = hooks.capacity;
    }
    if (request.kind === "data" && request.operation.kind === "export" && value?.artifact)
      inbound.push((value.artifact as { kind: string }).kind);
    hooks.after?.(request, value);
    return Buffer.from(JSON.stringify(reply));
  } }, HUB));
  const receiving = beforeBulkApply ? { ...stores, accept: ((key, artifact, beforeApply, movePriority) =>
    stores.accept(key, artifact, () => { beforeApply?.(); if (artifact.bulk) beforeBulkApply(f.global.db); }, movePriority)) as typeof stores.accept } : stores;
  const restart = (clock = f.clock) => createSync({ ...f, clock, globalDb: f.global.db, stagingRoot: f.root, transport: wire, stores: receiving });
  return { f, remote, sync: restart(), restart, inbound, outbound, pushedChunks, pushedRanges, hooks, wire };
}

it.each(["absent", "present", "missing", "relative", "error", "unknown", "younger", "threshold", "multiple", "first-present", "second-present", "invalid-pins", "duplicate-pins", "release-new", "release-corrupt", "release-mismatch", "export-unreleased", "export-epoch", "export-malformed", "snapshot-header", "snapshot-hash", "artifact-id", "artifact-kind", "export-header-id", "export-header-machine", "release-machine", "orphan-null"] as const)("expires a real box export only when snapshot evidence is %s", async state => {
  const { f, remote, sync } = fixture();
  remote.global.db.prepare(insert).run("box-row", "fixture");
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  const file = join(remote.global.root, "roam", "journal.db"), db = openDb(file, { fileMustExist: true }), now = Date.now();
  let id = "", snapshotFile = "";
  const snapshotPaths: string[] = [], snapshotChecks: string[] = [];
  try {
    const exports = db.prepare("SELECT operation_id, result_json FROM roam_operations WHERE kind='export'").all() as { operation_id: string; result_json: string }[];
    const selected = exports.find(row => JSON.parse(row.result_json).value.artifact !== null);
    expect(selected).toBeDefined();
    id = selected!.operation_id;
    const action = db.prepare("SELECT seq,result_json FROM roam_operation_actions WHERE operation_id=? AND action='export-snapshot'").get(id) as { seq: number; result_json: string };
    expect(action).toBeDefined();
    const snapshot = JSON.parse(action.result_json);
    snapshotFile = snapshot.file; snapshotPaths.push(snapshotFile);
    expect(existsSync(snapshotFile)).toBe(false);
    if (state === "present") writeFileSync(snapshotFile, "keep");
    if (state === "missing") delete snapshot.file;
    if (state === "relative") snapshot.file = "relative";
    if (state === "error") snapshot.file = "/\u0000";
    if (state === "snapshot-header") snapshot.header = { ...snapshot.header, after: 999 };
    if (state === "snapshot-hash") snapshot.sha256 = snapshot.sha256 === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
    if (state === "multiple" || state === "first-present" || state === "second-present") {
      const second = { ...snapshot };
      if (state === "first-present") { writeFileSync(snapshotFile, "keep"); second.file = `${snapshotFile}-second`; }
      if (state === "second-present") { second.file = `${snapshotFile}-second`; writeFileSync(second.file, "keep"); snapshotFile = second.file; }
      snapshotPaths.push(second.file);
      const max = db.prepare("SELECT max(seq) AS seq FROM roam_operation_actions").get() as { seq: number };
      db.prepare("UPDATE roam_operation_actions SET seq=? WHERE operation_id=? AND action='done'").run(max.seq + 2, id);
      db.prepare("INSERT INTO roam_operation_actions(seq,operation_id,action,result_json) VALUES (?,?,'export-snapshot',?)")
        .run(max.seq + 1, id, JSON.stringify(second));
    }
    if (state === "invalid-pins") writeLocal(remote.global.db, "sync-peer", HUB, { pending: null });
    if (state === "duplicate-pins") {
      writeLocal(remote.global.db, "sync-peer", HUB, { pending: {} });
      const stream = `spider-local:sync-peer:${JSON.stringify([HUB, { pending: {}, different: true }])}`;
      remote.global.db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES ('',?,0)").run(stream);
    }
    if (state === "unknown") db.prepare("UPDATE roam_operation_actions SET action='unknown-action' WHERE seq=?").run(action.seq);
    else if (["missing", "relative", "error", "snapshot-header", "snapshot-hash"].includes(state)) db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE seq=?").run(JSON.stringify(snapshot), action.seq);
    const completedAt = state === "younger" ? now - 2 * 24 * 60 * 60_000 : state === "threshold" ? now - 7 * 24 * 60 * 60_000 : 1;
    if (state === "younger") remote.ports.config.limits.retentionMs = 1;
    expect(db.prepare("UPDATE roam_operations SET completed_at=? WHERE operation_id IN (?,?)").run(completedAt, id, `release-${id}`).changes).toBe(2);
    if (state === "release-machine") db.prepare("UPDATE roam_operations SET machine_id=? WHERE operation_id=?").run(HUB, `release-${id}`);
    if (state === "release-new") db.prepare("UPDATE roam_operations SET completed_at=? WHERE operation_id=?").run(now, `release-${id}`);
    if (state === "release-corrupt") db.prepare("UPDATE roam_operation_actions SET result_json='{}' WHERE operation_id=? AND action='done'").run(`release-${id}`);
    if (state === "release-mismatch") {
      const releaseId = `release-${id}`, row = db.prepare("SELECT result_json FROM roam_operations WHERE operation_id=?").get(releaseId) as { result_json: string };
      const result = JSON.parse(row.result_json);
      result.value.sha256 = result.value.sha256 === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
      const encoded = JSON.stringify(result);
      db.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run(encoded, releaseId);
      db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(encoded, releaseId);
    }
    if (state === "export-unreleased") db.prepare("UPDATE roam_operations SET released=0 WHERE operation_id=?").run(id);
    if (state === "export-epoch") db.prepare("UPDATE roam_operations SET expected_epoch=1 WHERE operation_id=?").run(id);
    if (state === "export-malformed") db.prepare("UPDATE roam_operations SET references_json='{' WHERE operation_id=?").run(id);
    if (state === "orphan-null") {
      const releaseId = `release-${id}`, encoded = JSON.stringify({ value: { released: null } });
      db.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run(encoded, releaseId);
      db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(encoded, releaseId);
      db.prepare("DELETE FROM roam_operation_actions WHERE operation_id=?").run(id);
      db.prepare("DELETE FROM roam_operations WHERE operation_id=?").run(id);
    }
    if (state === "export-header-id" || state === "export-header-machine") {
      const result = JSON.parse(selected!.result_json);
      if (state === "export-header-id") result.value.header.batchId = "00000000-0000-4000-8000-000000000099";
      else result.value.header.senderMachine = HUB;
      snapshot.header = result.value.header;
      db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE seq=?").run(JSON.stringify(snapshot), action.seq);
      const encoded = JSON.stringify(result);
      db.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run(encoded, id);
      db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(encoded, id);
    }
    if (state === "artifact-id" || state === "artifact-kind") {
      const result = JSON.parse(selected!.result_json);
      if (state === "artifact-id") result.value.artifact.id = "another";
      else result.value.artifact.kind = "workspace";
      const encoded = JSON.stringify(result);
      db.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run(encoded, id);
      db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(encoded, id);
    }
  } finally { db.close(); }
  let fire!: () => void, finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => now, later(ms: number, fn: () => void) { if (ms === 0) fire = fn; else finished(); return () => {}; } };
  const originalLstat = nodeFs.lstatSync;
  const lstat = state === "first-present" ? vi.spyOn(nodeFs, "lstatSync").mockImplementation(((path, options) => {
    if (typeof path === "string" && snapshotPaths.includes(path)) snapshotChecks.push(path);
    return Reflect.apply(originalLstat, nodeFs, [path, options]);
  }) as typeof nodeFs.lstatSync) : undefined;
  if (lstat) syncBuiltinESMExports();
  const stop = scheduleOldMoveCopies(remote.global.root, remote.ports.config, clock, remote.global.db);
  try { fire(); await done; await stop(); } finally { if (lstat) { lstat.mockRestore(); syncBuiltinESMExports(); } }
  if (state === "first-present") expect(snapshotChecks).toEqual(snapshotPaths);
  const journal = remote.ports.journal as ArtifactJournal;
  if (state === "absent" || state === "multiple") {
    expect(journal.lookupOperation(id)).toBeNull();
    expect(journal.lookupOperation(`release-${id}`)).toBeNull();
  } else {
    if (state === "orphan-null") expect(journal.lookupOperation(id)).toBeNull();
    else expect(journal.lookupOperation(id)?.state).toBe("done");
    expect(journal.lookupOperation(`release-${id}`)?.state).toBe("done");
    if (state === "present" || state === "first-present" || state === "second-present") expect(readFileSync(snapshotFile, "utf8")).toBe("keep");
  }
});

it("revisits a real box export on the next daily cleanup", async () => {
  const { f, remote, sync } = fixture();
  remote.global.db.prepare(insert).run("daily-row", "fixture");
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  let now = Date.now(), id = "";
  const db = openDb(join(remote.global.root, "roam", "journal.db"), { fileMustExist: true });
  try {
    const exports = db.prepare("SELECT operation_id,result_json FROM roam_operations WHERE kind='export'").all() as { operation_id: string; result_json: string }[];
    id = exports.find(row => JSON.parse(row.result_json).value.artifact !== null)!.operation_id;
    db.prepare("UPDATE roam_operations SET completed_at=? WHERE operation_id IN (?,?)")
      .run(now - 6 * 24 * 60 * 60_000, id, `release-${id}`);
  } finally { db.close(); }
  let scheduled!: () => void, delay = -1, finished!: () => void;
  let done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => now, later(ms: number, fn: () => void) {
    scheduled = fn; delay = ms; if (ms !== 0) finished(); return () => {};
  } };
  const stop = scheduleOldMoveCopies(remote.global.root, remote.ports.config, clock, remote.global.db);
  expect(delay).toBe(0); scheduled(); await done;
  const journal = remote.ports.journal as ArtifactJournal;
  expect(journal.lookupOperation(id)?.state).toBe("done");
  expect(delay).toBe(24 * 60 * 60_000);
  now += 2 * 24 * 60 * 60_000;
  done = new Promise<void>(resolve => { finished = resolve; });
  scheduled(); await done; await stop();
  expect(journal.lookupOperation(id)).toBeNull();
  expect(journal.lookupOperation(`release-${id}`)).toBeNull();
});

it("expires an explicit null hub cleanup acknowledgement without an export", async () => {
  const { f, remote, sync } = fixture();
  remote.global.db.prepare(insert).run("null-release", "fixture");
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  const file = join(f.global.root, "roam", "journal.db"), db = openDb(file, { fileMustExist: true });
  let id = "";
  try {
    const exports = db.prepare("SELECT operation_id,result_json FROM roam_operations WHERE kind='export'").all() as { operation_id: string; result_json: string }[];
    id = exports.find(row => JSON.parse(row.result_json).value.artifact !== null)!.operation_id;
    const releaseId = `release-${id}`, encoded = JSON.stringify({ value: { released: null } });
    db.prepare("DELETE FROM roam_operation_actions WHERE operation_id=?").run(id);
    db.prepare("DELETE FROM roam_operations WHERE operation_id=?").run(id);
    db.prepare("UPDATE roam_operations SET result_json=?,completed_at=1 WHERE operation_id=?").run(encoded, releaseId);
    db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(encoded, releaseId);
  } finally { db.close(); }
  let fire!: () => void, finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => Date.now(), later(ms: number, fn: () => void) { if (ms === 0) fire = fn; else finished(); return () => {}; } };
  const stop = scheduleOldMoveCopies(f.global.root, f.config, clock, f.global.db);
  fire(); await done; await stop();
  expect((f.journal as ArtifactJournal).lookupOperation(`release-${id}`)).toBeNull();
});

it("keeps a null hub release when its export is unreadable", async () => {
  const { f, remote, sync } = fixture();
  remote.global.db.prepare(insert).run("unreadable-export", "fixture");
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  const db = openDb(join(f.global.root, "roam", "journal.db"), { fileMustExist: true });
  let id = "";
  try {
    const exports = db.prepare("SELECT operation_id,result_json FROM roam_operations WHERE kind='export'").all() as { operation_id: string; result_json: string }[];
    id = exports.find(row => JSON.parse(row.result_json).value.artifact !== null)!.operation_id;
    const releaseId = `release-${id}`, encoded = JSON.stringify({ value: { released: null } });
    db.prepare("UPDATE roam_operations SET result_json=?,completed_at=1 WHERE operation_id=?").run(encoded, releaseId);
    db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(encoded, releaseId);
    db.prepare("UPDATE roam_operations SET references_json='{',completed_at=1 WHERE operation_id=?").run(id);
  } finally { db.close(); }
  let fire!: () => void, finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => Date.now(), later(ms: number, fn: () => void) { if (ms === 0) fire = fn; else finished(); return () => {}; } };
  const stop = scheduleOldMoveCopies(f.global.root, f.config, clock, f.global.db);
  fire(); await done; await stop();
  const journal = f.journal as ArtifactJournal;
  expect(journal.lookupOperation(id)?.state).toBe("done");
  expect(journal.lookupOperation(`release-${id}`)?.state).toBe("done");
});

it("keeps a hub export and release when their recorded hashes disagree", async () => {
  const { f, remote, sync } = fixture();
  remote.global.db.prepare(insert).run("mismatch", "fixture");
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  const db = openDb(join(f.global.root, "roam", "journal.db"), { fileMustExist: true });
  let id = "";
  try {
    const exports = db.prepare("SELECT operation_id,result_json FROM roam_operations WHERE kind='export'").all() as { operation_id: string; result_json: string }[];
    id = exports.find(row => JSON.parse(row.result_json).value.artifact !== null)!.operation_id;
    const releaseId = `release-${id}`;
    const saved = db.prepare("SELECT result_json FROM roam_operations WHERE operation_id=?").get(releaseId) as { result_json: string };
    const result = JSON.parse(saved.result_json);
    result.value.sha256 = result.value.sha256 === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64);
    const encoded = JSON.stringify(result);
    db.prepare("UPDATE roam_operations SET result_json=?,completed_at=1 WHERE operation_id=?").run(encoded, releaseId);
    db.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(encoded, releaseId);
    db.prepare("UPDATE roam_operations SET completed_at=1 WHERE operation_id=?").run(id);
  } finally { db.close(); }
  let fire!: () => void, finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => Date.now(), later(ms: number, fn: () => void) { if (ms === 0) fire = fn; else finished(); return () => {}; } };
  const stop = scheduleOldMoveCopies(f.global.root, f.config, clock, f.global.db);
  fire(); await done; await stop();
  const journal = f.journal as ArtifactJournal;
  expect(journal.lookupOperation(id)?.state).toBe("done");
  expect(journal.lookupOperation(`release-${id}`)?.state).toBe("done");
});

it.each(["hub", "box"] as const)("expires schema 14 exports on the %s but keeps invalid schema versions", async role => {
  const { f, remote, sync } = fixture();
  remote.global.db.prepare(insert).run("schema-row", "fixture");
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  const root = role === "hub" ? f.global.root : remote.global.root;
  const journal = (role === "hub" ? f.journal : remote.ports.journal) as ArtifactJournal;
  const file = join(root, "roam", "journal.db"), db = openDb(file, { fileMustExist: true });
  const ids: string[] = [];
  try {
    const source = db.prepare("SELECT * FROM roam_operations WHERE kind='export' AND json_extract(result_json,'$.value.artifact') IS NOT NULL").get() as Record<string, unknown>;
    expect(source).toBeDefined();
    const actions = db.prepare("SELECT action,result_json FROM roam_operation_actions WHERE operation_id=? ORDER BY seq").all(source.operation_id) as { action: string; result_json: string }[];
    const release = db.prepare("SELECT * FROM roam_operations WHERE operation_id=?").get(`release-${source.operation_id}`) as Record<string, unknown>;
    expect(release).toBeDefined();
    for (const [i, schema] of [14, 0, 1.5, "14", SCHEMA_VERSION + 1].entries()) {
      const id = `00000000-0000-4000-8000-${String(i + 100).padStart(12, "0")}`;
      ids.push(id);
      const exported = JSON.parse(source.result_json as string);
      exported.value.header.batchId = id; exported.value.header.schema = schema; exported.value.artifact.id = id;
      const result = JSON.stringify(exported);
      db.prepare(`INSERT INTO roam_operations(operation_id,machine_id,expected_epoch,kind,digest,result_json,references_json,released,completed_at)
        VALUES (?,?,?,?,?,?,?,?,1)`).run(id, source.machine_id, source.expected_epoch, source.kind, source.digest, result, source.references_json, 1);
      for (const action of actions) {
        const value = JSON.parse(action.result_json);
        if (action.action === "export-snapshot") { value.header.batchId = id; value.header.schema = schema; }
        db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,?,?)")
          .run(id, action.action, action.action === "done" ? result : JSON.stringify(value));
      }
      const released = JSON.parse(release.result_json as string);
      if (released.value.released !== null) released.value.released = id;
      const releaseResult = JSON.stringify(released), releaseId = `release-${id}`;
      db.prepare(`INSERT INTO roam_operations(operation_id,machine_id,expected_epoch,kind,digest,result_json,references_json,released,completed_at)
        VALUES (?,?,?,?,?,?,?,?,1)`).run(releaseId, release.machine_id, release.expected_epoch, release.kind, release.digest, releaseResult, release.references_json, release.released);
      db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,'done',?)").run(releaseId, releaseResult);
    }
  } finally { db.close(); }
  let fire!: () => void, finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => Date.now(), later(ms: number, fn: () => void) { if (ms === 0) fire = fn; else finished(); return () => {}; } };
  const stop = scheduleOldMoveCopies(root, role === "hub" ? f.config : remote.ports.config, clock, role === "hub" ? f.global.db : remote.global.db);
  fire(); await done; await stop();
  expect(journal.lookupOperation(ids[0])).toBeNull();
  expect(journal.lookupOperation(`release-${ids[0]}`)).toBeNull();
  for (const id of ids.slice(1)) {
    expect(journal.lookupOperation(id)?.state).toBe("done");
    expect(journal.lookupOperation(`release-${id}`)?.state).toBe("done");
  }
});

it("preserves every journal ID belonging to an in-flight pull", async () => {
  const { f, remote, sync, hooks } = fixture();
  remote.global.db.prepare(insert).run("pending-row", "fixture");
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "release-export" && value) throw new Error("Lost release reply");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  expect(pending).toBeDefined();
  const ids = [pending.id, `pull-${pending.id}`, `send-${pending.id}`, `accept-${pending.id}`, `import-${pending.id}`, `release-${pending.id}`];
  const journal = f.journal as ArtifactJournal;
  for (const [id, kind] of [[ids[2], "artifact-transfer"], [ids[4], "import"]] as const) {
    if (!journal.lookupOperation(id)) {
      journal.begin({ id, machineId: BOX, expectedEpoch: null, kind, args: {} }); journal.record(id, "done", {});
    }
  }
  const before = ids.map(id => ({ state: journal.lookupOperation(id), actions: journal.read(id) }));
  expect(before.every(row => row.state !== null)).toBe(true);
  const db = openDb(join(f.global.root, "roam", "journal.db"), { fileMustExist: true });
  try { for (const id of ids) db.prepare("UPDATE roam_operations SET completed_at=CASE WHEN result_json IS NULL THEN NULL ELSE 1 END,released=1 WHERE operation_id=?").run(id); }
  finally { db.close(); }
  let fire!: () => void, finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => Date.now(), later(ms: number, fn: () => void) { if (ms === 0) fire = fn; else finished(); return () => {}; } };
  const stop = scheduleOldMoveCopies(f.global.root, f.config, clock, f.global.db);
  fire(); await done; await stop();
  expect(ids.map(id => ({ state: journal.lookupOperation(id), actions: journal.read(id) }))).toEqual(before);
});

it.each([
  ["hub", "small"], ["hub", "bulk"], ["hub", "empty"],
  ["box", "small"], ["box", "bulk"], ["box", "empty"],
] as const)("expires a real %s %s export after seven days", async (role, size) => {
  const { f, remote, sync } = fixture();
  if (size !== "empty") for (let i = 0; i < (size === "bulk" ? 3 : 1); i++)
    remote.global.db.prepare(insert).run(`entry-${i}`, "fixture".repeat(size === "bulk" ? 200 : 1));
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  const root = role === "hub" ? f.global.root : remote.global.root;
  const journal = (role === "hub" ? f.journal : remote.ports.journal) as ArtifactJournal;
  const db = openDb(join(root, "roam", "journal.db"), { fileMustExist: true });
  let id = "", release = false;
  try {
    const exports = db.prepare("SELECT operation_id,result_json,released FROM roam_operations WHERE kind='export'").all() as
      { operation_id: string; result_json: string; released: number }[];
    const selected = exports.find(row => (JSON.parse(row.result_json).value.artifact === null) === (size === "empty"));
    expect(selected).toBeDefined();
    if (size === "bulk") expect(JSON.parse(selected!.result_json).value.artifact.kind).toBe("bulk-batch");
    expect(selected!.released).toBe(1);
    id = selected!.operation_id;
    release = !!db.prepare("SELECT 1 FROM roam_operations WHERE operation_id=?").get(`release-${id}`);
    db.prepare("UPDATE roam_operations SET completed_at=1 WHERE operation_id IN (?,?)").run(id, `release-${id}`);
  } finally { db.close(); }
  let fire!: () => void, finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const clock = { now: () => Date.now(), later(ms: number, fn: () => void) { if (ms === 0) fire = fn; else finished(); return () => {}; } };
  const stop = scheduleOldMoveCopies(root, role === "hub" ? f.config : remote.ports.config, clock, role === "hub" ? f.global.db : remote.global.db);
  fire(); await done; await stop();
  expect(journal.lookupOperation(id)).toBeNull();
  if (release) expect(journal.lookupOperation(`release-${id}`)).toBeNull();
});

it.each(["small", "bulk", "empty"] as const)("records real %s sync actions on both roles", async size => {
  const { f, remote, sync } = fixture();
  if (size !== "empty") for (const [db, prefix] of [[f.global.db, "hub"], [remote.global.db, "box"]] as const) {
    for (let i = 0; i < (size === "bulk" ? 3 : 1); i++) db.prepare(insert).run(`${prefix}-${i}`, prefix.repeat(size === "bulk" ? 250 : 3));
  }
  expect((await sync.sync(BOX)).filter(row => row.code)).toEqual([]);
  for (const [role, root] of [["hub", f.global.root], ["box", remote.global.root]] as const) {
    const db = openDb(join(root, "roam", "journal.db"), { fileMustExist: true });
    try {
      const rows = db.prepare(`SELECT o.kind, a.action FROM roam_operations o JOIN roam_operation_actions a USING(operation_id)
        WHERE o.result_json IS NOT NULL ORDER BY o.operation_id,a.seq`).all() as { kind: string; action: string }[];
      const shapes: Record<string, string[]> = {};
      for (const row of rows) (shapes[row.kind] ??= []).push(row.action);
      const names = Object.fromEntries(Object.entries(shapes).map(([kind, actions]) => [kind, [...new Set(actions)].sort()]));
      const common = size === "empty" ? {} : role === "hub" ? {
        "sync-accept": ["done", "staged"], import: ["done"], "artifact-pull": ["done"],
        "release-export": ["done"], "artifact-transfer": size === "bulk" ? ["bulk-chunks", "done", "layout"] : ["done", "layout"],
      } : { import: ["done", "validation-attempt"], "release-export": ["done"], "artifact-transfer": ["done"] };
      expect(names).toEqual({ export: role === "hub" ? ["done"] : ["done", "export-snapshot"], ...common });
    } finally { db.close(); }
  }
});

it.each(["push", "pull"] as const)("sends a large %s backlog as one gzip artifact to a capable peer", async direction => {
  const { f, remote, sync, inbound, outbound } = fixture();
  const [source, sink, sent] = direction === "push" ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  await expect(sync.syncGlobal(f.peers[0])).resolves.toBeUndefined();
  expect(sent).toEqual(["bulk-batch"]);
  expect(sink.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
  expect(sink.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([{ through_seq: 3 }]);
});

it.each(["push", "pull"] as const)("starts the next capped bulk %s at the committed through sequence", async direction => {
  const { f, remote, sync, hooks } = fixture();
  f.config.limits.bulkMaxBytes = 4500;
  const [source, sink] = direction === "push" ? [f.global.db, remote.global.db] : [remote.global.db, f.global.db];
  const expected = ["a", "b", "c", "d"];
  let relay: unknown;
  if (direction === "pull") {
    sink.prepare(insert).run("already-here", "proof");
    relay = sink.prepare("SELECT change_id FROM roam_changes WHERE row_key='already-here'").pluck().get();
    await sync.sync(BOX);
    expected.push("already-here");
    expected.sort();
  }
  for (const id of ["a", "b", "c", "d"]) source.prepare(insert).run(id, id.repeat(1000));
  const headers: unknown[] = [], relayed: unknown[] = [];
  const bulkArtifacts = new Set<string>();
  hooks.before = request => {
    if (direction === "push" && request.kind === "data" && request.operation.kind === "import" && "bulk" in request.operation.args)
      headers.push(request.operation.args.header);
  };
  hooks.after = (request, value) => {
    if (direction !== "pull" || request.kind !== "data" || request.operation.kind !== "export" || !value?.bulk) return;
    headers.push(value.header);
    bulkArtifacts.add(request.operation.id);
  };
  hooks.read = async (peer, file, call) => {
    const bytes = await f.transport.read(peer, file, call);
    if ([...bulkArtifacts].some(id => file.includes(`${sep}${id}${sep}`))) {
      for (const line of gunzipSync(bytes).toString("utf8").trimEnd().split("\n").slice(1)) {
        const record = JSON.parse(line);
        if (record.relayedChangeId) relayed.push(record);
      }
    }
    return bytes;
  };
  await sync.sync(BOX);
  const shift = direction === "pull" ? 1 : 0;
  expect(headers).toEqual([
    expect.objectContaining({ after: 0, through: 2 + shift, count: 2 + shift }),
    expect.objectContaining({ after: 2 + shift, through: 4 + shift, count: 2 }),
  ]);
  expect(relayed).toEqual(direction === "pull" ? [{ seq: 1, relayedChangeId: relay }] : []);
  expect(sink.prepare(ids).pluck().all()).toEqual(expected);
  expect(sink.prepare("SELECT through_seq FROM roam_receipts ORDER BY through_seq").pluck().all()).toEqual([2 + shift, 4 + shift]);
});

it.each(["push", "pull"] as const)("keeps batches for a large %s backlog with an old peer", async direction => {
  const { f, remote, sync, inbound, outbound } = fixture(true);
  const [source, sink, sent] = direction === "push" ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  await expect(sync.syncGlobal(f.peers[0])).resolves.toBeUndefined();
  expect(sent).toEqual(["batch", "batch", "batch"]);
  expect(sink.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
});

it.each([
  ["push", null], ["push", 6000], ["pull", null], ["pull", 6000],
] as const)("rebuilds a pending %s with batches after the advertised bulk cap becomes %s", async (direction, reduced) => {
  const { f, remote, sync, restart, hooks, inbound, outbound } = fixture();
  const [source, sink, sent] = direction === "push" ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  if (direction === "push") hooks.before = request => {
    if (request.kind === "data" && request.operation.kind === "import") throw new Error("Fixture interrupted before import delivery");
  };
  else hooks.read = async () => { throw new Error("Fixture interrupted before a chunk arrived"); };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(sent).toEqual(["bulk-batch"]);
  expect(sink.prepare(ids).all()).toEqual([]);
  hooks.before = hooks.read = undefined;
  hooks.capacity = reduced;
  if (reduced !== null) remote.ports.config.limits = { ...f.config.limits, bulkMaxBytes: reduced };
  await restart().syncGlobal(f.peers[0]);
  expect(sent).toEqual(["bulk-batch", "batch", "batch", "batch"]);
  expect(sink.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
  expect(sink.prepare("SELECT through_seq FROM roam_receipts ORDER BY through_seq").all()).toEqual([{ through_seq: 1 }, { through_seq: 2 }, { through_seq: 3 }]);
});

it.each(["push", "pull"] as const)("re-exports a refused bulk %s as batches", async direction => {
  const { f, remote, sync, restart, hooks, inbound, outbound } = fixture();
  const [source, sink, sent] = direction === "push" ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  if (direction === "push") {
    // Lose the first refusal reply after the box deletes the rejected staging.
    let refusing = false;
    hooks.before = request => {
      if (request.kind === "data" && request.operation.kind === "import" && "bulk" in request.operation.args) {
        refusing = true;
        (request.operation.args.bulk as JsonObject).rawSha256 = "f".repeat(64);
      }
    };
    hooks.after = () => { if (refusing) { refusing = false; throw new Error("Fixture lost the import refusal reply"); } };
    expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
    expect(sink.prepare(ids).all()).toEqual([]);
    hooks.after = undefined;
    const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["push:global"];
    const journal = f.journal as ArtifactJournal;
    const cancel = journal.cancel.bind(journal);
    const interruption = vi.spyOn(journal, "cancel").mockImplementation(id => {
      if (id === pending.id) throw new Error("Fixture interrupted cleanup after dropping its files");
      cancel(id);
    });
    onTestFinished(() => interruption.mockRestore());
    await expect(restart().syncGlobal(f.peers[0])).rejects.toThrow("Fixture interrupted cleanup");
    expect(existsSync(pending.batch!.file)).toBe(false);
    interruption.mockRestore();
  } else hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "export" && value?.bulk)
      (value.bulk as JsonObject).rawSha256 = "f".repeat(64);
  };
  await restart().syncGlobal(f.peers[0]);
  expect(sent).toEqual(["bulk-batch", "batch", "batch", "batch"]);
  expect(sink.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
});

it("uses the committed receipt instead of resending bulk to a downgraded peer", async () => {
  const { f, remote, sync, restart, hooks, outbound } = fixture();
  for (const id of ["a", "b", "c"]) f.global.db.prepare(insert).run(id, id.repeat(1000));
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "import" && value?.through === 3)
      throw new Error("Fixture lost the committed receipt reply");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(remote.global.db.prepare(ids).pluck().all()).toEqual(["a", "b", "c"]);
  expect(outbound).toEqual(["bulk-batch"]);
  hooks.after = undefined;
  hooks.capacity = null;
  await restart().syncGlobal(f.peers[0]);
  expect(outbound).toEqual(["bulk-batch"]);
  expect(remote.global.db.prepare("SELECT through_seq FROM roam_receipts").pluck().all()).toEqual([3]);
});

it.each(["batch", "bulk-batch"] as const)("recovers a lost %s pull release reply without requesting its deleted manifest", async kind => {
  const { f, remote, sync, restart, hooks, inbound } = fixture();
  const rows = kind === "batch" ? ["a"] : ["a", "b", "c"];
  for (const id of rows) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  let lost = false;
  hooks.after = (request, value) => {
    if (!lost && request.kind === "data" && request.operation.kind === "release-export" && value) {
      lost = true; throw new Error("Release reply lost after deletion");
    }
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(lost).toBe(true);
  expect(inbound).toEqual([kind]);
  expect(f.global.db.prepare(ids).pluck().all()).toEqual(rows);
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  expect(pending?.exported).toBeTruthy();
  const descriptor = pending.exported!.artifact as JsonObject;
  const failedPage = await handleAgentOperation({ id: `${pending.id}-page-0`, machineId: BOX, expectedEpoch: null, kind: "split",
    args: { artifactId: pending.id, manifestDigest: descriptor.manifestDigest, head: descriptor.head, pageBytes: descriptor.pageBytes, index: 0 } }, remote.ports);
  expect(failedPage.code).toBe(1); // A previous version can already have reached this state.
  hooks.after = undefined;
  hooks.before = request => {
    if (request.kind === "data" && request.operation.kind === "release-export" && request.operation.args.exportId === pending.id)
      throw new Error("Release retry unavailable");
  };
  expect(await restart().sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]?.id).toBe(pending.id);
  let obsoletePages = 0;
  hooks.before = request => {
    if (request.kind === "data" && request.operation.kind === "split" && request.operation.args.artifactId === pending.id) obsoletePages++;
  };
  const result = await restart().sync(BOX);
  expect(result.filter(row => row.code)).toEqual([]);
  expect(result.some(row => row.reason === "pulled")).toBe(true);
  expect(obsoletePages).toBe(0);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]).toBeUndefined();
  expect(f.global.db.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=?").pluck().get(BOX)).toBe(1);
  expect(await restart().sync(BOX)).toEqual([]);
});

function forgetHistoricalBoxBatch(root: string, id: string): void {
  const db = openDb(join(root, "roam", "journal.db"), { fileMustExist: true });
  try { db.raw.transaction(() => {
    for (const operationId of [id, `release-${id}`]) {
      db.prepare("DELETE FROM roam_operation_actions WHERE operation_id=?").run(operationId);
      expect(db.prepare("DELETE FROM roam_operations WHERE operation_id=?").run(operationId).changes).toBe(1);
    }
  }).immediate(); } finally { db.close(); }
}

it("recovers an expired release from a peer using the older missing-export response", async () => {
  const { f, remote, sync, restart, hooks } = fixture();
  remote.global.db.prepare(insert).run("old-peer-row", "fixture");
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "release-export" && value) throw new Error("Lost committed reply");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  forgetHistoricalBoxBatch(remote.global.root, pending.id);
  hooks.after = undefined;
  hooks.override = request => {
    if (request.kind !== "data" || request.operation.kind !== "release-export" || request.operation.args.exportId !== pending.id) return undefined;
    remote.ports.journal.begin(request.operation);
    return { ok: true, value: { version: 1, outcome: { code: 1, reason: "Agent operation failed", operationId: request.operation.id,
      home: null, epoch: null, repairCommand: null, value: null, operationKind: "release-export", causeCode: "unexpected-release-export" } } };
  };
  expect((await restart().sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(f.global.db.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=?").pluck().get(BOX)).toBe(1);
  expect((remote.ports.journal as ArtifactJournal).lookupOperation(`release-${pending.id}`)?.state).toBe("pending");
});

it.each(["batch", "bulk-batch"] as const)("completes a committed %s pull after the peer pruned its release history", async kind => {
  const { f, remote, sync, restart, hooks } = fixture();
  const rows = kind === "batch" ? ["a"] : ["a", "b", "c"];
  for (const id of rows) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "release-export" && value)
      throw new Error("Release reply lost after deletion");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  forgetHistoricalBoxBatch(remote.global.root, pending.id);
  expect(remote.ports.journal.read(pending.id)).toEqual([]);
  hooks.after = undefined;
  expect((await restart().sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(f.global.db.prepare(ids).pluck().all()).toEqual(rows);
  expect((f.journal as ArtifactJournal).lookupOperation(`release-${pending.id}`)?.state).toBe("done");
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]).toBeUndefined();
  expect(await restart().sync(BOX)).toEqual([]);
});

it("recovers a committed bulk pull already marked for abandonment", async () => {
  const { f, remote, sync, restart, hooks } = fixture();
  for (const id of ["a", "b", "c"]) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "release-export" && value)
      throw new Error("Release reply lost after deletion");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const state = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes);
  expect(state.pending["pull:global"]?.exported?.bulk).toBeTruthy();
  state.pending["pull:global"].abandonBulk = true;
  savePeerState(f.global.db, BOX, state);
  hooks.after = undefined;
  const recovered = await restart().sync(BOX);
  expect(recovered.filter(row => row.code)).toEqual([]);
  expect(recovered.some(row => row.reason === "pulled")).toBe(true);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]).toBeUndefined();
});

it.each([
  ["batch", "present"], ["batch", "released"], ["batch", "pruned"],
  ["bulk-batch", "present"], ["bulk-batch", "released"], ["bulk-batch", "pruned"],
] as const)("recovers a restored store after a %s pull, export %s", async (kind, exportState) => {
  const { f, remote, sync, hooks, wire, inbound } = fixture();
  const backup = join(f.global.root, "before-pull.db");
  await f.global.db.raw.backup(backup);
  const rows = kind === "batch" ? ["a"] : ["a", "b", "c"];
  for (const id of rows) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  if (exportState !== "present") hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "release-export" && value)
      throw new Error("Release reply lost after deletion");
  };
  else hooks.before = request => {
    if (request.kind === "data" && request.operation.kind === "release-export")
      throw new Error("Release request lost before deletion");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  expect(inbound).toEqual([kind]);
  expect(f.journal.read(`accept-${pending.id}`).some(row => row.action === "done")).toBe(true);
  const outgoing = openOutgoingStaging(remote.ports.root, remote.ports.config.limits, false);
  try { expect(outgoing.inspect(pending.id).current !== null).toBe(exportState === "present"); } finally { outgoing.close(); }
  if (exportState === "pruned") {
    forgetHistoricalBoxBatch(remote.global.root, pending.id);
    expect(remote.ports.journal.read(pending.id)).toEqual([]);
    expect(remote.ports.journal.read(`release-${pending.id}`)).toEqual([]);
    remote.global.db.prepare(insert).run("z", "z".repeat(1000));
  }

  // Restore the backup in place; preserve the separately retained catalog entry and journal.
  const savedState = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes);
  const liveFile = f.global.db.raw.name;
  f.global.db.close();
  const snapshot = openDb(backup);
  try { await snapshot.raw.backup(liveFile); } finally { snapshot.close(); }
  const restored = f.global.db = openDb(liveFile);
  onTestFinished(() => restored.close());
  savePeerState(restored, BOX, savedState);
  const stores = createStorePort(f.config, restored, { stagingRoot: f.root });
  onTestFinished(() => stores.close());
  expect(restored.prepare(ids).all()).toEqual([]);
  expect(stores.cursor("global", BOX, (pending.exported!.header as JsonObject).senderStream as string)).toBe(0);
  expect(restored.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=?").pluck().get(BOX)).toBe(0);
  hooks.before = hooks.after = undefined;
  const resumed = createSync({ ...f, globalDb: restored, stagingRoot: f.root, transport: wire, stores });
  if (kind === "batch" && exportState === "present") {
    const read = remote.ports.journal.read.bind(remote.ports.journal);
    const failure = vi.spyOn(remote.ports.journal, "read").mockImplementation(id => {
      if (id === pending.id) throw Object.assign(new Error("Unrelated journal read failure"), { code: "SQLITE_IOERR" });
      return read(id);
    });
    try {
      expect(await resumed.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 1 })]));
      expect(loadPeerState(restored, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]?.id).toBe(pending.id);
      expect(restored.prepare(ids).all()).toEqual([]);
    } finally { failure.mockRestore(); }
  }
  if (kind === "bulk-batch" && exportState === "present") {
    const state = loadPeerState(restored, BOX, f.config.limits.targetBatchBytes);
    state.pending["pull:global"].abandonBulk = true; savePeerState(restored, BOX, state);
    hooks.before = request => {
      if (request.kind === "data" && request.operation.kind === "release-export") request.operation.args.sha256 = "invalid";
    };
    expect(await resumed.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 2 })]));
    expect(loadPeerState(restored, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]?.id).toBe(pending.id);
    expect(restored.prepare(ids).all()).toEqual([]);
    hooks.before = undefined;
  }
  if (exportState === "pruned") {
    hooks.after = (request, value) => {
      if (request.kind === "data" && request.operation.kind === "release-export" && request.operation.args.exportId !== pending.id && value)
        throw new Error("Replacement release reply lost after deletion");
    };
    expect(await resumed.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
    // The forgotten export is dropped at once; its replacement recovers like any lost release.
    expect(loadPeerState(restored, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]?.id).not.toBe(pending.id);
    hooks.after = undefined;
  }
  const result = await resumed.sync(BOX);
  const expected = exportState === "pruned" ? [...rows, "z"] : rows;
  expect(result.filter(row => row.code)).toEqual([]);
  expect(result.some(row => row.reason === "pulled")).toBe(true);
  expect(restored.prepare(ids).pluck().all()).toEqual(expected);
  expect(restored.prepare("SELECT count(*) FROM roam_changes WHERE entity='global_memory'").pluck().get()).toBe(expected.length);
  expect(stores.cursor("global", BOX, (pending.exported!.header as JsonObject).senderStream as string)).toBe(expected.length);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]).toBeUndefined();
  expect(await resumed.sync(BOX)).toEqual([]);
});

it("re-exports from an advanced cursor when a different batch committed", async () => {
  const { f, remote, sync, restart, hooks } = fixture();
  remote.global.db.prepare(insert).run("a", "a".repeat(1000));
  hooks.read = async () => { throw new Error("First pull interrupted"); };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const state = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes);
  const old = state.pending["pull:global"];
  delete state.pending["pull:global"]; savePeerState(f.global.db, BOX, state);
  hooks.read = undefined;
  expect((await restart().sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(f.global.db.prepare(ids).pluck().all()).toEqual(["a"]);
  expect(f.global.db.prepare("SELECT count(*) FROM roam_receipts WHERE batch_id=?").pluck().get(old.id)).toBe(0);
  remote.global.db.prepare(insert).run("b", "b".repeat(1000));
  const advanced = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes);
  advanced.pending["pull:global"] = old; savePeerState(f.global.db, BOX, advanced);
  expect((await restart().sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(f.global.db.prepare(ids).pluck().all()).toEqual(["a", "b"]);
  expect(f.global.db.prepare("SELECT count(*) FROM roam_changes WHERE entity='global_memory'").pluck().get()).toBe(2);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]).toBeUndefined();
  expect(await restart().sync(BOX)).toEqual([]);
});

it("does not treat an unrelated invalid manifest as a released export", async () => {
  const { f, remote, sync, restart, hooks } = fixture();
  remote.global.db.prepare(insert).run("a", "a".repeat(1000));
  hooks.read = async () => { throw new Error("First pull interrupted"); };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  hooks.read = undefined;
  hooks.before = request => {
    if (request.kind === "data" && request.operation.kind === "split") request.operation.args.head = "f".repeat(64);
  };
  const failed = await restart().sync(BOX);
  expect(failed).toEqual(expect.arrayContaining([expect.objectContaining({ code: 1 })]));
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]?.id).toBe(pending.id);
  expect(f.global.db.prepare(ids).all()).toEqual([]);
});

it("uses the store receipt even when the accepted journal result differs", async () => {
  const { f, remote, sync, restart, hooks } = fixture();
  remote.global.db.prepare(insert).run("a", "a".repeat(1000));
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "release-export" && value)
      throw new Error("Release reply lost after deletion");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  const journal = openDb(join(f.global.root, "roam", "journal.db"));
  try {
    journal.prepare("UPDATE roam_operations SET result_json=json_set(result_json,'$.value.sha256',?) WHERE operation_id=?")
      .run("f".repeat(64), `accept-${pending.id}`);
  } finally { journal.close(); }
  hooks.after = undefined;
  expect((await restart().sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]).toBeUndefined();
  expect(f.global.db.prepare(ids).pluck().all()).toEqual(["a"]);
});

it.each([
  ["peer_stream", "00000000-0000-4000-8000-000000000099"],
  ["after_seq", 1], ["through_seq", 999], ["sha256", "f".repeat(64)],
] as const)("does not complete a lost-release pull with a mismatched receipt %s", async (column, badValue) => {
  const { f, remote, sync, restart, hooks } = fixture();
  remote.global.db.prepare(insert).run("a", "a".repeat(1000));
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "release-export" && value)
      throw new Error("Release reply lost after deletion");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"];
  expect(pending).toBeTruthy();
  f.global.db.prepare(`UPDATE roam_receipts SET ${column}=? WHERE peer_machine=? AND batch_id=?`).run(badValue, BOX, pending.id);
  let releases = 0;
  hooks.after = undefined;
  hooks.before = request => {
    if (request.kind === "data" && request.operation.kind === "release-export") releases++;
  };
  expect((await restart().sync(BOX)).some(row => row.code !== 0)).toBe(true);
  expect(releases).toBe(0);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["pull:global"]?.id).toBe(pending.id);
});

it.each(["batch", "bulk-batch"] as const)("reconciles a lost %s import reply after receiver cleanup", async kind => {
  const { f, remote, sync, restart, hooks, outbound } = fixture();
  const rows = kind === "batch" ? ["a"] : ["a", "b", "c"];
  for (const id of rows) f.global.db.prepare(insert).run(id, id.repeat(1000));
  let lost = false;
  hooks.after = (request, value) => {
    if (!lost && request.kind === "data" && request.operation.kind === "import" && value) {
      lost = true; throw new Error("Import reply lost after cleanup");
    }
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(lost).toBe(true);
  expect(outbound).toEqual([kind]);
  expect(remote.global.db.prepare(ids).pluck().all()).toEqual(rows);
  hooks.after = undefined;
  expect((await restart().sync(BOX)).filter(row => row.code)).toEqual([]);
  expect(remote.global.db.prepare("SELECT count(*) FROM roam_receipts WHERE peer_machine=?").pluck().get(HUB)).toBe(1);
  expect(loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["push:global"]).toBeUndefined();
  expect(await restart().sync(BOX)).toEqual([]);
});

it.each(["push", "pull"] as const)("rebuilds an abandoned bulk %s whose source staging is gone", async direction => {
  const { f, remote, sync, restart, hooks, inbound, outbound } = fixture();
  const pushing = direction === "push";
  const [source, sink, sent] = pushing ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  const pause = pushing ? "import" : "split";
  hooks.before = request => {
    if (request.kind === "data" && request.operation.kind === pause) throw new Error("Fixture interrupted before delivery");
  };
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(sent).toEqual(["bulk-batch"]);
  expect(sink.prepare(ids).all()).toEqual([]);
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending[`${direction}:global`];
  const staging = openOutgoingStaging(pushing ? f.root : remote.ports.root, f.config.limits, false);
  try { staging.remove(pending.id); } finally { staging.close(); }
  if (pushing) unlinkSync(pending.batch!.file);
  hooks.before = undefined;
  await restart().syncGlobal(f.peers[0]);
  expect(sent).toEqual(["bulk-batch", "batch", "batch", "batch"]);
  expect(sink.prepare(ids).pluck().all()).toEqual(["a", "b", "c"]);
});

it.each(["push", "pull"] as const)("retries a bulk %s from the staged artifact when the receiver clock catches up", async direction => {
  const { f, remote, sync, restart, inbound, outbound } = fixture();
  const [source, sink, sent] = direction === "push" ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  let now = Date.now();
  const future = now + 6 * 60_000;
  source.prepare("UPDATE roam_meta SET hlc_ms=?").run(future);
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => clock.mockRestore());
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(sent).toEqual(["bulk-batch"]);
  expect(sink.prepare(ids).all()).toEqual([]);
  now = future;
  await restart().syncGlobal(f.peers[0]);
  expect(sent).toEqual(["bulk-batch"]);
  expect(sink.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
});

it("allows a negotiated export more time than an ordinary batch", async () => {
  const { f, remote, sync, hooks } = fixture();
  const budgets: number[] = [];
  hooks.before = (request, call) => {
    if (request.kind === "data" && request.operation.kind === "export" && "bulkStoreV1" in request.operation.args)
      budgets.push(call.timeoutMs);
  };
  const create = nodeFs.createWriteStream;
  const peerSlots: boolean[] = [], sweepBlocked: boolean[] = [];
  const spy = vi.spyOn(nodeFs, "createWriteStream").mockImplementation((path, options) => {
    if (typeof path === "string" && path.startsWith(remote.global.root + sep) && path.endsWith(".gz")) {
      const slot = acquireTransferLease(remote.ports.root, HUB, f.config.limits.peerConcurrency, true);
      peerSlots.push(slot !== null); slot?.();
      const sweep = acquireSweepLease(remote.ports.root, f.config.limits.peerConcurrency);
      sweepBlocked.push(sweep === null); sweep?.();
    }
    return create(path, options);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  for (const id of ["a", "b", "c"]) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  await sync.sync(BOX);
  expect(peerSlots).toEqual([true]);
  expect(sweepBlocked).toEqual([true]);
  expect(budgets.length).toBeGreaterThan(0);
  expect([...new Set(budgets)]).toEqual([f.config.limits.importMs]);
  expect(f.global.db.prepare(ids).all()).toHaveLength(3);
});

it("uses ordinary batches when there is not room to spool the offered bulk export", async () => {
  const { f, remote, sync, inbound } = fixture();
  for (const id of ["a", "b", "c"]) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  const statfs = nodeFs.statfsSync;
  const spy = vi.spyOn(nodeFs, "statfsSync").mockImplementation(((path, options) => {
    if (path === remote.global.root && options?.bigint) return { ...statfs(path, { bigint: true }), bavail: 8192n, bsize: 1n };
    return statfs(path, options);
  }) as typeof nodeFs.statfsSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await sync.syncGlobal(f.peers[0]);
  expect(inbound).toEqual(["batch", "batch", "batch"]);
  expect(f.global.db.prepare(ids).all()).toHaveLength(3);
});

it("does not offer bulk on a receiver quota that can only hold ordinary batches", async () => {
  const { f, remote, sync, outbound } = fixture();
  remote.ports.config.limits = { ...f.config.limits, stagingBytes: 6400 };
  for (const id of ["a", "b", "c"]) f.global.db.prepare(insert).run(id, id.repeat(1000));
  await sync.syncGlobal(f.peers[0]);
  expect(outbound).toEqual(["batch", "batch", "batch"]);
  expect(remote.global.db.prepare(ids).all()).toHaveLength(3);
});

it("does not download a bulk artifact whose compressed size exceeds the advertised raw bound", async () => {
  const { f, remote, sync, hooks, inbound } = fixture();
  let badArtifact: string | undefined;
  const read: string[] = [];
  for (const id of ["a", "b", "c"]) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  hooks.after = (request, value) => {
    if (request.kind === "data" && request.operation.kind === "export" && value?.bulk) {
      badArtifact = (value.artifact as JsonObject).id as string;
      (value.bulk as JsonObject).rawBytes = 1;
    }
  };
  hooks.read = (peer, file, call) => { read.push(file); return f.transport.read(peer, file, call); };
  await sync.syncGlobal(f.peers[0]);
  expect(badArtifact).toBeDefined();
  expect(read.some(file => file.includes(`${sep}${badArtifact}${sep}`))).toBe(false);
  expect(inbound).toEqual(["bulk-batch", "batch", "batch", "batch"]);
  expect(f.global.db.prepare(ids).all()).toHaveLength(3);
});

it("keeps small backlogs on the existing batch path even with a capable peer", async () => {
  const { f, remote, sync, outbound } = fixture();
  f.global.db.prepare(insert).run("one", "one short row");
  await sync.syncGlobal(f.peers[0]);
  expect(outbound).toEqual(["batch"]);
  expect(remote.global.db.prepare(ids).all()).toEqual([{ uuid: "one" }]);
});

function seedChunkedBacklog(db: Db, keys = ["a", "b", "c"]) {
  for (const id of keys) {
    const text = Array.from({ length: 14 }, (_, index) => digest(Buffer.from(`${id}-${index}`))).join("");
    db.prepare(insert).run(id, text);
  }
}

it("resumes a bulk push without sending an acknowledged chunk twice", async () => {
  const { f, remote, sync, restart, pushedChunks, pushedRanges } = fixture();
  Object.assign(f.config.limits, { hardBatchBytes: 2048, chunkBytes: 2048 });
  sync.start();
  onTestFinished(() => sync.stop());
  f.timers.at(-1)!.fn();
  seedChunkedBacklog(f.global.db, ["a", "b", "c", "d", "e"]);
  expect(await sync.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  expect(pushedChunks).toEqual([0]);
  expect(f.timers.at(-1)).toMatchObject({ ms: 0, cancelled: false });
  expect(remote.global.db.prepare(ids).all()).toEqual([]);
  const pending = loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending["push:global"];
  unlinkSync(pending.batch!.file);
  expect(await restart().sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 0, reason: "pushed" })]));
  expect(pushedChunks).toEqual([0, 1]);
  expect(pushedRanges.filter(index => index === 0)).toEqual([0]);
  expect(remote.global.db.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }, { uuid: "d" }, { uuid: "e" }]);
});

it.each(["push", "pull"] as const)("does not lock the peer staging writer while assembling a bulk %s", async direction => {
  const { f, remote, wire } = fixture();
  const pulling = direction === "pull";
  const root = pulling ? f.root : remote.ports.root;
  const sender = pulling ? BOX : HUB;
  const source = join(remote.global.root, "payload");
  writeFileSync(source, "chunk contents\n", { mode: 0o600 });
  const manifest = await stageArtifact(source, "bulk-batch", f.config.limits,
    { root: pulling ? remote.ports.root : f.root, artifactId: "bulk-assembly" });
  const observations: Array<{ peer: boolean; quota: boolean }> = [];
  const swept: string[][] = [];
  const open = nodeFs.openSync, sync = nodeFs.fsyncSync;
  let part: number | undefined;
  const trackPart = vi.spyOn(nodeFs, "openSync").mockImplementation((path, flags, mode) => {
    const fd = open(path, flags, mode);
    if (typeof path === "string" && path.endsWith(`${sep}${manifestDigest(manifest)}.part`)) part = fd;
    return fd;
  });
  const inspectLocks = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => {
    if (fd === part) {
      part = undefined;
      const slot = acquireTransferLease(root, sender, f.config.limits.peerConcurrency, true);
      slot?.();
      const quota = openDb(join(root, "incoming", sender, "quota.db"), { busyTimeoutMs: 0, checkpointOnClose: false });
      let writable = false;
      try { quota.exec("BEGIN IMMEDIATE"); writable = true; quota.exec("ROLLBACK"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "SQLITE_BUSY") throw error; }
      finally { quota.close(); }
      observations.push({ peer: slot !== null, quota: writable });
      if (writable) {
        const incoming = openStaging(root, sender, f.config.limits);
        try { swept.push(incoming.sweep(Date.now() + f.config.limits.retentionMs + 1_000, () => false)); }
        finally { incoming.close(); }
      }
    }
    sync(fd);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { inspectLocks.mockRestore(); trackPart.mockRestore(); syncBuiltinESMExports(); });
  const transfer = pulling ? pullArtifact : transferArtifact;
  expect(await transfer(f.peers[0], manifest, { transport: wire, root: f.root, journal: f.journal, limits: f.config.limits })).toMatchObject({ code: 0 });
  expect(observations).toEqual([{ peer: true, quota: true }]);
  expect(swept).toEqual([[]]);
});

it.each(["read", "write"] as const)("lets a move take the peer slot when a bulk %s has not settled by its file deadline", async direction => {
  const { f, remote, wire, hooks } = fixture();
  const ports = { transport: wire, root: f.root, journal: f.journal, limits: f.config.limits };
  const source = join(remote.global.root, "payload");
  writeFileSync(source, "chunk contents\n", { mode: 0o600 });
  const staging = { root: remote.ports.root };
  const bulk = await stageArtifact(source, "bulk-batch", ports.limits,
    { root: direction === "read" ? remote.ports.root : f.root, artifactId: "stalled-bulk" });
  const transcript = await stageArtifact(source, "session", ports.limits, { ...staging, artifactId: "move-session" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const entered = deferred(), finish = deferred(), leave = deferred();
  let stalled = false;
  if (direction === "read") hooks.read = async (peer, file, call) => {
    if (stalled || !file.includes(`${sep}stalled-bulk${sep}`)) return f.transport.read(peer, file, call);
    stalled = true;
    entered.resolve();
    try { await finish.promise; return await f.transport.read(peer, file, call); }
    finally { leave.resolve(); }
  };
  else {
    const slow = (request: RelocateAgentRequest) => request.kind === "artifact" &&
      (request.input as { action?: string }).action === "chunk";
    let heldRequest: RelocateAgentRequest | undefined;
    hooks.before = request => {
      if (!slow(request) || stalled) return;
      stalled = true; heldRequest = request;
      entered.resolve();
      return finish.promise;
    };
    hooks.after = request => { if (request === heldRequest) leave.resolve(); };
  }
  const transfer = () => (direction === "read" ? pullArtifact : transferArtifact)(f.peers[0], bulk, ports);
  const background = transfer();
  try {
    expect(await Promise.race([entered.promise.then(() => true), background.then(() => false)])).toBe(true);
    await vi.advanceTimersByTimeAsync(ports.limits.fileMs);
    expect(await background).toMatchObject({ code: 3 });
    const move = await pullArtifact(f.peers[0], transcript, { ...ports, movePriority: true });
    expect(move).toMatchObject({ code: 0 });
    expect(await transfer()).toMatchObject({ code: 3 });
    expect(readFileSync(move.value!.file, "utf8")).toBe("chunk contents\n");
  } finally { finish.resolve(); if (stalled) await leave.promise; await background; }
});

it("a move store exchange waits for a busy peer slot without losing its staged snapshot", async () => {
  const { f, remote, restart, inbound } = fixture();
  for (const id of ["a", "b", "c"]) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  const release = acquireTransferLease(f.root, BOX, f.config.limits.peerConcurrency);
  expect(release).not.toBeNull();
  type Wait = { ms: number; proceed(): void };
  let schedule!: (wait: Wait) => void;
  const tick = new Promise<Wait>(resolve => { schedule = resolve; });
  const move = restart({ ...f.clock, later(ms, proceed) { schedule({ ms, proceed }); return () => {}; } }).syncGlobal(f.peers[0]);
  const settled = move.then(() => null, error => error);
  const waited = await Promise.race([tick, settled.then(() => null)]).finally(() => release?.());
  waited?.proceed();
  expect(await settled).toBeNull();
  expect(waited?.ms).toBeLessThanOrEqual(f.config.limits.fileMs);
  expect(inbound).toEqual(["bulk-batch"]);
  expect(f.global.db.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
});

it.each(["byte cap", "file deadline"] as const)("gives a move the peer slot at the %s and resumes the bulk pull after restart", async bound => {
  const { f, remote, sync, restart, inbound, hooks, wire } = fixture();
  const peer = f.peers[0], limits = f.config.limits;
  Object.assign(limits, { ...(bound === "byte cap" && { hardBatchBytes: 1024 }), chunkBytes: 1024 });
  seedChunkedBacklog(remote.global.db);
  const transcript = join(remote.global.root, "move-session.jsonl");
  writeFileSync(transcript, "move transcript\n", { mode: 0o600 });
  const move = await stageArtifact(transcript, "session", limits, { root: remote.ports.root, artifactId: "move-session" });
  let now = performance.now();
  const time = vi.spyOn(performance, "now").mockImplementation(() => now);
  onTestFinished(() => time.mockRestore());
  const entered = deferred(), first = deferred(), next = deferred(), later = deferred();
  const reads: string[] = [];
  hooks.read = async (handle, file, call) => {
    if (!file.includes(`${sep}move-session${sep}`)) {
      reads.push(file);
      if (reads.length === 1) {
        expect(call.timeoutMs).toBeLessThanOrEqual(limits.fileMs);
        entered.resolve(); await first.promise;
      } else if (reads.length === 2) { next.resolve(); await later.promise; }
    }
    return f.transport.read(handle, file, call);
  };
  const background = sync.sync(BOX);
  try {
    expect(await Promise.race([entered.promise.then(() => true), background.then(() => false)])).toBe(true);
    now += bound === "byte cap" ? limits.fileMs - 1 : limits.fileMs;
    first.resolve();
    await Promise.race([background, next.promise]);
    const moved = await pullArtifact(peer, move, { root: f.root, limits, journal: f.journal, transport: wire, movePriority: true });
    expect(moved.code).toBe(0);
    expect(readFileSync(moved.value!.file, "utf8")).toBe("move transcript\n");
    expect(await background).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
    expect(reads).toHaveLength(1);
    expect(f.global.db.prepare(ids).all()).toEqual([]);
  } finally { first.resolve(); later.resolve(); await background; }
  const afterRestart = restart();
  expect(await afterRestart.sync(BOX)).toEqual(expect.arrayContaining([expect.objectContaining({ code: 0, reason: "pulled" })]));
  expect(new Set(reads).size).toBe(reads.length);
  expect(inbound).toEqual(["bulk-batch"]);
  expect(f.global.db.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
});

it("resumes the same staged pull after the hub commits a prefix but no receipt", async () => {
  let interrupt = true;
  let couldMove = false;
  const { f, remote, sync, restart, inbound } = fixture(false, db => {
    if (interrupt && db.prepare(ids).all().length === 2) {
      const move = acquireTransferLease(f.root, BOX, f.config.limits.peerConcurrency, true);
      couldMove = move !== null;
      move?.();
      throw Object.assign(new Error("fixture interrupted after a durable prefix"), { retryable: true });
    }
  });
  for (const id of ["a", "b", "c"]) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  await expect(sync.syncGlobal(f.peers[0])).rejects.toThrow("fixture interrupted after a durable prefix");
  expect(f.global.db.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }]);
  expect(f.global.db.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([]);
  expect(f.global.db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").all(BOX)).toEqual([]);
  expect(couldMove).toBe(true);
  interrupt = false;
  await restart().syncGlobal(f.peers[0]);
  expect(inbound).toEqual(["bulk-batch"]);
  expect(f.global.db.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
  expect(f.global.db.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([{ through_seq: 3 }]);
});

async function stagedBulk(fault?: "digest" | "size" | "declared size" | "ratio" | "gzip" | "quota") {
  const { f, remote } = fixture();
  const oversize = fault === "size" || fault === "declared size";
  f.global.db.prepare(insert).run("one", oversize ? "x".repeat(8000) : "short row");
  if (!fault) for (const id of ["two", "three"]) f.global.db.prepare(insert).run(id, "short row");
  const batch = await exportBatch(f.global.db, { after: 0, targetBytes: 16_384, batchId: "bulk-input" }, { encode: (_entity, body) => body });
  let raw = readFileSync(batch.file);
  if (fault === "ratio" || fault === "quota") raw = Buffer.concat([raw.subarray(0, -1), Buffer.alloc(192 * 1024, 32), Buffer.from("\n")]);
  const gzip = gzipSync(raw, { level: fault === "quota" ? 1 : 9 });
  const compressed = fault === "gzip" ? gzip.subarray(0, -1) : gzip;
  const file = join(f.global.root, "payload.gz");
  writeFileSync(file, compressed, { mode: 0o600 });
  if (oversize) f.config.limits.bulkMaxBytes = 4096;
  const manifest = await stageArtifact(file, "bulk-batch", f.config.limits, { root: f.root, artifactId: "bulk-input" });
  const staging = openStaging(remote.ports.root, HUB, f.config.limits);
  try {
    staging.declare(manifest, "send-bulk-input");
    for (const chunk of manifest.chunks) staging.receive(manifest, chunk.index,
      readPrivate(sourceChunk(f.root, manifest.id, chunk.index, chunk.sha256), chunk.rawLength));
    staging.assemble(manifest);
  } finally { staging.close(); }
  if (fault === "quota") f.config.limits.stagingBytes = 16_384;
  const request = { id: "import-bulk-input", machineId: BOX, expectedEpoch: null, kind: "import", args: {
    storeKey: "global", sourceMachine: HUB, transferId: "send-bulk-input", artifactId: manifest.id,
    sha256: manifest.sha256, header: { ...batch.header }, bulk: {
      rawBytes: fault === "size" ? 4096 : raw.length, rawSha256: fault === "digest" ? "0".repeat(64) : digest(raw),
    },
  } };
  const directory = join(remote.ports.root, "incoming", HUB, "artifacts", manifest.id);
  return { remote, request, f, directory, staged: join(directory, "complete", manifestDigest(manifest)) };
}

it.each(["digest", "size", "declared size", "ratio", "gzip"] as const)("refuses a bulk payload with invalid %s without importing or leaving staging", async fault => {
  const { remote, request, directory } = await stagedBulk(fault);
  expect(existsSync(directory)).toBe(true);
  const decoded: WriteStream[] = [];
  if (fault === "size") {
    const create = nodeFs.createWriteStream;
    const spy = vi.spyOn(nodeFs, "createWriteStream").mockImplementation((path, options) => {
      const stream = create(path, options);
      if (typeof path === "string" && path.startsWith(directory + sep) && path.endsWith(".ndjson")) decoded.push(stream);
      return stream;
    });
    syncBuiltinESMExports();
    onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  }
  expect(await handleAgentOperation(request, remote.ports)).toMatchObject({ code: 1 });
  if (fault === "size") {
    expect(decoded).toHaveLength(1);
    expect(decoded[0].bytesWritten).toBeLessThanOrEqual(4096);
  }
  expect(remote.global.db.prepare(ids).all()).toEqual([]);
  expect(remote.global.db.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([]);
  expect(existsSync(directory)).toBe(false);
});

it.each(["missing", "corrupt"] as const)("reports a %s assembled bulk file as a terminal refusal", async fault => {
  const { remote, request, directory, staged } = await stagedBulk();
  if (fault === "missing") unlinkSync(staged);
  else writeFileSync(staged, Buffer.alloc(readFileSync(staged).length));
  expect(await handleAgentOperation(request, remote.ports)).toMatchObject({ code: 1, causeCode: "ROAM_BULK_REJECTED" });
  expect(existsSync(directory)).toBe(false);
  expect(remote.global.db.prepare(ids).all()).toEqual([]);
});

it("returns the durable receipt even if removing the validation attempt fails", async () => {
  const { remote, request, directory } = await stagedBulk();
  let failedCleanup = false;
  const rm = nodeFs.rmSync;
  const spy = vi.spyOn(nodeFs, "rmSync").mockImplementation((file, options) => {
    if (!failedCleanup && typeof file === "string" && file.startsWith(join(directory, "validation") + sep)) {
      failedCleanup = true;
      throw new Error("Fixture could not remove the validation attempt");
    }
    return rm(file, options);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await handleAgentOperation(request, remote.ports)).toMatchObject({ code: 0, value: { through: 3 } });
  expect(failedCleanup).toBe(true);
  expect(remote.global.db.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([{ through_seq: 3 }]);
  expect(existsSync(directory)).toBe(false);
});

it("discards invalid gzip staging even if deleting its partial decode fails", async () => {
  const { remote, request, directory } = await stagedBulk("gzip");
  let failedCleanup = false;
  const unlink = nodeFs.unlinkSync;
  const spy = vi.spyOn(nodeFs, "unlinkSync").mockImplementation(file => {
    if (!failedCleanup && typeof file === "string" && file.startsWith(join(directory, "validation") + sep) && file.endsWith(".ndjson")) {
      failedCleanup = true;
      throw new Error("Fixture could not unlink the partial decode");
    }
    return unlink(file);
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await handleAgentOperation(request, remote.ports)).toMatchObject({ code: 1 });
  expect(failedCleanup).toBe(true);
  expect(existsSync(directory)).toBe(false);
  expect(remote.global.db.prepare(ids).all()).toEqual([]);
});

it("lets a move acquire the box peer slot between committed bulk apply windows", async () => {
  const { remote, request, f } = await stagedBulk();
  const move: { release?: () => void } = {};
  try {
    const result = await handleAgentOperation(request, { ...remote.ports, async beforeApply() {
      if (remote.global.db.prepare(ids).all().length !== 2) return;
      move.release = acquireTransferLease(remote.ports.root, HUB, f.config.limits.peerConcurrency, true) ?? undefined;
    } });
    expect(move.release).toBeTypeOf("function");
    expect(result).toMatchObject({ code: 3 });
    expect(remote.global.db.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([]);
  } finally { move.release?.(); }
  expect(await handleAgentOperation(request, remote.ports)).toMatchObject({ code: 0, value: { through: 3 } });
  expect(remote.global.db.prepare(ids).all()).toHaveLength(3);
});

it("sweeps old gzip snapshots only when their artifacts are no longer referenced", () => {
  const { f } = fixture();
  const directory = join(f.global.root, ".roam-batches");
  mkdirSync(directory, { mode: 0o700 });
  const orphan = join(directory, `${BOX}.ndjson.gz`), pending = join(directory, `${HUB}.ndjson.gz`);
  for (const file of [orphan, pending]) {
    writeFileSync(file, "partial gzip", { mode: 0o600 });
    utimesSync(file, 1, 1);
  }
  expect(sweepBatchFiles([directory], { now: 7000, maxAgeMs: 1000, referenced: file => file === pending, active: () => false })).toEqual([orphan]);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(pending)).toBe(true);
});

it("accounts for expanded bytes against staging quota before opening the gzip stream", async () => {
  const { remote, request, f, directory } = await stagedBulk("quota");
  expect(await handleAgentOperation(request, remote.ports)).toMatchObject({ code: 3, reason: expect.stringMatching(/^Staging full/) });
  expect(remote.global.db.prepare(ids).all()).toEqual([]);
  expect(existsSync(directory)).toBe(true);
  f.config.limits.stagingBytes = 1024 * 1024;
  expect(await handleAgentOperation(request, remote.ports)).toMatchObject({ code: 0, value: { through: 1 } });
  expect(remote.global.db.prepare(ids).all()).toEqual([{ uuid: "one" }]);
  expect(existsSync(directory)).toBe(false);
});
