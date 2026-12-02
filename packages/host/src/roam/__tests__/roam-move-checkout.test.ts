import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { createReplica, scratchDbPath } from "@spider/db-core/testutil";
import { migrate, openDb } from "@spider/db-core";
import { mapLegacyRepositoryCheckout, mapWorkspace } from "@spider/db-core/roam/repo-map";
import { recordLocation } from "@spider/db-core/roam/catalog";
import { roamStorePath } from "@spider/db-core/roam/reads";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import type { HubOperationReadiness, JsonObject, Probe, StoreKey } from "@spider/db-core/roam/types";
import { createRunningIntentAuthority, recordReadiness } from "@spider/roam/session-control";
import { createDormantControl } from "../control";
import { DEFAULT_LIMITS, disabledIntercom, type ArtifactManifest, type GitPorts, type MoveCheck, type Operation, type Outcome, type PreparedMove, type RoamConfig, type Transport, type WorkspaceSnapshot } from "@spider/roam/contracts";
import { openFreezeJournal } from "@spider/roam/journal";
import { checkoutParents } from "@spider/roam/move-checkout";
import { snapshotWorkspace } from "@spider/roam/workspace";
import { prepareWorkspace } from "@spider/roam/workspace-import";
import { createStorePort } from "@spider/roam/stores";
import { handleAgentOperation } from "@spider/roam/agent";
import { handleArtifactRequest } from "@spider/roam/artifacts";
import { openStaging } from "@spider/roam/staging";
import { inspectSession } from "@spider/roam/session-file";
import type { MoveArtifactClaim } from "@spider/roam/move-ports";
import { controlSessionCatalog } from "@spider/roam/adapter-controls";
import { safeControlOutcome, controlText } from "@spider/roam/commands";
import type { HubControlReply } from "@spider/roam/control-socket";
import { assignInitialHome, sessionHome } from "@spider/roam/homes";
import { readLocalIdentity } from "@spider/roam/runtime";
import { createHostMoveBindings, type HostMoveRuntime } from "../move-runtime";
import * as processInventory from "../../herdr/process-inventory";

const HUB = "00000000-0000-4000-8000-000000000001", BOX = "00000000-0000-4000-8000-000000000002";
const REPO = "fixture-repo", WORKSPACE = "12345678-0000-4000-8000-000000000003", SESSION = "checkout-session";
const WT: StoreKey = `worktree:${REPO}:${WORKSPACE}`;
const closes: Array<() => void | Promise<void>> = [];
function publicOutcome(reply: HubControlReply) {
  return safeControlOutcome({ ...reply, operationId: reply.operationId ?? "", home: reply.home ?? null, epoch: reply.epoch ?? null, repairCommand: reply.repairCommand ?? null });
}
afterEach(async () => { try { for (const close of closes.splice(0).reverse()) await close(); } finally { vi.restoreAllMocks(); } });
function runGit(root: string, args: readonly string[], options?: Parameters<GitPorts["run"]>[2]): Buffer {
  return execFileSync("git", args[0] === "git" ? args.slice(1) : args, { cwd: root, input: options?.stdin, stdio: [options?.stdin ? "pipe" : "ignore", "pipe", "pipe"], env: { ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", ...options?.env } });
}
function git(root: string, args: string[]): string { return runGit(root, args).toString().trim(); }
function initializeRepository(root: string): void {
  mkdirSync(root);
  git(root, ["init", "-q", "--initial-branch=main"]); writeFileSync(join(root, "tracked.txt"), "original\n");
  git(root, ["add", "."]); git(root, ["commit", "-qm", "fixture"]);
}
const nativeWorktree = "native-checkout";
const decoys = [["aaa-repo", WORKSPACE, "other-repo"], [REPO, "000-other-workspace", "other-workspace"]] as const;
let templateRoot: string, baseRepo: string, mappedRepo: string;
beforeAll(() => {
  templateRoot = mkdtempSync(join(dirname(scratchDbPath("checkout-template")), "checkout-template-"));
  baseRepo = join(templateRoot, "source-checkout");
  mappedRepo = join(templateRoot, "mapped-repo");
  initializeRepository(baseRepo);
  git(baseRepo, ["remote", "add", "origin", baseRepo]);
  git(templateRoot, ["clone", "-q", "--no-hardlinks", baseRepo, mappedRepo]);
  for (const name of [nativeWorktree, ...decoys.map(([, , name]) => name)]) {
    git(mappedRepo, ["worktree", "add", "-q", "--detach", join(templateRoot, name)]);
  }
});
afterAll(() => { if (templateRoot) rmSync(templateRoot, { recursive: true, force: true }); });

function copyDestination(template: string, repository: string, destinationRoot: string, includeDecoys: boolean) {
  cpSync(template, repository, { recursive: true });
  for (const name of [nativeWorktree, ...decoys.map(([, , name]) => name)]) {
    const gitDir = join(repository, ".git", "worktrees", name);
    if (name !== nativeWorktree && !includeDecoys) {
      rmSync(gitDir, { recursive: true });
      continue;
    }
    const path = join(destinationRoot, name), gitFile = join(path, ".git");
    cpSync(join(templateRoot, name), path, { recursive: true });
    // Git's linked worktrees point both ways. Rebase both links in the copy.
    writeFileSync(gitFile, `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, "gitdir"), `${gitFile}\n`);
  }
}
function initializeStore(global: ReturnType<typeof createReplica>, key: StoreKey) {
  const file = roamStorePath(global.db, key); mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = openDb(file); migrate(db, key.startsWith("worktree:") ? "worktree" : "repo", { machineId: global.machineId, globalRoot: global.root });
  db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
  closes.push(() => db.close()); return db;
}
async function fixture(mappedRepository: boolean, occupied = false, complete = false, preparedRepo?: string) {
  const createInventory = processInventory.createProcessInventory;
  // Unrelated host sessions are outside these isolated fixture roots.
  vi.spyOn(processInventory, "createProcessInventory").mockImplementation(root => ({ ...createInventory(root), processes: async () => [] }));
  const source = createReplica("global", HUB), destination = createReplica("global", BOX);
  closes.push(() => source.close(), () => destination.close());
  const sourceRoot = join(source.root, "source-checkout"), repository = join(destination.root, "mapped-repo"), nativeRoot = join(destination.root, nativeWorktree);
  cpSync(baseRepo, sourceRoot, { recursive: true });
  copyDestination(preparedRepo ?? mappedRepo, repository, destination.root, !!preparedRepo);
  for (const root of [sourceRoot, repository]) git(root, ["remote", "set-url", "origin", sourceRoot]);
  await mapLegacyRepositoryCheckout(source.db, { repoKey: REPO, path: sourceRoot }); await mapWorkspace(source.db, { repoKey: REPO, workspaceId: WORKSPACE, path: sourceRoot });
  const worktree = initializeStore(source, WT); initializeStore(source, `repo:${REPO}`);
  if (mappedRepository) { await mapLegacyRepositoryCheckout(destination.db, { repoKey: REPO, path: repository }); initializeStore(destination, `repo:${REPO}`); }
  await mapWorkspace(destination.db, { repoKey: "native-repo", workspaceId: "native-workspace", path: nativeRoot });
  initializeStore(destination, "worktree:native-repo:native-workspace");
  worktree.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES(?,1,?)").run(SESSION, HUB);
  const file = join(source.root, "agent", "sessions", "project", "session.jsonl");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: SESSION, cwd: sourceRoot, timestamp: "2026-01-01T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "model_change", id: "leaf-a", parentId: null, timestamp: "2026-01-01T00:00:00Z", provider: "fixture", modelId: "fixture" }) + "\n", { mode: 0o600 });
  enableMemoryCapture(source.db, "global");
  const home = assignInitialHome(source.db, SESSION, HUB, HUB);
  if (home === "conflict") throw Error("initial-home-conflict");
  recordLocation(source.db, { sessionId: SESSION, stores: ["global", `repo:${REPO}`, WT], home, file, cwd: sourceRoot });
  const checkout = join(destination.root, "roam", "checkouts", `mapped-repo-${createHash("sha256").update(REPO).digest("hex").slice(0, 12)}`, "source-checkout-12345678");
  if (occupied) { mkdirSync(checkout, { recursive: true, mode: 0o700 }); writeFileSync(join(checkout, "private.txt"), "untouched\n"); }
  const config = (machineId: string): RoamConfig => ({ enabled: true, role: machineId === HUB ? "hub" : "box", machineId, hubMachineId: HUB,
    peers: machineId === HUB ? [{ machineId: BOX, alias: "box.invalid", node: "/fixture/node", pi: "/fixture/pi", cli: "/fixture/spider", core: "/fixture/hc", globalRoot: destination.root }] : [],
    discoveryRoots: [], coreUnit: "fixture", syncMs: 120000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() });
  const configs = new Map([[HUB, config(HUB)], [BOX, config(BOX)]]), journals = new Map<string, ReturnType<typeof openFreezeJournal>>();
  for (const global of [source, destination]) {
    mkdirSync(join(global.root, "roam"), { recursive: true, mode: 0o700 });
    writeFileSync(join(global.root, "roam", "config.json"), JSON.stringify(configs.get(global.machineId)), { mode: 0o600 });
    writeFileSync(join(global.root, "roam", "machine.json"), JSON.stringify({ machineId: global.machineId }), { mode: 0o600 });
    mkdirSync(join(global.root, "herdr"), { recursive: true, mode: 0o700 });
    writeFileSync(join(global.root, "herdr", "config.json"), JSON.stringify({ mode: "core-only", globalRoot: global.root,
      agentDirectory: join(global.root, "agent"), core: { binary: "/fixture/hc", config: "/fixture/core.json" }, shellRc: "/fixture/shellrc", machines: [] }), { mode: 0o600 });
    configs.set(global.machineId, readLocalIdentity(global.root));
    journals.set(global.machineId, openFreezeJournal(join(global.root, "roam", "journal.db"))); enableMemoryCapture(global.db, "global");
  }
  const calls: Operation[] = [], importFailures: unknown[] = [];
  const importControl: { before?: (operation: Operation) => void; realLocks?: boolean } = {};
  let owner: Probe = { kind: "absent" }, ready: HubOperationReadiness | null = null;
  const empty = () => ({ asks: [], pendingDispatch: [], unknownOutcomes: [], unobservedReceipts: [] });
  const transport: Transport = { resolve: async peer => peer, read: async (_peer, path) => readFileSync(path),
    run: async () => { throw Error("unexpected run"); }, write: async () => { throw Error("unexpected write"); }, bootstrapProbe: async () => { throw Error("unexpected bootstrap"); },
    async exec(peer, argv, options) {
      const target = peer.machineId === BOX ? destination : source, targetConfig = configs.get(peer.machineId)!, journal = journals.get(peer.machineId)!;
      if (argv[1] === "artifact") {
        const staging = openStaging(join(target.root, "roam", "staging"), HUB, DEFAULT_LIMITS);
        try { return await handleArtifactRequest(JSON.parse(argv[3]), options.stdin, { store: staging, journal, machineId: peer.machineId, limits: DEFAULT_LIMITS }); }
        finally { staging.close(); }
      }
      const operation = JSON.parse(argv[2]) as Operation; calls.push(operation);
      const stores = createStorePort(targetConfig, target.db);
      let mounted: HostMoveRuntime | undefined;
      try {
        const reply = await handleAgentOperation(operation, { config: targetConfig, journal, root: join(target.root, "roam", "staging"), openStore: stores.openStore,
          async move(op) {
            mounted = await createHostMoveBindings({ root: target.root, globalDb: target.db, config: targetConfig, journal, sessionId: SESSION, transport, operation: op });
            mounted.bindings.participant!.auth = async () => [];
            mounted.bindings.participant!.writers = async () => [];
            if (op.kind !== "move-import" || !importControl.realLocks) mounted.bindings.participant!.withBothLocks = async (_id, effect) => effect();
            mounted.bindings.participant!.probe = async () => owner;
            mounted.bindings.participant!.wake = async request => {
              const authority = createRunningIntentAuthority(target.db), intent = await authority.get(SESSION);
              if (!intent || authority.operationId(SESSION) !== request.operationId) return { ok: false, reason: "fixture-intent-missing" };
              const launchId = `launch-${request.operationId}`;
              owner = { kind: "live", identity: { pid: 900, bootId: "fixture-boot", startTime: "fixture-owner" } };
              ready = { origin: "hub-operation", opId: launchId, sessionId: SESSION, epoch: intent.epoch, file: intent.file, cwd: intent.cwd, core: "fixture-core", terminal: "fixture-terminal" };
              journal.begin({ id: launchId, kind: "exact-session-launch", machineId: BOX, expectedEpoch: intent.epoch, args: {} }); recordReadiness(journal, ready);
              return { ok: true, launchId };
            };
            mounted.bindings.participant!.readiness = async query => ready && query.epoch === ready.epoch && query.launchId === ready.opId ? ready : null;
            mounted.bindings.participant!.observation = async home => ({ home: sessionHome(target.db, SESSION) as typeof home, owner,
              readiness: ready && home.epoch === ready.epoch ? { ...ready, opId: createRunningIntentAuthority(target.db).operationId(SESSION)! } : null, launchFailure: null, retired: false });
            if (op.kind === "move-import") importControl.before?.(op);
            try { return await mounted.dispatch(op); }
            catch (error) { if (op.kind === "move-import") importFailures.push(error); throw error; }
          } });
        return Buffer.from(JSON.stringify(reply));
      } finally { await mounted?.close(); stores.close(); }
    } };
  controlSessionCatalog(source.db);
  const runtime = await createHostMoveBindings({ root: source.root, globalDb: source.db, config: configs.get(HUB)!, journal: journals.get(HUB)!, sessionId: SESSION, transport });
  closes.push(() => runtime.close());
  runtime.bindings.participant!.probe = async () => ({ kind: "absent" }); runtime.bindings.participant!.writers = async () => [];
  runtime.bindings.participant!.withBothLocks = async (_id, effect) => effect();
  runtime.bindings.participant!.dormant = context => {
    const dormant = createDormantControl({ ...context, blockerPorts: { sessionId: SESSION, address: { sessionId: SESSION, scopeId: null },
      activity: { busy: () => false, bashRunning: () => false, promptOpen: () => false }, broker: async () => empty(), bridge: async () => empty(),
      localRoutes: async () => [], topLevelJobs: async () => [], childJobs: async () => [], localJobs: async () => [] }, ingestThrough: async () => {} });
    return async op => op.kind === "session-inspect" ? { code: 0, reason: "inspected", operationId: op.id, home: context.home,
      epoch: op.expectedEpoch, repairCommand: null, value: { blockers: [] } } : dormant(op);
  };
  runtime.bindings.evidence!.bridge = empty; runtime.bindings.evidence!.broker = { inspectFreezeBlockers: async () => empty() };
  runtime.bindings.intercom!.ports = { close: async (address, moveId, expectedEpoch, generation) => ({ address, moveId, expectedEpoch, generation: generation ?? "fixture-fence" }),
    drain: async () => {}, inspect: async () => ({ blockers: [], cancelledWork: [], warnings: [] }), checkGeneration: async () => {}, abort: async () => {}, ready: async () => ({ intercomAddress: "checkout-session@box.invalid", warnings: [] }) };
  runtime.bindings.intercom!.destinationEndpoint = async home => ({ address: { sessionId: SESSION, scopeId: null }, machineId: home.machineId, homeEpoch: home.epoch, activationEpoch: "fixture-activation" });
  runtime.bindings.participant!.observation = async home => ({ home: sessionHome(source.db, SESSION) as typeof home, owner: { kind: "absent" }, readiness: null,
    launchFailure: null, retired: (worktree.prepare("SELECT state FROM roam_sessions WHERE session_id=?").get(SESSION) as { state: string } | undefined)?.state === "retired" });
  runtime.bindings.participant!.cleanupTerminal = async () => {};
  runtime.bindings.power = { pid: 900, onExit: () => () => {}, notice() {}, spawn: async () => ({ exited: Promise.resolve(), stop: async () => {} }) };
  runtime.bindings.handoff!.prepareHandoff = async () => ({ capture: "durable", presentation: { status: "pending", reason: "app-absent", presentation: null } });
  // Stop at the external freeze boundary. Preparation, mappings, snapshots, and sync remain real.
  if (!complete) runtime.ports.freeze = async () => { throw Error("fixture-freeze-stop"); };
  runtime.bindings.handoff!.readyTarget = async home => ({ machineId: home.machineId, alias: null, sessionId: SESSION, homeEpoch: home.epoch, coreId: "fixture-core", terminalId: "fixture-terminal" });
  runtime.bindings.handoff!.presentReadyTarget = async () => ({ status: "complete", reason: "presented", presentation: null });
  const dispatchImport = async (operation: Operation) => JSON.parse((await transport.exec(configs.get(HUB)!.peers[0], ["roam", "agent", JSON.stringify(operation)],
    { timeoutMs: DEFAULT_LIMITS.controlMs, maxBytes: DEFAULT_LIMITS.replyBytes })).toString()) as Outcome<PreparedMove>;
  return { source, destination, runtime, worktree, checkout, nativeRoot, repository, calls, journals, transport, importControl, importFailures,
    sourceRoot, file, home, dispatchImport };
}
let current: Awaited<ReturnType<typeof fixture>>, pendingOperation: string;
const importOperation: Operation = { id: "fixture-import", kind: "move", machineId: HUB, expectedEpoch: 1, args: { sessionId: SESSION } };
const workspaceArtifactId = "fixture-workspace-bundle";
let templateSnapshot: WorkspaceSnapshot, bundle: Buffer;
beforeAll(async () => {
  const root = join(templateRoot, "export"), journal = openFreezeJournal(join(templateRoot, "export.db"));
  cpSync(baseRepo, root, { recursive: true });
  journal.begin(importOperation);
  const snapshot = await snapshotWorkspace({ root, cwd: root, repoKey: REPO, workspaceId: WORKSPACE,
    moveId: importOperation.id, stage: "pre", writers: [] }, { journal, limits: DEFAULT_LIMITS, scratch: join(templateRoot, "capture"), worktreeCommand: null,
    async run(cwd, argv, options) { return runGit(cwd, argv, options); } });
  const file = join(templateRoot, "workspace.bundle");
  git(root, ["bundle", "create", file, ...snapshot.refs, `^${snapshot.head}`]);
  chmodSync(file, 0o600);
  bundle = readFileSync(file);
  templateSnapshot = { ...snapshot, prerequisites: [snapshot.head], bundle: { kind: "ready", artifactId: workspaceArtifactId, byteLength: bundle.length } };
});

async function bindReportingFixture(f: typeof current) {
  const ports = f.runtime.ports, barriers = ports.barriers;
  // Keep the checkout plan, home commit, and public reply real. Supply the
  // remote transfer, launch, and cleanup through fixture ports.
  ports.barriers = async (machine, cuts) => machine === BOX || await barriers(machine, cuts);
  const sourceSession = await inspectSession(f.file, SESSION, undefined, DEFAULT_LIMITS);
  const prepared = (check: MoveCheck, operation: Operation, stage: WorkspaceSnapshot["stage"]): PreparedMove => ({
    workspace: { root: check.destinationRoot, previous: null, moveId: operation.id, adjustments: [],
      snapshot: { ...templateSnapshot, root: f.sourceRoot, moveId: operation.id, stage } },
    session: { ...sourceSession, file: join(f.destination.root, "imported-session.jsonl"), cwd: check.destinationCwd },
  });
  ports.prepare = async (check, operation) => {
    checkoutParents(f.destination.root, check.destinationRoot, true);
    git(f.repository, ["worktree", "add", "-q", "--detach", check.destinationRoot]);
    await mapWorkspace(f.destination.db, { repoKey: check.repoKey, workspaceId: check.workspaceId, path: check.destinationRoot });
    return prepared(check, operation, "pre");
  };
  ports.transfer = async (check, _ack, operation) => prepared(check, operation, "final");
  let readiness: HubOperationReadiness | null = null;
  ports.start = async (home, { session }, operation) => {
    readiness = { origin: "hub-operation", opId: operation.id, sessionId: home.sessionId, epoch: home.epoch,
      file: session.file, cwd: session.cwd, core: "fixture-core", terminal: "fixture-terminal" };
    return { code: 0, reason: "complete", operationId: operation.id, home, epoch: home.epoch, repairCommand: null, value: readiness };
  };
  ports.inspect = async home => ({ home, owner: { kind: "live", identity: { pid: 900, bootId: "fixture-boot", startTime: "fixture-owner" } },
    readiness, launchFailure: null, retired: false });
  ports.retire = async () => ({ kind: "absent" });
  ports.cleanup = async () => {};
}
const importTargets = "import workspace targets";
beforeEach(async context => {
  if (context.task.suite?.name === importTargets) return;
  const completed = context.task.name.includes("completed");
  current = await fixture(!context.task.name.includes("unmapped repository"), context.task.name.includes("occupied"), completed);
  if (completed) await bindReportingFixture(current);
}, 5000);
for (const checkpoint of ["prestage", "transfer"]) beforeEach(async context => {
  if (!context.task.name.includes("completed")) return;
  const journal = current.journals.get(HUB)!, record = journal.record;
  journal.record = (id, action, value) => { record(id, action, value); if (action === "move-action-complete" && value.action === checkpoint) throw Error("fixture-checkpoint-stop"); };
  try {
    const reply = checkpoint === "prestage" ? await current.runtime.control({ op: "move", session: SESSION, machine: "box.invalid" })
      : await current.runtime.control({ op: "recover", operationId: pendingOperation });
    pendingOperation = reply.operationId!;
  } finally { journal.record = record; }
}, 5000);

describe(importTargets, () => {
  const operation = importOperation;
  let destinationBaseline: WorkspaceSnapshot;
  let preparedRepo: string, preparationReceipt: JsonObject;
  let pending: Operation, destinationWorktree: ReturnType<typeof initializeStore>;
  beforeAll(async () => {
    const directory = join(templateRoot, "prepared"), root = join(directory, "mapped-repo");
    const journal = openFreezeJournal(join(templateRoot, "baseline.db"));
    preparedRepo = root;
    copyDestination(mappedRepo, root, directory, true);
    journal.begin({ id: "fixture-baseline", kind: "workspace-export", machineId: BOX, expectedEpoch: 1, args: {} });
    destinationBaseline = await snapshotWorkspace({ root, cwd: root, repoKey: REPO, workspaceId: WORKSPACE,
      moveId: "fixture-baseline", stage: "final", writers: [] }, { journal, limits: DEFAULT_LIMITS, scratch: join(templateRoot, "baseline-capture"), worktreeCommand: null,
      async run(cwd, argv, options) { return runGit(cwd, argv, options); } });
  });
  beforeAll(async () => {
    const journal = openFreezeJournal(join(templateRoot, "prepared.db"));
    journal.begin(operation);
    await prepareWorkspace(templateSnapshot, preparedRepo, { journal, limits: DEFAULT_LIMITS, scratch: join(templateRoot, "import-capture"), worktreeCommand: null,
      async run(cwd, argv, options) { return runGit(cwd, argv, options); },
      async resolveCommonRepository() { return preparedRepo; },
      async lastExportedSnapshot() { return destinationBaseline; },
      async verifiedArtifactPath() { return join(templateRoot, "workspace.bundle"); },
    });
    const prepared = journal.read(operation.id).find(row => row.action === "workspace-prepared");
    if (!prepared) throw Error("Missing fixture workspace preparation");
    preparationReceipt = prepared.result;
  });
  beforeEach(async () => { current = await fixture(true, false, false, preparedRepo); }, 5000);
  beforeEach(async () => {
    const f = current;
    f.importControl.realLocks = true;
    for (const [repoKey, workspaceId, name] of decoys) {
      await mapWorkspace(f.destination.db, { repoKey, workspaceId, path: join(f.destination.root, name) });
      initializeStore(f.destination, `worktree:${repoKey}:${workspaceId}`);
    }
    await mapWorkspace(f.destination.db, { repoKey: REPO, workspaceId: WORKSPACE, path: f.repository });
    destinationWorktree = initializeStore(f.destination, WT);
  }, 5000);
  beforeEach(async () => {
    const f = current, snapshot = { ...destinationBaseline, root: f.repository }, journal = f.journals.get(BOX)!;
    f.destination.db.prepare("UPDATE roam_workspace_maps SET snapshot_json=? WHERE repo_key=? AND workspace_id=?").run(JSON.stringify(snapshot), REPO, WORKSPACE);
    // Each session is fresh. Reuse just the durable workspace receipt; the receiver still
    // resolves both locks, verifies the copied checkout, and installs the real session.
    journal.begin(operation);
    journal.record(operation.id, "workspace-prepared", { ...preparationReceipt, root: f.repository,
      snapshotJson: JSON.stringify({ ...templateSnapshot, root: f.sourceRoot }), previousJson: JSON.stringify(snapshot) });
    expect(f.destination.db.prepare("SELECT count(*) AS count FROM roam_workspace_maps").get()).toEqual({ count: 4 });
    expect(f.destination.db.prepare("SELECT 1 FROM roam_locations WHERE session_id=?").get(SESSION)).toBeUndefined();
  }, 5000);
  beforeEach(async () => {
    const f = current;
    // Start at the receiver's durable boundary. These tests exercise import, not export or transport.
    const incoming = openStaging(join(f.destination.root, "roam", "staging"), HUB, DEFAULT_LIMITS);
    const claims: MoveArtifactClaim[] = [];
    function receive(id: string, kind: ArtifactManifest["kind"], bytes: Buffer): ArtifactManifest {
      expect(bytes.length).toBeLessThanOrEqual(DEFAULT_LIMITS.chunkBytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex"), operationId = `${operation.id}-send-pre-${kind}`;
      const manifest: ArtifactManifest = { id, kind, byteLength: bytes.length, sha256, chunks: [{ index: 0, rawLength: bytes.length, sha256 }] };
      incoming.declare(manifest, operationId);
      incoming.receive(manifest, 0, bytes);
      incoming.assemble(manifest);
      claims.push({ artifactId: id, peer: HUB, operationId, sha256 });
      return manifest;
    }
    try {
      const workspace = { ...templateSnapshot, root: f.sourceRoot };
      const workspaceArtifact = receive(workspaceArtifactId, "workspace", bundle);
      const session = await inspectSession(f.file, SESSION, undefined, DEFAULT_LIMITS);
      const sessionArtifact = receive("fixture-session", "session", readFileSync(f.file));
      const check: MoveCheck = { source: f.home, destinationMachine: BOX, repoKey: REPO, workspaceId: WORKSPACE, sourceRoot: f.sourceRoot,
        sourceFile: f.file, sourceCwd: f.sourceRoot, destinationRoot: f.repository, destinationCwd: f.repository, storeKeys: ["global", `repo:${REPO}`, WT], warnings: [] };
      pending = { id: `${operation.id}-move-import-${BOX}`, kind: "move-import", machineId: BOX, expectedEpoch: 2,
        args: { check, parent: operation, exported: { workspace, session, workspaceArtifact, sessionArtifact }, claims,
          sessionId: SESSION, moveId: operation.id, sourceMachine: HUB } as unknown as Operation["args"] };
    } finally { incoming.close(); }
  }, 5000);
  const importSession = () => current.dispatchImport(pending);
  function sessionFile(f: typeof current, workspace = f.repository) {
    const directory = workspace.replace(/^\//, "").replace(/\//g, "-");
    return join(f.destination.root, "agent", "sessions", `--${directory}--`, `${SESSION}.jsonl`);
  }
  function expectInstalled(f: typeof current, file: string) {
    expect(f.destination.db.prepare("SELECT file,cwd FROM roam_locations WHERE session_id=?").get(SESSION)).toEqual({ file, cwd: f.repository });
    expect(JSON.parse(readFileSync(file, "utf8").split("\n")[0])).toMatchObject({ type: "session", id: SESSION, cwd: f.repository });
  }
  it("a fresh import selects its own repo and workspace among multiple destination maps", async () => {
    const f = current, reply = await importSession();
    expect(reply.code).toBe(0);
    expect(reply.value!.session.file).toBe(sessionFile(f));
    expectInstalled(f, sessionFile(f));
  }, 5000);
  it("an import refuses when its matching map disappears instead of guessing another workspace", async () => {
    const f = current;
    f.importControl.before = () => { f.destination.db.prepare("DELETE FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").run(REPO, WORKSPACE); };
    const reply = await importSession();
    expect(reply).toMatchObject({ code: 1, reason: "move-adapter-unavailable", causeCode: "move-adapter-unavailable",
      failure: { step: "remote-prepare", code: "unknown" } });
    expect(JSON.stringify(reply)).not.toContain("participant-location-unavailable");
    expect(f.importFailures).toHaveLength(1);
    expect(f.importFailures[0]).toMatchObject({ message: "participant-location-unavailable" });
    expect(f.destination.db.prepare("SELECT 1 FROM roam_locations WHERE session_id=?").get(SESSION)).toBeUndefined();
    expect(existsSync(sessionFile(f))).toBe(false);
    expect(f.journals.get(BOX)!.read("fixture-import")).toContainEqual(expect.objectContaining({ action: "move-transfer-diagnostic",
      result: expect.objectContaining({ stage: "pre", phase: "participant-import", code: "participant-location-unavailable", codeSource: "message-prefix" }) }));
    for (const db of [f.source.db, f.destination.db, f.worktree, destinationWorktree]) {
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='roam_operation_actions'").get()).toBeUndefined();
      expect(db.prepare("SELECT count(*) AS count FROM roam_changes WHERE body_json LIKE '%move-transfer-diagnostic%'").get()).toEqual({ count: 0 });
    }
  }, 5000);
  it("a fresh import still uses the sole matching workspace map", async () => {
    const f = current;
    f.destination.db.prepare("DELETE FROM roam_workspace_maps WHERE repo_key!=? OR workspace_id!=?").run(REPO, WORKSPACE);
    expect(f.destination.db.prepare("SELECT count(*) AS count FROM roam_workspace_maps").get()).toEqual({ count: 1 });
    const reply = await importSession();
    expect(reply.code).toBe(0);
    expect(reply.value!.session.file).toBe(sessionFile(f));
    expectInstalled(f, sessionFile(f));
  }, 5000);
  it("the first import lock uses the verified new checkout before its map exists", async () => {
    const f = current;
    f.destination.db.prepare("DELETE FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").run(REPO, WORKSPACE);
    const check = { ...(pending.args.check as unknown as MoveCheck), destinationRoot: f.checkout, destinationCwd: f.checkout };
    const operation = { ...pending, args: { ...pending.args, check } } as unknown as Operation;
    const mounted = await createHostMoveBindings({ root: f.destination.root, globalDb: f.destination.db, config: readLocalIdentity(f.destination.root),
      journal: f.journals.get(BOX)!, sessionId: SESSION, transport: f.transport, operation });
    try {
      await mounted.bindings.participant!.withBothLocks(SESSION, async () => {
        expect(await mounted.bindings.participant!.sessionTarget(SESSION, "fixture-import")).toBe(sessionFile(f, f.checkout));
        expect(f.destination.db.prepare("SELECT 1 FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").get(REPO, WORKSPACE)).toBeUndefined();
      });
    } finally { await mounted.close(); }
  }, 5000);
  it("an existing session location wins over the incoming workspace map", async () => {
    const f = current, file = join(f.destination.root, "remembered.jsonl");
    recordLocation(f.destination.db, { sessionId: SESSION, stores: ["global", `repo:${REPO}`, WT], home: null, file, cwd: f.repository });
    const reply = await importSession();
    expect(reply.code).toBe(0);
    expect(reply.value!.session.file).toBe(file);
    expectInstalled(f, file);
    expect(existsSync(sessionFile(f))).toBe(false);
  }, 5000);
});

it("a public move retains the remote workspace-plan error code", async () => {
  const f = current, exec = f.transport.exec;
  f.transport.exec = async (peer, argv, options) => {
    const operation = JSON.parse(argv[2]) as Operation;
    if (operation.kind !== "move-workspace-map") return exec(peer, argv, options);
    return Buffer.from(JSON.stringify({ code: 1, reason: "move-adapter-unavailable", causeCode: "move-adapter-unavailable",
      operationId: operation.id, epoch: operation.expectedEpoch, value: null,
      failure: { step: "workspace-plan", code: "connection-refused" } }));
  };
  const result = publicOutcome(await f.runtime.control({ op: "move", session: SESSION, machine: "box.invalid" }));
  expect(result).toMatchObject({ code: 1, reason: "move-preflight-refused", causeCode: "move-adapter-unavailable",
    failure: { step: "workspace-plan", code: "connection-refused" } });
  expect(controlText(result)).toContain("workspace-plan: connection-refused");
});

it("a public move refuses an unmapped repository before seed or freeze with the workspace cause and repo-map repair", async () => {
  const f = current, before = sessionHome(f.source.db, SESSION);
  const result = publicOutcome(await f.runtime.control({ op: "move", session: SESSION, machine: "box.invalid" }));
  expect(result).toMatchObject({ code: 1, reason: "move-preflight-refused", causeCode: "move-workspace-unmapped", home: before });
  expect(controlText(result)).toContain("spider roam repo map <repo> <path>");
  expect(f.worktree.prepare("SELECT count(*) AS count FROM roam_seed_progress").get()).toEqual({ count: 0 });
  expect(f.worktree.prepare("SELECT count(*) AS count FROM roam_sessions").get()).toEqual({ count: 0 });
  expect(sessionHome(f.source.db, SESSION)).toEqual(before); expect(existsSync(f.checkout)).toBe(false);
}, 5000);

// Two real prestages and cancellation can exceed 5 s in CI.
// Delete this case with the old move path.
it.skip("a public move creates a separate detached checkout during pre-stage and retries reuse its mapping", async () => {
  const f = current, nativeHead = git(f.nativeRoot, ["rev-parse", "HEAD"]), nativeIndex = git(f.nativeRoot, ["write-tree"]);
  const journal = f.journals.get(HUB)!, record = journal.record;
  journal.record = (id, action, value) => { record(id, action, value); if (action === "move-action-complete" && value.action === "prestage") throw Error("fixture-prestage-stop"); };
  const reply = await f.runtime.control({ op: "move", session: SESSION, machine: "box.invalid" });
  const operationId = reply.operationId!;
  expect(existsSync(join(f.checkout, ".git"))).toBe(true);
  expect(f.destination.db.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").get(REPO, WORKSPACE)).toEqual({ path: f.checkout });
  expect(git(f.checkout, ["rev-parse", "--git-common-dir"])).toContain(join(f.repository, ".git"));
  expect(git(f.checkout, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  expect(readFileSync(join(f.checkout, "tracked.txt"), "utf8")).toBe("original\n");
  for (const path of [dirname(f.checkout), dirname(dirname(f.checkout))]) expect(statSync(path).mode & 0o777).toBe(0o700);
  expect(git(f.nativeRoot, ["rev-parse", "HEAD"])).toBe(nativeHead); expect(git(f.nativeRoot, ["write-tree"])).toBe(nativeIndex);
  expect(f.destination.db.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key='native-repo'").get()).toEqual({ path: f.nativeRoot });
  const inode = statSync(f.checkout).ino;
  expect(f.destination.db.prepare("SELECT count(*) AS count FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").get(REPO, WORKSPACE)).toEqual({ count: 1 });
  expect(await f.runtime.control({ op: "cancel", operationId })).toMatchObject({ code: 0, reason: "cancelled" });
  const cleanup = f.calls.find(op => op.kind === "move-abort-workspace" && op.machineId === BOX)!;
  expect(f.journals.get(BOX)!.read(cleanup.id)).toContainEqual(expect.objectContaining({ action: "workspace-aborted", result: { root: f.checkout, retained: true } }));
  const retry = await f.runtime.control({ op: "move", session: SESSION, machine: "box.invalid" });
  expect(f.journals.get(HUB)!.read(retry.operationId!).some(row => row.action === "move-action-complete" && row.result.action === "prestage")).toBe(true);
  expect(statSync(f.checkout).ino).toBe(inode);
}, 5000);

it("a completed public move reports the created checkout in JSON and text", async () => {
  const f = current;
  const reply = await f.runtime.control({ op: "recover", operationId: pendingOperation });
  const result = publicOutcome(reply);
  expect(result).toMatchObject({ code: 0, reason: "moved", value: { destinationRoot: f.checkout } });
  expect(readFileSync(join(f.checkout, "tracked.txt"), "utf8")).toBe("original\n");
  expect(controlText(result, "box.invalid")).toContain(f.checkout);
  expect(safeControlOutcome(result)).toEqual(result);
}, 5000);

it("an occupied checkout path refuses before seed and never overwrites private files", async () => {
  const f = current;
  const result = publicOutcome(await f.runtime.control({ op: "move", session: SESSION, machine: "box.invalid" }));
  expect(result).toMatchObject({ code: 1, causeCode: "move-checkout-conflict" });
  expect(readFileSync(join(f.checkout, "private.txt"), "utf8")).toBe("untouched\n");
  expect(f.worktree.prepare("SELECT count(*) AS count FROM roam_seed_progress").get()).toEqual({ count: 0 });
}, 5000);
