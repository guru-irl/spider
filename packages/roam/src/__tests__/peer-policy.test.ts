import { createHash, randomUUID } from "node:crypto";
import { chmodSync, readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrate, openDb, type Db } from "@spider/db-core";
import { putPlan, readAck, readBinding, readPlan, readUpgrade, saveBinding } from "@spider/db-core/roam/upgrade-state";
import { canonicalScopedJson, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import type { Pin, Sha } from "@spider/db-core/roam/upgrade-contracts";
import * as hc from "@spider/herdr/client/hc";
import { writeManagedLinkObservation } from "@spider/intercom/broker/relay-observations";
import * as broker from "@spider/intercom/broker/roam-link-client";
import type { LocalSessionInfo } from "@spider/intercom/types";
import * as bytesClient from "../../../herdr/src/client/bytes";
import * as liveness from "../../../herdr/src/client/liveness";
import { createHostIntercomLink, readHostIntercomLabels } from "../../../host/src/roam/intercom-link";
import { main } from "../cli";
import { loadConfig } from "../config";
import type { Peer } from "../contracts";
import { assertCompatibleConsumers, type DiagnosticPorts } from "../diagnostics";
import { runIntercomEnrollCli } from "../intercom-cli";
import * as legacy from "../legacy-upgrade";
import * as local from "../local-diagnostics";
import { peerEnabledDiagnostics } from "../peer-enabled";
import { runContextCutover } from "../relocate/context-cutover";
import { persistProvisionPeer, withProvisionConfiguration } from "../provision-config";
import { dispatchPeers, dispatchOptions } from "../peer-policy";
import { publishDirectPeerLocked, readPublishedDirectPeers } from "../peer-publication";
import { configureV0Service } from "../production-controls";
import { runProvisionCli } from "../provision-cli";
import * as provisionLock from "../provision-lock";
import { createProductionRecoveryPorts } from "../recovery-transport";
import { runV0Control } from "../relocate/cli";
import { createV0Intercom } from "../relocate/intercom";
import * as relay from "../relocate/intercom-relay-route";
import { readManagedIntercomRoutes, readV0Routes } from "../relocate/intercom-routes";
import { startManagedIntercomLinks } from "../relocate/relay-service";
import { createV0Runtime } from "../relocate/runtime";
import * as service from "../relocate/service";
import type { SessionId } from "../relocate/types";
import { remoteObservation } from "../remote-observations";
import { isRevoked, revokeMachine } from "../revocation";
import * as runtimePorts from "../runtime";
import { readLocalIdentity } from "../runtime";
import * as staging from "../staging";
import { createSync } from "../sync";
import * as transports from "../transport";
import { productionObservationFixture } from "./production-observation-fixture";
import { BOX, BOX2, HUB, network } from "./sync-fixture";

function fixture() {
  const f = network([BOX, BOX2]);
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); f.close(); });
  const root = f.global.root, dir = join(root, "roam"), policy = join(dir, "peer-policy.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const write = (name: string, data: unknown) => {
    const file = join(dir, name);
    writeFileSync(`${file}.next`, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    renameSync(`${file}.next`, file);
  };
  write("machine.json", { machineId: HUB });
  const [allowed, held] = f.peers;
  const document = { version: 1, hubMachineId: HUB, peers: [{ peer: allowed, coreId: "eligible-core" }] };
  const declaration = { enabled: true, role: "hub", machineId: HUB, hubMachineId: HUB, peers: f.peers, coreUnit: "core",
    peerPolicySha256: createHash("sha256").update(JSON.stringify(document)).digest("hex") };
  write("config.json", declaration);
  write("peer-policy.json", document);
  return { f, root, allowed, held, policy, declaration, document, write, load: () => readLocalIdentity(root) };
}

it("refuses a declared quarantine without a verified local policy even for manual direct routes", () => {
  const { f, root, declaration } = fixture();
  const detached = { ...f.config, peerPolicySha256: declaration.peerPolicySha256 };
  expect(readPublishedDirectPeers(root, detached, { version: 1, sendTo: f.peers, acceptFrom: [] })).toEqual([]);
});

it.each([1, 2] as const)("publishes only exact pins in v%i while preserving the roster across reads", version => {
  const { root, allowed, held, policy, declaration, document, load, write } = fixture();
  const routes = { version, sendTo: [held, allowed], acceptFrom: [] };
  const config = load();
  const direct = (current = config) => readPublishedDirectPeers(root, current, routes);
  expect(config.peers).toEqual([allowed, held]);
  expect(direct()).toEqual([allowed]);
  expect(direct(load())).toEqual([allowed]);
  expect(readPublishedDirectPeers(root, config, { ...routes, sendTo: [{ ...allowed, cli: held.globalRoot }] })).toEqual([]);
  unlinkSync(policy);
  expect(direct()).toEqual([]);
  expect(direct(load())).toEqual([]);
  write("peer-policy.json", { ...document, peers: [{ peer: held, coreId: "held-core" }] });
  expect(direct()).toEqual([]);
  expect(direct(load())).toEqual([]);
  write("peer-policy.json", document);
  write("config.json", { ...declaration, peers: [{ ...allowed, alias: "changed" }, held] });
  expect(direct()).toEqual([]);
  expect(direct(load())).toEqual([]);
  expect(load().peers).toHaveLength(2);
});

const generation = "a".repeat(64) as Sha;
function pin(db: Db): Pin {
  const { store, instance } = readScopedStoreIdentity(db);
  return { machine: store.machineId, key: store.storeKey, stream: store.stream, instance };
}

function planNetwork(f: ReturnType<typeof network>) {
  const empty = createHash("sha256").update("[]").digest("hex") as Sha;
  const holders: Pin[] = [];
  function enroll(db: Db, hub: Pin) {
    const local = pin(db), cut = { ...local, through: 0, digest: empty };
    holders.push(local);
    db.raw.transaction(() => {
      const value = { ...readUpgrade(db), ...local, kind: "upgrade", manifest: generation, inventory: empty,
        roots: empty, release: generation, backup: empty, dispositions: [], cut };
      db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(value), '["store"]');
      saveBinding(db, { generation, hub: HUB, ...(local.machine !== HUB && { hubCut: { ...hub, through: 0, digest: empty } }) });
    }).immediate();
    expect(readBinding(db)).toMatchObject({ generation, hub: HUB });
  }
  const global = pin(f.global.db);
  for (const remote of f.remotes.values()) {
    const local = f.stores.openStore(remote.worktree.storeKey).db;
    const sender = pin(local);
    enroll(local, sender);
    enroll(remote.worktree.db, sender);
    enroll(remote.global.db, global);
  }
  enroll(f.global.db, global);
  holders.sort((a, b) => a.key === b.key ? a.machine.localeCompare(b.machine) : a.key.localeCompare(b.key));
  f.global.db.raw.transaction(() => putPlan(f.global.db, { hub: HUB, digest: generation, holders })).immediate();
  expect(readPlan(f.global.db).holders).toEqual(holders);
}

function syncFixture() {
  const input = fixture(), { f, load } = input;
  const resolve = vi.spyOn(f.transport, "resolve");
  const config = load();
  vi.spyOn(staging, "defaultStagingRoot").mockReturnValue(f.root);
  const sync = createSync({ ...f, config, globalDb: f.global.db, stagingRoot: f.root });
  const contacted = () => [...new Set(resolve.mock.calls.map(([peer]) => peer.machineId))];
  return { ...input, sync, config, contacted, resolve };
}

it.each(["fresh", "noLegacy", "upgrade"] as const)("%s schedules, inventories and syncs only eligible peers", async kind => {
  const { sync, f, contacted, resolve, config } = syncFixture();
  const holders = [pin(f.global.db), ...Array.from(f.remotes.values(), remote => pin(remote.global.db))];
  if (kind === "upgrade") planNetwork(f);
  if (kind === "noLegacy") f.global.db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
    .run(canonicalScopedJson({ ...readUpgrade(f.global.db), kind }), '["store"]');
  expect(readUpgrade(f.global.db).kind).toBe(kind);
  expect((await sync.sync(BOX2))[0]?.code).not.toBe(0);
  expect(contacted()).toEqual([]);
  const failed = (results: Awaited<ReturnType<typeof sync.sync>>) => results.filter(result => result.code).map(result => result.reason);
  expect(failed(await sync.sync(BOX))).toEqual([]);
  if (kind === "upgrade") {
    const key = f.remotes.get(BOX)!.worktree.storeKey;
    for (const machine of [HUB, BOX]) expect(readAck(f.global.db, key, machine)).toBeDefined();
  }
  expect(contacted()).toEqual([BOX]);
  expect(f.calls.map(row => row.operation.kind)).toContain("inventory");
  resolve.mockClear();
  expect(failed(await sync.syncBackground())).toEqual(kind === "upgrade"
    ? [`Ledger holder unavailable (${f.remotes.get(BOX2)!.worktree.storeKey})`] : []);
  expect(contacted()).toEqual([BOX]);
  resolve.mockClear();
  sync.start();
  try {
    sync.requestPeerSync(BOX2);
    const timers = f.timers.filter(timer => !timer.cancelled && timer.ms === 0);
    expect(timers).toHaveLength(1);
    timers[0].fn();
    await sync.drain();
    expect(contacted()).toEqual([BOX]);
  } finally { sync.stop(); await sync.drain(); }
  expect(config.peers.map(peer => peer.machineId)).toEqual([BOX, BOX2]);
  expect(holders.map(p => p.machine)).toEqual([HUB, BOX, BOX2]);
});

it("checks dispatch for global publication, both move cut directions and barriers", async () => {
  const { sync, f, allowed, held, contacted } = syncFixture();
  const barrier = f.stores.head("global");
  expect(await sync.barriers(BOX2, [barrier])).toBe(false);
  await expect(sync.syncGlobal(held)).rejects.toThrow();
  for (const direction of ["pull", "push"] as const) {
    const cut = (machine: string) => {
      const remote = f.remotes.get(machine)!, key = remote.worktree.storeKey;
      const head = (direction === "pull" ? remote.stores : f.stores).head(key);
      return { key, sender: direction === "pull" ? machine : HUB, streamId: head.stream, through: head.through };
    };
    await expect(sync.syncMoveCuts(held, direction, [cut(BOX2)])).rejects.toThrow();
    expect(contacted()).not.toContain(BOX2);
    const cuts = [cut(BOX)];
    expect(await sync.syncMoveCuts(allowed, direction, cuts)).toEqual(cuts);
  }
  await sync.syncGlobal(allowed);
  expect(await sync.barriers(BOX, [barrier])).toBe(true);
  expect(contacted()).toEqual([BOX]);
});

it("rechecks quarantine after resolution and before sending any operation", async () => {
  const { sync, f, policy, resolve, contacted, allowed } = syncFixture();
  resolve.mockImplementationOnce(async peer => { unlinkSync(policy); return peer; });
  const exec = vi.spyOn(f.transport, "exec");
  await expect(sync.syncGlobal(allowed)).rejects.toThrow();
  expect(contacted()).toEqual([BOX]);
  expect(exec).not.toHaveBeenCalled();
  resolve.mockClear();
  await sync.sync();
  expect(contacted()).toEqual([]);
});

it("checks proof eligibility separately from the route pin before probing capabilities", async () => {
  const { sync, f, held, allowed, contacted, policy } = syncFixture();
  planNetwork(f);
  function offer(machine: string) {
    const remote = f.remotes.get(machine)!, key = remote.worktree.storeKey;
    const local = f.stores.openStore(key).db;
    const sender = pin(local), receiver = pin(remote.worktree.db);
    return { kind: "expect", version: 1, operation: randomUUID(), manifest: generation, generation, sender, receiver, results: [] } as const;
  }
  const excluded = offer(BOX2), active = offer(BOX);
  await expect(sync.exchangeSeed(held, excluded.sender.key, excluded)).rejects.toThrow();
  await expect(sync.exchangeSeed({ ...allowed, alias: "changed" }, active.sender.key, active)).rejects.toThrow(/peer changed/);
  expect(contacted()).toEqual([]);
  await expect(sync.exchangeSeed(allowed, active.sender.key, active)).resolves.toMatchObject({ kind: "expect", homes: [] });
  expect(f.calls.map(c => c.operation.kind)).toEqual(["inventory", "ledger-proof"]);
  f.calls.length = 0;
  f.hook((_peer, op) => { if (op.kind === "inventory") unlinkSync(policy); });
  await expect(sync.exchangeSeed(allowed, active.sender.key, active)).rejects.toThrow();
  expect(contacted()).toEqual([BOX]);
  expect(f.calls.map(c => c.operation.kind)).toEqual(["inventory"]);
});

function runtimeFixture() {
  const input = fixture(), { root, f, load } = input;
  const factory = vi.spyOn(transports, "createTransport").mockReturnValue(f.transport);
  const resolve = vi.spyOn(f.transport, "resolve");
  const runtime = createV0Runtime(root, { clock: f.clock, readConfig: load,
    openCore: () => ({ root, db: f.global.db, config: load(), close() {} }) });
  return { ...input, runtime, factory, resolve };
}

it("V0 rejects held relocation, manual sync and Ledger targets before constructing transport", async () => {
  const { runtime, factory, resolve, held, allowed, root, load } = runtimeFixture();
  try {
    const { ledger, transport, config } = runtime.options;
    expect(config.peers).toEqual([allowed, held]);
    expect(() => ledger!.peer(BOX2)).toThrow();
    await expect(ledger!.syncGlobal(held)).rejects.toThrow();
    await runtime.services.sync({ machineId: BOX2 });
    await runtime.adapters.ports.locate(BOX2, "absent" as SessionId);
    await expect(transport.resolve(held)).rejects.toThrow();
    await expect(transport.resolve({ ...allowed, alias: held.alias })).rejects.toThrow();
    expect(factory).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(ledger!.peer(BOX)).toEqual(allowed);
    await runtime.adapters.ports.locate(BOX, "absent" as SessionId);
    expect(resolve.mock.calls.map(([peer]) => peer)).toEqual([allowed]);
    expect(factory.mock.calls[0][0].enrolled).toEqual([allowed]);
    const db = openDb(join(root, "roam", "journal.db"), { fileMustExist: true });
    try {
      revokeMachine(db, BOX2);
      expect(isRevoked(db, BOX2)).toBe(true);
      expect(load().peers).toEqual([allowed, held]);
      expect(config.peers).toEqual([allowed]);
    } finally { db.close(); }
  } finally { await runtime.close(); }
});

it.each(["roster", "policy", "declaration"])("V0 refuses cached handles after a %s change", async change => {
  const { runtime, f, factory, allowed, held, declaration, write, policy } = runtimeFixture();
  try {
    const { transport, ledger } = runtime.options;
    const handle = await transport.resolve(allowed);
    const exec = vi.spyOn(f.transport, "exec");
    if (change === "roster") write("config.json", { ...declaration, peers: [held] });
    if (change === "policy") unlinkSync(policy);
    if (change === "declaration") write("config.json", { ...declaration, peerPolicySha256: undefined });
    await expect(transport.exec(handle, ["roam", "observe", "doctor"], { maxBytes: 1024, timeoutMs: 5000 })).rejects.toThrow();
    expect(exec).not.toHaveBeenCalled();
    expect(() => ledger!.peer(BOX)).toThrow();
    expect(factory.mock.calls[0][0].enrolled).toEqual([]);
  } finally { await runtime.close(); }
});

function doctorFixture() {
  const input = fixture(), { root, f } = input;
  vi.stubEnv("HOME", root);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  vi.stubEnv("SPIDER_ROAM_HC", process.execPath);
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  mkdirSync(join(root, "herdr"), { mode: 0o700 });
  writeFileSync(join(root, "herdr/config.json"), JSON.stringify({ mode: "core-only", core: { binary: process.execPath, config: join(root, "core.toml") },
    globalRoot: root, agentDirectory: join(root, "agent"), shellRc: join(root, "shell.rc"), machines: [] }), { mode: 0o600 });
  const doctor = { enabled: true, diagnostics: [], consumers: [] };
  vi.spyOn(local, "runLocalDoctor").mockResolvedValue(doctor);
  vi.spyOn(local, "localPendingLaunchDiagnostics").mockResolvedValue([]);
  vi.spyOn(local, "localPublicationDiagnostics").mockResolvedValue([]);
  const factory = vi.spyOn(transports, "createTransport").mockReturnValue(f.transport);
  const resolve = vi.spyOn(f.transport, "resolve");
  const exec = vi.spyOn(f.transport, "exec").mockImplementation(async (peer, [, , kind]) => {
    const value = kind === "consumers" ? { presence: [], worker: null, bundled: "3.45.0", cli: null, executables: [] } : doctor;
    return Buffer.from(JSON.stringify({ version: 1, machineId: peer.machineId, kind, value }));
  });
  const cli = (...args: string[]) => main(["roam", ...args, "--json"], { out() {}, err() {} });
  return { ...input, factory, resolve, exec, cli };
}

it.each([true, false])("standalone doctor with enabled=%s filters named and fanout transports", async enabled => {
  const { write, declaration, allowed, held, cli, factory, resolve, policy } = doctorFixture();
  write("config.json", { ...declaration, enabled });
  expect(await cli("doctor", held.alias)).toBe(2);
  expect(factory).not.toHaveBeenCalled();
  expect(await cli("doctor", BOX)).toBe(0);
  await cli("doctor");
  expect(resolve.mock.calls.map(([peer]) => peer)).toEqual([allowed, allowed]);
  expect(factory.mock.calls.map(([options]) => options.enrolled)).toEqual([[allowed], [allowed]]);
  unlinkSync(policy);
  await cli("doctor");
  expect(factory).toHaveBeenCalledTimes(2);
  expect(factory.mock.calls[0][0].enrolled).toEqual([]);
});

it("standalone sync rejects a held alias before asking the service", async () => {
  const { cli, held, allowed } = doctorFixture();
  const request = vi.spyOn(service, "requestV0Services").mockImplementation(() => { throw new Error("offline service"); });
  expect(await cli("sync", held.alias)).toBe(2);
  expect(request).not.toHaveBeenCalled();
  await cli("sync", allowed.alias);
  expect(request).toHaveBeenCalledOnce();
});

it("remote observation refuses held peers and policy loss between resolve and exec", async () => {
  const { f, allowed, held, load, policy, resolve, exec } = doctorFixture();
  const config = load();
  for (const kind of ["consumers", "hosting", "doctor"] as const)
    await expect(remoteObservation(f.transport, held, kind, config)).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
  expect(await peerEnabledDiagnostics(config, f.transport)).toEqual([]);
  expect(resolve.mock.calls.map(([peer]) => peer)).toEqual([allowed]);
  resolve.mockImplementationOnce(async peer => { unlinkSync(policy); return peer; });
  await expect(remoteObservation(f.transport, allowed, "doctor", config)).rejects.toThrow();
  expect(exec).toHaveBeenCalledOnce();
});

function localProbes(): DiagnosticPorts {
  return { targetBuild: { sha: "abcdef1", builtAt: "2026-01-02T03:04:05.000Z", version: "1.0.0", dirty: false },
    listPresence: async () => [], usageWorker: async () => null, probeProcess: async () => ({ kind: "live", startIdentity: "fixture" }),
    probeUsage: async () => ({ kind: "absent" }), bundledSqlite: async () => "3.45.0", sqliteCli: async () => null,
    listExecutables: async () => [], executable: async () => true, stores: async () => [] };
}

it("consumer checks inspect only local and eligible machines", async () => {
  const { load } = fixture();
  const probes = localProbes(), presence = vi.spyOn(probes, "listPresence");
  await assertCompatibleConsumers(load(), probes);
  expect(presence.mock.calls.map(([machine]) => machine.machineId)).toEqual([HUB, BOX]);
});

it.each(["production controls", "provision", "publication", "cleanup"])("%s preserves the dispatch declaration on disk", async writer => {
  const { root, f, declaration, allowed, held, load, policy, write } = doctorFixture();
  const next = { ...held, cli: "/fixture/replaced-cli", agentDir: join(held.globalRoot, "agent") };
  const file = join(root, "roam", "config.json");
  const disk = () => JSON.parse(readFileSync(file, "utf8"));
  if (writer === "production controls") {
    const db = openDb(join(root, "spider.db"));
    try { migrate(db, "global", { machineId: HUB, globalRoot: root }); } finally { db.close(); }
    vi.spyOn(legacy, "inspectLegacyUpgrade").mockResolvedValue({ status: "legacy-upgrade-ready", findings: [] });
    vi.spyOn(local, "createLocalDiagnosticPorts").mockImplementation(localProbes);
    const launchd = { plistDir: join(root, "LaunchAgents"), serviceHome: root, async launchctl() {} };
    const configure = (enabled: boolean) => configureV0Service(root, enabled, { resolveCli: () => process.execPath, launchd });
    const disabled = await configure(false);
    expect(disabled.code, disabled.message).toBe(0);
    expect(disk()).toMatchObject({ enabled: false, peerPolicySha256: declaration.peerPolicySha256 });
    const enabled = await configure(true);
    expect(enabled.code, enabled.message).toBe(0);
    expect(disk().enabled).toBe(true);
  } else if (writer === "cleanup") {
    write("config.json", { ...declaration, limits: { workspaceBytes: 1 } });
    expect(runContextCutover(root, f.global.db, load(), true).globalBlockers).toEqual([]);
    expect(disk().limits).toEqual({});
  } else {
    if (writer === "provision") await persistProvisionPeer(root, next);
    else {
      write("intercom-v0.json", { version: 1, sendTo: [], acceptFrom: [] });
      const operationId = "publish-config";
      f.journal.begin({ id: operationId, kind: "provision-cli", machineId: held.machineId, expectedEpoch: null, args: {} });
      await withProvisionConfiguration(root, () => publishDirectPeerLocked(root, { operationId, alias: held.alias,
        before: { peer: held, route: null }, after: { peer: next, route: next } }));
    }
    expect(disk().peers).toEqual([allowed, next]);
  }
  expect(disk().peerPolicySha256).toBe(declaration.peerPolicySha256);
  expect(load().peerPolicySha256).toBe(declaration.peerPolicySha256);
  expect(dispatchPeers(load())).toEqual([allowed]);
  unlinkSync(policy);
  expect(dispatchPeers(load())).toEqual([]);
});

it("enable preflight checks consumers and launch warnings before service installation", async () => {
  const { root, write, declaration, allowed, factory, exec, policy } = doctorFixture();
  write("config.json", { ...declaration, enabled: false });
  vi.spyOn(legacy, "inspectLegacyUpgrade").mockResolvedValue({ status: "legacy-upgrade-ready", findings: [] });
  vi.spyOn(local, "createLocalDiagnosticPorts").mockImplementation(localProbes);
  const install = vi.spyOn(runtimePorts, "openLocalCore").mockImplementation(() => { throw new Error("stop before installation"); });
  const enable = () => configureV0Service(root, true, { resolveCli: () => process.execPath });
  const result = await enable();
  expect(install, result.message).toHaveBeenCalledOnce();
  expect(factory.mock.calls.map(([options]) => options.enrolled)).toEqual([[allowed]]);
  expect(exec.mock.calls.map(([peer, argv]) => [peer.machineId, argv[2]])).toEqual([[BOX, "consumers"], [BOX, "doctor"]]);
  unlinkSync(policy);
  await enable();
  expect(factory).toHaveBeenCalledOnce();
  expect(exec).toHaveBeenCalledTimes(2);
});

function routeFixture(version: 1 | 2) {
  const input = doctorFixture(), { declaration, root, f, write } = input;
  const [allowed, held] = f.peers.map(peer => ({ ...peer, agentDir: join(peer.globalRoot, "agent") }));
  const document = { version: 1, hubMachineId: HUB, peers: [{ peer: allowed, coreId: "eligible-core" }] };
  write("peer-policy.json", document);
  write("config.json", { ...declaration, peers: [allowed, held],
    peerPolicySha256: createHash("sha256").update(JSON.stringify(document)).digest("hex") });
  write("intercom-v0.json", { version, sendTo: [allowed, held], acceptFrom: [],
    ...(version === 2 && { relays: [HUB, BOX2], linkTo: [BOX, BOX2] }) });
  const db = openDb(join(root, "spider.db"));
  try {
    migrate(db, "global", { machineId: HUB, globalRoot: root });
    const insert = db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,1,1,'running')");
    insert.run("sender", HUB); insert.run("recipient", BOX); insert.run("excluded", BOX2);
  } finally { db.close(); }
  const from: LocalSessionInfo = { id: "sender", address: { sessionId: "sender", scopeId: "scope" }, name: "sender",
    endpointEpoch: "connection", v0HomeEpoch: 1, cwd: "", model: "", pid: 1, startedAt: 1, lastActivity: 1 };
  const factory = vi.fn((_peers: readonly Peer[]) => f.transport);
  const direct = createV0Intercom(root, { transport: factory });
  const prepare = (to: string) => direct.prepare({ to, from, locals: [from] });
  const link = createHostIntercomLink(root, from);
  return { ...input, allowed, held, prepare, link, directFactory: factory };
}

it.each([1, 2] as const)("direct v%i lookup cannot use held homes or send after the policy changes", async version => {
  const { prepare, allowed, policy, resolve, exec, directFactory } = routeFixture(version);
  expect(await prepare("excluded")).toMatchObject({ kind: "refused" });
  expect(directFactory).not.toHaveBeenCalled();
  resolve.mockImplementationOnce(async peer => { unlinkSync(policy); return peer; });
  await prepare("recipient");
  expect(directFactory.mock.calls.map(([peers]) => peers)).toEqual([[allowed]]);
  expect(resolve.mock.calls.map(([peer]) => peer)).toEqual([allowed]);
  expect(exec).not.toHaveBeenCalled();
});

it("host lookup and legacy relay routing never advertise a held target or relay", async () => {
  const { root, allowed, held, load, link, policy } = routeFixture(2);
  const generation = vi.spyOn(relay, "currentHubLinkGeneration").mockResolvedValue(null);
  expect([...readHostIntercomLabels(root)]).toEqual([[BOX, allowed.alias]]);
  expect(await link.prepareLinkTarget(`${held.alias}/excluded`)).toMatchObject({ kind: "refused" });
  expect(generation).not.toHaveBeenCalled();
  await link.prepareLinkTarget(`${allowed.alias}/recipient`);
  expect(generation).toHaveBeenCalledOnce();
  expect(readV0Routes(root, load())).toMatchObject({ sendTo: [allowed], relays: [HUB], linkTo: [BOX] });
  unlinkSync(policy);
  expect([...readHostIntercomLabels(root)]).toEqual([]);
  expect(readManagedIntercomRoutes(root, load())).toEqual([]);
});

it("managed links pin only admitted routes and refuse transport creation on a restart without policy", async () => {
  const { root, f, allowed, policy } = routeFixture(2);
  const pin = vi.fn(async (_peer: Peer): Promise<never> => { throw new Error("offline"); });
  vi.spyOn(broker, "requestLinkBroker").mockResolvedValue({ kind: "refused", code: "unreachable" });
  vi.spyOn(transports, "readIntercomHubCoreIds").mockResolvedValue(new Set());
  const factory = vi.spyOn(transports, "createIntercomLinkTransport").mockReturnValue({ transport: f.transport, pin,
    async checkPin() { return "unknown"; }, async readBoxMachines() { throw new Error("offline"); } });
  const links = startManagedIntercomLinks(root, HUB, f.clock);
  try {
    await links.refresh();
    expect(pin.mock.calls.map(([peer]) => peer)).toEqual([allowed]);
    unlinkSync(policy);
    await links.refresh();
    expect(factory.mock.calls[0][0].enrolled).toEqual([]);
  } finally { await links.stop(); }
  const restarted = startManagedIntercomLinks(root, HUB, f.clock);
  try { await restarted.refresh(); } finally { await restarted.stop(); }
  expect(factory).toHaveBeenCalledOnce();
  expect(pin).toHaveBeenCalledOnce();
});

it("host rechecks policy before submitting a previously prepared delivery", async () => {
  const { link, allowed, policy } = routeFixture(2);
  vi.spyOn(relay, "currentHubLinkGeneration").mockResolvedValue("active");
  const submit = vi.spyOn(relay, "submitHubLinkOperation").mockResolvedValue({ kind: "result", machineId: HUB,
    generation: "active", operationId: "lookup", for: "lookup", outcome: { kind: "matches", rows: [
      { sessionId: "recipient", endpointEpoch: "connected", pin: { kind: "homed", homeEpoch: 1 } },
    ] } });
  const plan = await link.prepareLinkTarget(`${allowed.alias}/recipient`);
  if (plan.kind !== "remote") throw new Error("expected admitted lookup");
  unlinkSync(policy);
  expect(await plan.send({ id: "id", timestamp: 1, text: "hello" })).toMatchObject({ kind: "refused" });
  expect(submit).toHaveBeenCalledOnce();
});

it("the real transport checks the exact Herdr core before sending even the identity probe", async () => {
  const { load, policy, allowed, held } = fixture();
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "dispatch-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  let remote = "other-core";
  const queries = vi.spyOn(hc, "invokeCli").mockImplementation(async (_binary, [command]) => {
    if (command === "server") return { core: { id: "local-core" }, version: "0.1.16" };
    if (command === "machine") return { machines: [{ name: allowed.alias, id: remote, state: "connected" }] };
    throw new Error("unexpected query");
  });
  vi.spyOn(liveness, "requireCoreAvailable").mockResolvedValue(undefined);
  const send = vi.spyOn(bytesClient, "invokeBytes").mockResolvedValue(Buffer.from(JSON.stringify({ machineId: BOX })));
  const config = load(), env = { HC_SOCKET: join(root, "hc.sock") };
  const raw = transports.createTransport({ binary: allowed.core, env, policy: config, enrolled: config.peers });
  await expect(raw.resolve(held)).rejects.toThrow();
  expect(queries).not.toHaveBeenCalled();
  const transport = transports.createTransport(dispatchOptions(config, allowed.core, env));
  await expect(transport.resolve(held)).rejects.toThrow();
  expect(queries).not.toHaveBeenCalled();
  await expect(transport.resolve(allowed)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  remote = "eligible-core";
  const handle = await transport.resolve(allowed);
  expect(send).toHaveBeenCalledOnce();
  unlinkSync(policy);
  queries.mockClear();
  await expect(transport.exec(handle, ["roam", "observe", "doctor"], { timeoutMs: 5000, maxBytes: 1024 })).rejects.toThrow();
  expect(queries).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
});

it("rejects relocation and reassignment to a held target before submitting to the running hub", async () => {
  const { load, held, allowed } = fixture();
  const submit = vi.fn(async (): Promise<never> => { throw new Error("offline service"); });
  const confirm = vi.fn(async () => null);
  const run = (kind: "relocate" | "set-home", machine: string) => runV0Control(kind === "relocate"
    ? { kind, machine, session: "s" } : { kind, machine, session: "s", force: true, confirmation: null }, load(),
    [{ id: "s", name: null }], { relocate: submit, setHome: submit }, { out() {}, err() {}, confirmation: confirm });
  await run("relocate", held.alias);
  await run("set-home", held.machineId);
  expect(submit).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  await run("relocate", allowed.alias);
  expect(submit).toHaveBeenCalledOnce();
});

it("the standalone hub does not create a route or observe connectivity for a held peer", async () => {
  const { root, f, allowed, held, load, policy } = fixture();
  const hub = await productionObservationFixture(root, load(), f.global.db, f.transport);
  try {
    expect(vi.mocked(transports.createTransport).mock.calls[0][0].enrolled).toEqual([allowed]);
    await hub.observe(held, []);
    expect(hc.invokeCli).not.toHaveBeenCalled();
    await hub.observe(allowed, []);
    expect(hc.invokeCli).toHaveBeenCalledOnce();
    unlinkSync(policy);
    await hub.observe(allowed, []);
    expect(hc.invokeCli).toHaveBeenCalledOnce();
  } finally { await hub.stop(); }
});

it("quarantine does not bootstrap new routes or repin a machine through provisioning", async () => {
  const { root, held, load } = fixture();
  const lock = vi.spyOn(provisionLock, "createProvisionAliasLock").mockImplementation(() => { throw new Error("unexpected provision"); });
  const io = { out() {}, err: vi.fn() };
  const request = { root, target: held.alias, yes: false, consent: null };
  await runProvisionCli(request, io);
  await runProvisionCli({ ...request, target: "new-peer", useDestinationAuth: true, enroll: {
    node: "/bin/node", core: "/bin/hc", globalRoot: "/demo/root", npmPrefix: "/demo/npm", agentDir: "/demo/agent" } }, io);
  expect(lock).not.toHaveBeenCalled();
  await runIntercomEnrollCli({ root, graphFile: join(root, "graph.json") }, io, { tty: true });
  expect(io.err).toHaveBeenLastCalledWith(expect.stringContaining("peer-policy"));
  expect(load().peers).toHaveLength(2);
});

it("retains revocation evidence without dispatching retirement to a held peer", async () => {
  const { root, f, load, held, allowed } = fixture();
  const db = openDb(join(root, "roam", "journal.db"), { fileMustExist: true });
  try { revokeMachine(db, BOX2); revokeMachine(db, BOX); } finally { db.close(); }
  const resolve = vi.spyOn(f.transport, "resolve");
  const recovery = createProductionRecoveryPorts({ root, config: load(), globalDb: f.global.db, journal: f.journal, transport: f.transport });
  const retire = async (peer: Peer) => {
    const reply = recovery.supervisorHandshake(peer.machineId);
    if (reply.kind !== "retire-only") throw new Error("lost revocation");
    await recovery.retireOnly(peer, reply);
  };
  await expect(retire(held)).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
  await retire(allowed).catch(() => { /* The fixture does not run a supervisor. */ });
  expect(resolve.mock.calls.map(([peer]) => peer)).toEqual([allowed]);
});

it("a newly declared quarantine invalidates cached unrestricted selection without erasing history", async () => {
  const { write, declaration, load, f, allowed, held } = fixture();
  write("config.json", { ...declaration, peerPolicySha256: undefined });
  const config = load();
  const routes = dispatchOptions(config, allowed.core, {});
  expect(routes.enrolled).toEqual([allowed, held]);
  write("config.json", declaration);
  expect(routes.enrolled).toEqual([]);
  expect(config.peers).toEqual([allowed, held]);
  expect(dispatchOptions(load(), allowed.core, {}).enrolled).toEqual([allowed]);
  const resolve = vi.spyOn(f.transport, "resolve");
  await expect(remoteObservation(f.transport, held, "hosting", config)).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
});

it("a changed declaration does not hide the live roster from a running V0 hub", async () => {
  const { runtime, write, declaration, allowed, held } = runtimeFixture();
  try {
    write("config.json", { ...declaration, peerPolicySha256: "1".repeat(64) });
    expect(runtime.options.config.peers).toEqual([allowed, held]);
    await expect(runtime.options.transport.resolve(allowed)).rejects.toThrow();
  } finally { await runtime.close(); }
});

it("one stale or duplicate identity invalidates all pins, including a still enrolled peer", () => {
  const { write, declaration, load, allowed, held } = fixture();
  const good = { peer: allowed, coreId: "first-core" }, second = { peer: held, coreId: "second-core" };
  for (const [other, expected] of [[second, [allowed, held]], [{ ...second, coreId: good.coreId }, []],
    [{ ...second, peer: allowed }, []], [{ ...second, peer: { ...held, node: "/changed" } }, []]] as const) {
    const document = { version: 1, hubMachineId: HUB, peers: [good, other] };
    write("peer-policy.json", document);
    write("config.json", { ...declaration, peerPolicySha256: createHash("sha256").update(JSON.stringify(document)).digest("hex") });
    expect(dispatchOptions(load(), allowed.core, {}).enrolled).toEqual(expected);
  }
});

it("a held peer is not absent evidence when discovering a first home", async () => {
  const { sync, f, contacted } = syncFixture();
  const box = f.remotes.get(BOX)!;
  for (const db of [f.stores.openStore(box.worktree.storeKey).db, box.worktree.db, box.global.db, f.global.db])
    db.raw.exec("CREATE TABLE IF NOT EXISTS roam_ledger_upgrade(k TEXT PRIMARY KEY, proof TEXT NOT NULL) WITHOUT ROWID");
  f.seed(BOX, "ambiguous-origin");
  const results = await sync.sync(BOX);
  expect(results.filter(row => row.code !== 0)).toEqual([]);
  expect(contacted()).toEqual([BOX]);
  expect(f.stores.origins().get("ambiguous-origin")).toEqual(new Set([BOX]));
  expect(f.global.db.prepare("SELECT * FROM session_homes WHERE session_id=?").get("ambiguous-origin")).toBeUndefined();
});

it("local doctor still reports retained link history for a held peer without contacting it", () => {
  const { root, held, allowed, factory } = routeFixture(1);
  for (const peer of [allowed, held]) writeManagedLinkObservation(root, peer, {
    state: "down", failure: "upgrade-required", topologyRefusal: null, warnings: [],
  }, 1000);
  const config = loadConfig(join(root, "roam", "config.json"));
  const rows = local.localRelayDiagnostics(root, config, 1000);
  expect(rows.map(row => row.reason)).toEqual([allowed, held].map(peer => `intercom-link: ${peer.alias} upgrade-required`));
  expect(factory).not.toHaveBeenCalled();
});

it.each(["missing", "stale"])("a restart with %s policy cannot dial via sync, doctor, relocation or intercom", async problem => {
  const { f, root, load, write, policy, allowed, directFactory, prepare, cli, factory, resolve } = routeFixture(1);
  if (problem === "missing") unlinkSync(policy);
  else write("peer-policy.json", { version: 1, hubMachineId: HUB, peers: [] });
  const runtime = createV0Runtime(root, { clock: f.clock, readConfig: load,
    openCore: () => ({ root, db: f.global.db, config: load(), close() {} }) });
  try {
    runtime.sync.start();
    expect(f.timers.filter(timer => !timer.cancelled)).toHaveLength(0);
    await runtime.sync.sync();
    await runtime.sync.syncBackground(BOX);
    await expect(runtime.sync.syncGlobal(allowed)).rejects.toThrow();
    expect(await runtime.sync.barriers(BOX, [])).toBe(false);
    await runtime.adapters.ports.locate(BOX, "recipient" as SessionId);
    expect(await cli("doctor", allowed.alias)).toBe(2);
    await cli("doctor");
    expect(await prepare("recipient")).toMatchObject({ kind: "refused" });
    expect(readHostIntercomLabels(root).size).toBe(0);
    expect(readManagedIntercomRoutes(root, load())).toEqual([]);
    expect(directFactory).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(load().peers.map(peer => peer.machineId)).toEqual([BOX, BOX2]);
  } finally { await runtime.close(); }
});

it.each([1, 2] as const)("direct v%i reaches the approved endpoint but refuses a substituted handle", async version => {
  const { held, allowed, prepare, resolve, exec } = routeFixture(version);
  exec.mockImplementation(async (peer, _argv, options) => {
    const wire = JSON.parse(options.stdin!.toString());
    const request = wire.version === 2 ? wire.request : wire;
    return Buffer.from(JSON.stringify({ version: 1, requestId: request.requestId, machineId: peer.machineId,
      kind: "matches", targets: [{ address: { scopeId: "scope", sessionId: "recipient" },
        name: "recipient", homeEpoch: 1, endpointEpoch: "connected" }] }));
  });
  expect(await prepare("recipient")).toMatchObject({ kind: "remote" });
  expect(exec.mock.calls.map(([peer]) => peer)).toEqual([allowed]);
  resolve.mockResolvedValueOnce(held);
  expect(await prepare("recipient")).toMatchObject({ kind: "refused" });
  expect(exec).toHaveBeenCalledOnce();
});
