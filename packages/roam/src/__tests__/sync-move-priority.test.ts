import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { sep } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Operation, Transport } from "../contracts";
import { loadPeerState } from "../peer-state";
import { acquireTransferLease } from "../staging";
import { createStorePort } from "../stores";
import { createSync } from "./sync-legacy-fixture";
import type { StoreCut } from "../move-store-cuts";
import { network, HUB, BOX, BOX2, BOX3 } from "./sync-fixture";

// Keep real writes, renames, and lease transactions, but skip explicit crash flushes on fixture paths.
const fixtureIo = vi.hoisted(() => ({ roots: [] as string[], fds: new Set<number>() }));
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    openSync(file: Parameters<typeof fs.openSync>[0], flags: Parameters<typeof fs.openSync>[1], mode?: number) {
      const fd = fs.openSync(file, flags, mode);
      if (typeof file === "string" && fixtureIo.roots.some(root => file === root || file.startsWith(root + sep))) fixtureIo.fds.add(fd);
      return fd;
    },
    closeSync(fd: number) { fixtureIo.fds.delete(fd); fs.closeSync(fd); },
    fsyncSync(fd: number) { if (!fixtureIo.fds.has(fd)) fs.fsyncSync(fd); },
  };
});

type Network = ReturnType<typeof network>;

function adapter(f: Network, transport: Transport) {
  const stores = createStorePort(f.config, f.global.db, { stagingRoot: f.root });
  const sync = createSync({ ...f, stores, globalDb: f.global.db, stagingRoot: f.root, transport });
  return { sync, close: () => stores.close() };
}

function signal() {
  let fire!: () => void;
  const promise = new Promise<void>(resolve => { fire = resolve; });
  return { promise, fire };
}

function fixture(ids: string[]) {
  const f = network(ids);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const monotonic = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  fixtureIo.roots = [f.global, ...[...f.remotes.values()].flatMap(({ global, worktree }) => [global, worktree])].map(replica => replica.root);
  const adapters: ReturnType<typeof adapter>[] = [];
  const gates: (() => void)[] = [];
  onTestFinished(async () => {
    for (const release of gates) release();
    try { await Promise.all(adapters.map(({ sync }) => sync.drain())); }
    finally {
      try {
        for (const { close } of adapters) close();
        f.close();
      } finally {
        fixtureIo.roots = [];
        fixtureIo.fds.clear();
        monotonic.mockRestore();
        vi.useRealTimers();
      }
    }
  });
  return {
    f,
    sync(transport = f.transport) {
      const a = adapter(f, transport);
      adapters.push(a);
      return a.sync;
    },
    gate() {
      const entered = signal(), blocked = signal();
      gates.push(blocked.fire);
      return { entered: entered.promise, release: blocked.fire, wait() { entered.fire(); return blocked.promise; } };
    },
  };
}

it.each(["global publication", "saved cut"] as const)("starts %s before queued background syncs", async kind => {
  const { f, sync: makeSync, gate } = fixture([BOX, BOX2, BOX3]);
  f.config.limits.peerConcurrency = 1;
  const sync = makeSync(), busy = gate();
  const moving = gate(), other = gate();
  const started: string[] = [];
  const target = kind === "global publication" ? f.peers[2] : f.peers[1];
  const remote = f.remotes.get(target.machineId)!;
  const key = remote.worktree.storeKey;
  const cut: StoreCut = { key, sender: target.machineId, streamId: remote.stores.head(key).stream, through: 0 };
  f.hook((peer, op) => {
    if (op.kind !== "inventory") return;
    if (peer.machineId === target.machineId && op.args.storeKey === (kind === "global publication" ? "global" : key)) {
      started.push("move");
      return moving.wait();
    } else if (op.args.storeKey === "global") {
      started.push(peer.machineId);
      if (peer.machineId === BOX) return busy.wait();
      if (kind === "saved cut" && peer.machineId === BOX3) return other.wait();
    }
  });
  const first = sync.sync(BOX);
  const queued = [sync.sync(BOX2)];
  await busy.entered;
  // The cut case queues background work for the move's own peer, followed by another peer.
  if (kind === "saved cut") queued.push(sync.sync(BOX3));
  const move = kind === "global publication" ? sync.syncGlobal(target) : sync.syncMoveCuts(target, "pull", [cut]);
  void move.catch(() => {});
  await moving.entered;
  expect(started).toEqual([BOX, "move"]);
  if (kind === "saved cut") {
    busy.release();
    await first;
    await other.entered;
    expect(started).toEqual([BOX, "move", BOX3]);
    other.release();
  }
  moving.release();
  await move;
  busy.release();
  const results = await Promise.all([first, ...queued]);
  expect(results.flat()).toEqual([]);
  expect(started.filter(label => label !== "move")).toEqual(kind === "saved cut" ? [BOX, BOX3, BOX2] : [BOX, BOX2]);
});

it("runs other peers' background work while a move waits for the move slot", async () => {
  const { f, sync: makeSync, gate } = fixture([BOX, BOX2, BOX3]);
  const sync = makeSync(), moving = gate(), other = gate();
  const started: string[] = [];
  f.hook((peer, op) => {
    if (op.kind !== "inventory" || op.args.storeKey !== "global") return;
    started.push(peer.machineId);
    if (peer.machineId === BOX) return moving.wait();
    if (peer.machineId === BOX3) return other.wait();
  });
  const first = sync.syncGlobal(f.peers[0]);
  void first.catch(() => {});
  await moving.entered;
  const waiting = sync.syncGlobal(f.peers[1]);
  void waiting.catch(() => {});
  const samePeer = sync.sync(BOX2);
  const unrelated = sync.sync(BOX3);
  await other.entered;
  expect(started).toEqual([BOX, BOX3]);
  other.release();
  moving.release();
  await Promise.all([first, waiting, samePeer, unrelated]);
  expect(started).toEqual([BOX, BOX3, BOX2, BOX2]);
});

it.each(["refusal", "deadline"] as const)("waits for the started exchange and resumes same-peer background work after move %s", async failure => {
  const { f, sync: makeSync, gate } = fixture([BOX]);
  const firstAdapter = makeSync(), secondAdapter = makeSync();
  const busy = gate(), moving = gate();
  const remote = f.remotes.get(BOX)!;
  const key = remote.worktree.storeKey;
  const cut: StoreCut = { key, sender: BOX, streamId: remote.stores.head(key).stream, through: 0 };
  const started: string[] = [];
  f.hook(async (_peer, op) => {
    if (op.kind !== "inventory" || op.args.storeKey !== "global") return;
    started.push(started.length ? "second" : "first");
    if (started.length === 1) await busy.wait();
  });
  const exec = f.transport.exec;
  const moveAdapter = makeSync({
    ...f.transport,
    async exec(...args) {
      started.push("move");
      await moving.wait();
      if (failure === "refusal") {
        // A terminal refusal, not a transport failure to retry.
        const op = JSON.parse(args[1][2]) as Operation;
        return Buffer.from(JSON.stringify({ operationId: op.id, code: 1, reason: "roaming-disabled", value: null }));
      }
      return exec(...args);
    },
  });
  const first = firstAdapter.sync(BOX);
  await busy.entered;
  const second = secondAdapter.sync(BOX);
  await vi.advanceTimersByTimeAsync(0);
  expect(started).toEqual(["first"]);
  const move = moveAdapter.syncMoveCuts(f.peers[0], "pull", [cut]);
  let rejected: unknown;
  void move.catch(error => { rejected = error; });
  await vi.advanceTimersByTimeAsync(0);
  expect(started).toEqual(["first"]);
  busy.release();
  await first;
  await moving.entered;
  expect(started).toEqual(["first", "move"]);
  if (failure === "deadline") {
    await vi.advanceTimersByTimeAsync(f.config.limits.transferMs);
    expect(rejected).toMatchObject({ code: 3, message: expect.stringMatching(/deadline/i) });
    // Rejecting the caller must not unlock an exchange whose reply is still held.
    expect(started).toEqual(["first", "move"]);
  }
  moving.release();
  await expect(move).rejects.toMatchObject({ code: failure === "deadline" ? 3 : 1 });
  await expect(second).resolves.toEqual([]);
  expect(started).toEqual(["first", "move", "second"]);
});

it("publishes a global batch while background sync holds all regular artifact slots", async () => {
  const { f, sync: makeSync, gate } = fixture([BOX, BOX2]);
  f.config.limits.peerConcurrency = 1;
  const sync = makeSync(), heldRead = gate();
  const hub = f.global.db, movingBox = f.remotes.get(BOX2)!.global.db;
  const seed = "INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','fixture',1)";
  hub.prepare(seed).run(HUB);
  for (const [id, remote] of f.remotes) remote.global.db.prepare(seed).run(id);
  const read = f.transport.read;
  f.transport.read = async (peer, ...args) => {
    if (peer.machineId === BOX) await heldRead.wait();
    return read(peer, ...args);
  };
  const background = sync.sync(BOX);
  await heldRead.entered;
  await sync.syncGlobal(f.peers[1]);
  const ids = "SELECT uuid FROM global_memory ORDER BY uuid";
  expect(hub.prepare(ids).all()).toEqual([{ uuid: HUB }, { uuid: BOX2 }]);
  expect(movingBox.prepare(ids).all()).toEqual([{ uuid: HUB }, { uuid: BOX2 }]);
  heldRead.release();
  expect((await background).map(row => [row.code, row.reason])).toEqual([[0, "pulled"], [0, "pushed"]]);
  expect(hub.prepare(ids).all()).toEqual([{ uuid: HUB }, { uuid: BOX }, { uuid: BOX2 }]);
});

it("publishes a global batch through a regular slot when the move lease is held", async () => {
  const { f, sync: makeSync } = fixture([BOX2]);
  f.config.limits.peerConcurrency = 1;
  const sync = makeSync();
  const hub = f.global.db, movingBox = f.remotes.get(BOX2)!.global.db;
  hub.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','fixture',1)").run(HUB);
  const release = acquireTransferLease(f.root, BOX, f.config.limits.peerConcurrency, true);
  expect(release).not.toBeNull();
  try {
    await sync.syncGlobal(f.peers[0]);
    expect(movingBox.prepare("SELECT uuid FROM global_memory").all()).toEqual([{ uuid: HUB }]);
  } finally { release?.(); }
});

it("lets a second move start while the first waits for its own busy peer", async () => {
  const { f, sync: makeSync, gate } = fixture([BOX, BOX2]);
  const sync = makeSync(), busy = gate(), other = gate();
  const started: string[] = [];
  f.hook((peer, op) => {
    if (op.kind !== "inventory" || op.args.storeKey !== "global") return;
    started.push(peer.machineId);
    if (started.length === 1) return busy.wait();
    if (peer.machineId === BOX2) return other.wait();
  });
  const background = sync.sync(BOX);
  await busy.entered;
  const waiting = sync.syncGlobal(f.peers[0]);
  void waiting.catch(() => {});
  const unrelated = sync.syncGlobal(f.peers[1]);
  void unrelated.catch(() => {});
  await other.entered;
  expect(started).toEqual([BOX, BOX2]);
  other.release();
  await unrelated;
  busy.release();
  await Promise.all([background, waiting]);
  expect(started).toEqual([BOX, BOX2, BOX]);
});

it("discards a superseded push while a background lease holds the regular slot", async () => {
  const { f, sync: makeSync } = fixture([BOX]);
  f.config.limits.peerConcurrency = 1;
  const sync = makeSync(), remote = f.remotes.get(BOX)!;
  const hub = f.global.db;
  hub.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight','fixture',1)").run(HUB);

  // Refuse the delivery before the agent sees the import, leaving a staged push without a receipt.
  f.hook((_peer, op) => { if (op.kind === "import") throw new Error("import not delivered"); });
  await expect(sync.syncGlobal(f.peers[0])).rejects.toMatchObject({ code: 3 });
  f.hook(null);
  const pending = () => loadPeerState(hub, BOX, f.config.limits.targetBatchBytes).pending;
  const abandoned = pending()["push:global"];
  const abandonedFile = abandoned.batch!.file;
  expect(existsSync(abandonedFile)).toBe(true);

  // Apply the same changes under a different batch ID, so the receiver's cursor
  // advances without a receipt for the abandoned push.
  const replacement = await f.stores.export("global", 0, f.config.limits.targetBatchBytes, randomUUID());
  await remote.stores.accept("global", replacement);
  const release = acquireTransferLease(f.root, BOX2, f.config.limits.peerConcurrency);
  expect(release).not.toBeNull();
  try {
    await sync.syncGlobal(f.peers[0]);
    expect(pending()).toEqual({});
    expect(existsSync(abandonedFile)).toBe(false);
    expect(remote.global.db.prepare("SELECT uuid FROM global_memory").all()).toEqual([{ uuid: HUB }]);
  } finally { release?.(); }
});
