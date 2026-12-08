import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { loadPeerState, sizedBytes, type PeerState } from "../peer-state";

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
