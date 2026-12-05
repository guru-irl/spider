import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openDb, type Db } from "@spider/db-core";
import { createReplica } from "@spider/db-core/testutil";
import { openLinkedStore } from "@spider/db-core/roam/store-links";
import { mapWorkspace } from "@spider/db-core/roam/repo-map";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import { openIntercomStore } from "../intercom-store";
import { openJournal } from "../journal";
import { createStorePort } from "../stores";
import { mainSharedLockOwner } from "./fixtures/main-lock";

const machineId = "00000000-0000-4000-8000-000000000001";
const key = "worktree:fixture:active";

it("opening a link to a retained handle leaves its SQLite main lock in place", () => {
  const fixture = createReplica("repo", machineId);
  onTestFinished(() => fixture.close());
  const { db, root, storeKey } = fixture;
  const file = db.raw.name, { dev, ino } = statSync(file, { bigint: true });
  const streamId = db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  const catalog = { globalPath: join(root, "catalog.db"), machine: machineId, projects: [], repos: [], worktrees: [], redirects: [] };
  const linked = openLinkedStore(catalog,
    { file, dev: String(dev), ino: String(ino), key: storeKey, streamId, machineId, storage: "native" }, () => db);
  expect(linked.prepare("SELECT store_key FROM roam_meta WHERE id=1").pluck().get()).toBe(storeKey);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
});

function storeFixture() {
  const fixture = createReplica("global", machineId);
  let stores: ReturnType<typeof createStorePort> | undefined;
  onTestFinished(() => { try { stores?.close(); } finally { fixture.close(); } });
  stores = createStorePort({ enabled: false, role: "hub", machineId, hubMachineId: machineId, peers: [],
    discoveryRoots: [], coreUnit: "core", syncMs: 120_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() }, fixture.db);
  return { ...fixture, stores };
}

it("reopening a cached legacy store can tighten its mode without dropping its SQLite main lock", () => {
  const { stores } = storeFixture(), held = stores.openStore(key).db;
  const file = held.raw.name;
  expect(statSync(file).mode & 0o777).toBe(0o600);
  chmodSync(file, 0o640);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  const reopened = stores.openStore(key).db;
  expect(reopened).toBe(held);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  expect(stores.openStore(key).db).toBe(held);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
});

it("mapping a checkout keeps the main lock on its live replica", async () => {
  const { stores, db, root } = storeFixture(), held = stores.openStore(key).db;
  const file = held.raw.name, checkout = join(root, "checkout");
  mkdirSync(checkout);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  await mapWorkspace(db, { repoKey: "fixture", workspaceId: "active", path: checkout });
  expect(db.prepare("SELECT path FROM roam_workspace_maps WHERE workspace_id='active'").pluck().get()).toBe(checkout);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
});

it("preparing a journal again leaves the lock held by its other connection", () => {
  const fixture = createReplica("global", machineId);
  let held: Db | undefined;
  onTestFinished(() => { try { held?.close(); } finally { fixture.close(); } });
  const file = join(fixture.root, "journal.db");
  openJournal(file);
  held = openDb(file, { fileMustExist: true, checkpointOnClose: false });
  held.prepare("SELECT 1 FROM roam_operations LIMIT 1").get();
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  expect(openJournal(file).lookupOperation("not-recorded")).toBeNull();
  expect(mainSharedLockOwner(file)).toBe(process.pid);
});

it("repairing an existing Intercom queue leaves the other connection's SQLite lock in place", () => {
  const fixture = createReplica("global", machineId);
  let held: ReturnType<typeof openIntercomStore> | undefined, reopened: ReturnType<typeof openIntercomStore> | undefined;
  onTestFinished(() => { try { reopened?.close(); }
    finally { try { held?.close(); } finally { fixture.close(); } } });
  const file = join(fixture.root, "queue", "queue.db");
  const options = { file, machineId, clock: { now: () => 0 } };
  held = openIntercomStore(options);
  chmodSync(file, 0o640);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  reopened = openIntercomStore(options);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
});

it("refusing a non-queue database leaves its file mode and SQLite lock alone", () => {
  const fixture = createReplica("global", machineId);
  onTestFinished(() => fixture.close());
  const file = fixture.db.raw.name;
  chmodSync(file, 0o640);
  for (const suffix of ["-wal", "-shm"]) chmodSync(file + suffix, 0o600);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
  expect(() => openIntercomStore({ file, machineId, clock: { now: () => 0 } })).toThrow(/separate database/);
  expect(statSync(file).mode & 0o777).toBe(0o640);
  expect(mainSharedLockOwner(file)).toBe(process.pid);
});
