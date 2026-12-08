import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { loadPeerState, sizedBytes, type PeerState } from "../peer-state";
import { createSync } from "../sync";
import { BOX, BOX3, HUB, network } from "./sync-fixture";

const machine = "peer-fixture";
const ceiling = 4 * 1024 * 1024;

function fixture(): Db {
  const parent = join(process.cwd(), ".spider", "scratch");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "peer-state-"));
  let db: Db | undefined;
  onTestFinished(() => { try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  db = openDb(join(root, "peer.db"));
  db.exec("CREATE TABLE roam_cursors (peer_machine TEXT NOT NULL, peer_stream TEXT NOT NULL, last_seq INTEGER NOT NULL, PRIMARY KEY (peer_machine, peer_stream))");
  return db;
}

it("resumes the old one-byte artifact and drains the remaining backlog in a new batch", async () => {
  const f = network();
  onTestFinished(() => f.close());
  const remote = f.remotes.get(BOX)!;
  f.config.limits.targetBatchBytes = ceiling;
  f.config.limits.applyTargetMs = 250;
  for (const id of ["a", "b", "c", "d"]) {
    f.global.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight',?,1)").run(id, id);
  }
  const batch = await f.stores.export("global", 0, 1, BOX3);
  expect(batch.header).toMatchObject({ batchId: BOX3, after: 0, through: 1, count: 1 });
  const pending = { id: BOX3, key: "global" as const, after: 0, targetBytes: 1, batch, exported: null };
  dbWrite(f.global.db, { failures: 0, pulled: false, targetBytes: 1, pending: { "push:global": pending } });
  const attempts: Array<{ pending: PeerState["pending"][string]; sha256: unknown }> = [];
  f.hook((_peer, operation) => {
    if (operation.kind !== "import" || operation.args.storeKey !== "global") return;
    const state = readLocal<PeerState>(f.global.db, "sync-peer", BOX)!;
    attempts.push({ pending: structuredClone(state.pending["push:global"]), sha256: operation.args.sha256 });
  });
  // Use a controlled slow receipt without replacing the real receiver or its durable receipt.
  f.replyHook((_peer, operation, bytes) => {
    if (operation.kind !== "import") return bytes;
    const reply = JSON.parse(bytes.toString());
    if (reply.code === 0) reply.value.applyMs = 420;
    return Buffer.from(JSON.stringify(reply));
  });
  const sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport,
    journal: f.journal, clock: f.clock, stores: f.stores, stagingRoot: f.root });
  await sync.syncGlobal(f.peers[0]);
  expect(attempts[0]).toEqual({ pending, sha256: batch.sha256 });
  expect(attempts).toHaveLength(2);
  expect(attempts[1].pending).toMatchObject({ key: "global", after: 1, targetBytes: 65_536,
    batch: { header: { after: 1, through: 4, count: 3 } } });
  expect(attempts[1].pending.id).not.toBe(BOX3);
  expect(remote.global.db.prepare("SELECT uuid FROM global_memory ORDER BY uuid").all()).toEqual([
    { uuid: "a" }, { uuid: "b" }, { uuid: "c" }, { uuid: "d" },
  ]);
  expect(remote.global.db.prepare("SELECT after_seq,through_seq FROM roam_receipts WHERE peer_machine=? ORDER BY after_seq").all(HUB))
    .toEqual([{ after_seq: 0, through_seq: 1 }, { after_seq: 1, through_seq: 4 }]);
  expect(readLocal<PeerState>(f.global.db, "sync-peer", BOX)).toMatchObject({ targetBytes: 65_536, pending: {} });
});

function dbWrite(db: Db, state: PeerState): void {
  db.raw.transaction(() => writeLocal(db, "sync-peer", BOX, state)).immediate();
}

it("normalizes a persisted one-byte target before any receipt and saves it with the next update", () => {
  const db = fixture();
  const old: PeerState = { failures: 0, pulled: false, targetBytes: 1, pending: {} };
  db.raw.transaction(() => writeLocal(db, "sync-peer", machine, old)).immediate();
  const state = loadPeerState(db, machine, ceiling);
  expect(state.targetBytes).toBe(65_536);
  // Reads remain side-effect free; the existing sync transaction persists the normalized value.
  expect(readLocal<PeerState>(db, "sync-peer", machine)?.targetBytes).toBe(1);
  db.raw.transaction(() => writeLocal(db, "sync-peer", machine, state)).immediate();
  expect(readLocal<PeerState>(db, "sync-peer", machine)?.targetBytes).toBe(65_536);
  expect(loadPeerState(db, machine, ceiling).targetBytes).toBe(65_536);
});

it.each(["invalid", null, false, {}, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "uses the configured default for an invalid saved batch target %#", saved => {
    const db = fixture();
    const pending = { id: "batch-1", key: "global", after: 12, targetBytes: 1, batch: null, exported: null };
    db.raw.transaction(() => writeLocal(db, "sync-peer", machine, { failures: 2, pulled: true, targetBytes: saved, pending: { "push:global": pending } })).immediate();
    const state = loadPeerState(db, machine, ceiling);
    expect(state.targetBytes).toBe(ceiling);
    expect(state.pending["push:global"]).toEqual(pending);
  },
);

it("keeps repeated slow receipts and missing timing above the floor", () => {
  const db = fixture();
  db.raw.transaction(() => writeLocal(db, "sync-peer", machine, { failures: 0, pulled: false, targetBytes: 1, pending: {} })).immediate();
  let target = loadPeerState(db, machine, ceiling).targetBytes;
  for (let i = 0; i < 10; i++) {
    target = sizedBytes(target, 420, 250, ceiling);
    expect(target).toBe(65_536);
  }
  expect(sizedBytes(1, null, 250, ceiling)).toBe(65_536);
});

it("honors a configured ceiling below the floor, including after receipts", () => {
  const db = fixture();
  db.raw.transaction(() => writeLocal(db, "sync-peer", machine, { failures: 0, pulled: false, targetBytes: 1, pending: {} })).immediate();
  let target = loadPeerState(db, machine, 4096).targetBytes;
  expect(target).toBe(4096);
  for (let i = 0; i < 10; i++) {
    target = sizedBytes(target, 420, 250, 4096);
    expect(target).toBe(4096);
  }
  expect(sizedBytes(1, null, 250, 4096)).toBe(4096);
  expect(sizedBytes(8192, null, 250, 4096)).toBe(4096);
});

it("keeps an active attempt and its artifact proof unchanged when normalizing the next target", () => {
  const db = fixture();
  const active = {
    id: "batch-1", key: "global" as const, after: 12, targetBytes: 1,
    batch: { file: "fixture-batch", byteLength: 80, sha256: "a".repeat(64),
      header: { protocol: 1 as const, schema: 14 as const, batchId: "batch-1", senderMachine: machine,
        senderStream: "stream-1", storeKey: "global" as const, after: 12, through: 13, count: 1 } },
    exported: { batchId: "batch-1", digest: "b".repeat(64) },
  };
  const old: PeerState = { failures: 2, pulled: true, targetBytes: 1, pending: { "push:global": active } };
  db.raw.transaction(() => writeLocal(db, "sync-peer", machine, old)).immediate();
  const state = loadPeerState(db, machine, ceiling);
  expect(state.pending["push:global"]).toEqual(active);
  expect(state.targetBytes).toBe(65_536);
  db.raw.transaction(() => writeLocal(db, "sync-peer", machine, state)).immediate();
  expect(readLocal<PeerState>(db, "sync-peer", machine)?.pending["push:global"]).toEqual(active);
  expect(loadPeerState(db, machine, ceiling).pending["push:global"]).toEqual(active);
});
