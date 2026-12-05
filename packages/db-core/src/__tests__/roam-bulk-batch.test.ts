import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { openDb } from "../db";
import { applyBatch, applyBulkBatch, MissingRelayProofError } from "../roam/apply";
import { validateBatch, writePrivateBatch } from "../roam/codec";
import { createReplicaEffects } from "../roam/effects";
import { exportBatch, exportBulkRows } from "../roam/export";
import type { BatchArtifact, ExportPolicy } from "../roam/types";
import { createReplica } from "./roam-fixture";

const HUB = "00000000-0000-4000-8000-000000000001";
const BOX = "00000000-0000-4000-8000-000000000002";
const policy: ExportPolicy = { encode: (_entity, body) => body };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const memory = "SELECT uuid, content, status FROM global_memory ORDER BY uuid";
const ledger = "SELECT change_id, entity, row_key, op, hlc_ms, hlc_count FROM roam_changes ORDER BY seq";

function replica(machineId: string) {
  const f = createReplica("global", machineId);
  onTestFinished(() => f.close());
  f.db.prepare("UPDATE roam_meta SET capture_enabled=1").run();
  return f;
}
function seed(source: ReturnType<typeof replica>) {
  const add = source.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight',?,1)");
  for (const id of ["a", "b", "c"]) add.run(id, id.repeat(100));
  source.db.prepare("UPDATE global_memory SET content='edited' WHERE uuid='a'").run();
}
function options() {
  return { hubMachine: HUB, effects: createReplicaEffects(() => {}), now: Date.now(), sessionHome: () => null, maxRows: 2 };
}
function payload(batch: Omit<BatchArtifact, "sha256">, replace?: (lines: string[]) => void) {
  let { file } = batch;
  let bytes = readFileSync(file);
  if (replace) {
    const lines = bytes.toString().slice(0, -1).split("\n");
    replace(lines);
    bytes = Buffer.from(`${lines.join("\n")}\n`);
    file = writePrivateBatch(dirname(file), bytes);
  }
  return { file, byteLength: bytes.length, sha256: digest(bytes) };
}

it("selects bulk only above the exact encoded row cutoff and leaves a contiguous tail at the cap", async () => {
  const source = replica(HUB);
  seed(source);
  const ref = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: "ref" }, policy);
  const [, ...rows] = readFileSync(ref.file, "utf8").trimEnd().split("\n");
  const rowBytes = Buffer.byteLength(`${rows.join("\n")}\n`);
  const request = { after: 0, batchId: "bulk", cutoffBytes: rowBytes, maxBytes: 16_384 };
  expect(exportBulkRows).toBeTypeOf("function");
  expect(await exportBulkRows(source.db, request, policy)).toBeNull();
  const all = await exportBulkRows(source.db, { ...request, cutoffBytes: rowBytes - 1 }, policy);
  expect(all?.header).toMatchObject({ after: 0, through: 4, count: 4 });
  const maxBytes = Buffer.byteLength(`${JSON.stringify(ref.header)}\n${rows.slice(0, 2).join("\n")}\n`) + 8;
  const first = (await exportBulkRows(source.db, { ...request, cutoffBytes: 1, maxBytes }, policy))!;
  expect(first.header).toMatchObject({ after: 0, through: 2, count: 2 });
  expect(first.byteLength).toBeLessThanOrEqual(maxBytes);
  const tail = (await exportBulkRows(source.db, { ...request, after: 2, cutoffBytes: 1 }, policy))!;
  expect(tail.header).toMatchObject({ after: 2, through: 4, count: 2 });
});

it("lets another writer commit between export steps without including its new row", async () => {
  const source = replica(HUB);
  const writer = openDb(source.db.raw.name, { busyTimeoutMs: 0 });
  onTestFinished(() => writer.close());
  const insert = "INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','x',1)";
  const add = source.db.prepare(insert);
  source.db.raw.transaction(() => {
    for (let i = 0; i < 20_001; i++) add.run(`row-${i}`);
  }).immediate();
  const bytes = 16 * 1024 * 1024;
  expect(await exportBulkRows(source.db, { after: 0, batchId: "under-cutoff", cutoffBytes: bytes, maxBytes: 2 * bytes }, policy)).toBeNull();
  expect(existsSync(join(source.root, ".roam-batches"))).toBe(false);
  const order: string[] = [];
  const write = setImmediate().then(() => { writer.prepare(insert).run("new-row"); order.push("write"); });
  const { file, header } = (await exportBulkRows(source.db, { after: 0, batchId: "steps", cutoffBytes: 1, maxBytes: bytes }, policy))!;
  order.push("export");
  await write;
  expect(order).toEqual(["write", "export"]);
  expect(header).toMatchObject({ after: 0, through: 20_001, count: 20_001 });
  const [, ...records] = readFileSync(file, "utf8").trimEnd().split("\n");
  expect(records.map(line => JSON.parse(line).seq)).toEqual(Array.from({ length: 20_001 }, (_, i) => i + 1));
  expect(source.db.prepare("SELECT max(seq) FROM roam_changes").pluck().get()).toBe(20_002);
});

it("does not select bulk when the row that crosses the cutoff cannot fit", async () => {
  const source = replica(HUB);
  seed(source);
  const reference = await exportBatch(source.db, { after: 0, targetBytes: 800, batchId: "cutoff" }, policy);
  expect(reference.header.count).toBe(1);
  const [header, line] = readFileSync(reference.file, "utf8").split("\n");
  const cutoffBytes = Buffer.byteLength(`${line}\n`);
  expect(await exportBulkRows(source.db, { after: 0, batchId: "cutoff", cutoffBytes,
    maxBytes: cutoffBytes + Buffer.byteLength(`${header}\n`) }, policy)).toBeNull();
});

it("resumes after one committed transaction and returns the same final state as batches", async () => {
  const source = replica(HUB), sink = replica(BOX), baseline = replica(BOX);
  seed(source);
  const ordinary = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: "ordinary" }, policy);
  const opts = options();
  const validated = await validateBatch(ordinary, { storeKey: "global", senderMachine: HUB, senderStream: ordinary.header.senderStream, now: opts.now });
  applyBatch(baseline.db, validated, opts);
  const batch = { header: ordinary.header, sha256: "f".repeat(64) };
  const raw = payload(ordinary);
  let attempts = 0;
  expect(applyBulkBatch).toBeTypeOf("function");
  await expect(applyBulkBatch(sink.db, batch, raw, { ...opts, beforeApply() {
    if (++attempts === 2) throw new Error("import interrupted after the first commit");
  } })).rejects.toThrow("import interrupted");
  expect(sink.db.prepare(memory).all()).toMatchObject([{ uuid: "a" }, { uuid: "b" }]);
  const cursor = "SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?";
  expect(sink.db.prepare(cursor).get(HUB, batch.header.senderStream)).toBeUndefined();
  expect(sink.db.prepare("SELECT batch_id FROM roam_receipts").all()).toEqual([]);
  // Reusing the same batch ID with another digest cannot consume this checkpoint.
  expect(() => applyBatch(sink.db, validated, opts)).toThrow();

  const reopened = openDb(sink.db.raw.name);
  onTestFinished(() => reopened.close());
  let resumed = 0;
  const receipt = await applyBulkBatch(reopened, batch, raw, { ...opts, beforeApply() { resumed++; } });
  expect(resumed).toBe(1);
  expect(receipt).toMatchObject({ batchId: "ordinary", stream: batch.header.senderStream, through: 4, sha256: batch.sha256 });
  expect(reopened.prepare(memory).all()).toEqual(baseline.db.prepare(memory).all());
  expect(reopened.prepare(ledger).all()).toEqual(baseline.db.prepare(ledger).all());
  expect(reopened.prepare(cursor).get(HUB, batch.header.senderStream)).toEqual({ last_seq: 4 });
  expect(reopened.prepare("SELECT batch_id FROM roam_receipts").all()).toEqual([{ batch_id: "ordinary" }]);
  expect(await applyBulkBatch(reopened, batch, raw, opts)).toEqual({ ...receipt, applyMs: null });
});

it.each(["batch", "bulk"] as const)("replaces an abandoned checkpoint with a different %s at the same cursor", async replacement => {
  const source = replica(HUB), sink = replica(BOX), baseline = replica(BOX);
  seed(source);
  const exportRows = (batchId: string) => exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId }, policy);
  const abandoned = await exportRows("abandoned"), next = await exportRows("replacement");
  const opts = options();
  const valid = await validateBatch(next, { storeKey: "global", senderMachine: HUB, senderStream: next.header.senderStream, now: opts.now });
  applyBatch(baseline.db, valid, opts);
  let windows = 0;
  await expect(applyBulkBatch(sink.db, abandoned, payload(abandoned), { ...opts, maxRows: 1, beforeApply() {
    if (++windows === 3) throw new Error("import interrupted after two commits");
  } })).rejects.toThrow("import interrupted");
  expect(sink.db.prepare(memory).all()).toMatchObject([{ uuid: "a" }, { uuid: "b" }]);
  expect(sink.db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").all(HUB)).toEqual([]);
  const receipt = replacement === "batch" ? applyBatch(sink.db, valid, opts) : await applyBulkBatch(sink.db, next, payload(next), opts);
  expect(receipt).toMatchObject({ batchId: "replacement", through: 4 });
  expect(sink.db.prepare(ledger).all()).toEqual(baseline.db.prepare(ledger).all());
  expect(sink.db.prepare(memory).all()).toEqual(baseline.db.prepare(memory).all());
  expect(sink.db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").all(HUB)).toEqual([{ last_seq: 4 }]);
  expect(sink.db.prepare("SELECT batch_id FROM roam_receipts").all()).toEqual([{ batch_id: "replacement" }]);
});

it("rejects an invalid final record before applying a valid prefix", async () => {
  const source = replica(HUB), sink = replica(BOX);
  seed(source);
  const batch = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: "invalid-tail" }, policy);
  const raw = payload(batch, lines => { lines[4] = `${lines[4].slice(0, -1)},"seq":4}`; });
  expect(applyBulkBatch).toBeTypeOf("function");
  await expect(applyBulkBatch(sink.db, batch, raw, options())).rejects.toThrow(/record JSON/i);
  expect(sink.db.prepare(ledger).all()).toEqual([]);
});

it("rejects a home change with a different author before committing the prefix", async () => {
  const source = replica(HUB), sink = replica(BOX);
  seed(source);
  source.db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('session-a',?,1,1,'running')").run(HUB);
  const batch = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: "home-author" }, policy);
  const raw = payload(batch, lines => {
    const home = JSON.parse(lines.at(-1)!);
    expect(home.entity).toBe("session_homes");
    home.clock.machine = BOX;
    lines[lines.length - 1] = JSON.stringify(home);
  });
  const opts = options();
  const ordinary = await validateBatch({ ...batch, ...raw }, { storeKey: "global", senderMachine: HUB, senderStream: batch.header.senderStream, now: opts.now });
  expect(() => applyBatch(sink.db, ordinary, opts)).toThrow(/did not originate on the hub/);
  await expect(applyBulkBatch(sink.db, batch, raw, opts)).rejects.toThrow(/did not originate on the hub/);
  expect(sink.db.prepare(ledger).all()).toEqual([]);
});

it("checks relay proofs in the final window before applying any rows", async () => {
  const source = replica(BOX), sink = replica(HUB);
  seed(source);
  const batch = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: "missing-relay" }, policy);
  const raw = payload(batch, lines => { lines[4] = JSON.stringify({ seq: 4, relayedChangeId: "missing-proof" }); });
  expect(applyBulkBatch).toBeTypeOf("function");
  await expect(applyBulkBatch(sink.db, batch, raw, options())).rejects.toBeInstanceOf(MissingRelayProofError);
  expect(sink.db.prepare(ledger).all()).toEqual([]);
});
