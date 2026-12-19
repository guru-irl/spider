import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { seedSession } from "@spider/db-core/roam/seed";
import { createHomeStore } from "../relocate/home";
import type { MovingHome, RelocateId, RunningHome, SessionId } from "../relocate/types";
import * as staging from "../staging";
import { createSync } from "../sync";
import { BOX, HUB, network } from "./sync-fixture";

function fixture() {
  const f = network();
  onTestFinished(() => { vi.restoreAllMocks(); f.close(); });
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  const sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport,
    journal: f.journal, clock: f.clock, stores: f.stores });
  const box = f.remotes.get(BOX)!;
  const key = box.worktree.storeKey;
  const homes = createHomeStore({ db: f.global.db, hubMachineId: HUB, localMachineId: HUB });
  return { f, sync, box, key, homes, project: f.stores.openStore(key).db };
}

async function startMoveWithPendingWrite() {
  const { f, sync, box, key, homes, project } = fixture();
  const id = "box-session" as SessionId;
  const initial = await homes.initialize(id, BOX);
  f.seed(BOX, id);
  expect((await sync.sync()).filter(r => r.code !== 0)).toEqual([]);
  const source = box.worktree.db;
  source.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(key, id);
  const moving: MovingHome = { ...initial, state: "moving", destination: HUB, epoch: initial.epoch + 1,
    moveId: `v0-${randomUUID()}` as RelocateId, updatedAt: initial.updatedAt + 1 };
  expect(await homes.compareAndSwap(initial, moving)).toEqual({ kind: "applied", home: moving });
  return { f, sync, box, key, homes, project, id, moving, source };
}

it("pulls the box's pending Ledger write on the first ordinary sync after undo", async () => {
  const { f, sync, box, key, homes, project, moving } = await startMoveWithPendingWrite();
  const restored: RunningHome = { ...moving, state: "running", destination: null, epoch: moving.epoch + 1 };
  expect(await homes.compareAndSwap(moving, restored)).toEqual({ kind: "applied", home: restored });
  const { stream, through } = box.stores.head(key);
  expect((await sync.sync()).filter(r => r.code !== 0)).toEqual([]);
  expect(project.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
  expect(f.stores.cursor(key, BOX, stream)).toBe(through);
});

it("refuses the old box's unseen Ledger write when the home settled on another machine", async () => {
  const { f, sync, box, key, homes, project, moving } = await startMoveWithPendingWrite();
  const settled: RunningHome = { ...moving, state: "running", machineId: HUB, destination: null, epoch: moving.epoch + 1 };
  expect(await homes.compareAndSwap(moving, settled)).toEqual({ kind: "applied", home: settled });
  const { stream } = box.stores.head(key);
  const before = f.stores.cursor(key, BOX, stream);
  expect((await sync.sync()).some(r => r.code !== 0)).toBe(true);
  expect(project.prepare("SELECT count(*) FROM ledger_owners").pluck().get()).toBe(0);
  expect(f.stores.cursor(key, BOX, stream)).toBe(before);
});

it("pulls a box's last Ledger write during a move and sends it back to the frozen old home", async () => {
  const { f, sync, box, key, homes, project, id, moving, source } = await startMoveWithPendingWrite();
  const { stream, through } = box.stores.head(key);
  source.prepare("UPDATE roam_sessions SET state='frozen',move_id=?,freeze_seq=? WHERE session_id=?").run(moving.moveId, through, id);
  const cut = { key, sender: BOX, streamId: stream, through };
  expect(await sync.syncMoveCuts(f.peers[0], "pull", [cut])).toEqual([cut]);
  expect(project.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
  const settled: RunningHome = { ...moving, state: "running", machineId: HUB, destination: null,
    epoch: moving.epoch + 1, updatedAt: moving.updatedAt + 1 };
  expect(await homes.compareAndSwap(moving, settled)).toEqual({ kind: "applied", home: settled });
  expect((await sync.sync()).filter(r => r.code !== 0)).toEqual([]);
  expect((await sync.sync()).filter(r => r.code !== 0)).toEqual([]);
  const head = f.stores.head(key);
  expect(box.stores.cursor(key, HUB, head.stream)).toBe(head.through);
  expect(source.prepare("SELECT state,freeze_seq FROM roam_sessions WHERE session_id=?").get(id))
    .toEqual({ state: "frozen", freeze_seq: through });
});

it("receipts an exact full Ledger echo in a move pull without relay references", async () => {
  const { f, sync, box, key, homes, project } = fixture();
  const id = "hub-session" as SessionId;
  const home = await homes.initialize(id, HUB);
  project.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(id);
  seedSession(project, id, home.epoch, key, 16_384);
  project.prepare("INSERT INTO ledger_owners VALUES (?,?,2,2)").run(key, id);
  expect((await sync.sync()).filter(r => r.code !== 0)).toEqual([]);
  expect(box.worktree.db.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
  const { stream, through } = box.stores.head(key);
  const cut = { key, sender: BOX, streamId: stream, through };
  expect(await sync.syncMoveCuts(f.peers[0], "pull", [cut])).toEqual([cut]);
  expect(project.prepare("SELECT count(*) FROM roam_changes WHERE entity='ledger_owners'").pluck().get()).toBe(1);
});
