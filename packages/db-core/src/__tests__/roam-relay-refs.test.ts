import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { onTestFinished, expect, it, vi } from "vitest";
import { applyBatch, readPeerRowSkips } from "../roam/apply";
import { validateBatch, writePrivateBatch } from "../roam/codec";
import { exportBatch } from "../roam/export";
import { enableMemoryCapture } from "../roam/seed";
import type { BatchArtifact, BatchHeader, JsonObject } from "../roam/types";
import { A, B, C, effects, replica } from "./roam-apply-fixture";
import type { ReplicaFixture } from "./roam-fixture";

const policy = { encode: (_: string, body: JsonObject) => body };
const relayRefs = { relayRefs: true } as const;
const lines = (batch: BatchArtifact) => readFileSync(batch.file, "utf8").trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
function put(root: ReplicaFixture, id: string) {
  root.db.prepare("INSERT INTO memory(uuid, category, content, status, source, created_at) VALUES (?, 'insight', ?, 'active', 'user', 1)").run(id, `Note ${id}`);
}
function snapshot(root: ReplicaFixture) {
  return {
    rows: root.db.prepare("SELECT * FROM memory ORDER BY uuid").all(),
    cursor: root.db.prepare("SELECT * FROM roam_cursors WHERE peer_machine = ?").all(B),
    skips: readPeerRowSkips(root.db).get(B),
  };
}
function fixture() {
  const hub = replica("repo", A), box = replica("repo", B);
  for (const root of [hub, box]) enableMemoryCapture(root.db, root.storeKey);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  return { hub, box };
}
async function read(batch: BatchArtifact, peerToHub = true) {
  const { senderMachine, senderStream, storeKey } = batch.header;
  return validateBatch(batch, { senderMachine, senderStream, storeKey, now: Date.now(), peerToHub });
}
async function apply(root: ReplicaFixture, batch: BatchArtifact) {
  return applyBatch(root.db, await read(batch, root.machineId === A), { hubMachine: A, now: Date.now(), sessionHome: () => null, effects: effects().effects });
}
async function seed(hub: ReplicaFixture, box: ReplicaFixture, n: number) {
  for (let i = 1; i <= n; i++) put(hub, `hub-${i}`);
  await apply(box, await exportBatch(hub.db, { after: 0, targetBytes: 16_384, batchId: "seed" }, policy));
}
function replace(batch: BatchArtifact, records: unknown[], header: BatchHeader = batch.header): BatchArtifact {
  const bytes = Buffer.from([header, ...records].map(row => JSON.stringify(row)).join("\n") + "\n");
  return { header, file: writePrivateBatch(dirname(batch.file), bytes), byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") };
}

it("sends only own bodies and commits the same rows, cursor and counts as legacy encoding", async () => {
  const { hub, box } = fixture();
  await seed(hub, box, 2);
  put(box, "own");
  const legacyHub = replica("repo", A);
  const seeded = await exportBatch(hub.db, { after: 0, targetBytes: 16_384, batchId: "comparison" }, policy);
  await apply(legacyHub, seeded);
  const request = { after: 0, targetBytes: 16_384, batchId: "mixed" };
  const before = await exportBatch(box.db, request, policy);
  const after = await exportBatch(box.db, { ...request, ...relayRefs }, policy);
  const old = lines(before);
  expect(old.filter(row => row.body !== undefined)).toHaveLength(3);
  expect(lines(after)).toEqual([
    { seq: 1, relayedChangeId: old[0].changeId }, { seq: 2, relayedChangeId: old[1].changeId }, old[2],
  ]);
  expect(after.byteLength).toBeLessThan(before.byteLength);
  expect((await apply(hub, after)).through).toBe(3);
  await apply(legacyHub, before);
  expect(snapshot(hub)).toEqual(snapshot(legacyHub));
  expect(snapshot(hub).skips).toEqual({ relayed: 2, home: 0, unauthorized: 0 });
});

it("advances past a reference-only batch and exports the next own change", async () => {
  const { hub, box } = fixture();
  await seed(hub, box, 1);
  put(box, "next");
  const request = { after: 0, targetBytes: 1, batchId: "first", ...relayRefs };
  const first = await exportBatch(box.db, request, policy);
  expect(lines(first)).toEqual([{ seq: 1, relayedChangeId: expect.any(String) }]);
  const receipt = await apply(hub, first);
  expect(receipt.through).toBe(1);
  const next = await exportBatch(box.db, { ...request, after: receipt.through, batchId: "next" }, policy);
  expect(lines(next)).toEqual([expect.objectContaining({ seq: 2, rowKey: "next", body: expect.any(Object) })]);
  expect((await apply(hub, next)).through).toBe(2);
});

it("replays a reference batch once and refuses different bytes under the same receipt", async () => {
  const { hub, box } = fixture();
  await seed(hub, box, 1);
  const request = { after: 0, targetBytes: 16_384, batchId: "replay" };
  const first = await exportBatch(box.db, { ...request, ...relayRefs }, policy);
  const receipt = await apply(hub, first);
  expect(await apply(hub, first)).toEqual({ ...receipt, applyMs: null });
  const conflicting = await exportBatch(box.db, request, policy);
  await expect(apply(hub, conflicting)).rejects.toThrow(/receipt conflicts/);
  expect(snapshot(hub).skips?.relayed).toBe(1);
});

it.each(["own", "unknown"])("does not commit an %s change reference", async fault => {
  const { hub, box } = fixture();
  put(box, "own");
  const original = await exportBatch(box.db, { after: 0, targetBytes: 16_384, batchId: "own" }, policy);
  await apply(hub, original);
  const { changeId } = lines(original)[0];
  const header = { ...original.header, batchId: "unproved", after: 1, through: 2 };
  const unproved = replace(original, [{ seq: 2, relayedChangeId: fault === "own" ? changeId : "unknown-change" }], header);
  const parsed = await read(unproved);
  const before = snapshot(hub);
  expect(() => applyBatch(hub.db, parsed, { hubMachine: A, now: Date.now(), sessionHome: () => null, effects: effects().effects }))
    .toThrow(/unproved relayed roaming row/i);
  expect(snapshot(hub)).toEqual(before);
});

it("does not interpret references outside a peer-to-hub batch", async () => {
  const { hub, box } = fixture();
  await seed(hub, box, 1);
  const batch = await exportBatch(box.db, { after: 0, targetBytes: 16_384, batchId: "hub-only", ...relayRefs }, policy);
  await expect(read(batch, false)).rejects.toThrow(/relayed roaming record/i);
});

it("references a third machine's change that the hub has already forwarded", async () => {
  const { hub, box } = fixture();
  const other = replica("repo", C);
  enableMemoryCapture(other.db, other.storeKey);
  put(other, "third");
  const third = await exportBatch(other.db, { after: 0, targetBytes: 16_384, batchId: "third" }, policy);
  await apply(hub, third);
  const forwarded = await exportBatch(hub.db, { after: 0, targetBytes: 16_384, batchId: "forwarded" }, policy);
  await apply(box, forwarded);
  const request = { after: 0, targetBytes: 16_384, batchId: "roundtrip" };
  const legacy = await exportBatch(box.db, request, policy);
  const golden = replace(legacy, lines(forwarded));
  expect(readFileSync(legacy.file)).toEqual(readFileSync(golden.file));
  const compact = await exportBatch(box.db, { ...request, ...relayRefs }, policy);
  expect(lines(compact)).toEqual([{ seq: 1, relayedChangeId: lines(third)[0].changeId }]);
  expect((await apply(hub, compact)).through).toBe(1);
  expect(snapshot(hub).skips).toEqual({ relayed: 1, home: 0, unauthorized: 0 });
});

it.each(["body", "gap", "duplicate"])("rejects a relay reference with a %s", async fault => {
  const { hub, box } = fixture();
  await seed(hub, box, 2);
  const batch = await exportBatch(box.db, { after: 0, targetBytes: 16_384, batchId: "shape" }, policy);
  const [first, second] = lines(batch);
  const marker = { seq: 2, relayedChangeId: second.changeId };
  const record = fault === "body" ? { ...marker, body: null }
    : fault === "gap" ? { ...marker, seq: 3 } : { ...marker, relayedChangeId: first.changeId };
  await expect(read(replace(batch, [first, record]))).rejects.toThrow(fault === "body" ? /relayed roaming record/ : /sequence or duplicate/);
});
