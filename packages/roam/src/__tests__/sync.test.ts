import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import nodeFs, { readFileSync, appendFileSync, writeFileSync, chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, sep } from "node:path";
import { performance } from "node:perf_hooks";
import nodeUrl from "node:url";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { mapWorkspace } from "@spider/db-core/roam/repo-map";
import { supervisorRetirementLifecycle } from "../participant-supervisor";
import { createProductionRecoveryPorts } from "../recovery-transport";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { createSync } from "../sync";
import { runHub, type HubRuntimePorts } from "../hub";
import { productionObservationFixture } from "./production-observation-fixture";
import { sizedBytes } from "../peer-state";
import * as peerState from "../peer-state";
import * as storeApi from "../stores";
import { sweepStoreArtifacts } from "../cleanup";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { createReplica, scratchDbPath } from "@spider/db-core/testutil";
import * as dbTestUtil from "@spider/db-core/testutil";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import { checkedCut, evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import { releaseDigest, upgradeLocal } from "../ledger-upgrade";
import { migrate, openDb, openDbReadOnly } from "@spider/db-core";
import { applyBatch } from "@spider/db-core/roam/apply";
import { validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { replicationHome } from "../stores";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import type { StoreKey } from "@spider/db-core/roam/types";
import type { StoreCut } from "../move-store-cuts";
import { assignInitialHome } from "../homes";
import { revokeMachine } from "../revocation";
import { inspectSession } from "../session-file";
import { recoverMirror } from "../mirrors";
import type { ArtifactJournal } from "../journal";
import * as staging from "../staging";
import { HerdrError } from "../../../herdr/src/client/parse";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as hc from "@spider/herdr/client/hc";
import * as liveness from "../../../herdr/src/client/liveness";
import { createTransport } from "../transport";
import { network, HUB, BOX, BOX2, BOX3 } from "./sync-fixture";
import { deferred } from "./relocate-fakes";
const fixtures: ReturnType<typeof network>[] = [];
const extraReplicas: ReturnType<typeof createReplica>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) f.close();
  for (const replica of extraReplicas.splice(0)) replica.close();
});
function fixture(ids?: string[]) { const f = network(ids); fixtures.push(f); vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root); return f; }
function service(f: ReturnType<typeof network>) { return createSync({ config: f.config, globalDb: f.global.db, transport: f.transport, journal: f.journal, clock: f.clock, stores: f.stores }); }
function boxRepo(f: ReturnType<typeof network>, name = "fixture-repo") {
  const remote = f.remotes.get(BOX)!, repo = createReplica("repo", BOX), key: StoreKey = `repo:${name}`;
  extraReplicas.push(repo);
  repo.db.prepare("UPDATE roam_meta SET store_key=?").run(key);
  remote.global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run(name, repo.root);
  writeLocal(remote.global.db, "mapping-redirect", key, repo.db.raw.name);
  enableMemoryCapture(repo.db, key);
  return { ...repo, key };
}
function repoMemory(db: ReturnType<typeof createReplica>["db"], id: string) {
  db.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES (?,'insight',?,'active','user',1)").run(id, id);
}
function cutFixture(direction: "pull" | "push") {
  const f = fixture(); f.config.limits.targetBatchBytes = 1;
  const remote = f.remotes.get(BOX)!, repo = boxRepo(f), worktreeKey = remote.worktree.storeKey;
  if (direction === "pull") {
    f.seed(); repoMemory(repo.db, "saved-memory");
  } else {
    const source = f.stores.openStore(worktreeKey).db;
    source.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('session-a','portable',1)").run();
    source.prepare("INSERT INTO runs(id,session_id,started_at,task,agent,status) VALUES ('task-session-a','session-a',1,'portable','worker','running')").run();
    seedSession(source, "session-a", 1, worktreeKey, 4096);
    repoMemory(f.stores.openStore(repo.key).db, "saved-memory");
  }
  const sender = direction === "pull" ? BOX : HUB;
  const senderStores = direction === "pull" ? remote.stores : f.stores;
  const cuts: StoreCut[] = [worktreeKey, repo.key].map(key => {
    const head = senderStores.head(key);
    return { key, sender, streamId: head.stream, through: head.through };
  });
  return { f, remote, repo, worktreeKey, cuts };
}
it("syncs only the two admitted cuts without advancing the peer watermark", async () => {
  const f = fixture(); f.config.limits.targetBatchBytes = 1; f.seed();
  const remote = f.remotes.get(BOX)!, repo = boxRepo(f), unrelated = boxRepo(f, "unrelated");
  repoMemory(repo.db, "saved-memory"); repoMemory(unrelated.db, "unrelated-memory");
  remote.global.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('global-other','insight','other',1)").run();
  const worktreeKey = remote.worktree.storeKey, repoKey = repo.key;
  const savedCuts: StoreCut[] = [worktreeKey, repoKey].map(key => {
    const head = remote.stores.head(key);
    return { key, sender: BOX, streamId: head.stream, through: head.through };
  });
  f.seed(BOX, "late-session", "later"); repoMemory(repo.db, "late-memory");
  const state = peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes);
  state.pulled = true;
  state.readablePulled = true;
  state.failures = 2;
  state.gathered = { global: true, [worktreeKey]: false };
  state.unknownSessions = { [worktreeKey]: ["unknown-session"] };
  state.ungathered = [{ key: unrelated.key, scope: "repo", path: unrelated.db.raw.name, code: "missing", check: "stat" }];
  state.observation = { machineId: BOX, observedAt: 41, connected: true, lastSyncAt: 42, cursors: [], failure: null };
  peerState.savePeerState(f.global.db, BOX, state);
  const sync = service(f);
  const confirmed = await sync.syncMoveCuts(f.peers[0], "pull", savedCuts);
  const exchangedKeys = [...new Set(f.calls.filter(call => call.operation.kind === "export").map(call => call.operation.args.storeKey))];
  expect(exchangedKeys).toEqual([worktreeKey, repoKey]);
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes)).toEqual(state);
  expect(confirmed).toEqual(savedCuts);
  for (const cut of savedCuts) expect(f.stores.cursor(cut.key, BOX, cut.streamId)).toBeGreaterThanOrEqual(cut.through);
  const received = f.stores.openStore(worktreeKey).db;
  expect(received.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([{ id: "session-a" }]);
  expect(received.prepare("SELECT after_seq,through_seq FROM roam_receipts WHERE peer_machine=? ORDER BY after_seq").all(BOX)).toEqual([
    { after_seq: 0, through_seq: 1 }, { after_seq: 1, through_seq: 2 },
  ]);
  expect(f.stores.openStore(repoKey).db.prepare("SELECT uuid,status FROM memory ORDER BY uuid").all()).toEqual([{ uuid: "saved-memory", status: "active" }]);
  expect(f.global.db.prepare("SELECT uuid FROM global_memory WHERE uuid='global-other'").all()).toEqual([]);
  expect(f.stores.list(BOX)).not.toContain(unrelated.key);
}, 20_000);

it.each([30 * 60_000, 5_000])("pushes a move cut with a %i ms transfer budget and a bounded identity read", async transferMs => {
  const root = mkdtempSync(join(process.cwd(), ".spider", "scratch", "cut-transport-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { f, remote, cuts } = cutFixture("push");
  f.config.limits.targetBatchBytes = 16_384;
  const [cut] = cuts, [peer] = f.peers;
  f.config.limits.transferMs = transferMs;
  vi.spyOn(performance, "now").mockReturnValue(0);
  vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, [command]) => {
    if (command === "server") return { core: { id: "local-core" }, version: "0.1.16" };
    if (command === "machine") return { machines: [{ name: peer.alias, id: "remote-core", state: "connected" }] };
    throw new Error("Unexpected route query");
  });
  vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
  const identityRead = vi.spyOn(bytesClient, "invokeBytes").mockImplementation(async (_binary, args) => {
    expect(args.slice(-3)).toEqual(["cat", "--", join(peer.globalRoot, "roam", "machine.json")]);
    return Buffer.from(JSON.stringify({ machineId: peer.machineId }));
  });
  // Use the real enrollment resolver including the direct-call deadline check.
  // Feed its verified peer to the in-process batch and receipt transport.
  const transport = createTransport({ binary: peer.core, env: { HC_SOCKET: join(root, "hc.sock") }, enrolled: f.peers });
  const resolveRoute = vi.spyOn(transport, "resolve");
  const resolvePeer = f.transport.resolve;
  let resolverError: unknown;
  vi.spyOn(f.transport, "resolve").mockImplementation(async (peer, options) => {
    try { return await resolvePeer(await transport.resolve(peer, options)); }
    catch (error) { resolverError = error; throw error; }
  });
  const result = await service(f).syncMoveCuts(peer, "push", [cut]).catch(error => error);
  expect(resolverError).toBeUndefined();
  expect(result).toEqual([cut]);
  expect(identityRead.mock.calls.length).toBeGreaterThan(0);
  const scopedBudgets = resolveRoute.mock.calls.flatMap(([, options]) => options?.timeoutMs ?? []);
  expect([...new Set(scopedBudgets)]).toEqual([Math.min(f.config.limits.fileMs, transferMs)]);
  expect(remote.stores.cursor(cut.key, HUB, cut.streamId)).toBe(cut.through);
});

it("pushes the saved cuts without sending unrelated stores or later batches", async () => {
  const { f, remote, repo, worktreeKey, cuts } = cutFixture("push");
  const unrelated = boxRepo(f, "unrelated");
  repoMemory(f.stores.openStore(repo.key).db, "later-memory");
  f.global.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('global-other','insight','other',1)").run();
  const before = peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).observation?.lastSyncAt;
  const confirmed = await service(f).syncMoveCuts(f.peers[0], "push", cuts);
  const exchangedKeys = [...new Set(f.calls.filter(call => call.operation.kind === "import").map(call => call.operation.args.storeKey))];
  expect(exchangedKeys).toEqual([worktreeKey, repo.key]);
  expect(confirmed).toEqual(cuts);
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).observation?.lastSyncAt).toEqual(before);
  for (const cut of cuts) expect(remote.stores.cursor(cut.key, HUB, cut.streamId)).toBeGreaterThanOrEqual(cut.through);
  expect(remote.worktree.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-a" }]);
  expect(repo.db.prepare("SELECT uuid FROM memory ORDER BY uuid").all()).toEqual([{ uuid: "saved-memory" }]);
  expect(remote.global.db.prepare("SELECT uuid FROM global_memory WHERE uuid='global-other'").all()).toEqual([]);
  expect(unrelated.db.prepare("SELECT uuid FROM memory").all()).toEqual([]);
}, 20_000);

it("accepts a receiver cursor beyond the saved cut without chasing a newer export", async () => {
  const { f, remote, worktreeKey, cuts } = cutFixture("pull");
  f.config.limits.targetBatchBytes = 4 * 1024 * 1024;
  f.seed(BOX, "before-export", "newer");
  let advanced = false;
  f.replyHook((_peer, op, bytes) => {
    if (!advanced && op.kind === "export" && op.args.storeKey === worktreeKey) {
      advanced = true; f.seed(BOX, "after-export", "newest");
    }
    return bytes;
  });
  expect(await service(f).syncMoveCuts(f.peers[0], "pull", cuts)).toEqual(cuts);
  const cursor = f.stores.cursor(worktreeKey, BOX, cuts[0].streamId);
  expect(cursor).toBe(4);
  expect(cursor).toBeGreaterThan(cuts[0].through);
  expect(remote.stores.head(worktreeKey).through).toBe(6);
  expect(f.calls.filter(call => call.operation.kind === "export" && call.operation.args.storeKey === worktreeKey)).toHaveLength(1);
  expect(f.stores.openStore(worktreeKey).db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([
    { id: "before-export" }, { id: "session-a" },
  ]);
}, 20_000);

it.each(["pull", "push"] as const)("rejects a same-sequence cursor for a different %s stream", async direction => {
  const { f, remote, worktreeKey, cuts } = cutFixture(direction), sync = service(f);
  expect(await sync.syncMoveCuts(f.peers[0], direction, cuts)).toEqual(cuts);
  const receiver = direction === "pull" ? f.stores : remote.stores;
  expect(receiver.cursor(worktreeKey, cuts[0].sender, cuts[0].streamId)).toBe(cuts[0].through);
  receiver.openStore(worktreeKey).db.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,?)")
    .run(cuts[0].sender, BOX2, cuts[0].through);
  const wrongCuts = [{ ...cuts[0], streamId: BOX2 }, cuts[1]];
  f.calls.length = 0;
  await expect(sync.syncMoveCuts(f.peers[0], direction, wrongCuts)).rejects.toThrow(/stream/i);
  expect(f.calls.filter(call => call.operation.kind === "export" || call.operation.kind === "import")).toEqual([]);
}, 20_000);

it("does not enable capture for a cut pinned to a different source stream", async () => {
  const { f, repo, cuts } = cutFixture("pull");
  repo.db.prepare("UPDATE roam_meta SET capture_enabled=0").run();
  const wrong = { ...cuts[1], streamId: BOX2 };
  await expect(service(f).syncMoveCuts(f.peers[0], "pull", [wrong])).rejects.toThrow(/stream/i);
  expect(repo.db.prepare("SELECT capture_enabled FROM roam_meta").get()).toEqual({ capture_enabled: 0 });
  expect(f.calls.some(call => call.operation.kind === "enable-capture")).toBe(false);
}, 20_000);

it("refuses a pull receipt when the actual receiver cursor reads below it", async () => {
  const { f, worktreeKey, cuts } = cutFixture("pull"), sync = service(f);
  const readCursor = f.stores.cursor.bind(f.stores), accept = f.stores.accept.bind(f.stores);
  let hideCommit = false;
  const cursor = vi.spyOn(f.stores, "cursor").mockImplementation((key, machine, stream) =>
    hideCommit && key === worktreeKey ? 0 : readCursor(key, machine, stream));
  vi.spyOn(f.stores, "accept").mockImplementation(async (key, batch) => {
    const receipt = await accept(key, batch);
    if (key === worktreeKey) hideCommit = true;
    return receipt;
  });
  await expect(sync.syncMoveCuts(f.peers[0], "pull", cuts)).rejects.toThrow(/read-back/i);
  expect(readCursor(worktreeKey, BOX, cuts[0].streamId)).toBe(1);
  expect(peerState.loadPeerState(f.global.db, BOX, 1).pending[`pull:${worktreeKey}`]).toBeDefined();
  cursor.mockRestore(); hideCommit = false;
  expect(await sync.syncMoveCuts(f.peers[0], "pull", cuts)).toEqual(cuts);
  expect(f.stores.openStore(worktreeKey).db.prepare("SELECT count(*) AS n FROM roam_receipts WHERE peer_machine=?").get(BOX)).toEqual({ n: 2 });
}, 20_000);

it("refuses a push receipt when the destination cursor reads below it", async () => {
  const { f, remote, worktreeKey, cuts } = cutFixture("push"), sync = service(f);
  let hideCommit = false;
  f.replyHook((_peer, op, bytes) => {
    if (op.kind === "import" && op.args.storeKey === worktreeKey) hideCommit = true;
    if (hideCommit && op.kind === "cursor" && op.args.storeKey === worktreeKey) {
      const reply = JSON.parse(bytes.toString()); reply.value.lastSeq = 0; return Buffer.from(JSON.stringify(reply));
    }
    return bytes;
  });
  await expect(sync.syncMoveCuts(f.peers[0], "push", cuts)).rejects.toThrow(/read-back/i);
  expect(remote.stores.cursor(worktreeKey, HUB, cuts[0].streamId)).toBe(1);
  expect(peerState.loadPeerState(f.global.db, BOX, 1).pending[`push:${worktreeKey}`]).toBeDefined();
  f.replyHook(null);
  expect(await sync.syncMoveCuts(f.peers[0], "push", cuts)).toEqual(cuts);
  expect(remote.worktree.db.prepare("SELECT count(*) AS n FROM roam_receipts WHERE peer_machine=?").get(HUB)).toEqual({ n: 2 });
}, 20_000);

it("rechecks the first receiver after the second cut when its file changes", async () => {
  const { f, worktreeKey, cuts } = cutFixture("pull"), sync = service(f);
  const replacement = createReplica("worktree", HUB); extraReplicas.push(replacement);
  replacement.db.prepare("UPDATE roam_meta SET store_key=?").run(worktreeKey);
  let replaced = false;
  f.hook((_peer, op) => {
    if (!replaced && op.kind === "inventory" && op.args.storeKey === cuts[1].key) {
      replaced = true;
      f.global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','workspace-0',?)").run(replacement.root);
      writeLocal(f.global.db, "mapping-redirect", worktreeKey, replacement.db.raw.name);
    }
  });
  await expect(sync.syncMoveCuts(f.peers[0], "pull", cuts)).rejects.toThrow(/read-back/i);
  expect(replaced).toBe(true);
  expect(f.stores.cursor(worktreeKey, BOX, cuts[0].streamId)).toBe(0);
  expect(replacement.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
}, 20_000);

it("reads the cut from the current receiver file rather than an old receipt", async () => {
  const { f, worktreeKey, cuts } = cutFixture("pull"), sync = service(f);
  expect(await sync.syncMoveCuts(f.peers[0], "pull", cuts)).toEqual(cuts);
  const old = f.stores.openStore(worktreeKey).db;
  const replacement = createReplica("worktree", HUB); extraReplicas.push(replacement);
  replacement.db.prepare("UPDATE roam_meta SET store_key=?").run(worktreeKey);
  f.global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','workspace-0',?)").run(replacement.root);
  writeLocal(f.global.db, "mapping-redirect", worktreeKey, replacement.db.raw.name);
  expect(f.stores.cursor(worktreeKey, BOX, cuts[0].streamId)).toBe(0);
  expect(old.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(BOX, cuts[0].streamId)).toEqual({ last_seq: 2 });
  f.hook((_peer, op) => { if (op.kind === "export" && op.args.storeKey === worktreeKey) throw new Error("unavailable"); });
  await expect(sync.syncMoveCuts(f.peers[0], "pull", cuts)).rejects.toThrow(/pending reconciliation/i);
  expect(replacement.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  f.hook(null);
  expect(await sync.syncMoveCuts(f.peers[0], "pull", cuts)).toEqual(cuts);
  expect(replacement.db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-a" }]);
}, 20_000);

it("reconciles a lost push reply without applying the same batch twice", async () => {
  const { f, remote, worktreeKey, cuts } = cutFixture("push"), sync = service(f);
  f.config.limits.targetBatchBytes = 4 * 1024 * 1024;
  let lost = false;
  f.replyHook((_peer, op, bytes) => {
    if (!lost && op.kind === "import" && op.args.storeKey === worktreeKey) {
      lost = true; throw Object.assign(new Error("reply lost"), { retryable: true });
    }
    return bytes;
  });
  await expect(sync.syncMoveCuts(f.peers[0], "push", cuts)).rejects.toThrow(/pending reconciliation/i);
  expect(remote.stores.cursor(worktreeKey, HUB, cuts[0].streamId)).toBe(cuts[0].through);
  f.replyHook(null);
  expect(await sync.syncMoveCuts(f.peers[0], "push", cuts)).toEqual(cuts);
  const imports = f.calls.filter(call => call.operation.kind === "import" && call.operation.args.storeKey === worktreeKey);
  expect(imports).toHaveLength(2);
  expect(imports[0].operation.id).toBe(imports[1].operation.id);
  expect(remote.worktree.db.prepare("SELECT count(*) AS n FROM roam_receipts WHERE peer_machine=?").get(HUB)).toEqual({ n: 1 });
  expect(peerState.loadPeerState(f.global.db, BOX, 1).pending).toEqual({});
}, 20_000);

it("reconciles a lost local apply reply from the durable pull receipt", async () => {
  const { f, worktreeKey, cuts } = cutFixture("pull"), sync = service(f);
  f.config.limits.targetBatchBytes = 4 * 1024 * 1024;
  const accept = f.stores.accept.bind(f.stores); let lost = false;
  vi.spyOn(f.stores, "accept").mockImplementation(async (key, batch) => {
    const receipt = await accept(key, batch);
    if (!lost && key === worktreeKey) { lost = true; throw Object.assign(new Error("apply reply lost"), { retryable: true }); }
    return receipt;
  });
  await expect(sync.syncMoveCuts(f.peers[0], "pull", cuts)).rejects.toThrow(/apply reply lost/i);
  expect(f.stores.cursor(worktreeKey, BOX, cuts[0].streamId)).toBe(cuts[0].through);
  expect(await sync.syncMoveCuts(f.peers[0], "pull", cuts)).toEqual(cuts);
  expect(f.stores.openStore(worktreeKey).db.prepare("SELECT count(*) AS n FROM roam_receipts WHERE peer_machine=?").get(BOX)).toEqual({ n: 1 });
  expect(peerState.loadPeerState(f.global.db, BOX, 1).pending).toEqual({});
}, 20_000);

it.each(["pull", "push"] as const)("refuses an unavailable %s cut instead of skipping a sequence", async direction => {
  const { f, remote, worktreeKey, cuts } = cutFixture(direction), sync = service(f);
  const unreachable = [{ ...cuts[0], through: cuts[0].through + 1 }, cuts[1]];
  await expect(sync.syncMoveCuts(f.peers[0], direction, unreachable)).rejects.toThrow(/saved cut/i);
  const receiver = direction === "pull" ? f.stores : remote.stores;
  expect(receiver.cursor(worktreeKey, cuts[0].sender, cuts[0].streamId)).toBe(cuts[0].through);
  expect(f.calls.filter(call => call.operation.kind === "export" || call.operation.kind === "import").length).toBeGreaterThan(0);
  expect(f.calls.some(call => call.operation.args.storeKey === cuts[1].key)).toBe(false);
}, 20_000);

it.each(["global", "duplicate", "sender", "stream", "sequence"] as const)("rejects an invalid %s cut before exchanging any store", async kind => {
  const { f, cuts } = cutFixture("pull");
  const invalid = kind === "global" ? { ...cuts[1], key: "global" as const }
    : kind === "duplicate" ? { ...cuts[0] }
    : kind === "sender" ? { ...cuts[1], sender: HUB }
    : kind === "stream" ? { ...cuts[1], streamId: "bad-stream" }
    : { ...cuts[1], through: -1 };
  await expect(service(f).syncMoveCuts(f.peers[0], "pull", [cuts[0], invalid])).rejects.toThrow();
  expect(f.calls).toEqual([]);
}, 20_000);

it("treats an empty move checkpoint list as not ready", async () => {
  const f = fixture();
  await expect(service(f).syncMoveCuts(f.peers[0], "push", [])).rejects.toMatchObject({ code: 3 });
  expect(f.calls).toEqual([]);
  expect(readLocal(f.global.db, "sync-peer", BOX)).toBeUndefined();
});

it.each(["pull", "push"] as const)("renews the move cut budget when %s chunks are confirmed", async direction => {
  const { f, remote, cuts } = cutFixture(direction);
  f.config.limits.transferMs = 100;
  let elapsed = 0, confirmed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  if (direction === "pull") {
    const read = f.transport.read.bind(f.transport);
    vi.spyOn(f.transport, "read").mockImplementation(async (...args) => {
      const bytes = await read(...args); elapsed += 60; confirmed++; return bytes;
    });
  } else {
    const exec = f.transport.exec.bind(f.transport);
    vi.spyOn(f.transport, "exec").mockImplementation(async (...args) => {
      const bytes = await exec(...args);
      if (args[1][1] === "artifact" && JSON.parse(args[1][3]).action === "chunk") { elapsed += 60; confirmed++; }
      return bytes;
    });
  }
  expect(await service(f).syncMoveCuts(f.peers[0], direction, cuts)).toEqual(cuts);
  expect(confirmed).toBeGreaterThan(1);
  expect(elapsed).toBeGreaterThan(f.config.limits.transferMs);
  const receiver = direction === "pull" ? f.stores : remote.stores;
  for (const cut of cuts) expect(receiver.cursor(cut.key, cut.sender, cut.streamId)).toBeGreaterThanOrEqual(cut.through);
}, 20_000);

it("ends a move exchange when its shared transfer budget expires", async () => {
  const { f, cuts } = cutFixture("pull");
  f.config.limits.transferMs = 5;
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  f.hook((_peer, op) => { if (op.kind === "inventory") elapsed = 10; });
  await expect(service(f).syncMoveCuts(f.peers[0], "pull", cuts)).rejects.toThrow(/deadline/i);
  expect(f.calls.filter(call => call.operation.kind === "export" || call.operation.kind === "import")).toEqual([]);
}, 20_000);

it.each([["export", "pull"], ["import", "push"], ["release-export", "pull"]] as const)(
  "records a late %s reply without confirming move cuts", async (kind, direction) => {
    const { f, remote, worktreeKey, cuts } = cutFixture(direction), sync = service(f);
    f.config.limits.targetBatchBytes = 4 * 1024 * 1024;
    f.config.limits.transferMs = 5_000;
    const receiver = direction === "pull" ? f.stores : remote.stores, cut = cuts[0];
    let elapsed = 0, reply: { id: string; value: unknown } | undefined;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    f.replyHook((_peer, op, bytes) => {
      if (op.kind === kind && !reply) {
        reply = { id: op.id, value: JSON.parse(bytes.toString()).value };
        elapsed = 5_001;
      }
      return bytes;
    });
    await expect(sync.syncMoveCuts(f.peers[0], direction, cuts)).rejects.toMatchObject({ code: 3, message: expect.stringMatching(/deadline/i) });
    await sync.drain();
    expect(reply?.value).toBeDefined();
    expect(f.journal.read(reply!.id).find(row => row.action === "done")?.result.value).toEqual(reply!.value);
    expect(f.calls.at(-1)?.operation.id).toBe(reply!.id);
    expect(receiver.cursor(cut.key, cut.sender, cut.streamId)).toBe(kind === "export" ? 0 : cut.through);
    const pending = peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).pending[`${direction}:${worktreeKey}`];
    if (kind === "release-export") expect(pending).toBeUndefined();
    else expect(pending).toBeDefined();

    f.replyHook(null); elapsed = 0;
    expect(await sync.syncMoveCuts(f.peers[0], direction, cuts)).toEqual(cuts);
    expect(f.calls.filter(call => call.operation.id === reply!.id)).toHaveLength(1);
    expect(receiver.openStore(worktreeKey).db.prepare("SELECT count(*) AS n FROM roam_receipts WHERE peer_machine=?").get(cut.sender)).toEqual({ n: 1 });
  }, 20_000,
);

it.each(["a revoked peer", "the wrong operation ID"] as const)("does not journal a late export reply with %s", async failure => {
  const { f, cuts } = cutFixture("pull"), cut = cuts[0];
  const db = openDb(join(f.global.root, "roam", "journal.db"));
  const sync = createSync({ config: f.config, globalDb: f.global.db, stores: f.stores, journal: f.journal, transport: f.transport,
    clock: f.clock, revocationDb: db });
  let elapsed = 0, exportId: string | undefined;
  f.config.limits.transferMs = 5_000;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "export") return bytes;
    exportId = op.id; elapsed = 5_001;
    if (failure === "a revoked peer") { revokeMachine(db, BOX); return bytes; }
    return Buffer.from(JSON.stringify({ ...JSON.parse(bytes.toString()), operationId: BOX3 }));
  });
  try {
    await expect(sync.syncMoveCuts(f.peers[0], "pull", [cut])).rejects.toThrow();
    await sync.drain();
    expect(exportId).toBeDefined();
    expect(f.journal.read(exportId!).filter(row => row.action === "done")).toEqual([]);
    expect(f.stores.cursor(cut.key, cut.sender, cut.streamId)).toBe(0);
  } finally { await sync.drain(); db.close(); }
}, 20_000);

it("does not start a push batch based on a late cursor reply", async () => {
  const { f, cuts } = cutFixture("push"), sync = service(f);
  f.config.limits.transferMs = 5_000;
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  f.replyHook((_peer, op, bytes) => { if (op.kind === "cursor") elapsed = 5_001; return bytes; });
  await expect(sync.syncMoveCuts(f.peers[0], "push", cuts)).rejects.toThrow(/deadline/i);
  await sync.drain();
  expect(f.calls.map(call => call.operation.kind)).toEqual(["cursor"]);
  expect(readLocal(f.global.db, "sync-peer", BOX)).toBeUndefined();
}, 20_000);

it("does not confirm cuts when the deadline expires at final read-back", async () => {
  const { f, cuts } = cutFixture("pull");
  f.config.limits.transferMs = 5_000;
  let elapsed = 0, firstRechecked = false;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const readCursor = f.stores.cursor.bind(f.stores);
  vi.spyOn(f.stores, "cursor").mockImplementation((key, machine, stream) => {
    const cursor = readCursor(key, machine, stream);
    // The final read-back returns to the first store after pulling the second.
    if (key === cuts[0].key && f.calls.some(call => call.operation.kind === "export" && call.operation.args.storeKey === cuts[1].key)) firstRechecked = true;
    if (key === cuts[1].key && firstRechecked) elapsed = 5_001;
    return cursor;
  });
  await expect(service(f).syncMoveCuts(f.peers[0], "pull", cuts)).rejects.toThrow(/deadline/i);
  expect(firstRechecked).toBe(true);
  expect(readCursor(cuts[1].key, BOX, cuts[1].streamId)).toBe(cuts[1].through);
}, 20_000);

it("keeps the original cuts if the caller changes its array during exchange", async () => {
  const { f, cuts } = cutFixture("pull"), sync = service(f), saved = structuredClone(cuts);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  f.hook(async (_peer, op) => { if (first && op.kind === "inventory") { first = false; entered(); await gate; } });
  const moving = sync.syncMoveCuts(f.peers[0], "pull", cuts);
  await started;
  cuts[0].through = 0; cuts[1].streamId = BOX2;
  release();
  expect(await moving).toEqual(saved);
  for (const cut of saved) expect(f.stores.cursor(cut.key, BOX, cut.streamId)).toBeGreaterThanOrEqual(cut.through);
}, 20_000);

it("retains timed-out work for drain and makes no later transfer", async () => {
  const { f, cuts } = cutFixture("pull"), sync = service(f);
  f.config.limits.transferMs = 1_000;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.hook(async (_peer, op) => { if (op.kind === "inventory") { entered(); await gate; } });
  const moving = sync.syncMoveCuts(f.peers[0], "pull", cuts);
  await started;
  await expect(moving).rejects.toThrow(/deadline/i);
  let drained = false;
  const idle = sync.drain().then(() => { drained = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const drainedWhileHeld = drained;
  release(); await idle;
  expect(drainedWhileHeld).toBe(false);
  expect(drained).toBe(true);
  expect(f.calls.filter(call => call.operation.kind === "export" || call.operation.kind === "import")).toEqual([]);
}, 20_000);

it("expires a queued move without waiting for a held peer exchange", async () => {
  const { f, cuts } = cutFixture("pull"), sync = service(f);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  f.hook(async (_peer, op) => {
    if (first && op.kind === "inventory") { first = false; entered(); await gate; }
  });
  f.config.limits.transferMs = 5_000;
  const held = sync.syncMoveCuts(f.peers[0], "pull", cuts);
  await started;
  f.config.limits.transferMs = 40;
  const queued = sync.syncMoveCuts(f.peers[0], "pull", cuts);
  const result = await Promise.race([
    queued.then(() => "resolved", () => "expired"),
    new Promise<string>(resolve => setTimeout(() => resolve("still waiting"), 150)),
  ]);
  f.config.limits.transferMs = 5_000;
  release();
  await Promise.allSettled([held, queued]);
  expect(result).toBe("expired");
}, 20_000);

it.each(["one adapter", "separate adapters"] as const)("serializes move cuts with periodic sync using %s", async arrangement => {
  const { f, worktreeKey, cuts } = cutFixture("pull"), sync = service(f);
  const moveSync = arrangement === "one adapter" ? sync : service(f);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false, first = true, overlap = false;
  f.hook(async (_peer, op) => {
    if (op.kind !== "inventory" || op.args.storeKey !== worktreeKey) return;
    if (first) { first = false; held = true; entered(); await gate; held = false; }
    else if (held) overlap = true;
  });
  const periodic = sync.sync(BOX);
  await started;
  const moving = moveSync.syncMoveCuts(f.peers[0], "pull", cuts);
  await new Promise<void>(resolve => setImmediate(resolve));
  const overlapped = overlap;
  release();
  const [results, confirmed] = await Promise.all([periodic, moving]);
  expect(overlapped).toBe(false);
  expect(results.every(result => result.code === 0)).toBe(true);
  expect(confirmed).toEqual(cuts);
}, 20_000);

it("periodic sync completes for another box while a move is held", async () => {
  const f = fixture([BOX, BOX2]), sync = service(f);
  f.seed(BOX, "moving-session"); f.seed(BOX2, "other-session");
  const key = f.remotes.get(BOX)!.worktree.storeKey;
  const head = f.remotes.get(BOX)!.stores.head(key);
  const cuts: StoreCut[] = [{ key, sender: BOX, streamId: head.stream, through: head.through }];
  const bytes = f.config.limits.targetBatchBytes;
  f.config.limits.applyTargetMs = 1_000_000;
  const before = { ...peerState.loadPeerState(f.global.db, BOX, bytes), pulled: true, readablePulled: true, ungathered: [] };
  peerState.savePeerState(f.global.db, BOX, before);
  const unavailable = { key: "repo:missing", scope: "repo", path: join(f.root, "missing.db"), code: "missing", check: "stat" };
  f.replyHook((peer, op, reply) => {
    if (peer.machineId !== BOX || op.kind !== "stores") return reply;
    const value = JSON.parse(reply.toString());
    value.value.ungathered = [unavailable];
    return Buffer.from(JSON.stringify(value));
  });
  let markHeld!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { markHeld = resolve; });
  const proceed = new Promise<void>(resolve => { release = resolve; });
  f.hook(async (peer, op) => {
    if (peer.machineId === BOX && op.kind === "export") { markHeld(); await proceed; }
  });
  sync.start();
  const moving = sync.syncMoveCuts(f.peers[0], "pull", cuts);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await held;
    // Fire the other box's scheduled sync. The manual call joins that round.
    f.timers[1].fn();
    const periodic = await Promise.race([sync.sync(BOX2), new Promise<string>(resolve => {
      timeout = setTimeout(() => resolve("other box still waiting on the move"), 8_000);
    })]);
    expect(periodic).not.toBe("other box still waiting on the move");
    expect(periodic).toContainEqual(expect.objectContaining({ code: 0, reason: "pulled" }));
    const otherKey = f.remotes.get(BOX2)!.worktree.storeKey;
    expect(f.stores.openStore(otherKey).db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "other-session" }]);
    expect(f.stores.cursor(key, BOX, head.stream)).toBe(0);
    const other = peerState.loadPeerState(f.global.db, BOX2, bytes);
    expect(other).toMatchObject({ pulled: true, readablePulled: true, failures: 0, pending: {},
      gathered: { global: true, [otherKey]: true }, observation: { connected: true, lastSyncAt: f.clock.now() } });
    release();
    expect(await moving).toEqual(cuts);
    expect(f.stores.cursor(key, BOX, head.stream)).toBe(head.through);
    expect(peerState.loadPeerState(f.global.db, BOX, bytes)).toEqual({ ...before, pulled: false, readablePulled: false, ungathered: [unavailable] });
    expect(peerState.loadPeerState(f.global.db, BOX2, bytes)).toEqual(other);
  } finally { clearTimeout(timeout); release(); sync.stop(); await sync.drain(); await Promise.allSettled([moving]); }
}, 20_000);

it.each(["inventory", "export", "release-export"] as const)("merges another catalog writer's peer state at %s", async point => {
  const f = fixture(); f.seed();
  const sync = service(f), key = f.remotes.get(BOX)!.worktree.storeKey;
  const head = f.remotes.get(BOX)!.stores.head(key);
  const cuts: StoreCut[] = [{ key, sender: BOX, streamId: head.stream, through: head.through }];
  const bytes = f.config.limits.targetBatchBytes;
  f.config.limits.applyTargetMs = 1_000_000;
  const catalog = openDb(f.global.db.raw.name, { fileMustExist: true, checkpointOnClose: false });
  const pending = { id: BOX3, key, after: point === "release-export" ? head.through : 0, targetBytes: bytes, batch: null, exported: null };
  const name = `pull:${key}`, untouched = "push:repo:pending";
  const otherBatch = { ...pending, key: "repo:pending" as const, id: BOX2, after: 12 };
  let published = false;
  f.hook((_peer, op) => {
    if (published || op.kind !== point) return;
    published = true;
    const state = peerState.loadPeerState(catalog, BOX, bytes);
    state.failures = 2;
    state.pending[name] = pending;
    state.pending[untouched] = otherBatch;
    peerState.savePeerState(catalog, BOX, state);
  });
  try {
    const task = sync.syncMoveCuts(f.peers[0], "pull", cuts);
    if (point === "inventory") expect(await task).toEqual(cuts);
    else await expect(task).rejects.toMatchObject({ code: 3 });
    const state = peerState.loadPeerState(catalog, BOX, bytes);
    expect(state).toEqual({ pulled: false, failures: 2, targetBytes: bytes,
      pending: point === "inventory" ? { [untouched]: otherBatch } : { [name]: pending, [untouched]: otherBatch } });
    if (point === "inventory") expect(f.calls.find(call => call.operation.kind === "export")?.operation.id).toBe(pending.id);
  } finally { await sync.drain(); catalog.close(); }
}, 20_000);

it("a move push uses the batch another catalog connection sealed first", async () => {
  const { f, remote, repo, cuts } = cutFixture("push");
  const sync = service(f), bytes = 4 * 1024 * 1024, cut = cuts[1];
  f.config.limits.targetBatchBytes = bytes;
  const catalog = openDb(f.global.db.raw.name, { fileMustExist: true, checkpointOnClose: false });
  const exportBatch = f.stores.export.bind(f.stores);
  let sealed = false;
  vi.spyOn(f.stores, "export").mockImplementation(async (key, after, targetBytes, id) => {
    const state = peerState.loadPeerState(catalog, BOX, bytes), pending = state.pending[`push:${key}`];
    if (key === cut.key && pending?.id === id && !sealed) {
      sealed = true;
      pending.batch = await exportBatch(key, after, targetBytes, id);
      peerState.savePeerState(catalog, BOX, state);
      repoMemory(f.stores.openStore(key).db, "later-memory");
    }
    return exportBatch(key, after, targetBytes, id);
  });
  try {
    expect(await sync.syncMoveCuts(f.peers[0], "push", [cut])).toEqual([cut]);
    expect(sealed).toBe(true);
    expect(remote.stores.cursor(cut.key, HUB, cut.streamId)).toBe(cut.through);
    expect(repo.db.prepare("SELECT uuid FROM memory ORDER BY uuid").all()).toEqual([{ uuid: "saved-memory" }]);
  } finally { await sync.drain(); catalog.close(); }
}, 20_000);

it("periodic sync preserves newer inventory and unrelated batches from a separate catalog connection", async () => {
  const f = fixture(); f.seed();
  const sync = service(f), bytes = f.config.limits.targetBatchBytes;
  const catalog = openDb(f.global.db.raw.name, { fileMustExist: true, checkpointOnClose: false });
  const unavailable = { key: "repo:missing" as const, scope: "repo" as const, path: join(f.root, "missing.db"), code: "missing" as const, check: "stat" };
  const pending = { id: BOX3, key: "repo:pending" as const, after: 12, targetBytes: bytes, batch: null, exported: null };
  f.hook((_peer, op) => {
    if (op.kind !== "release-export") return;
    const state = peerState.loadPeerState(catalog, BOX, bytes);
    state.ungathered = [unavailable];
    state.pulled = false; state.readablePulled = false;
    state.pending["push:repo:pending"] = pending;
    peerState.savePeerState(catalog, BOX, state);
  });
  try {
    expect(await sync.sync(BOX)).toContainEqual(expect.objectContaining({ code: 0, reason: "pulled" }));
    expect(peerState.loadPeerState(catalog, BOX, bytes)).toMatchObject({
      ungathered: [unavailable], pulled: false, readablePulled: false, pending: { "push:repo:pending": pending },
      observation: { connected: true, lastSyncAt: null },
    });
  } finally { await sync.drain(); catalog.close(); }
}, 20_000);

it("drains a running move exchange before stores can close", async () => {
  const { f, cuts } = cutFixture("pull"), sync = service(f);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.hook(async (_peer, op) => { if (op.kind === "inventory") { entered(); await gate; } });
  const moving = sync.syncMoveCuts(f.peers[0], "pull", cuts);
  await started;
  let drained = false;
  const idle = sync.drain().then(() => { drained = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  const drainedWhileHeld = drained;
  release();
  expect(await moving).toEqual(cuts);
  await idle;
  expect(drainedWhileHeld).toBe(false);
  expect(drained).toBe(true);
}, 20_000);

it("startup pulls before pushing merged changes", async () => {
  const f = fixture(); f.seed(); const order: string[] = [];
  f.hook((_peer, op) => { if (op.args.storeKey === f.remotes.get(BOX)!.worktree.storeKey) { if (op.kind === "export" && order.length === 0) order.push("pull"); if (op.kind === "import") order.push("push"); } });
  const accept = f.stores.accept.bind(f.stores);
  vi.spyOn(f.stores, "accept").mockImplementation(async (key, batch) => { const result = await accept(key, batch); if (key.startsWith("worktree:")) order.push("apply"); return result; });
  const sync = service(f); sync.start(); expect(f.timers.filter(t => !t.cancelled).map(t => t.ms)).toEqual([0]);
  f.timers[0].fn(); const result = await sync.sync(BOX); sync.stop();
  expect(order).toEqual(["pull", "apply", "push"]);
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(f.global.db.prepare("SELECT machine_id,epoch FROM session_homes").all()).toEqual([{ machine_id: BOX, epoch: 1 }]);
  expect(f.remotes.get(BOX)!.global.db.prepare("SELECT machine_id,epoch FROM session_homes").all()).toEqual([{ machine_id: BOX, epoch: 1 }]);
  const directories = [...f.stores.batchDirectories(), ...f.remotes.get(BOX)!.stores.batchDirectories()];
  expect(directories.flatMap(directory => existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith(".ndjson")) : [])).toEqual([]);
  for (const call of f.calls.filter(call => call.operation.kind === "import")) {
    const pool = staging.openOutgoingStaging(f.root, f.config.limits, false);
    expect(pool.inspect(call.operation.args.artifactId as string).current).toBeNull(); pool.close();
  }
  const before = f.stores.openStore(f.remotes.get(BOX)!.worktree.storeKey).db.prepare("SELECT count(*) AS n FROM roam_changes").get();
  await sync.sync();
  expect(f.stores.openStore(f.remotes.get(BOX)!.worktree.storeKey).db.prepare("SELECT count(*) AS n FROM roam_changes").get()).toEqual(before);
});
it("publishes a peer observation only after that peer's sync has committed", async () => {
  const f = fixture(); f.seed();
  const observations: Array<{ machine: string; homes: unknown; codes: number[] }> = [];
  const sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport, journal: f.journal, clock: f.clock, stores: f.stores,
    onPeerSync(peer, outcomes) { observations.push({ machine: peer.machineId, homes: f.global.db.prepare("SELECT machine_id FROM session_homes").all(), codes: outcomes.map(row => row.code) }); } });
  await sync.sync(BOX);
  expect(observations).toHaveLength(1);
  expect(observations[0]).toMatchObject({ machine: BOX, homes: [{ machine_id: BOX }] });
  expect(observations[0].codes.every(code => code === 0)).toBe(true);
});

it("flushes a newly committed home after an in-flight sync has already sent the previous epoch", async () => {
  const f = fixture();
  let release!: () => void, markSent!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sent = new Promise<void>(resolve => { markSent = resolve; });
  let first = true;
  const sync = createSync({ config: f.config, globalDb: f.global.db, transport: f.transport, journal: f.journal, clock: f.clock, stores: f.stores,
    onPeerSync() { if (first) { first = false; markSent(); return held; } } });
  const local = f.global.db, remote = f.remotes.get(BOX)!.global.db;
  const home = () => remote.prepare("SELECT machine_id, epoch, state FROM session_homes WHERE session_id='returning'").get();
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,move_id,state,destination) VALUES ('returning',?,4,1,?,'moving',?)")
    .run(BOX, "v0-11111111-1111-4111-8111-111111111111", HUB);
  sync.start();
  try {
    const running = sync.sync(BOX);
    await sent;
    expect(home()).toEqual({ machine_id: BOX, epoch: 4, state: "moving" });
    local.prepare("UPDATE session_homes SET machine_id=?, epoch=5, state='running', destination=NULL WHERE session_id='returning'").run(HUB);
    sync.requestPeerSync(BOX);
    release();
    await running;
    const active = f.timers.filter(timer => !timer.cancelled);
    expect(active.map(timer => timer.ms)).toEqual([0]);
    active[0].fn();
    await sync.drain();
    expect(home()).toEqual({ machine_id: HUB, epoch: 5, state: "running" });
    expect(f.timers.at(-1)?.ms).toBe(f.config.syncMs);
  } finally { release(); sync.stop(); await sync.drain(); }
});

it("publishes a Stop that joins after the last global snapshot", async () => {
  const f = fixture(), sync = service(f), reached = deferred(), release = deferred();
  const local = f.global.db, remote = f.remotes.get(BOX)!.global.db;
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('late-stop',?,1,1,'running')").run(BOX);
  const exportBatch = f.stores.export.bind(f.stores);
  let held = false;
  vi.spyOn(f.stores, "export").mockImplementation(async (...args) => {
    const batch = await exportBatch(...args);
    if (!held && args[0] === "global" && batch.header.count === 0) {
      held = true; reached.resolve(); await release.promise;
    }
    return batch;
  });
  const running = sync.sync(BOX);
  try {
    await Promise.race([reached.promise, running.then(() => { throw new Error("Global snapshot was not reached"); })]);
    expect(remote.prepare("SELECT state FROM session_homes WHERE session_id='late-stop'").get()).toEqual({ state: "running" });
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='late-stop'").run();
    const joined = sync.sync(BOX);
    release.resolve();
    expect((await joined).filter(row => row.code !== 0)).toEqual([]);
    expect(remote.prepare("SELECT state,epoch FROM session_homes WHERE session_id='late-stop'").get()).toEqual({ state: "stopped", epoch: 2 });
  } finally { release.resolve(); await running; await sync.drain(); }
});

it("publishes another Stop that joins the catch up global snapshot", async () => {
  const f = fixture(), sync = service(f), sent = deferred(), continueRound = deferred(), reached = deferred(), release = deferred();
  const local = f.global.db, remote = f.remotes.get(BOX)!.global.db;
  for (const id of ["first-stop", "second-stop"]) {
    local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?, ?,1,1,'running')").run(id, BOX);
  }
  let waitingForCatchUp = false, held = false;
  f.hook(async (_peer, op) => {
    if (!waitingForCatchUp && op.kind === "cursor" && op.args.storeKey === f.remotes.get(BOX)!.worktree.storeKey) {
      waitingForCatchUp = true; sent.resolve(); await continueRound.promise;
    }
  });
  const exportBatch = f.stores.export.bind(f.stores);
  vi.spyOn(f.stores, "export").mockImplementation(async (...args) => {
    const batch = await exportBatch(...args);
    if (waitingForCatchUp && !held && args[0] === "global" && batch.header.count === 0) {
      held = true; reached.resolve(); await release.promise;
    }
    return batch;
  });
  const running = sync.sync(BOX);
  try {
    await Promise.race([sent.promise, running.then(() => { throw new Error("Worktree exchange was not reached"); })]);
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='first-stop'").run();
    const first = sync.sync(BOX);
    continueRound.resolve();
    await Promise.race([reached.promise, running.then(() => { throw new Error("Catch up snapshot was not reached"); })]);
    expect(remote.prepare("SELECT state FROM session_homes WHERE session_id='first-stop'").get()).toEqual({ state: "stopped" });
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='second-stop'").run();
    const second = sync.sync();
    release.resolve();
    for (const result of await Promise.all([first, second])) expect(result.filter(row => row.code !== 0)).toEqual([]);
    expect(remote.prepare("SELECT session_id,state,epoch FROM session_homes ORDER BY session_id").all()).toEqual([
      { session_id: "first-stop", state: "stopped", epoch: 2 },
      { session_id: "second-stop", state: "stopped", epoch: 2 },
    ]);
  } finally { continueRound.resolve(); release.resolve(); await running; await sync.drain(); }
});

function plannedGlobalsFixture(peers = [BOX]) {
  const f = fixture(peers), machines = [HUB, ...peers];
  const replicas = machines.map(machine => legacyReplica("global", machine));
  const packageRoot = join(f.global.root, "release"), entries = join(packageRoot, "dist", "roam");
  mkdirSync(entries, { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry"); writeFileSync(join(entries, "cli-main.mjs"), "main");
  const original = nodeUrl.fileURLToPath;
  const url = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  syncBuiltinESMExports();
  onTestFinished(() => { url.mockRestore(); syncBuiltinESMExports(); });
  const files = replicas.map(({ db, root, machineId }) => {
    db.exec("UPDATE roam_meta SET capture_enabled=1");
    db.close();
    mkdirSync(join(root, "roam"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
    writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: true, machineId, hubMachineId: HUB,
      role: machineId === HUB ? "hub" : "box", peers: machineId === HUB ? f.peers : [], coreUnit: "fixture" }), { mode: 0o600 });
    const observed = inspectLegacyFile(db.raw.name, "global");
    if (observed.kind !== "present") throw new Error("Expected a legacy global store");
    return { machine: machineId, globalRoot: root, inventory: observed.inventory };
  });
  const pins = files.map(({ machine, inventory }) => ({ machine, key: inventory.storeKey!, stream: inventory.stream!, instance: inventory.file.instance }));
  const generation = evidenceDigest("joined globals"), release = releaseDigest(packageRoot);
  const checked = checkedCut(files, { hub: HUB, release, generation, limit: 65536, writers: machines,
    observed: machines, pins, owners: [], missing: [], operations: [], backup: [], placements: [] }, generation, []);
  for (const machine of machines) upgradeLocal(checked.filter(file => file.machine === machine), HUB);
  url.mockRestore(); syncBuiltinESMExports();
  const local = openDb(files[0].inventory.file.path), stores = storeApi.createStorePort(f.config, local);
  const remotes = new Map<string, ReturnType<typeof openDb>>(), remotePorts: ReturnType<typeof storeApi.createStorePort>[] = [];
  onTestFinished(() => { stores.close(); for (const port of remotePorts) port.close(); local.close(); for (const db of remotes.values()) db.close(); });
  for (const file of files.slice(1)) {
    const db = openDb(file.inventory.file.path), boxPorts = f.remotes.get(file.machine)!.ports;
    remotes.set(file.machine, db);
    const port = storeApi.createStorePort(boxPorts.config, db);
    remotePorts.push(port); boxPorts.openStore = port.openStore;
  }
  return { f, local, stores, remotes };
}

it("publishes a Stop that joins a planned global exchange", async () => {
  const { f, local, stores, remotes } = plannedGlobalsFixture(), remote = remotes.get(BOX)!;
  const reached = deferred(), releasePush = deferred();
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('planned-stop',?,1,1,'running')").run(BOX);
  const exportBatch = stores.export.bind(stores);
  let held = false;
  vi.spyOn(stores, "export").mockImplementation(async (...args) => {
    const batch = await exportBatch(...args);
    if (!held && args[0] === "global" && batch.header.count > 0) {
      held = true; reached.resolve(); await releasePush.promise;
    }
    return batch;
  });
  const sync = createSync({ config: f.config, globalDb: local, transport: f.transport, journal: f.journal, clock: f.clock, stores, stagingRoot: f.root });
  const running = sync.sync(BOX);
  try {
    await Promise.race([reached.promise, running.then(() => { throw new Error("Planned global snapshot was not reached"); })]);
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='planned-stop'").run();
    const joined = sync.sync(BOX);
    releasePush.resolve();
    expect((await joined).filter(row => row.code !== 0)).toEqual([]);
    expect(remote.prepare("SELECT state,epoch FROM session_homes WHERE session_id='planned-stop'").get()).toEqual({ state: "stopped", epoch: 2 });
    expect(f.calls.filter(call => call.operation.args.storeKey && call.operation.args.storeKey !== "global")).toEqual([]);
  } finally { releasePush.resolve(); await running; await sync.drain(); }
});

it("publishes a Stop to a peer entering an existing planned round", async () => {
  const { f, local, stores, remotes } = plannedGlobalsFixture([BOX, BOX2]);
  const reached = deferred(), release = deferred(), remote = remotes.get(BOX2)!;
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('other-peer-stop',?,1,1,'running')").run(BOX2);
  const sync = createSync({ config: f.config, globalDb: local, transport: f.transport, journal: f.journal, clock: f.clock, stores, stagingRoot: f.root,
    onPeerSync(peer) { if (peer.machineId === BOX) { reached.resolve(); return release.promise; } } });
  const first = sync.sync(BOX);
  try {
    await Promise.race([reached.promise, first.then(() => { throw new Error("First peer callback was not reached"); })]);
    expect(remote.prepare("SELECT state FROM session_homes WHERE session_id='other-peer-stop'").get()).toEqual({ state: "running" });
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='other-peer-stop'").run();
    const second = await sync.sync(BOX2);
    expect(second.filter(row => row.code !== 0)).toEqual([]);
    expect(remote.prepare("SELECT state,epoch FROM session_homes WHERE session_id='other-peer-stop'").get()).toEqual({ state: "stopped", epoch: 2 });
  } finally { release.resolve(); await first; await sync.drain(); }
});

it("publishes a Stop that joins while the peer callback is running", async () => {
  const f = fixture(), reached = deferred(), release = deferred();
  const local = f.global.db, remote = f.remotes.get(BOX)!.global.db;
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('callback-stop',?,1,1,'running')").run(BOX);
  const sync = createSync({ config: f.config, globalDb: local, transport: f.transport, journal: f.journal, clock: f.clock, stores: f.stores,
    onPeerSync() { reached.resolve(); return release.promise; } });
  const running = sync.sync(BOX);
  try {
    await Promise.race([reached.promise, running.then(() => { throw new Error("Peer callback was not reached"); })]);
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='callback-stop'").run();
    const joined = sync.sync(BOX);
    release.resolve();
    expect((await joined).filter(row => row.code !== 0)).toEqual([]);
    expect(remote.prepare("SELECT state,epoch FROM session_homes WHERE session_id='callback-stop'").get()).toEqual({ state: "stopped", epoch: 2 });
  } finally { release.resolve(); await running; await sync.drain(); }
});

it("fails a joined round when its initial global push fails", async () => {
  const f = fixture(), sync = service(f), reached = deferred(), release = deferred();
  const local = f.global.db;
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('failed-stop',?,1,1,'running')").run(BOX);
  let calls = 0;
  f.hook(async (_peer, op) => {
    if (op.kind === "cursor" && op.args.storeKey === "global") {
      calls++; reached.resolve(); await release.promise; throw new Error("Global push refused");
    }
  });
  const running = sync.sync(BOX);
  try {
    await Promise.race([reached.promise, running.then(() => { throw new Error("Global push was not reached"); })]);
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='failed-stop'").run();
    const joined = sync.sync(BOX);
    release.resolve();
    expect((await joined).some(row => row.code !== 0)).toBe(true);
    expect(calls).toBe(1);
  } finally { release.resolve(); await running; await sync.drain(); }
});

it("fails a joined round when its global catch up push fails", async () => {
  const f = fixture(), sync = service(f), reached = deferred(), release = deferred();
  const local = f.global.db, remote = f.remotes.get(BOX)!.global.db;
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('failed-retry',?,1,1,'running')").run(BOX);
  let refuse = false, calls = 0;
  f.hook(async (_peer, op) => {
    if (op.kind === "cursor" && op.args.storeKey === f.remotes.get(BOX)!.worktree.storeKey) {
      reached.resolve(); await release.promise;
    }
    if (refuse && op.kind === "cursor" && op.args.storeKey === "global") { calls++; throw new Error("Global push refused"); }
  });
  const running = sync.sync(BOX);
  try {
    await Promise.race([reached.promise, running.then(() => { throw new Error("Worktree exchange was not reached"); })]);
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='failed-retry'").run();
    const joined = sync.sync(BOX);
    refuse = true; release.resolve();
    expect((await joined).some(row => row.code !== 0)).toBe(true);
    expect(calls).toBe(1);
    expect(remote.prepare("SELECT state FROM session_homes WHERE session_id='failed-retry'").get()).toEqual({ state: "running" });
  } finally { release.resolve(); await running; await sync.drain(); }
});

it("fails a joined round when the callback catch up global push fails", async () => {
  const f = fixture(), reached = deferred(), release = deferred();
  const local = f.global.db, remote = f.remotes.get(BOX)!.global.db;
  local.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('failed-catch-up',?,1,1,'running')").run(BOX);
  let refuse = false, calls = 0;
  f.hook((_peer, op) => {
    if (refuse && op.kind === "cursor" && op.args.storeKey === "global") { calls++; throw new Error("Global push refused"); }
  });
  const sync = createSync({ config: f.config, globalDb: local, transport: f.transport, journal: f.journal, clock: f.clock, stores: f.stores,
    onPeerSync() { reached.resolve(); return release.promise; } });
  const running = sync.sync(BOX);
  try {
    await Promise.race([reached.promise, running.then(() => { throw new Error("Peer callback was not reached"); })]);
    local.prepare("UPDATE session_homes SET state='stopped',epoch=2 WHERE session_id='failed-catch-up'").run();
    const joined = sync.sync(BOX);
    refuse = true; release.resolve();
    expect((await joined).some(row => row.code !== 0)).toBe(true);
    expect(calls).toBe(1);
    expect(remote.prepare("SELECT state FROM session_homes WHERE session_id='failed-catch-up'").get()).toEqual({ state: "running" });
    expect(peerState.loadPeerState(local, BOX, f.config.limits.targetBatchBytes).observation?.lastSyncAt).toBeNull();
  } finally { release.resolve(); await running; await sync.drain(); }
});

it("caches observed peer cursors and last sync without inventing connectivity after failure", async () => {
  const f = fixture(); f.seed();
  const sync = service(f);
  expect((await sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  type Cached = { observation?: { machineId: string; observedAt: number; connected: boolean | null; lastSyncAt: number | null;
    cursors: Array<{ storeKey: string; stream: string; through: number }> } };
  const state = readLocal<Cached>(f.global.db, "sync-peer", BOX);
  expect(state?.observation).toMatchObject({ machineId: BOX, observedAt: f.clock.now(), connected: true, lastSyncAt: f.clock.now() });
  const global = f.stores.openStore("global").db;
  const stream = (global.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id;
  const head = (global.prepare("SELECT coalesce(max(seq),0) AS head FROM roam_changes").get() as { head: number }).head;
  expect(state?.observation?.cursors).toContainEqual({ storeKey: "global", stream, through: head });
  f.unavailable.add(BOX);
  expect((await sync.sync(BOX)).some(row => row.code === 3)).toBe(true);
  const failed = readLocal<Cached>(f.global.db, "sync-peer", BOX)?.observation;
  expect(failed).toMatchObject({ connected: null, lastSyncAt: f.clock.now(), cursors: [] });
});

it.each([
  ["spawn_failed", "Peer command failed (spawn_failed)"],
  ["cli-exit", "Peer command failed (exit 1)"],
])("sync reports a broken peer %s and clears it after recovery", async (kind, reason) => {
  const f = fixture();
  f.hook(() => { throw new HerdrError(kind, "private fixture value", { exitCode: 1, stderr: "private fixture value" }); });
  const sync = service(f);
  expect(await sync.sync(BOX)).toMatchObject([{ code: 1, reason }]);
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).observation).toMatchObject({ failure: reason });
  f.hook(null);
  expect((await sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).observation).toMatchObject({ failure: null });
});

it.each(["push", "pull"] as const)("sync retains a broken peer diagnosis during artifact %s", async direction => {
  const f = fixture();
  if (direction === "push") {
    f.global.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('memory-a','insight','portable',1)").run();
    const exec = f.transport.exec.bind(f.transport);
    vi.spyOn(f.transport, "exec").mockImplementation(async (peer, argv, options) => {
      if (argv[1] === "artifact") throw new HerdrError("spawn_failed", "private", { exitCode: 3 });
      return exec(peer, argv, options);
    });
  } else {
    f.seed();
    vi.spyOn(f.transport, "read").mockRejectedValue(new HerdrError("spawn_failed", "private", { exitCode: 3 }));
  }
  const reason = "Peer command failed (spawn_failed)";
  expect(await service(f).sync(BOX)).toContainEqual(expect.objectContaining({ code: 1, reason }));
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).observation).toMatchObject({ failure: reason });
});

it("stopping waits for active peer work before stores may be closed", async () => {
  const f = fixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.hook(async (_peer, op) => { if (op.kind === "stores") { entered(); await gate; } });
  const sync = service(f); sync.start();
  const inFlight = sync.sync(BOX); await started;
  sync.stop();
  let drained = false;
  const idle = sync.drain().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  release(); await Promise.all([idle, inFlight]);
  expect(drained).toBe(true);
  expect(f.timers.filter(timer => !timer.cancelled)).toEqual([]);
});

it("one unavailable peer does not stall another", async () => {
  const f = fixture([BOX, BOX2]); f.seed(BOX2); f.unavailable.add(BOX);
  const result = await service(f).sync();
  expect(result.some(row => row.code === 3)).toBe(true);
  expect(f.stores.openStore(f.remotes.get(BOX2)!.worktree.storeKey).db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-a" }]);
  expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
});
it("one transfer per peer and at most two peers", async () => {
  const f = fixture([BOX, BOX2, BOX3]); const sync = service(f);
  const active = new Map<string, number>(); let maxConcurrentByPeer = 0, maxConcurrentPeers = 0;
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const both = new Promise<void>(resolve => { entered = resolve; });
  f.hook(async (peer, op) => { if (op.kind !== "stores") return; active.set(peer.machineId, (active.get(peer.machineId) ?? 0) + 1);
    maxConcurrentByPeer = Math.max(maxConcurrentByPeer, active.get(peer.machineId)!); maxConcurrentPeers = Math.max(maxConcurrentPeers, active.size);
    if (active.size === 2) entered(); await pause; active.delete(peer.machineId); });
  const first = sync.sync(BOX); const repeated = sync.sync(BOX); const others = sync.sync(); await both; release(); await Promise.all([first, repeated, others]);
  expect(maxConcurrentByPeer).toBe(1); expect(maxConcurrentPeers).toBe(2);
});
it.each(["machineId", "protocol", "schema", "stream"])("handshake mismatch mutates nothing (%s)", async field => {
  const f = fixture(); f.seed(); f.replyHook((_peer, op, bytes) => { if (op.kind !== (field === "stream" ? "inventory" : "stores")) return bytes;
    const reply = JSON.parse(bytes.toString()); reply.value[field] = field === "machineId" ? HUB : field === "stream" ? "invalid-stream" : field === "schema" ? 14 : 99; return Buffer.from(JSON.stringify(reply)); });
  const result = await service(f).sync();
  expect(result.some(row => row.code !== 0)).toBe(true);
  expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
  expect(f.stores.list(BOX)).toEqual(["global"]);
  expect(f.calls.some(call => call.operation.kind === "export" || call.operation.kind === "import")).toBe(false);
});
it("disconnected retries remain independent and capped", async () => {
  const f = fixture(); f.unavailable.add(BOX); const sync = service(f); sync.start();
  const retryDelays: number[] = [];
  for (let i = 0; i < 4; i++) { const timer = f.timers.find(t => !t.cancelled)!; timer.cancelled = true; timer.fn(); await sync.sync(BOX); retryDelays.push(f.timers.filter(t => !t.cancelled).at(-1)!.ms); }
  sync.stop(); expect(retryDelays).toEqual([30_000, 60_000, 120_000, 120_000]);
});
it.each([1, 3] as const)("code-%s transport outages back off under a short sync cadence and reset after success", async code => {
  const f = fixture(); f.config.syncMs = 1000; let now = 0;
  f.clock.now = () => now;
  if (code === 1) f.hook(() => { throw new HerdrError("connection-closed", "synthetic outage", { exitCode: 1 }); });
  else f.unavailable.add(BOX);
  const sync = service(f); sync.start();
  const delays: number[] = [];
  for (let i = 0; i < 4; i++) {
    const timer = f.timers.find(row => !row.cancelled)!;
    now += timer.ms; timer.cancelled = true; timer.fn();
    expect(await sync.sync(BOX)).toMatchObject([{ code }]);
    delays.push(f.timers.find(row => !row.cancelled)!.ms);
  }
  expect(delays).toEqual([30_000, 60_000, 120_000, 120_000]);
  f.hook(null); f.unavailable.delete(BOX);
  const reconnect = f.timers.find(row => !row.cancelled)!;
  now += reconnect.ms; reconnect.cancelled = true; reconnect.fn();
  expect((await sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect(f.timers.find(row => !row.cancelled)!.ms).toBe(1000);
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).failures).toBe(0);
  f.unavailable.add(BOX);
  const next = f.timers.find(row => !row.cancelled)!;
  now += next.ms; next.cancelled = true; next.fn();
  expect(await sync.sync(BOX)).toMatchObject([{ code: 3 }]);
  expect(f.timers.find(row => !row.cancelled)!.ms).toBe(30_000);
  sync.stop();
});

it("an identity mismatch cannot reset an outage backoff", async () => {
  const f = fixture(); f.config.syncMs = 1000; f.unavailable.add(BOX);
  const sync = service(f); sync.start();
  expect(await sync.sync(BOX)).toMatchObject([{ code: 3 }]);
  f.unavailable.delete(BOX);
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "stores") return bytes;
    const reply = JSON.parse(bytes.toString()); reply.value.machineId = HUB;
    return Buffer.from(JSON.stringify(reply));
  });
  expect(await sync.sync(BOX)).toMatchObject([{ code: 1 }]);
  expect(f.timers.find(row => !row.cancelled)!.ms).toBe(30_000);
  f.replyHook(null);
  expect((await sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect(f.timers.find(row => !row.cancelled)!.ms).toBe(1000);
  sync.stop();
});

it.each(["ungathered", "refused", "pending-store"])("an answered round with %s stores resets outage backoff", async kind => {
  const f = fixture(); f.config.syncMs = 120_000; let now = 0;
  f.clock.now = () => now;
  f.unavailable.add(BOX);
  const sync = service(f); sync.start();
  const fire = () => { const timer = f.timers.find(row => !row.cancelled)!; now += timer.ms; timer.cancelled = true; timer.fn(); };
  fire(); expect(await sync.sync(BOX)).toMatchObject([{ code: 3 }]);
  expect(f.timers.find(row => !row.cancelled)!.ms).toBe(30_000);
  f.unavailable.delete(BOX);
  f.replyHook((_peer, op, bytes) => {
    const reply = JSON.parse(bytes.toString());
    if (kind === "ungathered" && op.kind === "stores") reply.value.ungathered = [
      { key: null, scope: "worktree", path: "/home/fixture/missing", code: "missing", check: "stat" }];
    if (kind !== "ungathered" && op.kind === "inventory") { reply.code = kind === "refused" ? 1 : 3; reply.reason = "Roaming capture is unsafe for this store"; reply.value = null; }
    return Buffer.from(JSON.stringify(reply));
  });
  fire(); const results = await sync.sync(BOX);
  if (kind === "ungathered") expect(results).toEqual([]);
  else expect(results).toMatchObject([{ code: kind === "refused" ? 1 : 3, reason: "capture-unsafe" }]);
  expect(f.timers.find(row => !row.cancelled)!.ms).toBe(120_000);
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes)).toMatchObject({ failures: 0, observation: { connected: true } });
  sync.stop();
});

it.each(["identity", "content"])("an answered %s failure retains its refusal and normal cadence", async failure => {
  const f = fixture(); f.config.syncMs = 1000;
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "stores") return bytes;
    const reply = JSON.parse(bytes.toString());
    if (failure === "identity") reply.value.machineId = HUB;
    else reply.value.stores = "not-a-list";
    return Buffer.from(JSON.stringify(reply));
  });
  const sync = service(f); sync.start();
  const timer = f.timers.find(row => !row.cancelled)!; timer.cancelled = true; timer.fn();
  expect(await sync.sync(BOX)).toMatchObject([{ code: 1 }]);
  expect(f.timers.find(row => !row.cancelled)!.ms).toBe(1000);
  expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).failures).toBe(0);
  expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
  expect(f.calls.some(call => call.operation.kind === "export" || call.operation.kind === "import")).toBe(false);
  sync.stop();
});

it("adaptive bytes include lexical apply duration", () => {
  const first = sizedBytes(4 * 1024 * 1024, 500, 250, 4 * 1024 * 1024);
  const unavailable = sizedBytes(first, null, 250, 4 * 1024 * 1024);
  const next = sizedBytes(unavailable, 1000, 250, 4 * 1024 * 1024);
  expect(first).toBe(2 * 1024 * 1024); expect(unavailable).toBe(first); expect(next).toBe(1024 * 1024);
});
it("a core restart after a lost import reply retries the same operation across restart", async () => {
  const f = fixture(); f.seed(); let lost = false;
  f.replyHook((_peer, op, bytes) => { if (op.kind === "import" && !lost) { lost = true; throw Object.assign(new Error("core changed"), { code: "core-changed", retryable: true }); } return bytes; });
  const first = await service(f).sync(); expect(first.some(row => row.code === 3)).toBe(true);
  expect(first.find(row => row.code === 3)!.operationId).toBe(f.calls.find(call => call.operation.kind === "import")!.operation.id);
  const result = await service(f).sync(); expect(result.every(row => row.code === 0)).toBe(true);
  const imports = f.calls.filter(call => call.operation.kind === "import");
  expect(imports[0].operation.id).toBe(imports[1].operation.id);
  expect(imports[0].operation.args).toEqual(imports[1].operation.args);
  expect(f.remotes.get(BOX)!.global.db.prepare("SELECT count(*) AS n FROM roam_receipts").get()).toEqual({ n: 1 });
});
it("a quarantined store blocks only its session homes, not healthy sessions on other peers", async () => {
  const f = fixture([BOX, BOX2]); f.seed(BOX, "session-a", "quarantined"); f.seed(BOX2, "session-b", "healthy"); f.seed(BOX2, "session-a", "unknown copy");
  f.remotes.get(BOX)!.worktree.db.prepare("UPDATE roam_meta SET roamable=0,problem='quarantined'").run();
  const result = await service(f).sync();
  expect(result.some(row => row.code === 1)).toBe(true);
  expect(f.global.db.prepare("SELECT session_id,machine_id,epoch FROM session_homes ORDER BY session_id").all()).toEqual([
    { session_id: "session-b", machine_id: BOX2, epoch: 1 },
  ]);
  expect(f.remotes.get(BOX2)!.global.db.prepare("SELECT session_id FROM session_homes").all()).toEqual([{ session_id: "session-b" }]);
});
it("an unsafe unrelated box registration is skipped and reported without blocking discovery", async () => {
  const f = fixture(); f.seed(); const remote = f.remotes.get(BOX)!;
  const link = join(remote.global.root, "linked.db"); symlinkSync(remote.worktree.db.raw.name, link);
  let problems: unknown[] = [];
  f.replyHook((_peer, operation, bytes) => { if (operation.kind === "stores") problems = JSON.parse(bytes.toString()).value.problems; return bytes; });
  remote.global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('unsafe',?,?,1,1)").run(remote.global.root, link);
  expect((await service(f).sync()).every(row => row.code === 0)).toBe(true);
  expect(f.global.db.prepare("SELECT session_id FROM session_homes").all()).toEqual([]);
  expect(f.stores.openStore(remote.worktree.storeKey).db.prepare("SELECT id FROM sessions").all()).toEqual([{ id: "session-a" }]);
  expect(f.calls.some(call => call.operation.kind === "export")).toBe(true);
  expect(problems).toContainEqual({ entry: link, reason: "Unsafe or unreadable store skipped" });
});
it("a quarantined store does not block a healthy store or trim a singleton row", async () => {
  const f = fixture([BOX, BOX2]); f.seed(BOX); f.seed(BOX2, "session-b", "x".repeat(16_384));
  f.config.limits.targetBatchBytes = 1024;
  f.remotes.get(BOX)!.worktree.db.prepare("UPDATE roam_meta SET roamable=0,problem='quarantined'").run();
  const result = await service(f).sync();
  expect(result.some(row => row.code === 1)).toBe(true);
  expect(f.stores.openStore(f.remotes.get(BOX2)!.worktree.storeKey).db.prepare("SELECT length(task) AS n FROM runs").get()).toEqual({ n: 16_384 });
});
it.each(["sha256", "stream", "through", "applyMs"])("invalid peer receipt %s cannot authorize cleanup", async field => {
  const f = fixture(); f.seed();
  f.replyHook((_peer, op, bytes) => { if (op.kind !== "import") return bytes; const reply = JSON.parse(bytes.toString());
    reply.value[field] = field === "through" ? 0 : field === "applyMs" ? -1 : "wrong"; return Buffer.from(JSON.stringify(reply)); });
  const result = await service(f).sync();
  expect(result.some(row => row.code === 1)).toBe(true);
  const state = peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes);
  const pending = Object.values(state.pending).find(row => row.batch !== null)!;
  expect(existsSync(pending.batch!.file)).toBe(true);
  const pool = staging.openOutgoingStaging(f.root, f.config.limits, false);
  expect(pool.inspect(pending.id).current).not.toBeNull(); pool.close();
});
it("a lost local apply result reconciles the durable receipt after staging cleanup", async () => {
  const f = fixture(); f.seed(); const record = f.journal.record.bind(f.journal); let lost = false;
  vi.spyOn(f.journal, "record").mockImplementation((id, action, result) => {
    if (id.startsWith("accept-") && action === "done" && !lost) { lost = true; throw new Error("lost result"); }
    record(id, action, result);
  });
  const first = await service(f).sync();
  expect(first.some(row => row.code === 3)).toBe(true);
  const result = await service(f).sync();
  expect(result.every(row => row.code === 0)).toBe(true);
  const target = f.stores.openStore(f.remotes.get(BOX)!.worktree.storeKey).db;
  expect(target.prepare("SELECT count(*) AS n FROM roam_receipts").get()).toEqual({ n: 1 });
});
it("restart after source deletion reconciles the committed import", async () => {
  const f = fixture(); f.seed();
  const key = f.remotes.get(BOX)!.worktree.storeKey, snapshots: peerState.PeerState[] = [];
  f.replyHook((_peer, op, bytes) => {
    if (op.kind === "import" && op.args.storeKey === key) {
      snapshots.push(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes));
    }
    return bytes;
  });
  expect((await service(f).sync()).every(row => row.code === 0)).toBe(true);
  expect(snapshots).toHaveLength(1);
  const saved = snapshots[0], pending = saved.pending[`push:${key}`];
  expect(pending?.batch?.header.count).toBeGreaterThan(0);
  expect(f.journal.read(`import-${pending.id}`).some(row => row.action === "done")).toBe(true);
  expect(existsSync(pending.batch!.file)).toBe(false);
  // Reopen with the pending checkpoint but with the cleanup and receipt already durable.
  peerState.savePeerState(f.global.db, BOX, saved);
  const importsBefore = f.calls.filter(call => call.operation.kind === "import").length;
  const result = await service(f).sync();
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(f.calls.filter(call => call.operation.kind === "import")).toHaveLength(importsBefore);
});
it.each(["pending", "split", "accept"] as const)("a pull resumes without lost or repeated changes when mapping publishes at %s", async point => {
  const f = fixture(); f.seed();
  const remote = f.remotes.get(BOX)!, key = remote.worktree.storeKey;
  // Prepare an already-replicated cursor without exercising artifact transport in setup.
  const copy = async (from: typeof f.stores, to: typeof f.stores, store: Parameters<typeof f.stores.export>[0], id: string) => {
    const batch = await from.export(store, 0, f.config.limits.targetBatchBytes, id);
    try { await to.accept(store, batch); } finally { unlinkSync(batch.file); }
  };
  await copy(remote.stores, f.stores, key, "initial-pull");
  expect(f.stores.cursor(key, BOX, remote.stores.head(key).stream)).toBe(2);
  expect(assignInitialHome(f.global.db, "session-a", BOX, HUB)).toMatchObject({ machineId: BOX, epoch: 1 });
  await copy(f.stores, remote.stores, "global", "initial-home");
  await copy(f.stores, remote.stores, key, "initial-return");
  expect(f.calls).toEqual([]);
  expect((await service(f).sync()).every(row => row.code === 0)).toBe(true);
  f.seed(BOX, "session-b", "second");
  const checkout = join(f.global.root, "mapped-pull"); mkdirSync(checkout, { mode: 0o700 });
  const map = () => mapWorkspace(f.global.db, { repoKey: "fixture-repo", workspaceId: "workspace-0", path: checkout });
  let changed = false;
  const accept = f.stores.accept.bind(f.stores);
  if (point !== "split") vi.spyOn(f.stores, "accept").mockImplementation(async (store, batch) => {
    if (store === key && !changed) {
      changed = true;
      if (point === "pending") throw Object.assign(new Error("apply busy"), { retryable: true });
      await map();
    }
    return accept(store, batch);
  });
  if (point === "split") {
    let armed = false;
    f.hook(async (_peer, operation) => {
      if (operation.kind === "export" && operation.args.storeKey === key) armed = true;
      if (operation.kind === "split" && armed && !changed) { changed = true; await map(); }
    });
  }
  const interrupted = await service(f).sync();
  expect(changed).toBe(true);
  if (point === "pending") {
    expect(interrupted.some(row => row.code === 3)).toBe(true);
    await map();
  }
  expect((await service(f).sync()).every(row => row.code === 0)).toBe(true);
  const db = f.stores.openStore(key).db;
  expect(db.raw.name).toBe(join(checkout, ".spider", "project.db"));
  expect(db.prepare("SELECT id AS uuid,task AS text FROM runs ORDER BY id").all()).toEqual([
    { uuid: "task-session-a", text: "portable" }, { uuid: "task-session-b", text: "second" },
  ]);
  expect(db.prepare("SELECT count(*) AS n,count(DISTINCT change_id) AS unique_count FROM roam_changes").get()).toEqual({ n: 4, unique_count: 4 });
  expect(peerState.loadPeerState(f.global.db, BOX, 4096).pending).toEqual({});
});
it("a pending push resumes from a replaced peer store's cursor without duplicate changes", async () => {
  const f = fixture(); f.seed(); await service(f).sync();
  const remote = f.remotes.get(BOX)!, key = remote.worktree.storeKey;
  const initial = await f.stores.export(key, 0, f.config.limits.targetBatchBytes, "replacement-seed");
  onTestFinished(() => { if (existsSync(initial.file)) unlinkSync(initial.file); });
  f.seed(BOX, "session-b", "second");
  let failed = false;
  f.hook((_peer, operation) => { if (operation.kind === "import" && operation.args.storeKey === key && !failed) { failed = true; throw new Error("import not delivered"); } });
  expect((await service(f).sync()).some(row => row.code === 3)).toBe(true);
  const replica = replicaPath(remote.global.db, key);
  mkdirSync(dirname(replica), { recursive: true, mode: 0o700 });
  const replacement = openDb(replica);
  try {
    migrate(replacement, "worktree", { machineId: BOX, globalRoot: remote.global.root });
    replacement.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
    const now = Date.now();
    const batch = await validateBatch(initial, { storeKey: key, senderMachine: HUB, senderStream: initial.header.senderStream, now });
    try {
      applyBatch(replacement, batch, { hubMachine: HUB, now, effects: createReplicaEffects(() => {}),
        sessionHome: id => replicationHome(() => remote.global.db, id) });
    } finally { unlinkSync(batch.file); }
    expect(replacement.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=?").pluck().get(HUB)).toBe(initial.header.through);
  } finally { replacement.close(); }
  const checkout = join(remote.global.root, "replacement"); mkdirSync(checkout, { mode: 0o700 });
  await mapWorkspace(remote.global.db, { repoKey: "fixture-repo", workspaceId: "workspace-0", path: checkout });
  expect((await service(f).sync()).every(row => row.code === 0)).toBe(true);
  expect(remote.stores.openStore(key).db.prepare("SELECT id AS uuid FROM runs ORDER BY id").all()).toEqual([
    { uuid: "task-session-a" }, { uuid: "task-session-b" },
  ]);
  expect(remote.stores.openStore(key).db.prepare("SELECT count(*) AS n FROM roam_receipts WHERE peer_machine=?").get(HUB)).toEqual({ n: 1 });
  expect(peerState.loadPeerState(f.global.db, BOX, 4096).pending).toEqual({});
});
it("mapping during an uncertain push finishes the old import before resending the mapped stream", async () => {
  const f = fixture(); f.seed(); let lost = false;
  f.replyHook((_peer, op, bytes) => { if (op.kind === "import" && typeof op.args.storeKey === "string" && op.args.storeKey.startsWith("worktree:") && !lost) {
    lost = true; throw Object.assign(new Error("core changed"), { retryable: true }); } return bytes; });
  await service(f).sync();
  const target = join(f.global.root, "mapped"); mkdirSync(target, { mode: 0o700 });
  await mapWorkspace(f.global.db, { repoKey: "fixture-repo", workspaceId: "workspace-0", path: target });
  const result = await service(f).sync();
  expect(result.every(row => row.code === 0)).toBe(true);
  const imports = f.calls.filter(call => call.operation.kind === "import" && call.operation.args.storeKey === f.remotes.get(BOX)!.worktree.storeKey);
  expect(imports[0].operation.id).toBe(imports[1].operation.id);
  expect(f.remotes.get(BOX)!.worktree.db.prepare("SELECT id AS uuid FROM runs").all()).toEqual([{ uuid: "task-session-a" }]);
});
it("a crash after receipt leaves a sweepable source without losing retry evidence", async () => {
  const f = fixture(); f.seed(); const remove = storeApi.removeOutgoing; let interrupted = false;
  vi.spyOn(storeApi, "removeOutgoing").mockImplementation((root, id, config, verified) => {
    if (root === f.root && !interrupted) { interrupted = true; throw new Error("interrupted cleanup"); }
    remove(root, id, config, verified);
  });
  await service(f).sync();
  const state = peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes);
  const pending = Object.values(state.pending).find(row => row.batch !== null)!;
  expect(f.journal.read(`import-${pending.id}`).some(row => row.action === "done")).toBe(true);
  expect(existsSync(pending.batch!.file)).toBe(true);
  const importsBefore = f.calls.filter(call => call.operation.kind === "import").length;
  sweepStoreArtifacts(f.stores, f.config, { now: Date.now() + f.config.limits.retentionMs + 1000, referenced: () => false, active: () => false });
  expect(existsSync(pending.batch!.file)).toBe(false);
  expect((await service(f).sync()).every(row => row.code === 0)).toBe(true);
  expect(f.calls.filter(call => call.operation.kind === "import")).toHaveLength(importsBefore + 1);
});
it("observed origins are gathered before any initial assignment", async () => {
  const f = fixture([BOX, BOX2]); f.seed(BOX); f.seed(BOX2);
  await service(f).sync();
  expect(f.global.db.prepare("SELECT machine_id,epoch,move_id FROM session_homes").all()).toEqual([{ machine_id: "", epoch: 1, move_id: null }]);
});
it("conflicting copies of one store retain both observed unassigned origins", async () => {
  const f = fixture([BOX, BOX2]);
  const first = f.remotes.get(BOX)!.worktree, second = f.remotes.get(BOX2)!.worktree;
  second.db.prepare("UPDATE roam_meta SET store_key=?").run(first.storeKey); second.storeKey = first.storeKey;
  f.seed(BOX); f.seed(BOX2);
  await service(f).sync();
  expect(f.global.db.prepare("SELECT machine_id,epoch FROM session_homes").all()).toEqual([{ machine_id: "", epoch: 1 }]);
});
it("receipted transfers release artifact journal references on both machines", async () => {
  const f = network();
  const readers: NonNullable<ReturnType<typeof openDbReadOnly>>[] = [];
  let sync: ReturnType<typeof service> | undefined;
  onTestFinished(async () => {
    syncBuiltinESMExports();
    try { await sync?.drain(); }
    finally {
      try { for (const reader of readers) reader.close(); }
      finally { f.close(); }
    }
  });
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  sync = service(f);
  const remote = f.remotes.get(BOX)!;
  for (const { root } of [f.global, remote.global]) {
    // Avoid the last-connection checkpoint after each operation. The writers still commit at FULL.
    const reader = openDbReadOnly(join(root, "roam", "journal.db"));
    if (!reader) throw new Error("Missing fixture journal");
    readers.push(reader);
    reader.prepare("SELECT 1 FROM roam_operations LIMIT 1").get();
  }
  // This case checks committed references, not crash recovery. Keep real writes and flushes outside these replicas.
  const roots = [f.global.root, remote.global.root, remote.worktree.root];
  const fds = new Set<number>();
  const { openSync, closeSync, fsyncSync } = nodeFs;
  vi.spyOn(nodeFs, "openSync").mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (typeof file === "string" && roots.some(root => file === root || file.startsWith(root + sep))) fds.add(fd);
    return fd;
  });
  vi.spyOn(nodeFs, "closeSync").mockImplementation(fd => { fds.delete(fd); closeSync(fd); });
  vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => { if (!fds.has(fd)) fsyncSync(fd); });
  syncBuiltinESMExports();
  f.seed(); await sync.sync();
  const exported = f.calls.find(call => call.operation.kind === "export" && call.operation.args.storeKey === f.remotes.get(BOX)!.worktree.storeKey)!;
  expect((f.journal as ArtifactJournal).hasArtifactReference(exported.operation.id)).toBe(false);
  expect((f.remotes.get(BOX)!.ports.journal as ArtifactJournal).hasArtifactReference(exported.operation.id)).toBe(false);
  const imported = f.calls.find(call => call.operation.kind === "import")!;
  expect((f.journal as ArtifactJournal).hasArtifactReference(imported.operation.args.artifactId as string)).toBe(false);
  expect((f.remotes.get(BOX)!.ports.journal as ArtifactJournal).hasArtifactReference(imported.operation.args.artifactId as string)).toBe(false);
});
it("read-only remote calls never accumulate journal operations after failures", async () => {
  const f = fixture(); f.seed(); const sync = service(f);
  await sync.sync(); f.unavailable.add(BOX); await sync.sync(); f.unavailable.delete(BOX); await sync.sync();
  for (const root of [f.global.root, f.remotes.get(BOX)!.global.root]) {
    const db = openDb(join(root, "roam", "journal.db"));
    try { expect(db.prepare("SELECT kind FROM roam_operations WHERE kind IN ('stores','inventory','cursor','receipt','split')").all()).toEqual([]); }
    finally { db.close(); }
  }
});
it("count-zero batches produce no import or receipt", async () => {
  const f = fixture(); const result = await service(f).sync();
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(f.calls.filter(call => call.operation.kind === "import")).toEqual([]);
  expect(f.global.db.prepare("SELECT * FROM roam_receipts").all()).toEqual([]);
});

it("revoked peers receive retire-only without any accepted sync cursor", async () => {
  const f = fixture();
  const db = openDb(join(f.global.root, "roam", "journal.db"));
  try {
    revokeMachine(db, BOX);
    const actions: string[] = [];
    const sync = createSync({ config: f.config, globalDb: f.global.db, stores: f.stores, journal: f.journal, transport: f.transport, clock: f.clock,
      revocationDb: db, async retireOnly(_peer, reply) { actions.push(reply.kind); } });
    const results = await sync.sync(BOX);
    expect(results[0].reason).toBe("machine-revoked");
    expect(actions).toEqual(["retire-only"]);
    expect(f.calls).toEqual([]);
    expect(await sync.barriers(BOX, [])).toBe(false);
    expect(f.global.db.prepare("SELECT * FROM roam_cursors").all()).toEqual([]);
  } finally { db.close(); }
});

it("every peer sync mirrors only verified complete appended lines", async () => {
  const f = fixture();
  const sourceFile = join(f.global.root, "mirror-source.jsonl"), root = join(f.global.root, "mirrors");
  const home = assignInitialHome(f.global.db, "mirrored-session", BOX, HUB);
  if (home === "conflict") throw new Error("invalid fixture");
  mkdirSync(root);
  const header = JSON.stringify({ type: "session", version: 3, id: "mirrored-session", timestamp: "2026-01-01T00:00:00Z", cwd: f.global.root }) + "\n";
  const message = (id: string, parentId: string | null) => JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: id, timestamp: 1 } }) + "\n";
  writeFileSync(sourceFile, header + message("first", null), { mode: 0o600 });
  const sync = createSync({ config: f.config, globalDb: f.global.db, stores: f.stores, journal: f.journal, transport: f.transport, clock: f.clock,
    mirrors: { root, homes: () => [home], source: async () => inspectSession(sourceFile, "mirrored-session") } });
  expect((await sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect((await recoverMirror({ sessionId: home.sessionId, epoch: 1, machineId: BOX, root })).sha256).toBe((await inspectSession(sourceFile, home.sessionId)).sha256);
  appendFileSync(sourceFile, message("next", "first"));
  expect((await sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect((await recoverMirror({ sessionId: home.sessionId, epoch: 1, machineId: BOX, root })).sha256).toBe((await inspectSession(sourceFile, home.sessionId)).sha256);
  appendFileSync(sourceFile, '{"type":');
  expect((await sync.sync(BOX)).some(row => row.code !== 0)).toBe(true);
  expect((await recoverMirror({ sessionId: home.sessionId, epoch: 1, machineId: BOX, root })).size).toBe(Buffer.byteLength(header + message("first", null) + message("next", "first")));
});

it("interrupted mirror append retains its caller-owned pending operation across sync retries", async () => {
  const f = fixture(), sourceFile = join(f.global.root, "pending-source.jsonl"), root = join(f.global.root, "mirrors");
  const home = assignInitialHome(f.global.db, "mirrored-session", BOX, HUB);
  if (home === "conflict") throw new Error("invalid fixture");
  writeFileSync(sourceFile, JSON.stringify({ type: "session", version: 3, id: home.sessionId, timestamp: "2026-01-01T00:00:00Z", cwd: f.global.root }) + "\n" + JSON.stringify({ type: "message", id: "first", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "synthetic", timestamp: 1 } }) + "\n", { mode: 0o600 });
  const ids: string[] = [], begin = f.journal.begin, record = f.journal.record;
  f.journal.begin = operation => { if (operation.kind === "sync-mirror") ids.push(operation.id); return begin(operation); };
  let fail = true;
  f.journal.record = (id, action, value) => { if (action === "mirror-append-complete" && fail) { fail = false; throw new Error("append reply lost"); } return record(id, action, value); };
  const ports = { config: f.config, globalDb: f.global.db, stores: f.stores, journal: f.journal, transport: f.transport, clock: f.clock,
    mirrors: { root, homes: () => [home], source: async () => inspectSession(sourceFile, home.sessionId) } };
  expect((await createSync(ports).sync(BOX)).some(row => row.code !== 0)).toBe(true);
  expect((await createSync(ports).sync(BOX)).every(row => row.code === 0)).toBe(true);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  expect(f.journal.lookupOperation?.(ids[0])?.state).toBe("done");
});

it("revocation during peer resolution blocks the next sync call", async () => {
  const f = fixture(), db = openDb(join(f.global.root, "roam", "journal.db"));
  try {
    const resolve = f.transport.resolve;
    f.transport.resolve = async (...args) => { const peer = await resolve(...args); revokeMachine(db, BOX); return peer; };
    const sync = createSync({ config: f.config, globalDb: f.global.db, stores: f.stores, journal: f.journal, transport: f.transport, clock: f.clock, revocationDb: db });
    expect((await sync.sync(BOX))[0].reason).toBe("machine-revoked");
    expect(f.calls).toEqual([]);
  } finally { db.close(); }
});

it("production recovery mirrors peer session bytes through the artifact port on sync", async () => {
  const f = fixture(); f.seed();
  const remote = f.remotes.get(BOX)!, file = join(remote.global.root, "session-a.jsonl");
  const bytes = JSON.stringify({ type: "session", version: 3, id: "session-a", cwd: remote.worktree.root, timestamp: "2026-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id: "leaf-a", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "mirrored", timestamp: 1 } }) + "\n";
  writeFileSync(file, bytes, { mode: 0o600 });
  const home = assignInitialHome(f.global.db, "session-a", BOX, HUB);
  if (!home || home === "conflict") throw new Error("fixture home conflict");
  recordLocation(remote.global.db, { sessionId: "session-a", file, cwd: remote.worktree.root, stores: [remote.worktree.storeKey], home });
  const recovery = createProductionRecoveryPorts({ root: f.global.root, config: f.config, globalDb: f.global.db, journal: f.journal, transport: f.transport });
  const sync = createSync({ config: f.config, globalDb: f.global.db, journal: f.journal, transport: f.transport, clock: f.clock, stores: f.stores, ...recovery });
  const outcomes = await sync.sync(BOX);
  expect(outcomes.every(row => row.code === 0)).toBe(true);
  const mirror = await recoverMirror({ root: join(f.global.root, "roam", "mirrors"), sessionId: "session-a", machineId: BOX, epoch: 1 });
  expect(readFileSync(mirror.file, "utf8")).toBe(bytes);
  expect(f.calls.some(row => row.operation.kind === "mirror-export")).toBe(true);
  appendFileSync(file, JSON.stringify({ type: "message", id: "leaf-b", parentId: "leaf-a", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "appended", timestamp: 2 } }) + "\n");
  expect((await sync.sync(BOX)).every(row => row.code === 0)).toBe(true);
  const updated = await recoverMirror({ root: recovery.mirrors.root, sessionId: "session-a", machineId: BOX, epoch: 1 });
  expect(readFileSync(updated.file, "utf8")).toBe(readFileSync(file, "utf8"));
  const committed = readFileSync(updated.file);
  writeFileSync(file, bytes.replace("mirrored", "rewritten"));
  expect(await sync.sync(BOX)).toContainEqual(expect.objectContaining({ code: 1, reason: "mirror-source-rewritten:full-copy" }));
  expect(readFileSync(updated.file)).toEqual(committed);
});

it.each([
  ["export-timeout", true], ["export-reset", true], ["export-dns", true], ["export-refused", false],
  ["copy-timeout", true], ["copy-closed", true], ["copy-corrupt", false],
] as const)("mirror %s after inventory preserves connectivity proof and retry cadence", async (kind, outage) => {
  const f = fixture(); f.config.syncMs = 1000; f.config.limits.retryDelaysMs = [];
  const remote = f.remotes.get(BOX)!, file = join(remote.global.root, "session-a.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "session-a", cwd: remote.worktree.root, timestamp: "2026-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id: "leaf-a", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "portable", timestamp: 1 } }) + "\n", { mode: 0o600 });
  const home = assignInitialHome(f.global.db, "session-a", BOX, HUB);
  if (home === "conflict") throw new Error("fixture home conflict");
  recordLocation(remote.global.db, { sessionId: "session-a", file, cwd: remote.worktree.root, stores: [remote.worktree.storeKey], home });
  const recovery = createProductionRecoveryPorts({ root: f.global.root, config: f.config, globalDb: f.global.db, journal: f.journal, transport: f.transport });
  const native = await productionObservationFixture(f.global.root, f.config, f.global.db, f.transport);
  let afterSync!: Parameters<HubRuntimePorts["prepare"]>[0];
  const recoveries: string[] = [], timers: Array<{ ms: number; cancelled: boolean; fn(): void }> = [];
  const sync = createSync({ config: f.config, globalDb: f.global.db, journal: f.journal, stores: f.stores, transport: f.transport,
    clock: f.clock, ...recovery, onPeerSync: (peer, results) => afterSync(peer, results) });
  const hubRoot = mkdtempSync(join(dirname(scratchDbPath("hub")), "hub-"));
  const hub = await runHub({ config: f.config, globalDb: f.global.db, journal: f.journal, runtimeRoot: hubRoot, socketPath: join(hubRoot, "hub.sock"),
    identity: { pid: process.pid, startIdentity: "process-1" }, async probe() { return { kind: "live", startIdentity: "process-1" }; },
    clock: { now: f.clock.now, later(ms, fn) { const timer = { ms, cancelled: false, fn }; timers.push(timer); return () => { timer.cancelled = true; }; } },
    sync, observe: native.observe, async prepare(callback) { afterSync = callback; }, drain: () => sync.drain(), async closeStores() {},
    async recoverPeerMoves(id) { recoveries.push(id); }, async homeChangeInProgress() { return false; },
    placement: { async reconcile() { return { pending: [] }; } }, notices: { async publish() {}, async clear() {} } });
  try {
    f.unavailable.add(BOX); native.setState("unreachable");
    expect(await sync.sync(BOX)).toMatchObject([{ code: 3 }]);
    expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes).failures).toBe(1);
    f.unavailable.delete(BOX); native.setState("connected");
    f.hook((_peer, op) => {
      if (op.kind !== "mirror-export") return;
      if (kind === "export-timeout") throw new HerdrError("cli-timeout", "synthetic timeout");
      if (kind === "export-reset") throw Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" });
      if (kind === "export-dns") throw Object.assign(new Error("synthetic dns failure"), { code: "ENOTFOUND" });
    });
    f.replyHook((_peer, op, bytes) => {
      if (op.kind !== "mirror-export" || kind !== "export-refused") return bytes;
      const reply = JSON.parse(bytes.toString()); reply.code = 1; reply.reason = "mirror-home-changed"; reply.value = null;
      return Buffer.from(JSON.stringify(reply));
    });
    const read = f.transport.read.bind(f.transport);
    vi.spyOn(f.transport, "read").mockImplementation(async (...args) => {
      if (kind === "copy-timeout") throw new HerdrError("cli-timeout", "synthetic timeout");
      if (kind === "copy-closed") throw new HerdrError("connection-closed", "synthetic closed connection", { exitCode: 1 });
      if (kind === "copy-corrupt") return Buffer.from("corrupt");
      return read(...args);
    });
    const results = await sync.sync(BOX);
    expect(results).toContainEqual(expect.objectContaining({ code: outage ? kind === "copy-closed" ? 1 : 3 : 1,
      reason: kind === "copy-closed" ? "Peer command failed (connection-closed)" : kind.startsWith("copy-") ? "Artifact pull is pending" : outage ? "Peer operation is pending reconciliation" : "mirror-home-changed" }));
    expect(f.calls.some(call => call.operation.kind === "inventory")).toBe(true);
    expect(peerState.loadPeerState(f.global.db, BOX, f.config.limits.targetBatchBytes)).toMatchObject({ failures: outage ? 2 : 0 });
    expect(await native.observe(f.peers[0], results)).toMatchObject({ syncVerified: !outage });
    expect(f.timers.find(timer => !timer.cancelled)?.ms).toBe(outage ? 60_000 : 1000);
    const pending = timers.filter(timer => !timer.cancelled && timer.ms === 0);
    expect(pending).toHaveLength(outage ? 0 : 1);
    for (const timer of pending) { timer.cancelled = true; timer.fn(); }
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(recoveries).toEqual(outage ? [] : [BOX]);
  } finally { await hub.stop(); await native.stop(); rmSync(hubRoot, { recursive: true, force: true }); }
});

it("production retire-only delivery reaches the surviving supervisor before any peer sync", async () => {
  // Unix socket paths have a strict length limit; use a shorter fixture root than db-core's nested scratch directory.
  const parent = join(process.cwd(), ".spider", "scratch");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "retire-")), create = dbTestUtil.createReplica;
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  vi.spyOn(dbTestUtil, "createReplica").mockImplementation((scope, machineId, options) =>
    create(scope, machineId, scope === "global" && machineId === BOX ? { ...options, root } : options));
  const f = fixture(), remote = f.remotes.get(BOX)!, events: string[] = [];
  const lifecycle = supervisorRetirementLifecycle(remote.global.root, remote.ports.config, async () => { events.push("stop-sessions"); });
  await lifecycle.start();
  try {
    const db = openDb(join(f.global.root, "roam", "journal.db"));
    try { revokeMachine(db, BOX); } finally { db.close(); }
    const recovery = createProductionRecoveryPorts({ root: f.global.root, config: f.config, globalDb: f.global.db, journal: f.journal, transport: f.transport });
    const reply = recovery.supervisorHandshake(BOX);
    expect(reply).toMatchObject({ kind: "retire-only", machineId: BOX });
    await recovery.retireOnly(f.peers[0], reply as Extract<typeof reply, { kind: "retire-only" }>);
    expect(events).toEqual(["stop-sessions"]);
    expect(f.calls.map(row => row.operation.kind)).toEqual(["supervisor-retire"]);
  } finally { await lifecycle.stop(); }
});

it.each(["missing", "corrupt"])("%s mapped scopes defer first homes and writes without stopping other stores", async mode => {
  const f = fixture([BOX, BOX2]); f.seed(BOX, "hidden-session"); f.seed(BOX2, "healthy-session");
  const key = f.remotes.get(BOX)!.worktree.storeKey, sync = service(f);
  f.unavailable.add(BOX2);
  expect((await sync.sync()).some(row => row.code !== 0)).toBe(true);
  expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
  const existing = f.stores.openStore(key).db;
  expect(existing.prepare("SELECT name FROM sessions WHERE id='hidden-session'").get()).toEqual({ name: "portable" });
  f.unavailable.delete(BOX2); f.calls.length = 0;
  const path = join(f.global.root, "unavailable-checkout");
  if (mode === "corrupt") { mkdirSync(join(path, ".spider"), { recursive: true }); writeFileSync(join(path, ".spider", "project.db"), "not sqlite"); }
  f.remotes.get(BOX2)!.global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','workspace-0',?)").run(path);
  const result = await sync.sync();
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(f.global.db.prepare("SELECT session_id,machine_id FROM session_homes ORDER BY session_id").all()).toEqual([{ session_id: "healthy-session", machine_id: BOX2 }]);
  expect(f.calls.filter(call => call.machine === BOX2 && call.operation.kind === "inventory").map(call => call.operation.args.storeKey)).toContain("global");
  expect(peerState.loadPeerState(f.global.db, BOX2, 4096).gathered?.[key]).toBe(false);
  expect(peerState.loadPeerState(f.global.db, BOX2, 4096).observation?.lastSyncAt).toBeNull();
  expect(f.calls.filter(call => call.operation.args.storeKey === key)).toEqual([]);
  expect(existing.prepare("SELECT name FROM sessions WHERE id='hidden-session'").get()).toEqual({ name: "portable" });
});
it("a foreign-machine mapped store stays ungathered and withholds its first home", async () => {
  const f = fixture([BOX, BOX2]), foreign = createReplica("worktree", HUB);
  try {
    f.seed(BOX, "hidden-session"); f.seed(BOX2, "healthy-session");
    const key = f.remotes.get(BOX)!.worktree.storeKey, remote = f.remotes.get(BOX2)!, sync = service(f);
    f.unavailable.add(BOX2);
    expect((await sync.sync()).some(row => row.code !== 0)).toBe(true);
    expect(f.global.db.prepare("SELECT * FROM session_homes").all()).toEqual([]);
    f.unavailable.delete(BOX2); f.calls.length = 0;
    foreign.db.prepare("UPDATE roam_meta SET store_key=NULL WHERE id=1").run();
    remote.global.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','workspace-0',?)").run(foreign.root);
    writeLocal(remote.global.db, "mapping-redirect", key, foreign.db.raw.name);
    expect((await sync.sync()).every(row => row.code === 0)).toBe(true);
    expect(f.global.db.prepare("SELECT session_id,machine_id FROM session_homes ORDER BY session_id").all())
      .toEqual([{ session_id: "healthy-session", machine_id: BOX2 }]);
    expect(peerState.loadPeerState(f.global.db, BOX2, 4096).ungathered).toContainEqual({ key, scope: "worktree",
      path: foreign.db.raw.name, code: "uninspectable", check: "store-machine-mismatch" });
    expect(f.calls.filter(call => call.operation.args.storeKey === key)).toEqual([]);
    expect(foreign.db.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get()).toEqual({ machine_id: HUB, store_key: null });
  } finally { foreign.close(); }
});

it("one corrupt registered store leaves global and healthy project sync usable", async () => {
  const f = fixture(); f.seed(); const remote = f.remotes.get(BOX)!;
  const file = join(remote.global.root, "corrupt.db"); writeFileSync(file, "not sqlite");
  remote.global.db.prepare("INSERT INTO global_memory(uuid,category,content,created_at) VALUES ('global-readable','insight','global portable',1)").run();
  remote.global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES ('broken',?,?,1,1)").run(remote.global.root, file);
  expect((await service(f).sync()).every(row => row.code === 0)).toBe(true);
  expect(f.stores.openStore(remote.worktree.storeKey).db.prepare("SELECT name FROM sessions WHERE id='session-a'").get()).toEqual({ name: "portable" });
  expect(f.calls.filter(call => call.operation.kind === "inventory").map(call => call.operation.args.storeKey)).toContain("global");
  expect(f.global.db.prepare("SELECT content FROM global_memory WHERE uuid='global-readable'").get()).toEqual({ content: "global portable" });
});

it("a later peer sync reuses discovery while another peer is transferring", async () => {
  const f = fixture([BOX, BOX2]), sync = service(f);
  let enter!: () => void, release!: () => void, secondEnter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  const secondEntered = new Promise<void>(resolve => { secondEnter = resolve; });
  let holding = false, held = false, overlapped = false;
  f.hook(async (peer, op) => {
    if (peer.machineId === BOX && op.kind === "stores" && holding) overlapped = true;
    if (peer.machineId === BOX && op.kind === "inventory" && !held) { held = true; holding = true; enter(); await paused; holding = false; }
    if (peer.machineId === BOX2 && op.kind === "inventory") secondEnter();
  });
  const first = sync.sync(BOX); await entered;
  const second = sync.sync(BOX2); await secondEntered;
  release(); await Promise.all([first, second]);
  expect(overlapped).toBe(false);
});

it("reconciles a newly published peer without duplicating timers or resetting backoff", async () => {
  const f = fixture(), [peer] = f.peers, sync = service(f);
  f.config.peers = [];
  sync.start(); expect(f.timers).toEqual([]);
  f.config.peers = [peer];
  sync.start(); sync.start();
  expect(f.timers.map(timer => timer.ms)).toEqual([0]);
  const [immediate] = f.timers;
  f.unavailable.add(BOX);
  immediate.fn(); sync.start(); await sync.drain();
  expect(f.timers.map(timer => timer.ms)).toEqual([0, 30_000]);
  const backoff = f.timers[1];
  sync.start(); sync.start();
  expect(backoff.cancelled).toBe(false);
  expect(f.timers).toHaveLength(2);
  f.config.peers = []; sync.start();
  expect(backoff.cancelled).toBe(true);
  sync.stop();
});
