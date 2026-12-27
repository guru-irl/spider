import { expect, it, onTestFinished } from "vitest";
import { parseConfig } from "../config";
import { createSync } from "../sync";
import { BOX, BOX2, BOX3, HUB, network } from "./sync-fixture";

const BOX4 = "00000000-0000-4000-8000-000000000005";
const hub = { role: "hub", machineId: HUB, hubMachineId: HUB, coreUnit: "core" };
const box = { ...hub, role: "box", machineId: BOX };

it("uses four peer slots by default on a hub but two on a box", () => {
  expect(parseConfig(hub).limits.peerConcurrency).toBe(4);
  expect(parseConfig({ ...hub, limits: {} }).limits.peerConcurrency).toBe(4);
  expect(parseConfig({ ...hub, limits: { controlMs: 100 } }).limits.peerConcurrency).toBe(4);
  expect(parseConfig(box).limits.peerConcurrency).toBe(2);
});

it.each([1, 2, 4, 7])("honors an explicit %i-peer limit on either role", limit => {
  expect(parseConfig({ ...hub, limits: { peerConcurrency: limit } }).limits.peerConcurrency).toBe(limit);
  expect(parseConfig({ ...box, limits: { peerConcurrency: limit } }).limits.peerConcurrency).toBe(limit);
});

it("uses the default slots for four peers without overlapping work on one peer", async () => {
  const f = network([BOX, BOX2, BOX3, BOX4]);
  f.config.limits = parseConfig(hub).limits;
  const service = createSync({ ...f, globalDb: f.global.db, stagingRoot: f.root });
  onTestFinished(async () => { try { await service.drain(); } finally { service.stop(); f.close(); } });
  const active = new Map<string, number>(), selected = new Set<string>(), seen = new Set<string>();
  let peak = 0, peerPeak = 0;
  f.hook((peer, operation) => {
    if (operation.kind === "stores") return; // Discovery does not claim a peer.
    const count = (active.get(peer.machineId) ?? 0) + 1;
    active.set(peer.machineId, count); peerPeak = Math.max(peerPeak, count);
    if (operation.kind === "inventory" && operation.args.storeKey === "global" && !seen.has(peer.machineId)) {
      seen.add(peer.machineId); selected.add(operation.id); peak = Math.max(peak, selected.size);
    }
  });
  f.replyHook((peer, operation, bytes) => {
    if (operation.kind !== "stores") {
      const count = active.get(peer.machineId)! - 1;
      if (count) active.set(peer.machineId, count); else active.delete(peer.machineId);
      selected.delete(operation.id);
    }
    return bytes;
  });
  expect((await service.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect(seen.size).toBe(4);
  expect(peak).toBe(4);
  expect(peerPeak).toBe(1);
  expect(active.size).toBe(0);
});
