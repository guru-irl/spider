import { createHash, randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { join } from "node:path";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createReplica } from "@spider/db-core/testutil";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { listStoreKeys } from "../store-inventory";
import { readLocalIdentity } from "../runtime";
import { summarizeSync } from "../relocate/service";
import { createRelocateAdapters } from "../relocate/adapters";
import { setHome } from "../relocate/set-home";
import type { HomeStore, RelocateAdapterOptions, RelocateHome, SessionId, SessionPlacement } from "../relocate/types";
import { revokeMachine } from "../revocation";
import { openDb, type Db } from "@spider/db-core";
import { putPlan, readAck, readBinding, readPlan, readRelease, readRoot, readUpgrade, saveBinding } from "@spider/db-core/roam/upgrade-state";
import { canonicalScopedJson, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import type { Completion, Cut, Pin, Plan, Sha } from "@spider/db-core/roam/upgrade-contracts";
import type { JsonObject } from "@spider/db-core/roam/types";
import { handleAgentOperation } from "../agent";
import { homeHistory } from "@spider/db-core/roam/upgrade-history";
import { ledgerMoveCut } from "../relocate/ledger-gate";
import { assertReleased } from "../ledger-upgrade-sync";
import type { Operation, Transport } from "../contracts";
import type { ProofStep } from "../ledger-upgrade-contracts";
import { loadPeerState } from "../peer-state";
import { createHomeStore } from "../relocate/home";
import { createV0SyncTransport, dispatchRelocateAgent, parseAgentRequest } from "../relocate/remote";
import * as staging from "../staging";
import { createSync } from "../sync";
import { BOX, BOX2, BOX3, HUB, network } from "./sync-fixture";

// Corruptions and simulated histories are test data; keep admission, pin
// checks and all persisted acknowledgement and release codecs real.
function put(db: Db, parts: string[], value: unknown) {
  const wrapped = ["root", "plan"].includes(parts[0]);
  db.prepare("INSERT OR REPLACE INTO roam_ledger_upgrade VALUES (?,?)")
    .run(canonicalScopedJson(parts), canonicalScopedJson(wrapped ? { version: 1, value } : value));
  if (parts[0] === "root") {
    const roots = db.prepare(`SELECT proof FROM roam_ledger_upgrade WHERE json_extract(k,'$[0]')='root' ORDER BY k`)
      .pluck().all().map(encoded => JSON.parse(String(encoded)).value);
    put(db, ["store"], { ...readUpgrade(db), roots: sha(canonicalScopedJson(roots)) });
  }
}
const sha = (text: string) => createHash("sha256").update(text).digest("hex") as Sha;
const manifest = sha("manifest"), generation = sha("generation");
function pin(db: Db): Pin {
  const { store, instance } = readScopedStoreIdentity(db);
  return { machine: store.machineId, key: store.storeKey, stream: store.stream, instance };
}
function cut(holder: Pin): Cut { return { ...holder, through: 0, digest: sha(holder.stream) }; }
function completion(home: Pin, root: string): Completion {
  return { project: home.key, root, input: sha(root), home: cut(home), epoch: 1, history: { count: 1, sha256: sha("history") },
    after: 0, through: 0, ids: [], count: 0, envelopes: [], rows: sha("[]"), result: sha(`result:${root}`) };
}
function install(db: Db, hub: Pin) {
  const local = pin(db);
  put(db, ["store"], { ...readUpgrade(db), ...local, kind: "upgrade", manifest, release: sha("release"), inventory: sha("inventory"),
    backup: sha("backup"), dispositions: [], roots: sha("[]"), cut: cut(local) });
  db.raw.transaction(() => saveBinding(db, { generation, hub: HUB, ...(local.machine !== HUB && { hubCut: cut(hub) }) })).immediate();
}
const globals = new WeakMap<Db, Db>();
function fixture(machines = [BOX], deferUpgrade = false) {
  const f = network(machines);
  onTestFinished(() => { vi.restoreAllMocks(); f.close(); });
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  const box = f.remotes.get(BOX)!, key = box.worktree.storeKey, db = box.worktree.db;
  const globalDb = f.global.db, project = f.stores.openStore(key).db;
  globals.set(project, globalDb); globals.set(db, globalDb);
  const sender = pin(project), receiver = pin(db);
  const plan: Plan = { hub: HUB, digest: generation, holders: [pin(globalDb), pin(box.global.db), sender, receiver] };
  const upgrade = () => {
    install(globalDb, pin(globalDb)); install(box.global.db, pin(globalDb)); install(db, sender); install(project, sender);
    globalDb.raw.transaction(() => putPlan(globalDb, plan)).immediate();
  };
  if (!deferUpgrade) upgrade();
  const step = (results: Completion[] = []): ProofStep => ({ kind: "expect", version: 1, operation: randomUUID(),
    sender, receiver, manifest, generation, results });
  const op = (request: ProofStep): Operation => ({ id: request.operation, machineId: BOX, kind: "ledger-proof", expectedEpoch: null,
    args: { storeKey: key, step: request } as unknown as JsonObject });
  const sync = (transport = f.transport) => createSync({ ...f, globalDb, stagingRoot: f.root, transport });
  return { f, box, key, db, project, globalDb, plan, sender, receiver, step, op, sync, upgrade };
}

it("one exchange per store: v0 carries every home in one hub offer", async () => {
  const { f, db, receiver, step, op, key } = fixture();
  const homes = ["a", "b", "c"].map(root => completion(receiver, root));
  for (const value of homes) put(db, ["root", key, value.root], { kind: "home", value, mapping: [] });
  const bridge: Transport = { ...f.transport, async exec(peer, argv, options) {
    expect(argv).toEqual(["roam", "agent", "--v0"]);
    const request = JSON.parse(options.stdin!.toString());
    expect(request.kind).toBe("data");
    const bytes = await f.transport.exec(peer, ["roam", "agent", JSON.stringify(request.operation)], options);
    return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, outcome: JSON.parse(bytes.toString()) } }));
  } };
  const transport = createV0SyncTransport(bridge), peer = await transport.resolve(f.peers[0]);
  const request = op(step()), argv = ["roam", "agent", JSON.stringify(request)];
  const options = { timeoutMs: 1000, maxBytes: f.config.limits.replyBytes };
  const bytes = await transport.exec(peer, argv, options);
  expect(JSON.parse(bytes.toString())).toMatchObject({ code: 0, value: { kind: "expect", homes } });
  await expect(transport.exec(peer, argv, { ...options, move: {} as never })).rejects.toThrow();
  expect(f.calls).toHaveLength(1);
});

it("requires the real v0 workspace map before dispatching a proof offer", async () => {
  const { f, box, db, key, receiver, step, op, sync } = fixture();
  const { config, journal } = box.ports, { limits } = config;
  const globalDb = box.global.db, root = box.global.root;
  const git = { journal, limits, scratch: root, worktreeCommand: null, async run(): Promise<never> { throw new Error("Unexpected git"); } };
  const control = { root, globalDb, config, journal, limits, clock: f.clock, transport: f.transport, sync: sync(), git,
    homes: createHomeStore({ db: globalDb, hubMachineId: HUB, localMachineId: BOX }),
    workspaceImport: { ...git, resolveCommonRepository: async () => null, lastExportedSnapshot: async () => null,
      verifiedArtifactPath: async () => null } };
  const value = completion(receiver, "a"); home(db, value);
  const operation = op(step());
  const dispatch = () => dispatchRelocateAgent(parseAgentRequest({ version: 1, kind: "data", operation }), control);
  expect(await dispatch()).toMatchObject({ ok: false, refusal: { code: "repo-unmapped" } });
  const [, repo, workspace] = key.split(":");
  globalDb.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run(repo, workspace, box.worktree.root);
  expect(await dispatch()).toMatchObject({ ok: true, value: { version: 1, outcome: { code: 0, value: { kind: "expect", homes: [value] } } } });
});

it("does not send a proof when the enrolled route changes during the capability check", async () => {
  const { f, key, step, sync } = fixture();
  const service = sync();
  const peer = f.peers[0];
  f.hook(async (_peer, operation) => {
    if (operation.kind === "inventory") f.peers[0] = { ...peer, alias: "replaced.invalid" };
  });
  await expect(service.exchangeSeed(peer, key, step())).rejects.toThrow();
  expect(f.calls.map(c => c.operation.kind)).toEqual(["inventory"]);
});

it("negotiates the complete v0 proof frame in bytes before sending a mutation", async () => {
  const { f, db, key, sender, box, step, op, sync } = fixture();
  const value = completion(sender, "雪"); waiting(db, value);
  const offer = step([value]);
  const size = Buffer.byteLength(JSON.stringify({ version: 1, kind: "data", operation: op(offer) }));
  const service = sync();
  box.ports.config.limits = { ...box.ports.config.limits, replyBytes: size - 1 };
  await expect(service.exchangeSeed(f.peers[0], key, offer)).rejects.toThrow(/size/i);
  expect(f.calls.map(c => c.operation.kind)).toEqual(["inventory"]);
  expect((await handleAgentOperation(op(offer), box.ports)).code).not.toBe(0);
  expect(readRoot(db, key, value.root)).toMatchObject({ expected: null });
  box.ports.config.limits.replyBytes = size;
  await expect(service.exchangeSeed(f.peers[0], key, offer)).resolves.toMatchObject({ kind: "expect" });
  expect(readRoot(db, key, value.root)).toMatchObject({ expected: value });
});

it("bounds the wrapped reply even when the expectation request is small", async () => {
  const { db, receiver, box, step, op } = fixture();
  home(db, completion(receiver, "home"));
  const operation = op(step());
  const result = await handleAgentOperation(operation, box.ports);
  expect(result.code).toBe(0);
  const size = Buffer.byteLength(JSON.stringify({ ok: true, value: { version: 1, outcome: result } }));
  box.ports.config.limits = { ...box.ports.config.limits, replyBytes: size - 1 };
  expect((await handleAgentOperation(operation, box.ports)).code).not.toBe(0);
  box.ports.config.limits.replyBytes = size;
  expect(await handleAgentOperation(operation, box.ports)).toEqual(result);
});

it("binds expectations to the hub, operation, file, stream, epoch and size before writing", async () => {
  const { db, key, sender, receiver, box, step, op } = fixture();
  const value = completion(sender, "a");
  const { root, project, input, home, history, epoch } = value;
  put(db, ["root", key, root], { kind: "waiting", origin: { root, project, input, home, history, epoch }, expected: null });
  for (const patch of [{ sender: { ...sender, machine: BOX2 } }, { receiver: { ...receiver, stream: sender.stream } },
    { receiver: { ...receiver, key: "global" } }, { receiver: { ...receiver, instance: sender.instance } },
    { generation: sha("other") }, { version: 2 }, { results: [{ ...value, epoch: 2 }] }, { results: [{ ...value, text: "private" }] },
    { results: [{ ...value, root: "a".repeat(box.ports.config.limits.replyBytes) }] }, { operation: randomUUID() }]) {
    const request = op(step([value])); Object.assign(request.args.step as object, patch);
    expect((await handleAgentOperation(request, box.ports)).code).not.toBe(0);
  }
  expect(readRoot(db, key, root)).toMatchObject({ expected: null });
  expect((await handleAgentOperation(op(step([value])), box.ports)).code).toBe(0);
  expect(readRoot(db, key, root)).toMatchObject({ expected: value });
});

it("omits unplanned peers before manual, automatic and inventory contacts", async () => {
  const { f, sync } = fixture([BOX, BOX2]);
  const service = sync();
  expect(await service.sync(BOX2)).toMatchObject([{ code: 1 }]);
  expect(f.calls).toEqual([]);
  service.start(); service.requestPeerSync(BOX2);
  for (const t of [...f.timers]) if (!t.cancelled) t.fn();
  await service.drain(); service.stop();
  expect(new Set(f.calls.map(call => call.machine))).toEqual(new Set([BOX]));
});

function excludedStores(admitted: string[], mixed = false) {
  const { f, globalDb } = fixture([BOX, BOX2, BOX3], true);
  const excluded = f.remotes.get(BOX3)!;
  const repo = createReplica("repo", BOX3);
  onTestFinished(() => repo.close());
  excluded.global.db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("fixture-repo", repo.root);
  writeLocal(excluded.global.db, "mapping-redirect", repo.storeKey, repo.db.raw.name);
  for (const id of mixed ? [BOX2] : [BOX, BOX2]) f.remotes.get(id)!.global.db.prepare("DELETE FROM projects").run();
  const keys = [excluded.worktree.storeKey, repo.storeKey];
  const hubStores = keys.map(key => f.stores.openStore(key).db);
  const admittedStore = f.remotes.get(BOX)!.worktree;
  if (mixed) {
    admittedStore.db.prepare("UPDATE roam_meta SET store_key=?").run(keys[0]);
    admittedStore.storeKey = keys[0];
  }
  install(globalDb, pin(globalDb));
  for (const remote of f.remotes.values()) install(remote.global.db, pin(globalDb));
  for (const [i, remote] of [excluded.worktree.db, repo.db].entries()) {
    install(hubStores[i], pin(hubStores[i]));
    install(remote, pin(hubStores[i]));
  }
  if (mixed) install(admittedStore.db, pin(hubStores[0]));
  const holders = [pin(globalDb), ...[...f.remotes.values()].map(remote => pin(remote.global.db)),
    ...hubStores.map(pin), pin(excluded.worktree.db), pin(repo.db), ...(mixed ? [pin(admittedStore.db)] : [])]
    .sort((a, b) => canonicalScopedJson([a.key, a.machine]).localeCompare(canonicalScopedJson([b.key, b.machine])));
  globalDb.raw.transaction(() => putPlan(globalDb, { hub: HUB, digest: generation, holders })).immediate();

  const dir = join(f.global.root, "roam");
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  const policy = { version: 1, hubMachineId: HUB,
    peers: f.peers.filter(peer => admitted.includes(peer.machineId)).map(peer => ({ peer, coreId: `core-${peer.machineId}` })) };
  const declaration = { enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB, peers: f.peers, coreUnit: "core",
    peerPolicySha256: createHash("sha256").update(JSON.stringify(policy)).digest("hex") };
  for (const [name, data] of [["machine.json", { machineId: HUB }], ["config.json", declaration], ["peer-policy.json", policy]] as const)
    writeFileSync(join(dir, name), JSON.stringify(data), { mode: 0o600 });
  const config = readLocalIdentity(f.global.root);
  const resolved = vi.spyOn(f.transport, "resolve");
  const service = createSync({ ...f, config, globalDb, stagingRoot: f.root });
  return { f, config, globalDb, excluded, repo, hubStores, keys, resolved, service };
}

it.each(["all", "one", "none"] as const)("reports each unproved store when %s admitted peers sync", async target => {
  const { f, globalDb, excluded, repo, keys, resolved, service } = excludedStores(target === "none" ? [] : [BOX, BOX2]);
  for (const id of [BOX, BOX2]) expect(listStoreKeys(f.remotes.get(id)!.global.db)).toEqual(["global"]);
  expect(listStoreKeys(globalDb)).toEqual(expect.arrayContaining(keys));
  expect(listStoreKeys(excluded.global.db).sort()).toEqual(["global", ...keys].sort());
  const outcomes = await service.sync(target === "one" ? BOX : undefined);
  for (const key of keys) {
    expect(readAck(globalDb, key, HUB)).toBeUndefined();
    expect(readAck(globalDb, key, BOX3)).toBeUndefined();
  }
  expect(readAck(repo.db, repo.storeKey, BOX3)).toBeUndefined();
  expect(new Set(resolved.mock.calls.map(([peer]) => peer.machineId)))
    .toEqual(new Set(target === "none" ? [] : [BOX, BOX2]));
  expect(f.calls.every(call => !keys.includes(call.operation.args.storeKey as typeof keys[number]))).toBe(true);
  if (target === "all") for (const id of [BOX, BOX2]) {
    expect(loadPeerState(globalDb, id, f.config.limits.targetBatchBytes).observation?.lastSyncAt).toBe(f.clock.now());
  }
  const failed = (rows: typeof outcomes) => rows.filter(row => row.code !== 0).map(row => row.reason).sort();
  const expected = keys.map(key => `Ledger holder unavailable (${key})`).sort();
  if (target === "one") {
    expect(failed(outcomes)).toEqual([]);
    expect(summarizeSync(outcomes).code).toBe(0);
    const full = await service.sync();
    expect(failed(full)).toEqual(expected);
    expect(full.filter(row => row.code !== 0).map(row => row.operationId)).toEqual(["", ""]);
  } else {
    expect(summarizeSync(outcomes).code).not.toBe(0);
    expect(failed(outcomes)).toEqual(expected);
    expect(outcomes.filter(row => row.code !== 0).map(row => row.operationId)).toEqual(["", ""]);
  }
});

it("keeps targeted results clean when a full sync joins the same round", async () => {
  const { keys, service } = excludedStores([BOX, BOX2]);
  const [targeted, full] = await Promise.all([service.sync(BOX), service.sync()]);
  expect(targeted.filter(row => row.code)).toEqual([]);
  expect(full.filter(row => row.code).map(row => row.reason).sort())
    .toEqual(keys.map(key => `Ledger holder unavailable (${key})`).sort());
});

it("reports a mixed store to its admitted holder and once in a full sync", async () => {
  const { f, globalDb, keys, service } = excludedStores([BOX, BOX2], true);
  expect(listStoreKeys(f.remotes.get(BOX)!.global.db).sort()).toEqual(["global", keys[0]].sort());
  expect(listStoreKeys(f.remotes.get(BOX2)!.global.db)).toEqual(["global"]);
  const failed = (rows: Awaited<ReturnType<typeof service.sync>>) => rows.filter(row => row.code !== 0);
  expect(failed(await service.sync(BOX))).toMatchObject([{ code: 1, reason: "Ledger holder unavailable", operationId: BOX }]);
  expect(failed(await service.sync(BOX2))).toEqual([]);
  const full = failed(await service.sync());
  expect(full.map(row => row.reason).sort()).toEqual(keys.map(key => `Ledger holder unavailable (${key})`).sort());
  expect(full.map(row => row.operationId)).toEqual(["", ""]);
  for (const key of keys) expect(readAck(globalDb, key, HUB)).toBeUndefined();
});

it("waits for the hub-only proof round when the hub stops", async () => {
  const { globalDb, keys, service } = excludedStores([]);
  const plan = readPlan(globalDb);
  put(globalDb, ["plan"], { ...plan, holders: plan.holders.filter(holder => holder.key === "global" || holder.machine === HUB) });
  const round = service.sync();
  service.stop();
  try {
    await service.drain();
    for (const key of keys) expect(readAck(globalDb, key, HUB)).toMatchObject({ entries: [] });
    expect((await round).filter(row => row.code)).toEqual([]);
  } finally { await round; }
});

it("sets home on an admitted box while a full sync reports excluded stores", async () => {
  const { f, config, globalDb, keys, service } = excludedStores([BOX, BOX2]);
  expect(listStoreKeys(f.remotes.get(BOX)!.global.db)).toEqual(["global"]);
  const id = "session-1" as SessionId;
  let home: RelocateHome = { sessionId: id, machineId: HUB, epoch: 1, state: "running", destination: null, moveId: null, updatedAt: 1 };
  const homes: HomeStore = {
    read: async () => home, list: async () => [home], initialize: async () => { throw new Error("unexpected initialization"); },
    compareAndSwap: async (_expected, next) => { home = next; return { kind: "applied", home }; },
  };
  const calls: string[] = [];
  const transport: Transport = { ...f.transport, async exec(peer, _argv, options) {
    expect(peer.machineId).toBe(BOX);
    const request = JSON.parse(options.stdin!.toString());
    calls.push(request.kind);
    if (request.kind === "activate") return Buffer.from(JSON.stringify({ ok: true, value: { version: 1 } }));
    if (request.kind === "home") return Buffer.from(JSON.stringify({ ok: true, value: { version: 1, home } }));
    throw new Error("Unexpected control request");
  } };
  const git = { journal: f.journal, limits: config.limits, scratch: f.root, worktreeCommand: null,
    async run(): Promise<never> { throw new Error("Unexpected git"); } };
  const options: RelocateAdapterOptions = { root: f.global.root, config, globalDb, homes, journal: f.journal, sync: service,
    transport, clock: f.clock, git, limits: config.limits,
    workspaceImport: { ...git, resolveCommonRepository: async () => null, lastExportedSnapshot: async () => null,
      verifiedArtifactPath: async () => null } };
  const adapters = createRelocateAdapters(options);
  onTestFinished(() => adapters.dispose());
  const placement: SessionPlacement = { sessionId: id, machineId: BOX, repoKey: "repo", workspaceId: "workspace",
    repository: "/copy", cwd: "/copy", file: "/copy/session.jsonl", stores: [], historyMachine: HUB };
  const ports = { ...adapters.setHome, homes, verifyLedger: async () => ({ ok: true as const, value: undefined }),
    withSession: async <T>(_id: SessionId, run: () => Promise<T>) => run(),
    locate: async () => ({ ok: true as const, value: placement }) };
  const result = await setHome({ sessionId: id, destinationMachine: BOX, force: true,
    confirmation: `reassign ${id} to ${BOX}; source will not run` }, ports);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { machineId: BOX, epoch: 2, state: "running" } });
  expect(calls).toEqual(["activate", "home"]);
  for (const key of keys) expect(readAck(globalDb, key, HUB)).toBeUndefined();
  expect((await service.sync()).filter(row => row.code).map(row => row.reason).sort())
    .toEqual(keys.map(key => `Ledger holder unavailable (${key})`).sort());
});

it("proves hub-only stores without dispatching to any peer", async () => {
  const { globalDb, keys, resolved, service } = excludedStores([]);
  const plan = readPlan(globalDb);
  put(globalDb, ["plan"], { ...plan, holders: plan.holders.filter(holder => holder.key === "global" || holder.machine === HUB) });
  const outcomes = await service.sync();
  expect(outcomes.filter(result => result.code)).toEqual([]);
  for (const key of keys) expect(readAck(globalDb, key, HUB)).toMatchObject({ entries: [] });
  expect(resolved).not.toHaveBeenCalled();
});

function proofResult(root: string, operation: string): string | null {
  const journal = openDb(join(root, "roam", "journal.db"));
  try {
    return (journal.prepare("SELECT result_json FROM roam_operations WHERE operation_id=?").get(operation) as { result_json: string | null }).result_json;
  } finally { journal.close(); }
}

// Model a completion written by the previous version, including both copies.
function saveLegacyProof(root: string, operation: string, value: unknown): void {
  const journal = openDb(join(root, "roam", "journal.db"));
  try {
    const result = canonicalScopedJson({ value });
    journal.raw.transaction(() => {
      journal.prepare("UPDATE roam_operations SET result_json=? WHERE operation_id=?").run(result, operation);
      journal.prepare("UPDATE roam_operation_actions SET result_json=? WHERE operation_id=? AND action='done'").run(result, operation);
    }).immediate();
  } finally { journal.close(); }
}

it.each(["hub", "box"] as const)("keeps the %s proof completion small while returning the verified reply", async side => {
  const { f, db, box, key, receiver, sender, step, sync } = fixture();
  const value = completion(receiver, "proof-home"); home(db, value);
  const request: ProofStep = { ...step(), kind: "verify", results: [value], cuts: [cut(sender)] };
  const reply = await sync().exchangeSeed(f.peers[0], key, request);
  expect(reply).toMatchObject({ kind: "verify", ack: { entries: [{ root: value.root, kind: "verified" }] } });
  const journal = side === "hub" ? f.journal : box.ports.journal;
  const root = side === "hub" ? f.global.root : box.global.root;
  expect(journal.read(request.operation)).toEqual([{ action: "done", result: {} }]);
  expect(proofResult(root, request.operation)).toBe("{}");
});

it.each(["hub", "box"] as const)("retries a lost reply with a legacy %s record beside a compact record", async legacy => {
  const { f, db, box, key, receiver, sender, step, op, sync } = fixture();
  const value = completion(receiver, "proof-home"); home(db, value);
  const request: ProofStep = { ...step(), kind: "verify", results: [value], cuts: [cut(sender)] };
  const service = sync();
  const verify = () => service.exchangeSeed(f.peers[0], key, request);
  let original: unknown;
  f.replyHook((_peer, operation, bytes) => {
    if (operation.id !== request.operation || original !== undefined) return bytes;
    original = JSON.parse(bytes.toString()).value;
    return Buffer.from("lost");
  });
  await expect(verify()).rejects.toThrow();
  expect(f.journal.begin(op(request)).kind).toBe("pending");
  expect(box.ports.journal.read(request.operation).at(-1)).toEqual({ action: "done", result: {} });
  if (legacy === "box") saveLegacyProof(box.global.root, request.operation, original);
  f.replyHook(null);
  const reply = await verify();
  expect(reply).toMatchObject({ kind: "verify", ack: { entries: [{ root: value.root, kind: "verified" }] } });
  if (legacy === "hub") saveLegacyProof(f.global.root, request.operation, original);
  const expectedOld = canonicalScopedJson({ value: original });
  expect(proofResult(f.global.root, request.operation)).toBe(legacy === "hub" ? expectedOld : "{}");
  expect(proofResult(box.global.root, request.operation)).toBe(legacy === "box" ? expectedOld : "{}");
  await expect(verify()).resolves.toEqual(reply);
  expect(proofResult(f.global.root, request.operation)).toBe(legacy === "hub" ? expectedOld : "{}");
  expect(proofResult(box.global.root, request.operation)).toBe(legacy === "box" ? expectedOld : "{}");
  const changed: ProofStep = { ...step(), operation: request.operation };
  const fresh = { ...changed, operation: randomUUID() };
  await expect(service.exchangeSeed(f.peers[0], key, fresh)).resolves.toMatchObject({ kind: "expect" });
  expect(f.journal.read(fresh.operation)).toEqual([{ action: "done", result: {} }]);
  expect(box.ports.journal.read(fresh.operation)).toEqual([{ action: "done", result: {} }]);
  expect(proofResult(legacy === "hub" ? f.global.root : box.global.root, request.operation)).toBe(expectedOld);
  await expect(service.exchangeSeed(f.peers[0], key, changed)).rejects.toThrow(/different arguments/i);
  expect((await handleAgentOperation(op(changed), box.ports)).code).not.toBe(0);
  put(box.global.db, ["store"], { ...readUpgrade(box.global.db), binding: { ...readBinding(box.global.db), generation: sha("replacement") } });
  await expect(verify()).rejects.toThrow();
});

it.each(["compact", "legacy"] as const)("recomputes a proof reply with %s journal records", async format => {
  const { f, db, box, key, receiver, step, sync } = fixture();
  const first = completion(receiver, "first"); home(db, first);
  const request = step(), service = sync();
  const exchange = () => service.exchangeSeed(f.peers[0], key, request);
  const oldReply = await exchange();
  expect(oldReply).toMatchObject({ kind: "expect", homes: [first] });
  if (format === "legacy") {
    saveLegacyProof(f.global.root, request.operation, oldReply);
    saveLegacyProof(box.global.root, request.operation, oldReply);
  }
  const saved = format === "legacy" ? canonicalScopedJson({ value: oldReply }) : "{}";
  const second = completion(receiver, "second"); home(db, second);
  await expect(exchange()).resolves.toMatchObject({ kind: "expect", homes: [first, second] });
  expect(proofResult(f.global.root, request.operation)).toBe(saved);
  expect(proofResult(box.global.root, request.operation)).toBe(saved);
});

it("requires fresh capability and revocation checks before an offer", async () => {
  const { f, globalDb, key, step } = fixture();
  const revocationDb = openDb(join(f.global.root, "roam", "journal.db"));
  onTestFinished(() => revocationDb.close());
  const service = createSync({ ...f, globalDb, revocationDb, stagingRoot: f.root });
  const exchange = () => service.exchangeSeed(f.peers[0], key, step());
  expect(typeof service.exchangeSeed).toBe("function");
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "inventory") return bytes;
    const reply = JSON.parse(bytes.toString()); reply.value.ledgerProofV1 = 2;
    return Buffer.from(JSON.stringify(reply));
  });
  await expect(exchange()).rejects.toThrow();
  expect(f.calls.map(c => c.operation.kind)).toEqual(["inventory"]);
  f.replyHook(null);
  await expect(exchange()).resolves.toMatchObject({ kind: "expect", homes: [] });
  revokeMachine(revocationDb, BOX);
  await expect(exchange()).rejects.toThrow();
  expect(f.calls.filter(c => c.operation.kind === "ledger-proof")).toHaveLength(1);
});

function waiting(db: Db, value: Completion) {
  const { root, project, input, home, history, epoch } = value;
  put(db, ["root", home.key, root], { kind: "waiting", origin: { root, project, input, home, history, epoch }, expected: null });
}
function home(db: Db, value: Completion) {
  const globalDb = globals.get(db)!;
  globalDb.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state)
    VALUES (?,?,1,1,'running') ON CONFLICT(session_id) DO NOTHING`).run(value.root, value.home.machine);
  value.history = homeHistory(globalDb, HUB, value.root);
  const { result: _, ...body } = value;
  value.result = sha(canonicalScopedJson(body));
  const mapping = Array.from({ length: value.count }, (_, i) => ({ id: i + 1, session: value.root, uuid: `todo-${i}`,
    digest: value.input, instance: value.home.instance, workId: `work-${i}`, number: i + 1 }));
  put(db, ["root", value.home.key, value.root], { kind: "home", value, mapping });
}
function proof(op: Operation) { return op.kind === "ledger-proof" ? op.args.step as unknown as ProofStep : undefined; }
function pair() {
  const base = fixture([BOX, BOX2]);
  const { f, key, globalDb, sender, plan } = base;
  const second = f.remotes.get(BOX2)!;
  second.worktree.db.prepare("UPDATE roam_meta SET store_key=?").run(key);
  const other = second.worktree.db;
  install(second.global.db, pin(globalDb)); install(other, sender);
  put(globalDb, ["plan"], { ...plan, holders: [...plan.holders.slice(0, 2), pin(second.global.db), ...plan.holders.slice(2), pin(other)] });
  return { ...base, other };
}

function independent() {
  const base = fixture([BOX, BOX2, BOX3], true);
  const { f, globalDb } = base;
  const ids = [BOX, BOX2, BOX3];
  const remotes = ids.map(id => f.remotes.get(id)!);
  const hubs = remotes.map(remote => f.stores.openStore(remote.worktree.storeKey).db);
  install(globalDb, pin(globalDb));
  for (const remote of remotes) install(remote.global.db, pin(globalDb));
  hubs.forEach(db => { globals.set(db, globalDb); install(db, pin(db)); });
  remotes.forEach((remote, i) => { globals.set(remote.worktree.db, globalDb); install(remote.worktree.db, pin(hubs[i])); });
  const holders = [pin(globalDb), ...remotes.map(remote => pin(remote.global.db)), ...hubs.map(pin),
    ...remotes.map(remote => pin(remote.worktree.db))]
    .sort((a, b) => canonicalScopedJson([a.key, a.machine]).localeCompare(canonicalScopedJson([b.key, b.machine])));
  globalDb.raw.transaction(() => putPlan(globalDb, { hub: HUB, digest: generation, holders })).immediate();
  return { ...base, remotes, hubs, keys: remotes.map(remote => remote.worktree.storeKey) };
}

function crowded() {
  const base = fixture([BOX, BOX2], true);
  const { f, globalDb } = base;
  const boxes = [BOX, BOX2].map(id => f.remotes.get(id)!);
  const keys = [0, 1, 2, 3].map(i => `worktree:fixture-repo:shared-${i}` as const);
  const hubs = keys.map(key => f.stores.openStore(key).db);
  install(globalDb, pin(globalDb));
  for (const box of boxes) {
    install(box.global.db, pin(globalDb));
    box.global.db.prepare("DELETE FROM projects").run();
  }
  const holders: Pin[] = [pin(globalDb), ...boxes.map(box => pin(box.global.db))];
  for (const [index, key] of keys.entries()) {
    const hub = hubs[index];
    globals.set(hub, globalDb); install(hub, pin(hub)); holders.push(pin(hub));
    for (const [i, box] of boxes.entries()) {
      const replica = createReplica("worktree", [BOX, BOX2][i]);
      onTestFinished(() => replica.close());
      replica.db.prepare("UPDATE roam_meta SET store_key=?").run(key);
      box.global.db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)")
        .run(key, replica.root, replica.db.raw.name);
      globals.set(replica.db, globalDb); install(replica.db, pin(hub)); holders.push(pin(replica.db));
    }
  }
  holders.sort((a, b) => canonicalScopedJson([a.key, a.machine]).localeCompare(canonicalScopedJson([b.key, b.machine])));
  globalDb.raw.transaction(() => putPlan(globalDb, { hub: HUB, digest: generation, holders })).immediate();
  return { ...base, keys };
}

it.each([1, 2, 4])("serializes several stores on each peer at limit %i", async limit => {
  const { f, keys, globalDb, sync } = crowded();
  f.config.limits.peerConcurrency = limit;
  const service = sync(); onTestFinished(() => service.stop());
  const active = new Map<string, number>();
  let peerPeak = 0;
  f.hook(async peer => {
    const count = (active.get(peer.machineId) ?? 0) + 1;
    active.set(peer.machineId, count); peerPeak = Math.max(peerPeak, count);
    await Promise.resolve();
  });
  f.replyHook((peer, _op, bytes) => { active.set(peer.machineId, active.get(peer.machineId)! - 1); return bytes; });
  expect((await service.sync()).filter(row => row.code)).toEqual([]);
  for (const key of keys) for (const id of [HUB, BOX, BOX2]) expect(readAck(globalDb, key, id)).toMatchObject({ manifest });
  expect(peerPeak).toBe(1);
  expect([...active.values()]).toEqual([0, 0]);
});

it.each(["global pull", "global push", "planned proof"] as const)("overlaps %s up to the peer limit", async stage => {
  for (const limit of [1, 2, 3]) {
    const { f, sync } = independent();
    f.config.limits.peerConcurrency = limit;
    const service = sync();
    onTestFinished(() => service.stop());
    const selected = new Set<string>(), seen = new Set<string>(), activePeers = new Map<string, number>();
    let peak = 0, peerPeak = 0;
    f.hook((peer, op) => {
      const active = (activePeers.get(peer.machineId) ?? 0) + 1;
      activePeers.set(peer.machineId, active); peerPeak = Math.max(peerPeak, active);
      const candidate = stage === "global pull" ? op.kind === "inventory" && op.args.storeKey === "global"
        : stage === "global push" ? op.kind === "cursor" && op.args.storeKey === "global"
        : op.kind === "inventory" && op.args.storeKey !== "global";
      if (candidate && !seen.has(peer.machineId)) {
        seen.add(peer.machineId); selected.add(op.id); peak = Math.max(peak, selected.size);
      }
    });
    f.replyHook((peer, op, bytes) => {
      activePeers.set(peer.machineId, activePeers.get(peer.machineId)! - 1);
      selected.delete(op.id);
      return bytes;
    });
    expect((await service.sync()).filter(row => row.code)).toEqual([]);
    expect(seen.size).toBe(3);
    expect(peak).toBe(limit);
    expect(peerPeak).toBe(1);
    expect([...activePeers.values()]).toEqual([0, 0, 0]);
    expect(selected.size).toBe(0);
  }
});

it("waits for a blocked sibling when a holder loses its verify reply", async () => {
  const { f, globalDb, remotes, hubs, keys, sync } = independent();
  const service = sync();
  let release!: () => void, entered!: () => void, lostReply!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const replyLost = new Promise<void>(resolve => { lostReply = resolve; });
  onTestFinished(async () => { release(); await service.drain(); service.stop(); });
  const value = completion(pin(remotes[0].worktree.db), "failed-home");
  home(remotes[0].worktree.db, value); waiting(hubs[0], value);
  let lost = false;
  f.replyHook((peer, op, bytes) => {
    if (peer.machineId === BOX && op.args.storeKey === keys[0] && proof(op)?.kind === "verify") {
      lost = true; lostReply(); return Buffer.from("lost");
    }
    return bytes;
  });
  f.hook((peer, op) => {
    if (peer.machineId === BOX2 && op.args.storeKey === keys[1] && proof(op)?.kind === "verify") {
      entered(); return blocked;
    }
  });
  let settled = false;
  const full = service.sync().then(result => { settled = true; return result; });
  await Promise.all([reached, replyLost]);
  const target = service.sync(BOX);
  expect(settled).toBe(false);
  release();
  const [results, affected] = await Promise.all([full, target]);
  expect(lost).toBe(true);
  expect(results.filter(row => row.code)).toHaveLength(1);
  expect(affected.some(row => row.code !== 0)).toBe(true);
  expect(readRelease(globalDb, keys[0], value.root)).toBeUndefined();
  expect(f.calls.some(call => call.operation.args.storeKey === keys[0] && proof(call.operation)?.kind === "release")).toBe(false);
  expect(readAck(globalDb, keys[1], BOX2)).toMatchObject({ manifest, generation });
});

it("refuses a changed holder stream while its work is queued", async () => {
  const { f, remotes, globalDb, keys, sync } = independent();
  f.config.limits.peerConcurrency = 1;
  const service = sync();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  onTestFinished(async () => { release(); await service.drain(); service.stop(); });
  let held = false;
  f.hook((peer, op) => {
    if (!held && peer.machineId === BOX && op.args.storeKey === keys[0] && op.kind === "inventory") {
      held = true; entered(); return blocked;
    }
  });
  const running = service.sync();
  await reached;
  remotes[1].worktree.db.prepare("UPDATE roam_meta SET stream_id=?").run("00000000-0000-4000-8000-000000000099");
  release();
  const results = await running;
  expect(results.some(row => row.code !== 0 && row.storeKey === keys[1])).toBe(true);
  expect(readAck(globalDb, keys[1], BOX2)).toBeUndefined();
  expect(readAck(globalDb, keys[2], BOX3)).toMatchObject({ manifest, generation });
});

it("lets a queued move run before the next planned exchange and drains both", async () => {
  const { f, keys, sync } = independent();
  const service = sync();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  onTestFinished(async () => { release(); await service.drain(); service.stop(); });
  const order: string[] = [];
  let held = false;
  f.hook((peer, op) => {
    if (peer.machineId !== BOX) return;
    if (!held && op.args.storeKey === keys[0] && op.kind === "inventory") {
      held = true; order.push("active"); entered(); return blocked;
    }
    if (held && op.args.storeKey === "global" && op.kind === "inventory") order.push("move");
    if (held && op.args.storeKey === keys[0] && op.kind === "cursor") order.push("next");
  });
  const running = service.sync();
  await reached;
  const move = service.syncGlobal(f.peers[0]);
  let drained = false;
  const drain = service.drain().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  release();
  await move;
  expect((await running).filter(row => row.code)).toEqual([]);
  await drain;
  expect(order.indexOf("active")).toBeLessThan(order.indexOf("move"));
  expect(order.indexOf("move")).toBeLessThan(order.indexOf("next"));
  expect(drained).toBe(true);
});

it("discovers a final row after a caller joins an unfinished quiet round", async () => {
  const { f, key, project, sync } = pair();
  const service = sync();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  onTestFinished(async () => { release(); await service.drain(); service.stop(); });
  let held = false;
  f.hook((peer, op) => {
    if (!held && peer.machineId === BOX2 && op.args.storeKey === key && proof(op)?.kind === "verify") {
      held = true; entered(); return blocked;
    }
  });
  const running = service.sync();
  await reached;
  const joined = service.sync();
  f.seed(BOX, "last-writer");
  release();
  expect(await running).toEqual([]);
  expect(await joined).toEqual([]);
  const next = await service.sync();
  expect(next.filter(row => row.code)).toEqual([]);
  expect(next.some(row => row.reason === "pulled")).toBe(true);
  expect(project.prepare("SELECT name FROM sessions WHERE id='last-writer'").get()).toEqual({ name: "portable" });
});

it("attributes a failed follow-up pull only to its peer and continues with later peers", async () => {
  const { f, key, globalDb, sender, plan, sync } = fixture([BOX, BOX2, BOX3]);
  const holders = [...plan.holders];
  for (const id of [BOX2, BOX3]) {
    const box = f.remotes.get(id)!;
    box.worktree.db.prepare("UPDATE roam_meta SET store_key=?").run(key);
    box.worktree.storeKey = key;
    install(box.global.db, pin(globalDb)); install(box.worktree.db, sender);
    holders.push(pin(box.global.db), pin(box.worktree.db));
  }
  holders.sort((a, b) => canonicalScopedJson([a.key, a.machine]).localeCompare(canonicalScopedJson([b.key, b.machine])));
  put(globalDb, ["plan"], { ...plan, holders });
  const service = sync(); onTestFinished(() => service.stop());
  f.seed(BOX, "source-row");
  let verified = false, failed = false, laterPull = false;
  f.replyHook((peer, op, bytes) => {
    if (peer.machineId === BOX3 && op.args.storeKey === key && proof(op)?.kind === "verify") verified = true;
    return bytes;
  });
  f.hook((peer, op) => {
    if (!verified || op.args.storeKey !== key || op.kind !== "inventory") return;
    if (peer.machineId === BOX2) { failed = true; throw Object.assign(new Error("unavailable"), { code: "unavailable" }); }
    if (peer.machineId === BOX3) laterPull = true;
  });
  const [whole, healthy, affected, later] = await Promise.all([
    service.sync(), service.sync(BOX), service.sync(BOX2), service.sync(BOX3),
  ]);
  expect(failed).toBe(true);
  expect(whole.some(row => row.code !== 0)).toBe(true);
  expect(whole).not.toEqual([]);
  expect(healthy.filter(row => row.code)).toEqual([]);
  expect(affected.some(row => row.code !== 0)).toBe(true);
  expect(later.filter(row => row.code)).toEqual([]);
  expect(laterPull).toBe(true);
  const head = f.remotes.get(BOX3)!.stores.head(key);
  expect(f.stores.cursor(key, BOX3, head.stream)).toBe(head.through);
  for (const id of [BOX, BOX2, BOX3]) expect(readAck(globalDb, key, id)).toMatchObject({ manifest });
  for (const id of [BOX, BOX3]) expect(loadPeerState(globalDb, id, f.config.limits.targetBatchBytes)).toMatchObject({
    failures: 0, observation: { lastSyncAt: 1_000_000 },
  });
  expect(loadPeerState(globalDb, BOX2, f.config.limits.targetBatchBytes).failures).toBe(1);
});

it("pulls a planned push echo before the round finishes", async () => {
  const { f, key, other, sync } = pair();
  const service = sync();
  onTestFinished(() => service.stop());
  f.seed(BOX, "source-row");
  const first = await service.sync();
  expect(first.filter(row => row.code)).toEqual([]);
  expect(first.some(row => row.reason === "pushed")).toBe(true);
  const head = f.remotes.get(BOX2)!.stores.head(key);
  expect(other.prepare("SELECT name FROM sessions WHERE id='source-row'").get()).toEqual({ name: "portable" });
  expect(f.stores.cursor(key, BOX2, head.stream)).toBe(head.through);
  expect(await service.sync()).toEqual([]);
  const offset = f.calls.length;
  expect(await service.sync()).toEqual([]);
  expect(f.calls.slice(offset).filter(call => call.operation.kind === "inventory" && call.operation.args.storeKey === key)).toHaveLength(4);
});

it("forwards a new original row mixed with a planned push echo", async () => {
  const { f, key, db, project, sync } = pair();
  const service = sync();
  onTestFinished(() => service.stop());
  f.seed(BOX, "source-row");
  f.remotes.get(BOX2)!.worktree.storeKey = key;
  let verified = false, added = false;
  f.hook((peer, op) => {
    if (peer.machineId === BOX2 && op.args.storeKey === key && verified && !added && op.kind === "inventory") {
      added = true; f.seed(BOX2, "late-original");
    }
  });
  f.replyHook((peer, op, bytes) => {
    if (peer.machineId === BOX2 && op.args.storeKey === key && proof(op)?.kind === "verify") verified = true;
    return bytes;
  });
  expect((await service.sync()).filter(row => row.code)).toEqual([]);
  expect(added).toBe(true);
  expect(project.prepare("SELECT name FROM sessions WHERE id='late-original'").get()).toEqual({ name: "portable" });
  expect((await service.sync()).filter(row => row.code)).toEqual([]);
  expect(db.prepare("SELECT name FROM sessions WHERE id='late-original'").get()).toEqual({ name: "portable" });
});

it("keeps a lost follow-up export pending and reconciles it on the next round", async () => {
  const { f, key, sync } = pair();
  const service = sync();
  onTestFinished(() => service.stop());
  f.seed(BOX, "source-row");
  let verified = false, lost = false;
  f.replyHook((peer, op, bytes) => {
    if (peer.machineId === BOX2 && op.args.storeKey === key && proof(op)?.kind === "verify") verified = true;
    if (verified && !lost && peer.machineId === BOX2 && op.args.storeKey === key && op.kind === "export") {
      lost = true; return Buffer.from("lost");
    }
    return bytes;
  });
  const first = await service.sync();
  expect(lost).toBe(true);
  expect(first.filter(row => row.code)).toHaveLength(1);
  const pending = loadPeerState(f.global.db, BOX2, f.config.limits.targetBatchBytes).pending[`pull:${key}`];
  expect(pending?.id).toBeTruthy();
  f.replyHook(null);
  expect((await service.sync()).filter(row => row.code)).toEqual([]);
  expect(loadPeerState(f.global.db, BOX2, f.config.limits.targetBatchBytes).pending[`pull:${key}`]).toBeUndefined();
  const head = f.remotes.get(BOX2)!.stores.head(key);
  expect(f.stores.cursor(key, BOX2, head.stream)).toBe(head.through);
});

it("box home and second box: commits hub readback before forwarding and releases only the home", async () => {
  const { f, db, project, other, globalDb, key, receiver, sync } = pair();
  const value = completion(receiver, "box-home");
  home(db, value); waiting(project, value); waiting(other, value);
  const observations: string[] = [];
  f.hook((peer, op) => {
    const request = proof(op);
    if (request?.kind === "expect" && peer.machineId === BOX2 && request.results.length && readAck(project, key, HUB))
      observations.push("hub verified");
    if (request?.kind === "release" && readRelease(globalDb, key, value.root)) observations.push("decision saved");
  });
  expect((await sync().sync()).filter(r => r.code)).toEqual([]);
  expect(observations).toEqual(["hub verified", "decision saved"]);
  for (const machine of [HUB, BOX, BOX2]) expect(readAck(globalDb, key, machine)!.entries)
    .toEqual([{ root: value.root, result: value.result, kind: "verified", rows: sha("[]") }]);
  const decision = assertReleased(globalDb, key, value.root);
  expect(readRelease(db, key, value.root)).toEqual(decision);
  expect(f.calls.filter(c => proof(c.operation)?.kind === "release").map(c => c.machine)).toEqual([BOX]);
  expect(readRelease(other, key, value.root)).toBeUndefined();
});

it("missing holder blocks release even with an earlier successful inventory", async () => {
  const { f, db, project, other, globalDb, key, receiver, sync } = pair();
  const value = completion(receiver, "box-home");
  home(db, value); waiting(project, value); waiting(other, value);
  f.unavailable.add(BOX2);
  const service = sync();
  await service.sync();
  expect(() => assertReleased(globalDb, key, value.root)).toThrow();
  expect(f.calls.some(c => proof(c.operation)?.kind === "release")).toBe(false);
  f.unavailable.clear();
  await service.sync();
  expect(readRelease(db, key, value.root)).toMatchObject({ result: value.result });
});

it("hub home counts once and releases a healthy sibling despite a held entry", async () => {
  const { f, db, project, globalDb, key, sender, sync } = fixture();
  for (const root of ["a", "b"]) {
    const value = completion(sender, root); home(project, value); waiting(db, value);
    if (root === "b") conflict(db, value);
  }
  await sync().sync();
  expect(readRelease(project, key, "a")).toMatchObject({ root: "a", generation });
  expect(() => assertReleased(globalDb, key, "b")).toThrow();
  expect(f.calls.some(c => proof(c.operation)?.kind === "release")).toBe(false);
  expect(f.calls.filter(c => proof(c.operation)?.kind === "verify").map(c => c.operation.args.storeKey).sort())
    .toEqual(["global", key].sort());
});

it("rejects wrong directional cuts, forged receipts and stale journal identities", async () => {
  const { f, db, sender, receiver, step, key, sync, project } = fixture();
  const value = completion(receiver, "a"); home(db, value); waiting(project, value);
  const service = sync();
  const request: ProofStep = { ...step(), kind: "verify", results: [value], cuts: [cut(sender)] };
  const verify = (s: ProofStep) => service.exchangeSeed(f.peers[0], key, s);
  await expect(verify({ ...request, cuts: [cut(receiver)] })).rejects.toThrow();
  await expect(verify(request)).resolves.toMatchObject({ kind: "verify", ack: { receiver: readScopedStoreIdentity(db) } });
  f.replyHook((_peer, op, bytes) => {
    if (proof(op)?.kind !== "verify") return bytes;
    const reply = JSON.parse(bytes.toString()); reply.value.ack.entries[0].rows = sha("different");
    return Buffer.from(JSON.stringify(reply));
  });
  await expect(verify({ ...request, operation: randomUUID() })).rejects.toThrow();
  f.replyHook(null);
  put(db, ["store"], { ...readUpgrade(db), binding: { ...readBinding(db), generation: sha("replacement") } });
  await expect(verify(request)).rejects.toThrow();
});

it.each(["old proof", "changed roots", "wrong file"])(
  "keeps legacy seeding separate from absent-root authority with %s", damage => {
    const { f, db, key } = fixture();
    const proof = readUpgrade(db);
    if (!("manifest" in proof)) throw new Error("Expected upgraded store");
    put(db, ["store"], damage === "old proof" ? proof : {
      ...proof, sessions: [], ...(damage === "wrong file" ? { instance: sha("other file") } : { roots: sha("different roots") }),
    });
    expect(() => readRoot(db, key, "ordinary")).toThrow();
    f.seed(BOX, "ordinary");
    expect(db.prepare("SELECT name FROM sessions WHERE id='ordinary'").pluck().get()).toBe("portable");
    expect(() => readRoot(db, key, "ordinary")).toThrow();
  });

it("keeps the original path when absence proof appears before the seed transaction", () => {
  const { f, db } = fixture();
  const proof = readUpgrade(db);
  const transaction = db.raw.transaction.bind(db.raw);
  vi.spyOn(db.raw, "transaction").mockImplementationOnce(callback => {
    put(db, ["store"], { ...proof, sessions: [], roots: sha(canonicalScopedJson({ roots: [], sessions: [] })) });
    return transaction(callback);
  });
  f.seed(BOX, "ordinary");
  expect(db.prepare("SELECT name FROM sessions WHERE id='ordinary'").pluck().get()).toBe("portable");
});

it("lost reply and equal heads: returns the committed zero ack without exporting an empty batch", async () => {
  const { f, db, project, key, receiver, sync, globalDb } = fixture();
  const value = completion(receiver, "closed");
  home(db, value); waiting(project, value);
  f.seed(BOX, "ordinary");
  const attempts: string[] = [];
  f.replyHook((_peer, op, bytes) => {
    if (proof(op)?.kind === "verify" && op.args.storeKey === key) {
      attempts.push(op.id);
      if (attempts.length === 1) return Buffer.from("lost");
    }
    return bytes;
  });
  const service = sync();
  // Deliver the real assignment before measuring the equal-head replay.
  await service.syncGlobal(f.peers[0]);
  const first = await service.sync();
  expect(first.some(r => r.code === 3)).toBe(true);
  expect(project.prepare("SELECT name FROM sessions WHERE id='ordinary'").get()).toEqual({ name: "portable" });
  expect(readRelease(globalDb, key, value.root)).toBeUndefined();
  const committed = readAck(db, key, BOX)!;
  expect(committed.entries).toEqual([{ root: value.root, result: value.result, kind: "verified", rows: sha("[]") }]);
  const heads = () => [f.stores.head(key), f.remotes.get(BOX)!.stores.head(key)];
  const before = heads(), offset = f.calls.length, exported = vi.spyOn(f.stores, "export");
  expect((await service.sync()).filter(r => r.code)).toEqual([]);
  expect(new Set(attempts).size).toBe(2);
  expect(readAck(globalDb, key, BOX)).toEqual(committed);
  expect(readRelease(db, key, value.root)).toMatchObject({ root: value.root });
  expect(heads()).toEqual(before);
  expect(f.calls.slice(offset).filter(c => ["import", "export"].includes(c.operation.kind))).toEqual([]);
  expect(exported).not.toHaveBeenCalled();
});

it("accepts the seed writer's hex change IDs in order and rejects duplicates", async () => {
  const { f, db, receiver, step, key, sync } = fixture();
  const ids = [4, 1, 3, 2].map(n => String(n).padStart(32, "0"));
  const value = { ...completion(receiver, "a"), count: 1, through: 4, ids, envelopes: ids.map(sha), rows: sha("one") };
  home(db, value);
  const service = sync();
  await expect(service.exchangeSeed(f.peers[0], key, step())).resolves.toMatchObject({ homes: [{ ids }] });
  home(db, { ...value, ids: [ids[0], ...ids.slice(0, 3)] });
  await expect(service.exchangeSeed(f.peers[0], key, step())).rejects.toThrow();
});

it.each(["sealed", "first", "last", "empty"])("history-required: %s leaves the missing third slot and cursor untouched", async mode => {
  const { f, db, project, key, receiver, sync, globalDb, upgrade } = fixture([BOX], true);
  // Give the receiver a real two-slot receipt before freezing the third slot.
  f.seed(BOX, "portable");
  const service = sync();
  expect((await service.sync()).filter(r => r.code)).toEqual([]);
  expect(f.stores.cursor(key, BOX, receiver.stream)).toBe(2);
  upgrade();
  db.prepare("UPDATE sessions SET name=? WHERE id='portable'").run(mode);
  db.prepare("UPDATE roam_changes SET schema_version=14 WHERE seq<=3").run();
  const value = completion(receiver, "held");
  value.home.through = value.after = value.through = 3;
  if (mode !== "empty") {
    value.count = 1; value.through = 7; value.ids = Array.from({ length: 4 }, () => randomUUID());
    value.envelopes = value.ids.map(sha); value.rows = sha("one");
    for (const id of value.ids) db.prepare("UPDATE sessions SET name=? WHERE id='portable'").run(id);
  }
  expect(f.remotes.get(BOX)!.stores.head(key).through).toBe(value.through);
  put(db, ["store"], { ...readUpgrade(db), cut: value.home });
  home(db, value); waiting(project, value);
  const offset = f.calls.length;
  expect(await service.sync(BOX)).toContainEqual(expect.objectContaining({ code: 1, reason: "history-required" }));
  expect(await service.sync()).toContainEqual(expect.objectContaining({ code: 1, reason: `history-required (${key})` }));
  expect(f.calls.slice(offset).filter(c => c.operation.args.storeKey === key && c.operation.kind === "export")).toEqual([]);
  expect(f.stores.cursor(key, BOX, receiver.stream)).toBe(2);
  expect(readRelease(globalDb, key, value.root)).toBeUndefined();
  expect(readAck(project, key, HUB)).toBeUndefined();
});

it("requires delivery receipts for a nonzero frozen prefix even when the cursor is current", async () => {
  const { f, db, project, globalDb, key, receiver, sync } = fixture();
  f.seed(BOX, "portable");
  const service = sync();
  expect((await service.sync()).filter(r => r.code)).toEqual([]);
  const value = completion(receiver, "closed"); value.home.through = value.after = value.through = 2;
  put(db, ["store"], { ...readUpgrade(db), cut: value.home });
  home(db, value); waiting(project, value);
  expect(f.stores.cursor(key, BOX, receiver.stream)).toBe(2);
  project.prepare("DELETE FROM roam_receipts WHERE peer_machine=?").run(BOX);
  expect(await service.sync()).toContainEqual(expect.objectContaining({ reason: `history-required (${key})` }));
  expect(readRelease(globalDb, key, value.root)).toBeUndefined();
});

it.each([true, false])("a move pulls a store only with the receipts for the cut this hub recorded (receipts kept: %s)", async kept => {
  const { f, db, project, key, receiver, sync } = fixture();
  f.seed(BOX, "portable");
  const service = sync();
  expect((await service.sync()).filter(r => r.code)).toEqual([]);
  const value = completion(receiver, "closed"); value.home.through = value.after = value.through = 2;
  waiting(project, value);
  if (!kept) project.prepare("DELETE FROM roam_receipts WHERE peer_machine=?").run(BOX);
  db.prepare("UPDATE sessions SET name='later' WHERE id='portable'").run();
  // The box itself reports no sealed history. Only the hub's own record knows the cut.
  const move = service.syncMoveCuts(f.peers[0], "pull", [{ key, sender: BOX, streamId: receiver.stream, through: 3 }]);
  if (kept) await move; else await expect(move).rejects.toThrow("history-required");
  expect(f.stores.cursor(key, BOX, receiver.stream)).toBe(kept ? 3 : 2);
});

it("refuses a missed downstream hub cut before zero clearance", async () => {
  const { db, project, globalDb, key, sender, sync } = fixture();
  const value = completion(sender, "closed"); value.home.through = value.after = value.through = 3;
  put(db, ["store"], { ...readUpgrade(db), binding: { generation, hub: HUB, hubCut: value.home } });
  put(project, ["store"], { ...readUpgrade(project), cut: value.home });
  home(project, value); waiting(db, value);
  expect(await sync().sync()).toContainEqual(expect.objectContaining({ reason: `history-required (${key})` }));
  expect(readRelease(globalDb, key, value.root)).toBeUndefined();
  expect(readAck(db, key, BOX)).toBeUndefined();
});

it("keeps ordinary peer observations and gathered evidence on a healthy planned pair", async () => {
  const { f, globalDb, key, sync } = fixture();
  expect((await sync().sync()).filter(r => r.code)).toEqual([]);
  const state = loadPeerState(globalDb, BOX, f.config.limits.targetBatchBytes);
  expect(state.pulled).toBe(true);
  expect(state.gathered).toMatchObject({ global: true, [key]: true });
  expect(state.observation?.lastSyncAt).toBe(f.clock.now());
  expect(state.observation?.cursors.map(c => c.storeKey)).toEqual(["global", key]);
});

it("refuses a changed global pin before contacting the peer", async () => {
  const { f, plan, globalDb, sync } = fixture();
  put(globalDb, ["plan"], { ...plan, holders: plan.holders.map(p => p.machine === HUB && p.key === "global"
    ? { ...p, instance: sha("old") } : p) });
  expect(await sync().sync(BOX)).toMatchObject([{ code: 1 }]);
  expect(f.calls).toEqual([]);
});

it("does not forward held hub results to another holder", async () => {
  const { f, db, project, other, globalDb, key, receiver, sync } = pair();
  const value = completion(receiver, "held");
  home(db, value); waiting(project, value); waiting(other, value);
  conflict(project, value);
  await sync().sync();
  expect(readAck(globalDb, key, HUB)).toMatchObject({ entries: [{ kind: "held" }] });
  expect(f.calls.filter(c => c.machine === BOX2 && proof(c.operation)?.kind === "expect")).toEqual([]);
  expect(readRelease(globalDb, key, value.root)).toBeUndefined();
});

it("rejects an unbound operation field and a changed global generation before journal replay", async () => {
  const { box, op, step } = fixture();
  const request = op(step());
  expect((await handleAgentOperation({ ...request, move: {} } as Operation, box.ports)).code).not.toBe(0);
  expect((await handleAgentOperation(request, box.ports)).code).toBe(0);
  put(box.global.db, ["store"], { ...readUpgrade(box.global.db), binding: { ...readBinding(box.global.db), generation: sha("other") } });
  expect((await handleAgentOperation(request, box.ports)).code).not.toBe(0);
});

function conflict(db: Db, value: Completion) {
  const { key, machine: receiver, instance, stream } = pin(db);
  db.prepare("INSERT INTO roam_ledger_upgrade VALUES (?,?)").run(
    canonicalScopedJson(["conflict", key, receiver, value.root]), canonicalScopedJson({ version: 1, key, receiver,
      instance, stream, generation, root: value.root, result: value.result, rows: value.rows,
      presented: value.result, observed: sha("changed"), reason: "Changed rows" }));
}

it("rechecks a receiver conflict on a release replay even when the journal and receipt say verified", async () => {
  const { f, db, project, key, receiver, step, sync, globalDb } = fixture();
  const value = completion(receiver, "a"); home(db, value); waiting(project, value);
  const service = sync();
  expect((await service.sync()).filter(r => r.code)).toEqual([]);
  const decision = assertReleased(globalDb, key, value.root);
  const offer = step();
  if (offer.kind !== "expect") throw new Error("Expected offer");
  const { results: _results, ...context } = offer;
  const request: ProofStep = { ...context, kind: "release", decisions: [decision] };
  const release = () => service.exchangeSeed(f.peers[0], key, request);
  await expect(release()).resolves.toMatchObject({ kind: "release", roots: [value.root] });
  conflict(db, value);
  await expect(release()).rejects.toThrow();
  expect(readAck(db, key, BOX)!.entries[0].kind).toBe("verified");
});

it("reports a conflicting move observation without changing the saved receipt", async () => {
  const { f, db, globalDb, project, box, key, sender, step, sync } = fixture();
  const value = completion(sender, "a"); home(project, value); waiting(db, value);
  const service = sync();
  expect((await service.sync()).filter(r => r.code)).toEqual([]);
  const original = readAck(db, key, BOX)!;
  const fresh = ledgerMoveCut(globalDb, project, sender, value, value.history);
  expect(ledgerMoveCut(box.global.db, db, sender, value, value.history).digest).toBe(fresh.digest);
  const verify = () => service.exchangeSeed(f.peers[0], key, { ...step(), kind: "verify", results: [value], cuts: [fresh] });
  await expect(verify()).resolves.toMatchObject({ kind: "verify", ack: { entries: [{ kind: "verified" }] } });
  conflict(db, value);
  await expect(verify()).resolves.toMatchObject({ kind: "verify", ack: { entries: [{ kind: "held", reason: "Changed rows" }] } });
  expect(readAck(db, key, BOX)).toEqual(original);
  conflict(project, value);
  await expect(verify()).rejects.toThrow();
});

it("checks a fresh portable single-root cut without replacing the original store receipt", async () => {
  const { f, box, globalDb, db, project, key, sender, step, sync } = fixture();
  const value = completion(sender, "a");
  for (const result of [value, completion(sender, "b")]) { home(project, result); waiting(db, result); }
  const service = sync();
  expect((await service.sync()).filter(r => r.code)).toEqual([]);
  const original = readAck(db, key, BOX)!;
  expect(original.entries).toHaveLength(2);
  globalDb.exec("UPDATE session_homes SET state='stopped', epoch=2, updated_at=2 WHERE session_id='a'");
  await service.syncGlobal(f.peers[0]);
  const tip = homeHistory(globalDb, HUB, "a");
  expect(tip.count).toBe(2);
  for (let i = 0; i < 6; i++) f.seed(BOX, `unrelated-${i}`);
  const fresh = ledgerMoveCut(globalDb, project, sender, value, tip);
  const local = ledgerMoveCut(box.global.db, db, sender, value, tip);
  expect([fresh.through, local.through]).toEqual([0, 12]);
  expect(local.digest).toBe(fresh.digest);
  const request: ProofStep = { ...step(), kind: "verify", results: [value], cuts: [fresh] };
  const verify = () => service.exchangeSeed(f.peers[0], key, request);
  await expect(verify()).resolves.toMatchObject({ kind: "verify", ack: { ...original, cuts: [fresh] } });
  expect(readAck(db, key, BOX)).toEqual(original);
  const tuple = JSON.stringify(["root", key, "a"]);
  const saved = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get(tuple);
  db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(tuple);
  await expect(verify()).rejects.toThrow();
  db.prepare("INSERT INTO roam_ledger_upgrade VALUES (?,?)").run(tuple, saved);
  db.exec("UPDATE roam_meta SET capture_enabled=0");
  db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,'a',1,1)").run(key);
  db.exec("UPDATE roam_meta SET capture_enabled=1");
  await expect(verify()).rejects.toThrow();
  expect(readAck(db, key, BOX)).toEqual(original);
});

it("rejects a foreign offer before recording a pending mutation", async () => {
  const { box, step, op, sender } = fixture();
  const request = op({ ...step(), sender: { ...sender, machine: BOX2 } });
  expect((await handleAgentOperation(request, box.ports)).code).not.toBe(0);
  expect(box.ports.journal.lookupOperation!(request.id)).toBeNull();
  const valid = op(step());
  expect((await handleAgentOperation(valid, box.ports)).code).toBe(0);
  expect(box.ports.journal.lookupOperation!(valid.id)).toMatchObject({ state: "done" });
});

it("keeps omitted peers configured without failing a healthy automatic round", async () => {
  const { f, sync } = fixture([BOX, BOX2]);
  expect((await sync().syncBackground()).filter(r => r.code)).toEqual([]);
  expect(f.config.peers.map(p => p.machineId)).toEqual([BOX, BOX2]);
  expect(new Set(f.calls.map(c => c.machine))).toEqual(new Set([BOX]));
});

it("does not use an old peer inventory if the hub plan disappears", async () => {
  const { f, globalDb, sync } = fixture();
  const service = sync();
  await service.sync();
  const before = f.calls.length;
  globalDb.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["plan"]));
  expect(await service.sync()).toContainEqual(expect.objectContaining({ code: 1 }));
  expect(f.calls).toHaveLength(before);
});

it('a planned sync proves both global holders even without a worktree change',async()=>{
  const {globalDb,box,sync}=fixture(),service=sync();
  onTestFinished(()=>service.stop());
  const outcomes=await service.sync();
  expect(outcomes.filter(row=>row.code!==0)).toEqual([]);
  for(const db of [globalDb,box.global.db]){
    const holder=pin(db);
    expect(readAck(globalDb,'global',holder.machine)).toMatchObject({generation,manifest,
      receiver:{kind:'present',instance:holder.instance,store:{machineId:holder.machine,storeKey:'global',stream:holder.stream}},entries:[]});
  }
});

it.each([1, 2])("overlaps independent global proofs within the %i peer limit", async limit => {
  const { f, globalDb, sync } = pair();
  f.config.limits.peerConcurrency = limit;
  const service = sync();
  onTestFinished(() => service.stop());
  const active = new Set<string>();
  let peak = 0;
  f.hook((peer, op) => {
    if (op.args.storeKey !== "global" || proof(op)?.kind !== "verify") return;
    active.add(peer.machineId);
    peak = Math.max(peak, active.size);
  });
  f.replyHook((peer, op, bytes) => {
    if (op.args.storeKey === "global" && proof(op)?.kind === "verify") active.delete(peer.machineId);
    return bytes;
  });
  expect((await service.sync()).filter(row => row.code !== 0)).toEqual([]);
  expect(peak).toBe(limit);
  expect(active.size).toBe(0);
  for (const id of [BOX, BOX2]) expect(readAck(globalDb, "global", id)).toMatchObject({ manifest, generation });
});

it.each([[BOX, BOX2], [BOX2, BOX]])("a lost global verify reply from %s leaves %s connected and current", async (lost, healthy) => {
  const { f, globalDb, key, sync } = pair(), service = sync();
  onTestFinished(() => service.stop());
  f.replyHook((peer, op, bytes) => peer.machineId === lost && op.args.storeKey === "global" && proof(op)?.kind === "verify"
    ? Buffer.from("lost") : bytes);
  const outcomes = await service.sync();
  const state = (id: string) => loadPeerState(globalDb, id, f.config.limits.targetBatchBytes);
  expect(state(healthy)).toMatchObject({ failures: 0, observation: { connected: true, lastSyncAt: f.clock.now() } });
  expect(state(healthy).observation?.cursors.map(c => c.storeKey)).toEqual(["global", key]);
  expect(readAck(globalDb, "global", healthy)).toEqual(readAck(f.remotes.get(healthy)!.global.db, "global", healthy));
  expect(readAck(globalDb, "global", healthy)).toMatchObject({ manifest, generation });
  expect(readAck(globalDb, key, healthy)).toMatchObject({ manifest, generation });
  expect(state(lost)).toMatchObject({ failures: 1, observation: { connected: null, cursors: [] } });
  expect(readAck(globalDb, "global", lost)).toBeUndefined();
  expect(outcomes.filter(row => row.code !== 0)).toMatchObject([{ code: 3 }]);
});

it('a lost global proof does not become an acknowledgement at equal stream heads',async()=>{
  const {f,globalDb,box,sync}=fixture(),service=sync();
  onTestFinished(()=>service.stop());
  f.replyHook((_,op,bytes)=>proof(op)?.kind==='verify' && op.args.storeKey==='global'?Buffer.from('lost'):bytes);
  const outcomes=await service.sync();
  expect(outcomes.some(row=>row.code!==0)).toBe(true);
  expect(readAck(globalDb,'global',BOX)).toBeUndefined();
  const original=readAck(box.global.db,'global',BOX);
  expect(original).toMatchObject({manifest,generation,entries:[]});
  f.replyHook(null);
  expect((await service.sync()).filter(row=>row.code!==0)).toEqual([]);
  expect(readAck(globalDb,'global',BOX)).toEqual(original);
});










it('a plan change during global verification is one shared global failure, not a peer outage',async()=>{
  const {f,globalDb,sync}=pair(),service=sync();
  onTestFinished(()=>service.stop());
  let changed=false;
  f.hook((_peer,op)=>{
    if(!changed && op.args.storeKey==='global' && proof(op)?.kind==='verify'){
      changed=true;
      put(globalDb,['plan'],{...readPlan(globalDb),digest:sha('different plan')});
    }
  });
  const failed=(await service.sync()).filter(row=>row.code!==0);
  expect(failed.filter(row=>row.reason.endsWith('(global)'))).toMatchObject([{operationId:''}]);
  expect(failed.every(row=>row.operationId==='')).toBe(true);
});


it("quietly skips a remote store outside the plan with no matching link", async () => {
  const { f, sync } = fixture();
  const key = "worktree:fixture-repo:workspace-9";
  f.replyHook((_peer, op, bytes) => {
    if (op.kind !== "stores") return bytes;
    const reply = JSON.parse(bytes.toString());
    reply.value.stores.push(key);
    return Buffer.from(JSON.stringify(reply));
  });
  let timing: any;
  const result = await sync().sync(undefined, value => { timing = value; });
  expect(result.every(row => row.code === 0)).toBe(true);
  expect(timing.skipped?.flatMap((peer: { stores: { key: string }[] }) => peer.stores.map(store => store.key)) ?? []).not.toContain(key);
});
