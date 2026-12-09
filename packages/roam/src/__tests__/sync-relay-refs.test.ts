import { expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { exportBatch } from "@spider/db-core/roam/export";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { addMemory, listActive } from "@spider/memory";
import { handleAgentOperation } from "../agent";
import { createSync } from "../sync";
import * as staging from "../staging";
import { BOX, HUB, network } from "./sync-fixture";

function fixture() {
  const f = network();
  onTestFinished(() => f.close());
  const root = vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { root.mockRestore(); warnings.mockRestore(); });
  const remote = f.remotes.get(BOX)!;
  const sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport,
    journal: f.journal, clock: f.clock, stores: f.stores });
  function hideCapabilities({ bulk = true } = {}) {
    f.replyHook((_peer, op, bytes) => {
      if (op.kind !== "inventory" && op.kind !== "cursor") return bytes;
      const reply = JSON.parse(bytes.toString());
      delete reply.value.relayRefsV1;
      delete reply.value.memoryReplayV1;
      if (bulk) delete reply.value.bulkStoreV1;
      return Buffer.from(JSON.stringify(reply));
    });
  }
  return { f, remote, sync, hideCapabilities };
}

it("requests body-less echoes only when the box advertises support", async () => {
  const { f, remote, sync } = fixture();
  const hubNote = addMemory(f.global.db, "global", { category: "insight", content: "Hub note" });
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const legacy = await remote.stores.export("global", 0, f.config.limits.targetBatchBytes, "legacy");
  const cursor = remote.stores.head("global");
  const own = addMemory(remote.global.db, "global", { category: "insight", content: "Box note" });
  const firstCall = f.calls.length;
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const pull = f.calls.slice(firstCall).find(({ operation }) => operation.kind === "export" && operation.args.storeKey === "global")!.operation;
  expect(pull.args.relayRefsV1).toBe(true);
  const result = f.journal.read(pull.id).find(row => row.action === "done")!.result.value as { artifact: { byteLength: number; sha256: string } };
  const full = await remote.stores.export("global", 0, f.config.limits.targetBatchBytes, pull.id);
  expect(result.artifact.byteLength).toBeLessThan(full.byteLength);
  expect(full.byteLength).toBeGreaterThan(legacy.byteLength);
  expect(f.stores.cursor("global", BOX, cursor.stream)).toBe(2);
  expect(listActive(f.global.db, "global").map(row => row.uuid).sort()).toEqual([hubNote.uuid, own.uuid].sort());
});

it("syncs with an old box that rejects unknown export arguments", async () => {
  const { f, remote, sync, hideCapabilities } = fixture();
  hideCapabilities();
  f.hook((_peer, op) => {
    if (op.kind === "export") expect(Object.keys(op.args).sort()).toEqual(["after", "batchId", "storeKey", "targetBytes"]);
  });
  addMemory(f.global.db, "global", { category: "insight", content: "Hub note" });
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect(f.stores.cursor("global", BOX, remote.stores.head("global").stream)).toBe(1);
});

it("serves the old hub's exact bytes without a capability in its request", async () => {
  const { f, remote, sync } = fixture();
  addMemory(f.global.db, "global", { category: "insight", content: "Hub note" });
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const args = { storeKey: "global", batchId: "old-request", after: 0, targetBytes: f.config.limits.targetBatchBytes };
  const legacy = await remote.stores.export("global", args.after, args.targetBytes, args.batchId);
  const reply = await handleAgentOperation({ id: args.batchId, kind: "export", machineId: BOX, expectedEpoch: null, args }, remote.ports);
  expect(reply).toMatchObject({ code: 0, value: { header: legacy.header, artifact: { sha256: legacy.sha256, byteLength: legacy.byteLength } } });
});

it.each([false, true])("keeps the original export arguments after interruption (relay references=%s)", async advertised => {
  const { f, remote, sync, hideCapabilities } = fixture();
  addMemory(remote.global.db, "global", { category: "insight", content: "Box note" });
  if (!advertised) hideCapabilities({ bulk: false });
  f.hook((_peer, op) => {
    if (op.kind === "export" && op.args.storeKey === "global") throw new Error("fixture interrupted export");
  });
  expect((await sync.sync()).some(row => row.code === 3)).toBe(true);
  const first = f.calls.find(({ operation }) => operation.kind === "export" && operation.args.storeKey === "global")!.operation;
  f.hook(null);
  if (advertised) hideCapabilities({ bulk: false });
  else f.replyHook(null);
  const next = f.calls.length;
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const retry = f.calls.slice(next).find(({ operation }) => operation.id === first.id)!.operation;
  expect(retry.args).toEqual(first.args);
  expect(first.args.relayRefsV1).toBe(advertised ? true : undefined);
  expect(first.args.memoryReplayV1).toBe(advertised ? 0 : undefined);
  expect(first.args.bulkStoreV1).toEqual(expect.any(Number));
  expect(f.stores.cursor("global", BOX, remote.stores.head("global").stream)).toBe(1);
});

it("uses a fresh legacy export when both offers disappear before export delivery", async () => {
  const { f, remote, sync, hideCapabilities } = fixture();
  const note = addMemory(remote.global.db, "global", { category: "insight", content: "Box note" });
  f.hook((_peer, op) => {
    if (op.kind === "export" && op.args.storeKey === "global") throw new Error("fixture interrupted export");
  });
  expect(await sync.sync()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const first = f.calls.find(({ operation }) => operation.kind === "export" && operation.args.storeKey === "global")!.operation;
  expect(first.args).toMatchObject({ after: 0, relayRefsV1: true, memoryReplayV1: 0, bulkStoreV1: expect.any(Number) });
  expect(f.stores.cursor("global", BOX, remote.stores.head("global").stream)).toBe(0);
  hideCapabilities();
  f.hook((_peer, op) => {
    if (op.kind === "export") expect(Object.keys(op.args).sort()).toEqual(["after", "batchId", "storeKey", "targetBytes"]);
  });
  const next = f.calls.length;
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const fresh = f.calls.slice(next).find(({ operation }) => operation.kind === "export" && operation.args.storeKey === "global")!.operation;
  expect(fresh.id).not.toBe(first.id);
  expect(fresh.args).toMatchObject({ after: 0, batchId: fresh.id });
  expect(fresh.args.memoryReplayV1).toBeUndefined();
  expect(f.stores.cursor("global", BOX, remote.stores.head("global").stream)).toBe(1);
  expect(listActive(f.global.db, "global").map(row => row.uuid)).toEqual([note.uuid]);
});

it("renews a pending export when only the replay capability disappears", async () => {
  const { f, remote, sync } = fixture();
  const note = addMemory(remote.global.db, "global", { category: "insight", content: "Box note" });
  f.hook((_peer, op) => {
    if (op.kind === "export") throw new Error("fixture interrupted export");
  });
  expect(await sync.sync()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 3 })]));
  const first = f.calls.find(({ operation }) => operation.kind === "export")!.operation;
  expect(first.args).toMatchObject({ after: 0, relayRefsV1: true, memoryReplayV1: 0, bulkStoreV1: expect.any(Number) });
  f.hook(null);
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "inventory") return bytes;
    const reply = JSON.parse(bytes.toString());
    delete reply.value.memoryReplayV1;
    return Buffer.from(JSON.stringify(reply));
  });
  const exec = f.transport.exec.bind(f.transport);
  const refused: string[] = [];
  const legacy = vi.spyOn(f.transport, "exec").mockImplementation((peer, argv, options) => {
    const op = argv[1] === "agent" ? JSON.parse(argv[2]) as { id: string; kind: string; args: Record<string, unknown> } : null;
    if (op?.kind !== "export" || !("memoryReplayV1" in op.args)) return exec(peer, argv, options);
    // An old agent rejects the unknown field before it opens a store.
    refused.push(op.id);
    return Promise.resolve(Buffer.from(JSON.stringify({ code: 2, operationId: op.id, reason: "Invalid agent operation",
      home: null, epoch: null, repairCommand: null, value: null })));
  });
  onTestFinished(() => legacy.mockRestore());
  const next = f.calls.length;
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect(refused).toEqual([first.id]);
  const fresh = f.calls.slice(next).find(({ operation }) => operation.kind === "export")!.operation;
  expect(fresh.id).not.toBe(first.id);
  expect(fresh.args).toMatchObject({ after: 0, relayRefsV1: true });
  expect(fresh.args.memoryReplayV1).toBeUndefined();
  expect(listActive(f.global.db, "global").map(row => row.uuid)).toEqual([note.uuid]);
});

it.each([false, true])("retries a missing proof with a fresh legacy export (release interrupted=%s)", async interrupted => {
  const { f, remote, sync } = fixture();
  const former = createReplica("global", HUB);
  onTestFinished(() => former.close());
  enableMemoryCapture(former.db, "global");
  addMemory(former.db, "global", { category: "insight", content: "Earlier store's note" });
  const earlier = await exportBatch(former.db, { after: 0, targetBytes: 16_384, batchId: "earlier" }, { encode: (_entity, body) => body });
  await remote.stores.accept("global", earlier);
  const own = addMemory(remote.global.db, "global", { category: "insight", content: "Current box note" });
  if (interrupted) {
    f.hook((_peer, op) => {
      if (op.kind === "release-export") throw new Error("fixture interrupted release");
    });
    expect((await sync.sync()).some(row => row.code === 3)).toBe(true);
    expect(f.stores.cursor("global", BOX, remote.stores.head("global").stream)).toBe(0);
    f.hook(null);
  }
  expect((await sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const retries = f.calls.map(row => row.operation).filter(op => op.kind === "export" && op.args.storeKey === "global" && op.args.after === 0);
  expect(retries.map(op => op.args.relayRefsV1)).toEqual([true, undefined]);
  expect(retries[0].id).not.toBe(retries[1].id);
  const receipts = f.global.db.prepare("SELECT batch_id FROM roam_receipts WHERE peer_machine=?").all(BOX);
  expect(receipts).toEqual([{ batch_id: retries[1].id }]);
  expect(f.stores.cursor("global", BOX, remote.stores.head("global").stream)).toBe(2);
  expect(listActive(f.global.db, "global").map(row => row.uuid)).toEqual([own.uuid]);
});
