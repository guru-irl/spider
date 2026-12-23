import nodeCrypto, { randomUUID } from "node:crypto";
import nodeFs, { chmodSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { exportBatch } from "@spider/db-core/roam/export";
import { localEntries } from "@spider/db-core/roam/local-state";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import type { ExportPolicy, Home, StoreKey } from "@spider/db-core/roam/types";
import { addMemory, listActive, listPending, searchMemoryFts } from "@spider/memory";
import { resolveInitialConflict } from "../homes";
import { runLocalDoctor } from "../local-diagnostics";
import { createHomeStore, readManagedHome } from "../relocate/home";
import type { MovingHome, RelocateId, RunningHome, SessionId } from "../relocate/types";
import * as staging from "../staging";
import { createSync } from "../sync";
import { BOX, BOX2, HUB, network } from "./sync-fixture";

const fixtures: Array<{ close(): void }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0).reverse()) fixture.close();
});
const portable: ExportPolicy = { encode: (_entity, body) => body };
function fixture(ids?: string[]) {
  const f = network(ids);
  fixtures.push(f);
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  return { ...f, sync: createSync({ config: f.config, globalDb: f.global.db, transport: f.transport,
    journal: f.journal, clock: f.clock, stores: f.stores }) };
}

function memoryFixture(ids?: string[]) {
  const f = fixture(ids);
  const roots = [f.global.root];
  for (const remote of f.remotes.values()) {
    remote.global.db.exec("DELETE FROM projects");
    roots.push(remote.global.root);
  }
  // These cases check database commits and the regular transfer path, not files
  // surviving a crash. Keep real writes and limit the flush bypass to fixtures.
  const descriptors = new Set<number>();
  const { openSync, closeSync, fsyncSync } = nodeFs;
  const open = vi.spyOn(nodeFs, "openSync").mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (typeof file === "string" && roots.some(root => file === root || file.startsWith(root + sep))) descriptors.add(fd);
    return fd;
  });
  const close = vi.spyOn(nodeFs, "closeSync").mockImplementation(fd => { descriptors.delete(fd); closeSync(fd); });
  const flush = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => { if (!descriptors.has(fd)) fsyncSync(fd); });
  syncBuiltinESMExports();
  onTestFinished(() => { flush.mockRestore(); close.mockRestore(); open.mockRestore(); syncBuiltinESMExports(); });
  return f;
}

it("receipts a box's re-export of a hub home without writing the home again", async () => {
  const f = fixture();
  f.seed();
  expect((await f.sync.sync()).every(row => row.code === 0)).toBe(true);
  const hubHome = f.global.db.prepare("SELECT * FROM session_homes").all();
  const box = f.remotes.get(BOX)!;
  expect(box.global.db.prepare("SELECT * FROM session_homes").all()).toEqual(hubHome);
  const { stream, through } = box.stores.head("global");
  expect(through).toBe(1);
  expect(f.stores.cursor("global", BOX, stream)).toBe(0);

  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await f.sync.sync();
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(f.stores.cursor("global", BOX, stream)).toBe(through);
  expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual(hubHome);
  expect(f.stores.head("global").through).toBe(1);
  expect(warnings).toHaveBeenCalledWith(`Roaming skipped rows from ${BOX}: relayed=1, home=0, unauthorized=0`);
});

it("skips a box's own home change at the hub and advances past it", async () => {
  const f = fixture();
  f.seed();
  expect((await f.sync.sync()).every(row => row.code === 0)).toBe(true);
  const box = f.remotes.get(BOX)!;
  const hubHome = f.global.db.prepare("SELECT * FROM session_homes").all();
  expect(hubHome).toHaveLength(1);
  box.global.db.prepare("UPDATE session_homes SET machine_id=?, epoch=epoch+1, updated_at=updated_at+1").run(HUB);
  expect(box.global.db.prepare("SELECT origin_machine FROM roam_versions WHERE entity='session_homes'").get())
    .toEqual({ origin_machine: BOX });
  const { stream, through } = box.stores.head("global");
  expect(through).toBe(2);
  const hubHead = f.stores.head("global").through;
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

  expect((await f.sync.sync()).every(row => row.code === 0)).toBe(true);
  expect(f.stores.cursor("global", BOX, stream)).toBe(through);
  expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual(hubHome);
  expect(f.global.db.prepare("SELECT count(*) AS n FROM roam_changes WHERE entity='session_homes' AND origin_machine=?").get(BOX))
    .toEqual({ n: 0 });
  expect(f.stores.head("global").through).toBe(hubHead);
  expect(warnings).toHaveBeenCalledWith(`Roaming skipped rows from ${BOX}: relayed=1, home=1, unauthorized=0`);
});

it("reports recorded skip counts by peer in the hub doctor", async () => {
  const f = fixture([BOX, BOX2]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  f.seed();
  expect((await f.sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect((await f.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect((await f.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);

  const root = f.global.root, copy = join(root, "spider.db");
  await f.global.db.raw.backup(copy);
  chmodSync(copy, 0o600);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify(f.config), { mode: 0o600 });
  const report = await runLocalDoctor({ root, hubService: async () => ({ running: true, socketAvailable: true, lastExitCode: 0 }) });
  expect(report.diagnostics.filter(row => row.reason.startsWith("sync-skipped-rows:"))).toEqual([
    { severity: "info", reason: "sync-skipped-rows: box-1.invalid: relayed=1, home=0, unauthorized=0 (readable stores)", repairCommand: null },
  ]);
});

it("keeps peer authority when a batch includes a hub-authored row", async () => {
  const f = fixture();
  f.seed();
  expect((await f.sync.sync()).every(row => row.code === 0)).toBe(true);
  const box = f.remotes.get(BOX)!;
  const hubHome = f.global.db.prepare("SELECT * FROM session_homes").all();
  expect(hubHome).toHaveLength(1);
  expect(box.global.db.prepare("SELECT * FROM session_homes").all()).toEqual(hubHome);
  const remembered = addMemory(box.global.db, "global", { category: "convention", content: "Keep fixture labels short" });
  const { stream, through } = box.stores.head("global");
  expect(through).toBe(2);
  expect(f.stores.cursor("global", BOX, stream)).toBe(0);
  const hubHead = f.stores.head("global").through;

  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect((await f.sync.sync()).every(row => row.code === 0)).toBe(true);
  expect(f.stores.cursor("global", BOX, stream)).toBe(through);
  expect(f.stores.head("global").through).toBe(hubHead + 1);
  expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual(hubHome);
  expect(listActive(f.global.db, "global").map(row => row.uuid)).toEqual([remembered.uuid]);
  expect(warnings).toHaveBeenCalledWith(`Roaming skipped rows from ${BOX}: relayed=1, home=0, unauthorized=0`);
});

it("keeps a box-accepted memory active on the hub", async () => {
  const f = fixture();
  const box = f.remotes.get(BOX)!;
  const remembered = addMemory(box.global.db, "global", { category: "convention", content: "Keep fixture labels short" });

  const result = await f.sync.sync();
  expect(result.length).toBeGreaterThan(0);
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(listActive(f.global.db, "global").map(({ status, content }) => ({ status, content })))
    .toEqual([{ status: "active", content: "Keep fixture labels short" }]);
  expect(listPending(f.global.db, "global")).toEqual([]);
  expect(f.global.db.prepare("SELECT origin_machine FROM roam_versions WHERE entity='global_memory' AND row_key=?").get(remembered.uuid))
    .toEqual({ origin_machine: BOX });
  expect(listActive(box.global.db, "global").map(row => row.uuid)).toEqual([remembered.uuid]);
  expect((await f.sync.sync()).every(row => row.code === 0)).toBe(true);
  expect(listActive(f.global.db, "global").map(row => row.uuid)).toEqual([remembered.uuid]);
  expect(listActive(box.global.db, "global").map(row => row.uuid)).toEqual([remembered.uuid]);
});

it("keeps hub-authored memory active at the hub and box", async () => {
  const f = fixture();
  const box = f.remotes.get(BOX)!;
  const remembered = addMemory(f.global.db, "global", { category: "convention", content: "Keep fixture labels short" });

  const result = await f.sync.sync();
  expect(result.some(row => row.reason === "pushed")).toBe(true);
  expect(result.every(row => row.code === 0)).toBe(true);
  for (const db of [f.global.db, box.global.db]) {
    expect(listActive(db, "global").map(row => row.uuid)).toEqual([remembered.uuid]);
    expect(listPending(db, "global")).toEqual([]);
  }
});

it("indexes box-accepted repo memory for active recall", async () => {
  const f = fixture();
  const source = createReplica("repo", BOX);
  fixtures.push(source);
  const remembered = addMemory(source.db, "repo", { category: "insight", content: "Fixture checkouts share a workspace key" });
  enableMemoryCapture(source.db, source.storeKey);
  const batch = await exportBatch(source.db, { after: 0, targetBytes: 16_384, batchId: "repo-memory" }, portable);

  expect((await f.stores.accept(source.storeKey, batch)).through).toBe(1);
  const target = f.stores.openStore(source.storeKey).db;
  expect(listPending(target, "repo")).toEqual([]);
  expect(searchMemoryFts(target, "repo", "workspace").map(row => row.uuid)).toEqual([remembered.uuid]);
});

it("accepts a box's archive and delete of hub-authored memories", async () => {
  const f = memoryFixture();
  const { db } = f.remotes.get(BOX)!.global;
  const add = f.global.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES (?,'insight',?,1)");
  add.run("archive-me", "Keep this in history");
  add.run("delete-me", "Remove this entirely");
  expect((await f.sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  db.prepare("UPDATE global_memory SET status='archived' WHERE uuid='archive-me'").run();
  db.prepare("DELETE FROM global_memory WHERE uuid='delete-me'").run();
  expect((await f.sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect(f.global.db.prepare("SELECT uuid,status FROM global_memory").all()).toEqual([{ uuid: "archive-me", status: "archived" }]);
});

function hideMemoryReplay(f: ReturnType<typeof memoryFixture>, machine: string) {
  f.replyHook((peer, op, bytes) => {
    if (peer.machineId !== machine || (op.kind !== "inventory" && op.kind !== "cursor")) return bytes;
    const reply = JSON.parse(bytes.toString());
    delete reply.value.memoryReplayV1;
    return Buffer.from(JSON.stringify(reply));
  });
}

it("continues exchanging ordinary memory with an old box when replay adds nothing", async () => {
  const f = memoryFixture([BOX, BOX2]);
  const source = f.remotes.get(BOX)!;
  const old = f.remotes.get(BOX2)!;
  hideMemoryReplay(f, BOX2);
  const supplied = addMemory(source.global.db, "global", { category: "insight", content: "Already in sync" });
  // Both receivers have consumed the original, but replay has never run on the source.
  await f.stores.accept("global", await source.stores.export("global", 0, 16_384, randomUUID()));
  await old.stores.accept("global", await f.stores.export("global", 0, 16_384, randomUUID()));
  const hubNote = addMemory(f.global.db, "global", { category: "insight", content: "New hub note" });
  const oldNote = addMemory(old.global.db, "global", { category: "insight", content: "New old-box note" });
  expect((await f.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect((await f.sync.sync(BOX2)).filter(row => row.code !== 0)).toEqual([]);
  expect(f.global.db.prepare("SELECT change_id FROM roam_changes WHERE change_id LIKE 'memory-replay-v1:%'").all()).toEqual([]);
  for (const db of [f.global.db, old.global.db]) {
    expect(listActive(db, "global").map(row => row.uuid).sort()).toEqual([supplied.uuid, hubNote.uuid, oldNote.uuid].sort());
  }
});

it("repairs consumed memory changes and republishes them without restamping newer edits", async () => {
  const f = memoryFixture([BOX, BOX2]);
  const box = f.remotes.get(BOX)!, other = f.remotes.get(BOX2)!;
  const hub = f.global.db, source = box.global.db;
  const insert = "INSERT INTO global_memory(uuid,category,content,status,created_at) VALUES (?,'insight',?,?,1)";
  hub.prepare(insert).run("archive-me", "Keep this in history", "active");
  const push = await f.stores.export("global", 0, 16_384, randomUUID());
  await box.stores.accept("global", push);
  source.prepare(insert).run("accepted", "Accepted on the box", "active");
  source.prepare(insert).run("pending", "Still pending review", "staged");
  source.prepare(insert).run("recent-edit", "Old content", "active");
  const initial = await exportBatch(source, { after: 0, targetBytes: 16_384, batchId: randomUUID() }, portable);
  await f.stores.accept("global", initial);
  // Recreate the old receiver's projection and the cursor it committed after
  // skipping a cross-author archive. No changes are pending at that cursor.
  hub.exec(`UPDATE roam_meta SET importing=1;
    UPDATE global_memory SET status='staged' WHERE uuid IN ('accepted', 'recent-edit');
    UPDATE roam_changes SET body_json=json_set(body_json,'$.status','staged') WHERE row_key IN ('accepted', 'recent-edit');
    UPDATE roam_meta SET importing=0;`);
  source.prepare("UPDATE global_memory SET status='archived' WHERE uuid='archive-me'").run();
  const { stream, through } = box.stores.head("global");
  hub.prepare("UPDATE roam_cursors SET last_seq=? WHERE peer_machine=? AND peer_stream=?").run(through, BOX, stream);
  const legacy = await f.stores.export("global", 0, 16_384, randomUUID());
  await other.stores.accept("global", legacy);
  hub.prepare("UPDATE global_memory SET content='Newer accepted content',status='active' WHERE uuid='recent-edit'").run();
  expect(hub.prepare("SELECT status FROM global_memory WHERE uuid='archive-me'").pluck().get()).toBe("active");
  expect(hub.prepare("SELECT status FROM global_memory WHERE uuid='accepted'").pluck().get()).toBe("staged");

  expect((await f.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  hideMemoryReplay(f, BOX2);
  const bulkCutoffBytes = f.config.limits.bulkCutoffBytes;
  f.config.limits.bulkCutoffBytes = 1;
  const first = f.calls.length;
  expect((await f.sync.sync(BOX2)).filter(row => row.code !== 0)).toEqual([
    expect.objectContaining({ code: 1, reason: "Update box-2.invalid to receive memory repairs" }),
  ]);
  expect(f.calls.slice(first).some(({ operation }) => operation.kind === "import")).toBe(false);
  expect(other.stores.cursor("global", HUB, legacy.header.senderStream)).toBe(legacy.header.through);
  expect(other.global.db.prepare("SELECT status FROM global_memory WHERE uuid='accepted'").pluck().get()).toBe("staged");
  f.replyHook(null);
  expect((await f.sync.sync(BOX2)).filter(row => row.code !== 0)).toEqual([]);
  const imported = f.calls.slice(first).find(({ operation }) => operation.kind === "import")!.operation;
  expect(imported.args.bulk).toMatchObject({ rawBytes: expect.any(Number) });
  // Only the compatibility check needs forced bulk. Concurrent bulk pulls may
  // legitimately report a busy lock stripe, even for different artifacts.
  f.config.limits.bulkCutoffBytes = bulkCutoffBytes;
  const read = "SELECT uuid,status,content FROM global_memory ORDER BY uuid";
  expect(hub.prepare(read).all()).toEqual([
    { uuid: "accepted", status: "active", content: "Accepted on the box" },
    { uuid: "archive-me", status: "archived", content: "Keep this in history" },
    { uuid: "pending", status: "staged", content: "Still pending review" },
    { uuid: "recent-edit", status: "active", content: "Newer accepted content" },
  ]);
  for (const remote of [box, other]) expect(remote.global.db.prepare(read).all()).toEqual(hub.prepare(read).all());
  // A further sync has nothing to apply at any of the three stores.
  const heads = [f.stores, box.stores, other.stores].map(stores => stores.head("global"));
  // Make both peers' new batch IDs collide on the bulk-lock stripe. This
  // catches accidentally leaving the forced cutoff enabled for this sync.
  let counter = 0;
  const uuid = vi.spyOn(nodeCrypto, "randomUUID").mockImplementation(() => {
    for (;;) {
      const id = `00000000-0000-4000-8000-${(counter++).toString(16).padStart(12, "0")}` as ReturnType<typeof randomUUID>;
      if (staging.hash(Buffer.from(id)).startsWith("00")) return id;
    }
  });
  syncBuiltinESMExports();
  onTestFinished(() => { uuid.mockRestore(); syncBuiltinESMExports(); });
  // Hold the first read until the other pull reads or encounters a busy stripe.
  let unblock!: () => void;
  const held = new Promise<void>(resolve => { unblock = resolve; });
  onTestFinished(() => unblock());
  const acquire = staging.acquireBulkArtifactLease;
  vi.spyOn(staging, "acquireBulkArtifactLease").mockImplementation((root, id) => {
    const release = acquire(root, id);
    if (root === f.root && !release) unblock();
    return release;
  });
  const readChunk = f.transport.read.bind(f.transport);
  let firstReader: string | undefined, bothReaders = false;
  f.transport.read = async (peer, file, options) => {
    if (!firstReader) { firstReader = peer.machineId; await held; }
    else if (peer.machineId !== firstReader) { bothReaders = true; unblock(); }
    return readChunk(peer, file, options);
  };
  const finalCalls = f.calls.length;
  const finalRows = await f.sync.sync();
  const exports = f.calls.slice(finalCalls).filter(({ operation }) => operation.kind === "export" && operation.args.storeKey === "global");
  const ids = [BOX, BOX2].map(machine => exports.find(call => call.machine === machine)!.operation.id);
  expect(new Set(ids).size).toBe(2);
  expect(ids.every(id => staging.hash(Buffer.from(id)).startsWith("00"))).toBe(true);
  expect(finalRows.filter(row => row.code !== 0)).toEqual([]);
  expect(bothReaders).toBe(true);
  expect([f.stores, box.stores, other.stores].map(stores => stores.head("global"))).toEqual(heads);
});

it("does not discover an origin from an out-of-sequence receive", async () => {
  const f = fixture();
  f.seed(BOX, "first-session");
  f.seed(BOX, "next-session");
  const { worktree } = f.remotes.get(BOX)!;
  const next = await exportBatch(worktree.db, { after: 2, targetBytes: 16_384, batchId: "next" }, portable);

  await expect(f.stores.accept(worktree.storeKey, next)).rejects.toMatchObject({ name: "CursorMismatchError" });
  expect(f.stores.cursor(worktree.storeKey, BOX, next.header.senderStream)).toBe(0);
  expect([...f.stores.origins()]).toEqual([]);
  expect(localEntries(f.global.db, "observed-origin")).toEqual([]);
});

it("receipts a genuine third-machine relay without importing it a second time", async () => {
  const f = fixture([BOX, BOX2]);
  const box = f.remotes.get(BOX)!, other = f.remotes.get(BOX2)!;
  const remembered = addMemory(other.global.db, "global", { category: "insight", content: "Keep fixture notes with the project" });
  expect((await f.sync.sync(BOX2)).every(row => row.code === 0)).toBe(true);
  expect((await f.sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect(listActive(box.global.db, "global").map(row => row.uuid)).toEqual([remembered.uuid]);
  const { stream, through } = box.stores.head("global");
  expect(through).toBe(1);

  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect((await f.sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect(f.stores.cursor("global", BOX, stream)).toBe(through);
  expect(f.stores.head("global").through).toBe(1);
  expect(listActive(f.global.db, "global").map(row => row.uuid)).toEqual([remembered.uuid]);
  expect(warnings).toHaveBeenCalledWith(`Roaming skipped rows from ${BOX}: relayed=1, home=0, unauthorized=0`);
});

it("waits for a registered local session to seed before assigning its home", async () => {
  const f = fixture(), local = createReplica("worktree", HUB);
  fixtures.push(local);
  local.db.prepare("UPDATE roam_meta SET store_key=NULL").run();
  local.db.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('independent-session','local',1)").run();
  f.global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('local',?,?,1,1)")
    .run(local.root, local.db.raw.name);
  f.seed(BOX, "independent-session");
  expect((await f.sync.sync()).every(row => row.code === 0)).toBe(true);
  expect(f.global.db.prepare("SELECT machine_id FROM session_homes WHERE session_id='independent-session'").get()).toBeUndefined();

  seedSession(local.db, "independent-session", 1, local.storeKey, 16_384);
  expect(f.stores.list(HUB)).toContain(local.storeKey);
  expect((await f.sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect(f.global.db.prepare("SELECT machine_id FROM session_homes WHERE session_id='independent-session'").get()).toEqual({ machine_id: HUB });
});

it("keeps independent peer origin observations when their unhomed copies share a store", async () => {
  const f = fixture([BOX, BOX2]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const first = f.remotes.get(BOX)!.worktree, second = f.remotes.get(BOX2)!.worktree;
  second.db.prepare("UPDATE roam_meta SET store_key=?").run(first.storeKey);
  second.storeKey = first.storeKey;
  for (const [source, uuid] of [[first, "first-task"], [second, "second-task"]] as const) {
    source.db.prepare("INSERT INTO sessions(id,started_at) VALUES ('shared-session',1)").run();
    source.db.prepare("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES (?,'shared-session',1,'local item','worker','running')").run(uuid);
    seedSession(source.db, "shared-session", 1, source.storeKey, 16_384);
  }
  await f.sync.sync();
  expect(f.global.db.prepare("SELECT machine_id FROM session_homes WHERE session_id='shared-session'").get()).toEqual({ machine_id: "" });
  expect(f.stores.origins().get("shared-session")).toEqual(new Set([BOX, BOX2]));
  expect(f.stores.openStore(first.storeKey).db.prepare("SELECT id AS uuid FROM runs WHERE session_id='shared-session'").all()).toHaveLength(1);
});

it("keeps a task from the committed origin while first home is disputed", async () => {
  const f = fixture([BOX, BOX2]);
  f.seed(BOX);
  f.seed(BOX2);
  expect((await f.sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const marker = f.global.db.prepare(`SELECT session_id AS sessionId, machine_id AS machineId,
    epoch, move_id AS moveId, updated_at AS updatedAt FROM session_homes WHERE session_id='session-a'`).get() as Home;
  expect(marker).toMatchObject({ machineId: "", epoch: 1 });

  const { worktree } = f.remotes.get(BOX)!;
  const target = f.stores.openStore(worktree.storeKey).db;
  expect(target.prepare("SELECT origin_machine FROM sessions WHERE id='session-a'").get()).toEqual({ origin_machine: BOX });
  worktree.db.prepare("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES ('new-task','session-a',2,'new item','worker','running')").run();
  expect((await f.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  resolveInitialConflict(f.global.db, marker, BOX, HUB);
  expect((await f.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(target.prepare("SELECT task AS text FROM runs WHERE id='new-task'").get()).toEqual({ text: "new item" });
});

it("does not acknowledge a batch if a home lookup fails during apply", async () => {
  const f = fixture();
  f.seed();
  expect((await f.sync.sync()).filter(row => row.code !== 0)).toEqual([]);
  const { worktree, stores: boxStores } = f.remotes.get(BOX)!;
  const key = worktree.storeKey, target = f.stores.openStore(key).db;
  const { stream, through: before } = boxStores.head(key);
  expect(f.stores.cursor(key, BOX, stream)).toBe(before);
  const tasks = target.prepare("SELECT id AS uuid FROM runs WHERE started_at > 1 ORDER BY started_at");
  const receipts = target.prepare("SELECT count(*) AS n FROM roam_receipts WHERE peer_machine=?");
  const receiptsBefore = receipts.get(BOX);
  const addTask = worktree.db.prepare("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES (?,'session-a',?,'new item','worker','running')");
  addTask.run("first-new-task", 2);
  addTask.run("second-new-task", 3);
  const { through } = boxStores.head(key);
  expect(through).toBe(before + 2);

  let reads = 0;
  const realPrepare = f.global.db.prepare.bind(f.global.db);
  const readFault = vi.spyOn(f.global.db, "prepare").mockImplementation(sql => {
    if (sql.endsWith(" FROM session_homes WHERE session_id=?") && ++reads === 2)
      throw new Error("Temporary fixture database read failure");
    return realPrepare(sql);
  });
  const firstCall = f.calls.length;
  const failed = await f.sync.sync(BOX);
  readFault.mockRestore();
  expect(reads).toBe(2);
  expect(failed).toContainEqual(expect.objectContaining({ code: 3 }));
  expect(f.stores.cursor(key, BOX, stream)).toBe(before);
  expect(tasks.all()).toEqual([]);
  expect(receipts.get(BOX)).toEqual(receiptsBefore);
  const failedExport = f.calls.slice(firstCall).find(({ operation }) => operation.kind === "export" && operation.args.storeKey === key)!;
  expect(f.calls.slice(firstCall).some(({ operation }) => operation.kind === "release-export" && operation.args.exportId === failedExport.operation.id)).toBe(false);

  const retried = await f.sync.sync(BOX);
  expect(retried.filter(row => row.code !== 0)).toEqual([]);
  expect(retried).toContainEqual(expect.objectContaining({ code: 0, reason: "pulled", value: expect.objectContaining({ batchId: failedExport.operation.id }) }));
  expect(f.stores.cursor(key, BOX, stream)).toBe(through);
  expect(tasks.all()).toEqual([{ uuid: "first-new-task" }, { uuid: "second-new-task" }]);
});

it("publishes a managed home round trip and accepts work from the current home", async () => {
  const f = fixture();
  const { global: boxGlobal, worktree, stores: boxStores } = f.remotes.get(BOX)!;
  const project = f.stores.openStore(worktree.storeKey).db;
  const id = "relocating-session" as SessionId;
  const homes = createHomeStore({ db: f.global.db, hubMachineId: HUB, localMachineId: HUB });
  async function copy(source: typeof f.stores, target: typeof f.stores, key: StoreKey) {
    const { stream } = source.head(key);
    const sender = source === f.stores ? HUB : BOX;
    const after = target.cursor(key, sender, stream);
    const batch = await source.export(key, after, 16_384, randomUUID());
    expect(batch.header.count).toBeGreaterThan(0);
    expect((await target.accept(key, batch)).through).toBe(batch.header.through);
  }
  const initial = await homes.initialize(id, HUB);
  project.prepare("INSERT INTO sessions(id,started_at) VALUES (?,1)").run(id);
  seedSession(project, id, initial.epoch, worktree.storeKey, 16_384);
  project.prepare("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES ('shared-task',?,1,'draft','worker','running')").run(id);
  await copy(f.stores, boxStores, "global");
  await copy(f.stores, boxStores, worktree.storeKey);
  expect(readManagedHome(boxGlobal.db, id)).toEqual(initial);

  async function move(source: RunningHome, destination: string): Promise<RunningHome> {
    const moving: MovingHome = { ...source, destination, state: "moving", epoch: source.epoch + 1,
      moveId: `v0-${randomUUID()}` as RelocateId, updatedAt: source.updatedAt + 1 };
    const settled: RunningHome = { ...moving, state: "running", machineId: destination, destination: null,
      epoch: moving.epoch + 1, updatedAt: moving.updatedAt + 1 };
    expect(await homes.compareAndSwap(source, moving)).toEqual({ kind: "applied", home: moving });
    expect(await homes.compareAndSwap(moving, settled)).toEqual({ kind: "applied", home: settled });
    await copy(f.stores, boxStores, "global");
    expect(readManagedHome(boxGlobal.db, id)).toEqual(settled);
    return settled;
  }
  const away = await move(initial, BOX);
  worktree.db.prepare("UPDATE roam_sessions SET epoch=?,state='active' WHERE session_id=?").run(away.epoch, id);
  seedSession(worktree.db, id, away.epoch, worktree.storeKey, 16_384);
  worktree.db.prepare("UPDATE runs SET status='done' WHERE id='shared-task'").run();
  worktree.db.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('box-run',?,'worker','done')").run(id);
  await copy(boxStores, f.stores, worktree.storeKey);
  expect(project.prepare("SELECT status='done' AS done FROM runs WHERE id='shared-task'").get()).toEqual({ done: 1 });
  expect(project.prepare("SELECT status,origin_machine FROM runs WHERE id='box-run'").get()).toEqual({ status: "done", origin_machine: BOX });

  const returned = await move(away, HUB);
  expect(await homes.read(id)).toEqual(returned);
  expect(returned).toMatchObject({ machineId: HUB, state: "running", epoch: 5 });
});
