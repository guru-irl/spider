import { OTHER, convertedFixture, sessionData } from "./relocate-converted-fixture";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { migrate, openDb } from "@spider/db-core";
import { commitChange } from "@spider/ledger";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { assignStoreKey } from "@spider/db-core/roam/ledger-seed";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { readBinding, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { prepareBoxFolder, publishFreshLink, readBoxBirth } from "@spider/db-core/roam/repo-map";
import { listStoreKeys } from "../store-inventory";
import { scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { expect, it, onTestFinished } from "vitest";
import { associateFolder, linkVerifiedStore, openLinkedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import type { StoreKey } from "@spider/db-core/roam/types";
import { BOX, HUB, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { createV0SyncTransport } from "../relocate/remote";
import { admitBoxBirth, admitSession, admittedSessions, isJoinedPair, joinUnplannedStore } from "../unplanned-join";
import { seedNewParticipant } from "../session-control";
import { receiveUnplannedJoin } from "../unplanned-receive";
import { handleAgentOperation } from "../agent";
import { createStorePort } from "../stores";
import { openOutgoingStaging, sourceChunk } from "../staging";
import type { AgentPorts } from "../contracts";
import type { JsonObject } from "@spider/db-core/roam/types";

const repo = "repo:3ff563a5-930c-4dcc-a996-8f86d0f0b547" as const;
const workKey = "worktree:3ff563a5-930c-4dcc-a996-8f86d0f0b547:9cd20c89-8987-4e31-beb2-c6982772dc24" as const;
const root = "abc1a867-7941-4717-8111-f8cfbf092ce0";
const sibling = "abc2a867-7941-4717-8111-f8cfbf092ce0";
const nonce = "e19d49c3-0c44-401f-9fbe-2e5dfa2cab9d";

async function freshBirth() {
  const f = await convertedFixture({ liveHub: true });
  const global = f.hub.options.globalDb, box = f.runtimes.get(BOX)!, boxGlobal = box.options.globalDb;
  const boxFolder = join(f.f.root, BOX, "workspaces", "born"), hubFolder = join(f.f.root, HUB, "workspaces", "born");
  mkdirSync(boxFolder, { recursive: true, mode: 0o700 });
  mkdirSync(join(hubFolder, ".spider"), { recursive: true, mode: 0o700 });
  function fresh(file: string, key: typeof repo | typeof workKey, machine: string, catalog: typeof global, storage: "native" | "private") {
    const db = openDb(file);
    migrate(db, key === repo ? "repo" : "worktree", { machineId: machine, globalRoot: dirname(catalog.raw.name) });
    assignStoreKey(db, key);
    const stream = db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = lstatSync(file, { bigint: true });
    linkVerifiedStore(catalog, { key, file, storage, machineId: machine, streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
    return db;
  }
  const boxRepo = fresh(replicaPath(boxGlobal, repo), repo, BOX, boxGlobal, "private");
  const boxWork = fresh(replicaPath(boxGlobal, workKey), workKey, BOX, boxGlobal, "private");
  const hubWork = fresh(join(hubFolder, ".spider", "project.db"), workKey, HUB, global, "native");
  const hubRepo = fresh(join(hubFolder, ".spider", "repo.db"), repo, HUB, global, "native");
  onTestFinished(() => { boxRepo.close(); boxWork.close(); hubWork.close(); hubRepo.close(); });
  const stat = lstatSync(boxFolder, { bigint: true });
  associateFolder(boxGlobal, { path: boxFolder, dev: String(stat.dev), ino: String(stat.ino), worktreeKey: workKey, repoKey: repo });
  const hubStat = lstatSync(hubFolder, { bigint: true }), stateDir = join(hubFolder, ".spider"), stateStat = lstatSync(stateDir, { bigint: true });
  associateFolder(global, { path: hubFolder, dev: String(hubStat.dev), ino: String(hubStat.ino), worktreeKey: workKey, repoKey: repo });
  const landingNonce = "19f9ab22-3148-4219-8103-e0d041192e11";
  writeLocal(hubWork, "native-birth-pending", workKey, { machine: HUB, key: workKey, nonce: landingNonce });
  writeLocal(hubRepo, "native-birth-pending", repo, { machine: HUB, key: repo, nonce: landingNonce });
  writeLocal(global, "box-landing", workKey, { machine: BOX, session: root, nonce: landingNonce,
    stores: [workKey, repo], folder: { path: hubFolder, dev: String(hubStat.dev), ino: String(hubStat.ino) },
    state: { path: stateDir, dev: String(stateStat.dev), ino: String(stateStat.ino) },
    files: { worktree: hubWork.raw.name, repo: hubRepo.raw.name } });
  for (const [key, db] of [[repo, boxRepo], [workKey, boxWork]] as const) {
    const birth = { machine: BOX, key, stream: db.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string,
      instance: scopedFileIdentity(db.raw.name).instance, file: db.raw.name, nonce };
    writeLocal(db, "box-birth", key, birth);
    writeLocal(boxGlobal, "box-birth", key, birth);
  }
  const input = { globalDb: boxGlobal, machineId: BOX, file: join(boxFolder, "session.jsonl"), cwd: boxFolder,
    stores: [{ key: workKey, db: boxWork }], limit: 65536 };
  seedNewParticipant({ ...input, sessionId: root });
  seedNewParticipant({ ...input, sessionId: sibling });
  commitChange(boxWork, { project: workKey, sessionId: root }, { op: "add", operationId: "root-ledger",
    goal: "Allowed root work", doneWhen: "Done", next: "Check" });
  commitChange(boxWork, { project: workKey, sessionId: sibling }, { op: "add", operationId: "sibling-ledger",
    goal: "Private sibling work", doneWhen: "Done", next: "Check" });
  const birth = { root, stream: boxWork.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string,
    instance: scopedFileIdentity(boxWork.raw.name).instance, nonce };
  const peer = f.hub.options.config.peers.find(p => p.machineId === BOX)!;
  const operationId = "v0-test-birth-join";
  writeLocal(global, "unplanned-join-operation", JSON.stringify([BOX, workKey]), { id: operationId });
  const joinInput = { config: f.hub.options.config, globalDb: global, peer, key: workKey,
    transport: createV0SyncTransport(f.hub.options.transport), operationId, birth };
  return { f, box, global, boxGlobal, boxWork, boxRepo, hubWork, hubRepo, peer, birth, operationId, joinInput };
}

it("does not treat an unadmitted birth as an ordinary join", async () => {
  const f = await convertedFixture({ liveHub: true });
  const global = f.hub.options.globalDb, source = f.hub.options.ledger!.open(WORK_KEY);
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  if (!readStoreLink(global, WORK_KEY)) {
    const stat = lstatSync(source.raw.name, { bigint: true });
    linkVerifiedStore(global, { key: WORK_KEY, file: source.raw.name, storage: "native", machineId: HUB,
      streamId: stream, dev: String(stat.dev), ino: String(stat.ino) });
  }
  const peer = f.hub.options.config.peers.find(p => p.machineId === OTHER)!;
  const input = { config: f.hub.options.config, globalDb: global, peer, key: WORK_KEY as StoreKey,
    transport: createV0SyncTransport(f.hub.options.transport), operationId: "join-unadmitted-birth",
    birth: { root: "new-session", stream: "11111111-1111-4111-8111-111111111111", instance: "a".repeat(64), nonce: "22222222-2222-4222-8222-222222222222" } };
  await expect(joinUnplannedStore(input)).rejects.toThrow();
  expect(isJoinedPair(global, OTHER, WORK_KEY, stream)).toBe(false);
}, 90_000);

it("preserves both local sessions and the first admission after a lost reply", async () => {
  const { f, global, boxWork, hubWork, peer, birth, operationId, joinInput } = await freshBirth();
  const before = sessionData(boxWork.raw.name, root), otherBefore = sessionData(boxWork.raw.name, sibling);
  const hubStream = hubWork.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  f.dropNextJoinReply();
  await expect(joinUnplannedStore(joinInput)).rejects.toThrow();
  expect(isJoinedPair(global, BOX, workKey, hubStream)).toBe(false);
  expect(sessionData(boxWork.raw.name, root)).toEqual(before);
  const joined = await joinUnplannedStore(joinInput);
  expect(joined.through).toBe(0);
  expect(admittedSessions(global, BOX, workKey, hubStream)).toEqual({ [root]: { rows: 0, ledger: 0 } });
  expect(sessionData(boxWork.raw.name, root)).toEqual(before);
  expect(sessionData(boxWork.raw.name, sibling)).toEqual(otherBefore);
  const { birth: _birth, ...ordinary } = joinInput;
  await joinUnplannedStore(ordinary);
  expect(admittedSessions(global, BOX, workKey, hubStream)).toEqual({ [root]: { rows: 0, ledger: 0 } });
}, 90_000);

it("resumes a cursor-only interruption and replays after a home exists", async () => {
  const { box, boxGlobal, boxWork, global, hubWork, birth, operationId } = await freshBirth();
  const binding = readBinding(global)!, proof = readUpgrade(global);
  if (!("manifest" in proof)) throw new Error("Fixture has no manifest");
  const args = { storeKey: workKey, sourceMachine: HUB, stream: hubWork.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string,
    instance: scopedFileIdentity(hubWork.raw.name).instance, through: 0, generation: binding.generation, manifest: proof.manifest };
  const op = { id: operationId, kind: "join-unplanned", machineId: BOX, expectedEpoch: null, args: { ...args, birth } };
  const before = sessionData(boxWork.raw.name, root);
  boxWork.prepare("INSERT INTO roam_cursors(peer_machine,peer_stream,last_seq) VALUES (?,?,0)").run(HUB, args.stream);
  const reply = receiveUnplannedJoin(boxGlobal, box.options.config, op);
  boxGlobal.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,1,NULL,1,'running',NULL)").run(root, BOX);
  expect(receiveUnplannedJoin(boxGlobal, box.options.config, op)).toEqual(reply);
  expect(receiveUnplannedJoin(boxGlobal, box.options.config, { ...op, args })).toEqual(reply);
  expect(sessionData(boxWork.raw.name, root)).toEqual(before);
}, 90_000);

it("repairs a missing local birth receipt but refuses a conflicting one", async () => {
  const { box, boxGlobal, boxWork, global, peer, birth, operationId, joinInput } = await freshBirth();
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  await joinUnplannedStore(joinInput);
  const receipt = readLocal<{ id: string; join: JsonObject }>(boxGlobal, "unplanned-join", workKey)!;
  const operation = { id: receipt.id, kind: "join-unplanned", machineId: BOX, expectedEpoch: null, args: receipt.join };
  writeLocal(boxWork, "unplanned-join", workKey, undefined);
  expect(listStoreKeys(boxGlobal)).not.toContain(workKey);
  expect(receiveUnplannedJoin(boxGlobal, box.options.config, operation).storeKey).toBe(workKey);
  expect(listStoreKeys(boxGlobal)).toContain(workKey);
  const other = { ...receipt, join: { ...receipt.join, birth: { ...birth, root: sibling } } };
  writeLocal(boxWork, "unplanned-join", workKey, other);
  expect(listStoreKeys(boxGlobal)).not.toContain(workKey);
  expect(() => receiveUnplannedJoin(boxGlobal, box.options.config, operation)).toThrow();
  expect(readLocal(boxWork, "unplanned-join", workKey)).toEqual(other);
}, 90_000);

it("does not publish a pair after a different receiver identity is returned", async () => {
  const { f, global, hubWork, peer, birth, operationId, joinInput } = await freshBirth();
  const stream = hubWork.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  f.onReply((kind, reply) => {
    const value = (reply as { value?: { outcome?: { value?: { storeKey?: string; receiverInstance?: string } } } }).value?.outcome?.value;
    if (kind === "data" && value?.storeKey === workKey && value.receiverInstance) value.receiverInstance = "f".repeat(64);
  });
  await expect(joinUnplannedStore(joinInput)).rejects.toThrow();
  expect(isJoinedPair(global, BOX, workKey, stream)).toBe(false);
  f.onReply(() => {});
  await joinUnplannedStore(joinInput);
  expect(admittedSessions(global, BOX, workKey, stream)).toEqual({ [root]: { rows: 0, ledger: 0 } });
}, 90_000);

it("refuses a second root on an already admitted birth", async () => {
  const { global, hubWork, peer, birth, operationId, joinInput } = await freshBirth();
  const stream = hubWork.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  await joinUnplannedStore(joinInput);
  expect(() => admitSession(global, BOX, workKey, stream, sibling, { rows: 0, ledger: 0 })).toThrow();
  expect(admittedSessions(global, BOX, workKey, stream)).toEqual({ [root]: { rows: 0, ledger: 0 } });
}, 90_000);

it("refuses altered claims without changing the box stores", async () => {
  const { box, boxGlobal, boxWork, global, hubWork, birth, operationId } = await freshBirth();
  const binding = readBinding(global)!, proof = readUpgrade(global);
  if (!("manifest" in proof)) throw new Error("Fixture has no manifest");
  const args = { storeKey: workKey, sourceMachine: HUB, stream: hubWork.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string,
    instance: scopedFileIdentity(hubWork.raw.name).instance, through: 0, generation: binding.generation, manifest: proof.manifest };
  const operation = { id: operationId, kind: "join-unplanned", machineId: BOX, expectedEpoch: null };
  const before = sessionData(boxWork.raw.name, root), otherBefore = sessionData(boxWork.raw.name, sibling);
  const cases: JsonObject[] = [
    { ...args },
    { ...args, through: 1, birth },
    { ...args, generation: "0".repeat(64), birth },
    { ...args, manifest: "0".repeat(64), birth },
    { ...args, birth: { ...birth, stream: "77777777-7777-4777-8777-777777777777" } },
    { ...args, birth: { ...birth, instance: "f".repeat(64) } },
    { ...args, birth: { ...birth, nonce: "77777777-7777-4777-8777-777777777777" } },
    { ...args, birth: { ...birth, root: "unknown-session" } },
    { ...args, birth: { ...birth, extra: true } },
  ];
  for (const claim of cases) {
    expect(() => receiveUnplannedJoin(boxGlobal, box.options.config, { ...operation, args: claim })).toThrow();
    expect(readLocal(boxGlobal, "unplanned-join", workKey)).toBeUndefined();
    expect(readLocal(boxGlobal, "box-birth-grant", workKey)).toBeUndefined();
  }
  expect(boxWork.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, args.stream)).toBeUndefined();
  expect(sessionData(boxWork.raw.name, root)).toEqual(before);
  expect(sessionData(boxWork.raw.name, sibling)).toEqual(otherBefore);
}, 90_000);

it("refuses a landing reserved for a different source session", async () => {
  const { global, peer, birth, operationId } = await freshBirth();
  const landing = readLocal<Record<string, unknown>>(global, "box-landing", workKey)!;
  writeLocal(global, "box-landing", workKey, { ...landing, session: sibling });
  expect(() => admitBoxBirth(global, peer.machineId, workKey, birth, operationId)).toThrow();
  expect(readLocal(global, "box-birth-admission", JSON.stringify([BOX, workKey]))).toBeUndefined();
}, 90_000);

it("refuses an unproved native landing even when it is empty", async () => {
  const { global, hubWork, peer, birth, operationId } = await freshBirth();
  writeLocal(hubWork, "native-birth-pending", workKey, undefined);
  expect(() => admitBoxBirth(global, peer.machineId, workKey, birth, operationId)).toThrow();
  expect(readLocal(global, "box-birth-admission", JSON.stringify([BOX, workKey]))).toBeUndefined();
}, 90_000);

it("does not replace a different saved admission or operation", async () => {
  const { global, peer, birth, operationId } = await freshBirth();
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  expect(() => admitBoxBirth(global, peer.machineId, workKey, birth, operationId)).not.toThrow();
  expect(() => admitBoxBirth(global, peer.machineId, workKey, { ...birth, root: sibling }, operationId)).toThrow();
  expect(() => admitBoxBirth(global, peer.machineId, workKey, birth, "v0-different-operation")).toThrow();
  expect(readLocal(global, "unplanned-join-operation", JSON.stringify([BOX, workKey]))).toEqual({ id: operationId });
}, 90_000);

it("refuses a birth key with another peer's pending join operation", async () => {
  const { global, peer, birth, operationId } = await freshBirth();
  writeLocal(global, "unplanned-join-operation", JSON.stringify([OTHER, workKey]), { id: "v0-other-reservation" });
  expect(() => admitBoxBirth(global, peer.machineId, workKey, birth, operationId)).toThrow();
  expect(readLocal(global, "box-birth-admission", JSON.stringify([BOX, workKey]))).toBeUndefined();
}, 90_000);

it("refuses an unreadable reservation for the same birth key", async () => {
  const { global, peer, birth, operationId } = await freshBirth();
  writeLocal(global, "box-birth-admission", JSON.stringify([OTHER, workKey]), { broken: true });
  expect(() => admitBoxBirth(global, peer.machineId, workKey, birth, operationId)).toThrow();
  expect(readLocal(global, "box-birth-admission", JSON.stringify([BOX, workKey]))).toBeUndefined();
}, 90_000);

it("blocks another destination until the first birth join commits", async () => {
  const { f, global, peer, birth, operationId, joinInput } = await freshBirth();
  const otherPeer = f.hub.options.config.peers.find(p => p.machineId === OTHER)!;
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  await expect(joinUnplannedStore({ ...joinInput, peer: otherPeer, birth: undefined, operationId: "v0-too-early" })).rejects.toThrow();
  expect(readStoreLink(f.runtimes.get(OTHER)!.options.globalDb, workKey)).toBeUndefined();
  await joinUnplannedStore(joinInput);
  await expect(joinUnplannedStore({ ...joinInput, peer: otherPeer, birth: undefined, operationId: "v0-after-first" })).resolves.toMatchObject({ through: 0 });
}, 90_000);

it("joins a born repository and captures its existing memory without resetting it", async () => {
  const { f, global, boxRepo, hubRepo, peer, joinInput } = await freshBirth();
  boxRepo.prepare("INSERT INTO memory(uuid,category,content,status,source,created_at) VALUES ('born-memory','insight','keep this','active','user',1)").run();
  const birth = { root, stream: boxRepo.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string,
    instance: scopedFileIdentity(boxRepo.raw.name).instance, nonce };
  const operationId = "v0-test-born-repo";
  admitBoxBirth(global, BOX, repo, birth, operationId);
  await joinUnplannedStore({ ...joinInput, key: repo, birth, operationId });
  expect(boxRepo.prepare("SELECT content FROM memory WHERE uuid='born-memory'").pluck().get()).toBe("keep this");
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(hubRepo.prepare("SELECT content FROM memory WHERE uuid='born-memory'").pluck().get()).toBe("keep this");
  expect(boxRepo.prepare("SELECT content FROM memory WHERE uuid='born-memory'").pluck().get()).toBe("keep this");
  const landing = readLocal<Record<string, unknown>>(global, "box-landing", workKey)!;
  const secondWork = "worktree:3ff563a5-930c-4dcc-a996-8f86d0f0b547:11111111-2222-4333-8444-555555555555";
  writeLocal(global, "box-landing", secondWork, { ...landing, session: sibling, stores: [secondWork, repo] });
  await expect(joinUnplannedStore({ ...joinInput, key: repo, birth, operationId })).resolves.toMatchObject({ through: 0 });
  expect(peer.machineId).toBe(BOX);
}, 90_000);

it("shares repo memory without admitting its originating sibling session", async () => {
  const { f, global, boxRepo, hubRepo, hubWork, birth: workBirth, operationId: workId, joinInput } = await freshBirth();
  boxRepo.prepare("INSERT INTO memory(uuid,category,content,status,source,session_id,created_at) VALUES (?,?,?,'active','agent',?,1)")
    .run("private-memory", "insight", "private sibling memory", sibling);
  const birth = { root, stream: boxRepo.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string,
    instance: scopedFileIdentity(boxRepo.raw.name).instance, nonce };
  const operationId = "v0-test-sibling-memory";
  admitBoxBirth(global, BOX, repo, birth, operationId);
  await joinUnplannedStore({ ...joinInput, key: repo, birth, operationId });
  admitBoxBirth(global, BOX, workKey, workBirth, workId);
  await joinUnplannedStore(joinInput);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(hubRepo.prepare("SELECT content,session_id FROM memory WHERE uuid='private-memory'").get())
    .toEqual({ content: "private sibling memory", session_id: sibling });
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(root)).toBe(root);
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(sibling)).toBeUndefined();
  expect(global.prepare("SELECT 1 FROM session_homes WHERE session_id=?").get(sibling)).toBeUndefined();
  expect(global.prepare("SELECT 1 FROM session_bindings WHERE session_id=?").get(sibling)).toBeUndefined();
  expect(boxRepo.prepare("SELECT content FROM memory WHERE uuid='private-memory'").pluck().get()).toBe("private sibling memory");
}, 90_000);

it("withholds sibling rows from inventory and both wire encodings", async () => {
  const { box, boxGlobal, boxWork, global, peer, birth, operationId, joinInput } = await freshBirth();
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  await joinUnplannedStore(joinInput);
  boxWork.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,1,'note',?)")
    .run("root-event", root, "allowed-" + "a".repeat(3500));
  boxWork.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,1,'note',?)")
    .run("sibling-event", sibling, "private-" + "b".repeat(3500));
  const otherSeq = boxWork.prepare("SELECT seq FROM roam_changes WHERE entity='run_events' AND row_key='sibling-event'").pluck().get();
  const ledgerSeq = boxWork.prepare("SELECT seq FROM roam_changes WHERE entity='ledger_work' AND writer_session=?").pluck().get(sibling);
  const config = { ...box.options.config, limits: { ...box.options.config.limits, bulkCutoffBytes: 1024, bulkMaxBytes: 65536 } };
  const stores = createStorePort(config, boxGlobal);
  onTestFinished(() => stores.close());
  const stagingRoot = join(box.options.root, "birth-test-staging");
  const ports: AgentPorts = { config, root: stagingRoot, journal: box.options.journal, openStore: stores.openStore };
  const invoke = (kind: string, id: string, args: JsonObject) => handleAgentOperation({ kind, id, args, machineId: BOX, expectedEpoch: null }, ports);
  const inventory = await invoke("inventory", "birth-inventory", { storeKey: workKey });
  expect(inventory.code).toBe(0);
  expect(inventory.value?.sessions).toEqual([root]);
  for (const bulk of [false, true]) {
    const id = bulk ? "birth-bulk-export" : "birth-normal-export";
    const output = await invoke("export", id, { storeKey: workKey, after: 0, targetBytes: 65536, batchId: id,
      ...(bulk ? { bulkStoreV1: 65536 } : {}) });
    expect(output.code).toBe(0);
    expect(!!output.value?.bulk).toBe(bulk);
    const staging = openOutgoingStaging(stagingRoot, config.limits, false);
    const manifest = staging.inspect(id).current!;
    const bytes = Buffer.concat(manifest.chunks.map(chunk => readFileSync(sourceChunk(stagingRoot, id, chunk.index, chunk.sha256))));
    staging.close();
    const text = (bulk ? gunzipSync(bytes) : bytes).toString("utf8");
    const records = text.trimEnd().split("\n").slice(1).map(line => JSON.parse(line));
    expect(records.find(row => row.seq === otherSeq)).toEqual({ seq: otherSeq, withheld: true });
    expect(records.find(row => row.seq === ledgerSeq)).toEqual({ seq: ledgerSeq, withheld: true });
    expect(text).not.toContain("Private sibling work");
    expect(text).not.toContain("private-");
    expect(text).toContain("allowed-");
  }
  expect(boxWork.prepare("SELECT summary FROM run_events WHERE uuid='sibling-event'").pluck().get()).toContain("private-");
}, 90_000);

it("refuses inventory and saved exports if birth permission disappears", async () => {
  const { box, boxGlobal, boxWork, global, peer, birth, operationId, joinInput } = await freshBirth();
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  await joinUnplannedStore(joinInput);
  boxWork.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,1,'note','private')").run("missing-grant", sibling);
  const stores = createStorePort(box.options.config, boxGlobal);
  onTestFinished(() => stores.close());
  const ports: AgentPorts = { config: box.options.config, root: join(box.options.root, "missing-grant-staging"),
    journal: box.options.journal, openStore: stores.openStore };
  const invoke = (kind: string, id: string, args: JsonObject) => handleAgentOperation({ kind, id, args, machineId: BOX, expectedEpoch: null }, ports);
  const args = { storeKey: workKey, after: 0, targetBytes: 65536, batchId: "before-permission-loss" };
  expect((await invoke("export", "before-permission-loss", args)).code).toBe(0);
  writeLocal(boxGlobal, "box-birth", workKey, undefined);
  writeLocal(boxGlobal, "box-birth-grant", workKey, undefined);
  expect((await invoke("inventory", "permission-loss-inventory", { storeKey: workKey })).code).not.toBe(0);
  expect((await invoke("export", "before-permission-loss", args)).code).not.toBe(0);
  expect((await invoke("export", "after-permission-loss", { ...args, batchId: "after-permission-loss" })).code).not.toBe(0);
}, 90_000);

it("joins a real locally created pair through its reserved native landing", async () => {
  const f = await convertedFixture({ liveHub: true });
  const box = f.runtimes.get(BOX)!, boxGlobal = box.options.globalDb, global = f.hub.options.globalDb;
  const folder = join(f.f.root, BOX, "workspaces", "real-born");
  mkdirSync(folder, { mode: 0o700 });
  const project = prepareBoxFolder(boxGlobal, folder, root, BOX);
  const keys = project.storeKeys! as { worktree: `worktree:${string}:${string}`; repo: `repo:${string}` };
  const localWork = openLinkedStore(boxGlobal, readStoreLink(boxGlobal, keys.worktree)!, file => openDb(file, { fileMustExist: true }));
  onTestFinished(() => localWork.close());
  const input = { globalDb: boxGlobal, machineId: BOX, file: join(folder, "session.jsonl"), cwd: folder,
    stores: [{ key: keys.worktree, db: localWork }], limit: 65536 };
  seedNewParticipant({ ...input, sessionId: root });
  seedNewParticipant({ ...input, sessionId: sibling });
  commitChange(localWork, { project: keys.worktree, sessionId: root }, { op: "add", operationId: "real-root",
    goal: "Real root", doneWhen: "Done", next: "Check" });
  commitChange(localWork, { project: keys.worktree, sessionId: sibling }, { op: "add", operationId: "real-sibling",
    goal: "Real sibling private", doneWhen: "Done", next: "Check" });
  const original = sessionData(localWork.raw.name, root), privateRows = sessionData(localWork.raw.name, sibling);
  expect(listStoreKeys(boxGlobal)).not.toContain(keys.worktree);
  const hubFolder = join(f.f.root, HUB, "workspaces", "real-born"), state = join(hubFolder, ".spider");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const folderStat = lstatSync(hubFolder, { bigint: true }), stateStat = lstatSync(state, { bigint: true });
  const nonce = "9f4f73fc-9e05-4d82-b414-36d8e6d2571d";
  writeLocal(global, "box-landing", keys.worktree, { machine: BOX, session: root, nonce, stores: [keys.worktree, keys.repo],
    folder: { path: hubFolder, dev: String(folderStat.dev), ino: String(folderStat.ino) },
    state: { path: state, dev: String(stateStat.dev), ino: String(stateStat.ino) },
    files: { worktree: join(state, "project.db"), repo: join(state, "repo.db") } });
  publishFreshLink(global, keys.repo, join(state, "repo.db"), "native", nonce);
  publishFreshLink(global, keys.worktree, join(state, "project.db"), "native", nonce);
  associateFolder(global, { path: hubFolder, dev: String(folderStat.dev), ino: String(folderStat.ino), worktreeKey: keys.worktree, repoKey: keys.repo });
  const peer = f.hub.options.config.peers.find(p => p.machineId === BOX)!;
  const transport = createV0SyncTransport(f.hub.options.transport);
  for (const [key, id] of [[keys.repo, "v0-real-repo"], [keys.worktree, "v0-real-worktree"]] as const) {
    const source = readBoxBirth(boxGlobal, key)!;
    const birth = { root, stream: source.stream, instance: source.instance, nonce: source.nonce };
    admitBoxBirth(global, BOX, key, birth, id);
    await joinUnplannedStore({ config: f.hub.options.config, globalDb: global, peer, key, transport, operationId: id, birth });
  }
  expect(listStoreKeys(boxGlobal)).toContain(keys.worktree);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const arrived = openDb(join(state, "project.db"), { fileMustExist: true });
  try {
    expect(arrived.prepare("SELECT goal FROM ledger_work WHERE session_id=?").pluck().all(root)).toEqual(["Real root"]);
    expect(arrived.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(sibling)).toBeUndefined();
  } finally { arrived.close(); }
  expect(sessionData(localWork.raw.name, root)).toEqual(original);
  expect(sessionData(localWork.raw.name, sibling)).toEqual(privateRows);
}, 90_000);

it("keeps hub siblings private when syncing back to the born store", async () => {
  const { f, global, boxWork, hubWork, peer, birth, operationId, joinInput } = await freshBirth();
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  await joinUnplannedStore(joinInput);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const hubSibling = "b222a867-7941-4717-8111-f8cfbf092ce0", folder = dirname(dirname(hubWork.raw.name));
  seedNewParticipant({ globalDb: global, machineId: HUB, sessionId: hubSibling, file: join(folder, "session.jsonl"), cwd: folder,
    stores: [{ key: workKey, db: hubWork }], limit: 65536 });
  hubWork.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,1,'note','hub-only')").run("hub-sibling-event", hubSibling);
  const seq = hubWork.prepare("SELECT seq FROM roam_changes WHERE entity='run_events' AND row_key='hub-sibling-event'").pluck().get() as number;
  expect(seq).toBeGreaterThan(0);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  const stream = hubWork.prepare("SELECT stream_id FROM roam_meta").pluck().get();
  expect(boxWork.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(HUB, stream)).toBeGreaterThanOrEqual(seq);
  expect(boxWork.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(hubSibling)).toBeUndefined();
  expect(boxWork.prepare("SELECT summary FROM run_events WHERE uuid='hub-sibling-event'").pluck().get()).toBeUndefined();
}, 90_000);

it("rejects withheld records if the hub's birth receiver proof changes", async () => {
  const { f, global, hubWork, peer, birth, operationId, joinInput } = await freshBirth();
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  await joinUnplannedStore(joinInput);
  const name = JSON.stringify([BOX, workKey]);
  const saved = readLocal<{ stream: string; receiver: { stream: string; instance: string } }>(global, "unplanned-pair", name)!;
  writeLocal(global, "unplanned-pair", name, { ...saved, receiver: { ...saved.receiver, stream: "77777777-7777-4777-8777-777777777777" } });
  expect((await f.hub.sync.sync(BOX)).some(row => row.code !== 0 && row.storeKey === workKey)).toBe(true);
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id IN (?,?)").all(root, sibling)).toEqual([]);
  expect(hubWork.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(BOX, birth.stream)).toBeUndefined();
  writeLocal(global, "unplanned-pair", name, saved);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(root)).toBe(root);
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(sibling)).toBeUndefined();
}, 90_000);

it.each(["ordinary", "bulk"] as const)("syncs only the original root after a lost reply using %s", async encoding => {
  const { f, box, global, boxWork, hubWork, peer, birth, operationId, joinInput } = await freshBirth();
  if (encoding === "bulk") {
    Object.assign(f.hub.options.config.limits, { bulkCutoffBytes: 1024, bulkMaxBytes: 65536 });
    Object.assign(box.options.config.limits, { bulkCutoffBytes: 1024, bulkMaxBytes: 65536 });
  }
  let usedBulk = false;
  f.onReply((kind, reply) => {
    const value = (reply as { value?: { outcome?: { value?: { header?: { storeKey?: string }; bulk?: unknown } } } }).value?.outcome?.value;
    if (kind === "data" && value?.header?.storeKey === workKey && value.bulk) usedBulk = true;
  });
  boxWork.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,1,'note',?)")
    .run("root-sync-event", root, "root data " + "a".repeat(3500));
  boxWork.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,1,'note',?)")
    .run("sibling-sync-event", sibling, "private sibling data");
  const before = sessionData(boxWork.raw.name, root), otherBefore = sessionData(boxWork.raw.name, sibling);
  admitBoxBirth(global, peer.machineId, workKey, birth, operationId);
  f.dropNextJoinReply();
  await expect(joinUnplannedStore(joinInput)).rejects.toThrow();
  boxWork.prepare("INSERT INTO run_events(uuid,session_id,ts,type,summary) VALUES (?,?,2,'note',?)")
    .run("sibling-retry-event", sibling, "private after lost reply");
  const afterLostReply = sessionData(boxWork.raw.name, sibling);
  await joinUnplannedStore(joinInput);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect((await f.hub.sync.sync(BOX)).filter(row => row.code !== 0)).toEqual([]);
  expect(usedBulk).toBe(encoding === "bulk");
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(root)).toBe(root);
  expect(hubWork.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(sibling)).toBeUndefined();
  expect(hubWork.prepare("SELECT summary FROM run_events WHERE uuid='sibling-sync-event'").pluck().get()).toBeUndefined();
  expect(hubWork.prepare("SELECT goal FROM ledger_work WHERE session_id=?").pluck().all(sibling)).toEqual([]);
  expect(hubWork.prepare("SELECT goal FROM ledger_work WHERE session_id=?").pluck().all(root)).toEqual(["Allowed root work"]);
  expect(sessionData(boxWork.raw.name, root)).toEqual(before);
  expect(sessionData(boxWork.raw.name, sibling)).toEqual(afterLostReply);
  expect(hubWork.prepare("SELECT summary FROM run_events WHERE uuid='sibling-retry-event'").pluck().get()).toBeUndefined();
  const otherPeer = f.hub.options.config.peers.find(p => p.machineId === OTHER)!;
  await joinUnplannedStore({ ...joinInput, peer: otherPeer, operationId: "v0-other-birth-store", birth: undefined });
  expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  expect((await f.hub.sync.sync(OTHER)).filter(row => row.code !== 0)).toEqual([]);
  const target = f.runtimes.get(OTHER)!.options.ledger!.open(workKey);
  expect(target.prepare("SELECT id FROM sessions WHERE id=?").pluck().get(sibling)).toBeUndefined();
  expect(target.prepare("SELECT summary FROM run_events WHERE uuid='sibling-sync-event'").pluck().get()).toBeUndefined();
  expect(target.prepare("SELECT goal FROM ledger_work WHERE session_id=?").pluck().all(sibling)).toEqual([]);
  expect(sessionData(boxWork.raw.name, root)).toEqual(before);
  expect(sessionData(boxWork.raw.name, sibling)).toEqual(afterLostReply);
  expect(otherBefore.session).toEqual(afterLostReply.session);
  expect(target.prepare("SELECT summary FROM run_events WHERE uuid='sibling-retry-event'").pluck().get()).toBeUndefined();
}, 90_000);
