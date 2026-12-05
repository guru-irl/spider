import { createHash } from "node:crypto";
import nodeFs, { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync, type WriteStream } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import type { Db } from "@spider/db-core";
import { gzipSync } from "node:zlib";
import { expect, it, onTestFinished, vi } from "vitest";
import { exportBatch } from "@spider/db-core/roam/export";
import type { JsonObject } from "@spider/db-core/roam/types";
import { handleAgentOperation } from "../agent";
import { stageArtifact } from "../artifacts";
import { parseConfig } from "../config";
import { createV0ArtifactTransport, createV0SyncTransport, handleRelocateAgent } from "../relocate/remote";
import type { RelocateAdapterOptions } from "../relocate/types";
import { openStaging, readPrivate, sourceChunk } from "../staging";
import { createStorePort, sweepBatchFiles } from "../stores";
import { createSync } from "../sync";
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
  const outbound: string[] = [], inbound: string[] = [];
  const unexpected = (): never => { throw new Error("Unexpected operation in the replication fixture"); };
  const git = { run: unexpected, journal: remote.ports.journal, limits: f.config.limits, scratch: remote.global.root, worktreeCommand: null };
  const options: RelocateAdapterOptions = {
    root: remote.global.root, globalDb: remote.global.db, config: remote.ports.config, limits: f.config.limits,
    journal: remote.ports.journal, clock: f.clock, transport: f.transport, git,
    homes: { read: unexpected, initialize: unexpected, compareAndSwap: unexpected, list: unexpected },
    sync: { start: unexpected, stop: unexpected, sync: unexpected, barriers: unexpected },
    workspaceImport: { ...git, resolveCommonRepository: unexpected, lastExportedSnapshot: unexpected, verifiedArtifactPath: unexpected },
  };
  const wire = createV0SyncTransport(createV0ArtifactTransport({ ...f.transport, async exec(_peer, argv, call) {
    expect(argv).toEqual(["roam", "agent", "--v0"]);
    const request = JSON.parse(call.stdin!.toString());
    if (request.kind === "artifact" && request.input.action === "begin") {
      outbound.push(request.input.operation.args.kind);
      if (legacy && outbound.at(-1) !== "batch") throw new Error("Legacy peer does not accept a new artifact kind");
    }
    if (legacy && request.kind === "data" && "bulkStoreV1" in request.operation.args) throw new Error("Legacy peer rejects new export arguments");
    const reply = await handleRelocateAgent(request, options) as { ok: boolean; value?: { outcome?: { value?: JsonObject } } };
    const value = reply.value?.outcome?.value;
    if (legacy && value) delete value.bulkStoreV1;
    if (request.kind === "data" && request.operation.kind === "export" && value?.artifact)
      inbound.push((value.artifact as { kind: string }).kind);
    return Buffer.from(JSON.stringify(reply));
  } }, HUB));
  const receiving = beforeBulkApply ? { ...stores, accept: ((key, artifact, beforeApply, movePriority) =>
    stores.accept(key, artifact, () => { beforeApply?.(); if (artifact.bulk) beforeBulkApply(f.global.db); }, movePriority)) as typeof stores.accept } : stores;
  const sync = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root, transport: wire, stores: receiving });
  return { f, remote, sync, inbound, outbound };
}

it.each(["push", "pull"] as const)("sends a large %s backlog as one gzip artifact to a capable peer", async direction => {
  const { f, remote, sync, inbound, outbound } = fixture();
  const [source, sink, sent] = direction === "push" ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  await expect(sync.syncGlobal(f.peers[0])).resolves.toBeUndefined();
  expect(sent).toEqual(["bulk-batch"]);
  expect(sink.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
  expect(sink.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([{ through_seq: 3 }]);
});

it.each(["push", "pull"] as const)("keeps batches for a large %s backlog with an old peer", async direction => {
  const { f, remote, sync, inbound, outbound } = fixture(true);
  const [source, sink, sent] = direction === "push" ? [f.global.db, remote.global.db, outbound] : [remote.global.db, f.global.db, inbound];
  for (const id of ["a", "b", "c"]) source.prepare(insert).run(id, id.repeat(1000));
  await expect(sync.syncGlobal(f.peers[0])).resolves.toBeUndefined();
  expect(sent).toEqual(["batch", "batch", "batch"]);
  expect(sink.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
});

it("keeps small backlogs on the existing batch path even with a capable peer", async () => {
  const { f, remote, sync, outbound } = fixture();
  f.global.db.prepare(insert).run("one", "one short row");
  await sync.syncGlobal(f.peers[0]);
  expect(outbound).toEqual(["batch"]);
  expect(remote.global.db.prepare(ids).all()).toEqual([{ uuid: "one" }]);
});

it("resumes the same staged pull after the hub commits a prefix but no receipt", async () => {
  let interrupt = true;
  const { f, remote, sync, inbound } = fixture(false, db => {
    if (interrupt && db.prepare(ids).all().length === 2) throw Object.assign(new Error("fixture interrupted after a durable prefix"), { retryable: true });
  });
  for (const id of ["a", "b", "c"]) remote.global.db.prepare(insert).run(id, id.repeat(1000));
  await expect(sync.syncGlobal(f.peers[0])).rejects.toThrow("fixture interrupted after a durable prefix");
  expect(f.global.db.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }]);
  expect(f.global.db.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([]);
  expect(f.global.db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").all(BOX)).toEqual([]);
  interrupt = false;
  await sync.syncGlobal(f.peers[0]);
  expect(inbound).toEqual(["bulk-batch"]);
  expect(f.global.db.prepare(ids).all()).toEqual([{ uuid: "a" }, { uuid: "b" }, { uuid: "c" }]);
  expect(f.global.db.prepare("SELECT through_seq FROM roam_receipts").all()).toEqual([{ through_seq: 3 }]);
});

async function stagedBulk(fault: "digest" | "size" | "declared size" | "ratio" | "gzip" | "quota") {
  const { f, remote } = fixture();
  const oversize = fault === "size" || fault === "declared size";
  f.global.db.prepare(insert).run("one", oversize ? "x".repeat(8000) : "short row");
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
  return { remote, request, f, directory: join(remote.ports.root, "incoming", HUB, "artifacts", manifest.id) };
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
