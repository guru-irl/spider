import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import nodeFs, { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import nodeUrl, { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrate, openDb, openDbReadOnly, type Db } from "@spider/db-core";
import * as handoff from "@spider/herdr/jobs/handoff";
import * as idLock from "@spider/herdr/sessions/id-lock";
import { canonicalScopedJson, portableEnvelope, readScopedStoreIdentity, type ScopedLedgerRow } from "@spider/db-core/roam/scoped-prefix";
import { seedSession } from "@spider/db-core/roam/seed";
import { assertOwner, commitChange, readWork } from "@spider/ledger";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { recordUnresolved } from "@spider/db-core/roam/upgrade-readback";
import { homeHistory } from "@spider/db-core/roam/upgrade-history";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { associateFolder, linkVerifiedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { writeRoamMachineRole } from "@spider/db-core/roam/machine-role";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import { checkDelivery, checkedCut, confirmedCut, evidenceDigest, type ReplayedCut } from "@spider/db-core/roam/upgrade-evidence";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import { assertMoveBinding, putPlan, readUpgrade, readAck, readBinding, readPlan, readRelease, readRoot } from "@spider/db-core/roam/upgrade-state";
import { nativeInput, roamingInput } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { verifyV14Archive } from "../../../db-core/src/__tests__/fixtures/v14-archive";
import { openJournal } from "../journal";
import { collectOffline } from "../ledger-upgrade-inventory";
import { confirmedFiles } from "../ledger-upgrade-check";
import { confirmedManifest, prepareConfirmedBackups, releaseDigest, runLedgerUpgradeCli, upgradeLocal } from "../ledger-upgrade";
import { assertReleased, upgradePlan } from "../ledger-upgrade-sync";
import { createStorePort } from "../stores";
import { createSync } from "../sync";
import type { Clock, Peer, Transport } from "../contracts";
import { assertLedgerArrival, createLedgerGate, ledgerMoveCut, moveRows, withLedgerOperation, type LedgerAccess } from "../relocate/ledger-gate";
import { setHome } from "../relocate/set-home";
import type { MovingHome, RelocateId, RunningHome, SessionId } from "../relocate/types";
import { createHomeStore } from "../relocate/home";
import { createV0ArtifactTransport, createV0SyncTransport, dispatchRelocateAgent, parseAgentRequest } from "../relocate/remote";
import { readLocalIdentity } from "../runtime";
import { unexpectedBootstrapProbe } from "./transport-fixture";

const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const key = "worktree:fixture-repo:fixture-workspace", root = "parent";
const archive = process.env.LEDGER_V14_SOURCE;
verifyV14Archive(archive, "LEDGER_V14_SOURCE", 118, "6ed992e61792ff2b1f534ef02f0d069122d3db34e6d19ef95a9c9ff900f4d89c");
const processFile = fileURLToPath(new URL("../../../db-core/src/__tests__/fixtures/ledger-v14-process.mjs", import.meta.url));

// Use a private release directory, as in the release binding tests. Only the
// entry location changes: the package and both CLI files are hashed on disk.
function releaseAt(dir: string) {
  const pkg = join(dir, "package"), entries = join(pkg, "dist", "roam");
  mkdirSync(entries, { recursive: true, mode: 0o700 });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry"); writeFileSync(join(entries, "cli-main.mjs"), "main");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  return releaseDigest(pkg);
}

const modes = ["sealed", "first", "last", "empty"];
it("refuses an archived receiver missing only the last prior slot", () => {
  const scratchRoot = process.env.SPIDER_GLOBAL_ROOT!;
  const dir = realpathSync(mkdtempSync(join(scratchRoot, "ledger-gap-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const files: { mode: string; machineId: string; file: string }[] = JSON.parse(execFileSync(process.execPath,
    [processFile, archive!, dir, "exchange", "gap"], { encoding: "utf8" }));
  for (const mode of modes) {
    const [home, copy] = [hub, box].map(machine => {
      const file = files.find(row => row.machineId === machine && row.mode === mode)!.file;
      const result = inspectLegacyFile(file, "worktree", { scratchRoot });
      if (result.kind !== "present") throw new Error("Missing archived store");
      return result.inventory;
    });
    expect([home.head, copy.head]).toEqual([3, 2]);
    expect(checkDelivery(home, copy)).toEqual([{ sender: hub, seq: 3, reason: "tail" }]);
    const stores = [home, copy].map(inventory => ({ globalRoot: dir, machine: inventory.machine!, inventory }));
    const writers = [hub, box];
    expect(() => checkedCut(stores, { hub, writers, observed: writers, generation: evidenceDigest(stores),
      release: evidenceDigest("release"), limit: 65536, missing: [], operations: [], placements: [], backup: [],
      pins: stores.map(({ inventory, machine }) => ({ machine, instance: inventory.file.instance, stream: inventory.stream!, key })),
      owners: stores.map(({ inventory, machine }) => ({ machine, instance: inventory.file.instance, project: key, session: root, root })),
    }, evidenceDigest(stores), [])).toThrow(/Incomplete delivery/);
  }
});

function cohort(mode: string) {
  const f = roamingInput(mode === "empty" ? "empty" : "first");
  releaseAt(f.control);
  const cohort = "mapped-dispatch";
  const peer: Peer = { machineId: box, alias: "box.invalid", globalRoot: f.sources[1].globalRoot,
    node: "/fixture/node", cli: "/fixture/cli", pi: "/fixture/pi", core: "/fixture/core" };
  const parts = f.sources.map(source => {
    const { machine, globalRoot } = source;
    if (mode === "last" || mode === "sealed") {
      // The shared archive builder produces all four histories in one pass.
      copyFileSync(join(f.root, "exchange", `presync-${mode}-${machine}`, "store.db"), source.projects[0].path);
    }
    chmodSync(join(globalRoot, "roam"), 0o700);
    if (machine === box) {
      const directory = join(globalRoot, "roam", "stores");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const privateFile = join(directory, `${createHash("sha256").update(key).digest("hex")}.db`);
      renameSync(source.projects[0].path, privateFile);
      source.projects[0].path = privateFile;
    }
    writeFileSync(join(globalRoot, "roam", "config.json"), JSON.stringify({ enabled: true, machineId: machine, hubMachineId: hub,
      role: machine === hub ? "hub" : "box", peers: machine === hub ? [peer] : [], coreUnit: "fixture.service",
      limits: { retryDelaysMs: [] } }), { mode: 0o600 });
    const common = join(source.projects[0].project, ".git");
    mkdirSync(join(common, "spider"), { recursive: true });
    const repoPath = machine === box
      ? join(globalRoot, "roam", "stores", `${createHash("sha256").update("repo:fixture-repo").digest("hex")}.db`)
      : join(common, "spider", "repo.db");
    renameSync(source.repos[0].path, repoPath);
    source.repos[0].path = repoPath;
    const repo = openDb(source.repos[0].path, { fileMustExist: true });
    try { repo.exec("UPDATE roam_meta SET store_key='repo:fixture-repo',capture_enabled=1"); } finally { repo.close(); }
    const global = openDb(join(globalRoot, "spider.db"), { fileMustExist: true });
    try {
      global.prepare("UPDATE projects SET git_common_dir=?,db_path=?,repo_key='fixture-repo' WHERE project_key=?").run(common, source.projects[0].path, source.projects[0].project);
      writeRoamMachineRole(global, { version: 1, role: machine === hub ? "hub" : "box", machineId: machine, hubMachineId: hub });
      writeLocal(global, "mapping-redirect", key, source.projects[0].path);
      writeLocal(global, "mapping-redirect", "repo:fixture-repo", repoPath);
      global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)")
        .run(source.projects[0].project);
      global.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json) VALUES ('fixture-repo',?,NULL)")
        .run(source.projects[0].project);
      if (machine === box) {
        for (const [storeKey, file] of [[key, source.projects[0].path], ["repo:fixture-repo", repoPath]] as const) {
          const store = openDb(file, { fileMustExist: true });
          const streamId = store.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
          store.close();
          const stat = lstatSync(file, { bigint: true });
          linkVerifiedStore(global, { key: storeKey, file, storage: "private", machineId: machine, streamId,
            dev: String(stat.dev), ino: String(stat.ino) });
        }
        const folder = lstatSync(source.projects[0].project, { bigint: true });
        associateFolder(global, { path: source.projects[0].project, dev: String(folder.dev), ino: String(folder.ino),
          gitCommonDir: common, worktreeKey: key, repoKey: "repo:fixture-repo" });
      }
    } finally { global.close(); }
    if (machine === box) {
      for (const file of [source.projects[0].path, source.repos[0].path]) {
        const store = openDb(file, { fileMustExist: true });
        try { expect(store.pragma("wal_checkpoint(TRUNCATE)")).toBe(0); }
        finally { store.close(); }
      }
    }
    const content = collectOffline(source, { cohort, scratchRoot: f.control });
    expect(content.errors).toEqual([]);
    expect(content.files.flatMap(file => file.errors)).toEqual([]);
    return { content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") };
  });
  const refs = parts.flatMap(part => part.content.files.map(file => ({ part: part.sha256, file: file.path })));
  const holders = [key, "global", "repo:fixture-repo"].map(key => ({ key, parts: parts.map(part => part.sha256) }));
  const manifest = join(f.control, "bundle.json"), plan = join(f.control, "plan.json");
  writeFileSync(manifest, canonicalScopedJson({ version: 1, cohort, parts, writers: refs, stores: refs, holders, resolutions: [] }), { mode: 0o600 });
  const run = (...args: string[]) => {
    let out = "", err = "";
    const code = runLedgerUpgradeCli(args, { out: text => { out += text; }, err: text => { err += text; } });
    expect(code, err).toBe(0);
    return out.trim();
  };
  const digest = run("plan", "--manifest", manifest, "--limit", "65536", "--out", plan);
  const apply = (machine: string) => {
    vi.stubEnv("SPIDER_GLOBAL_ROOT", join(f.root, machine, "global"));
    try { run("apply", "--manifest", manifest, "--plan", plan, "--cohort", cohort, "--confirm", digest); }
    finally { vi.unstubAllEnvs(); }
  };
  const confirmed = (machine: string) => confirmedFiles(confirmedManifest(manifest, plan), cohort, digest, [])
    .filter(file => file.machine === machine);
  return { base: f.root, apply, confirmed, originals: parts[0].content.files.map(file => file.inventory!) };
}

it("retries the same confirmed plan after backup creation but before any file commits", () => {
  const { apply, confirmed } = cohort("empty");
  const files = confirmed(hub);
  expect(prepareConfirmedBackups(files, hub)).toHaveLength(3);
  apply(hub);
  for (const file of files) {
    const db = openDb(file.inventory.file.path, { fileMustExist: true });
    try { expect(db.pragma("user_version")).toBe(15); }
    finally { db.close(); }
  }
});

function connect(base: string, lose = true) {
  function open(machine: string) {
    const directory = join(base, machine, "global"), config = readLocalIdentity(directory);
    const globalDb = openDb(join(directory, "spider.db"), { fileMustExist: true });
    onTestFinished(() => { if (globalDb.raw.open) globalDb.close(); });
    const stagingRoot = join(directory, "roam", "staging");
    const stores = createStorePort(config, globalDb, { stagingRoot });
    onTestFinished(() => stores.close());
    if (!readStoreLink(globalDb, key)) {
      const store = stores.openStore(key).db, stat = lstatSync(store.raw.name, { bigint: true });
      linkVerifiedStore(globalDb, { key, file: store.raw.name, storage: machine === hub ? "native" : "private", machineId: machine,
        streamId: readScopedStoreIdentity(store).store.stream, dev: String(stat.dev), ino: String(stat.ino) });
    }
    return { config, globalDb, stores, stagingRoot, root: directory, db: stores.openStore(key).db,
      journal: openJournal(join(directory, "roam", "journal.db")) };
  }
  const source = open(hub), target = open(box);
  const clock: Clock = { now: () => 1_000_000, later() { throw new Error("Unexpected timer"); } };
  const steps: string[] = [], imports: string[] = [];
  const raw: Transport = {
    bootstrapProbe: unexpectedBootstrapProbe, async resolve(peer) { return peer; },
    async exec(peer, argv, options) {
      expect(peer.machineId).toBe(box);
      expect(argv).toEqual(["roam", "agent", "--v0"]);
      const request = parseAgentRequest(JSON.parse(options.stdin!.toString()));
      const response = await dispatchRelocateAgent(request, control);
      if (request.kind === "data" && request.operation.kind === "import") imports.push(request.operation.id);
      if (request.kind === "data" && request.operation.kind === "ledger-proof" && request.operation.args.storeKey === key) {
        const step = request.operation.args.step as { kind: string };
        steps.push(step.kind);
        if (step.kind === "verify" && lose && response.ok) {
          lose = false;
          throw new Error("Lost receipt reply");
        }
      }
      return Buffer.from(JSON.stringify(response));
    },
    async read(_peer, file) { return readFileSync(file); },
    async run() { throw new Error("Unexpected process"); }, async write() { throw new Error("Unexpected write"); },
  };
  const transport = createV0ArtifactTransport(createV0SyncTransport(raw), hub);
  const sync = createSync({ ...source, clock, transport });
  const limits = target.config.limits;
  const git = { journal: target.journal, limits, scratch: target.root, worktreeCommand: null, async run(): Promise<never> { throw new Error("Unexpected git"); } };
  const control = { ...target, limits, clock, transport, sync, git,
    homes: createHomeStore({ db: target.globalDb, hubMachineId: hub, localMachineId: box }),
    workspaceImport: { ...git, resolveCommonRepository: async () => null, lastExportedSnapshot: async () => null,
      verifiedArtifactPath: async () => null } };
  return { source, target, sync, steps, imports, transport };
}

const head = (db: Db) => db.prepare("SELECT max(seq) FROM roam_changes").pluck().get();
const matrix = ["hub", "box"].flatMap(first => modes.map(mode => ({ first, mode })));
it.each(matrix)("delivers $mode through mapped v0 and replays a lost reply, $first first", async ({ first, mode }) => {
  const { base, apply, originals } = cohort(mode);
  for (const machine of first === "hub" ? [hub, box] : [box, hub]) apply(machine);
  const { source, target, sync, steps, imports } = connect(base);
  const through = mode === "empty" ? 3 : 7;
  expect(readPlan(source.globalDb).holders).toHaveLength(6);
  expect(() => readPlan(target.globalDb)).toThrow();
  for (const [scope, db] of [["global", target.globalDb], ["worktree", target.db]] as const) {
    const original = originals.find(file => file.scope === scope)!;
    expect(original.head).toBe(scope === "global" ? 1 : 3);
    expect(readBinding(db)?.hubCut).toEqual(confirmedCut(original));
  }
  expect(head(target.db)).toBe(3);
  expect(head(source.db)).toBe(through);
  expect(target.db.prepare("SELECT * FROM ledger_work").all()).toEqual([]);
  const proof = readRoot(source.db, key, root);
  if (proof.kind !== "home") throw new Error("Expected hub home");
  expect(proof.value.ids).toEqual(source.db.prepare("SELECT change_id FROM roam_changes WHERE seq>3 ORDER BY seq").pluck().all());
  expect(proof.value.ids).toHaveLength(through - 3);
  const work = originals.find(file => file.scope === "worktree")!;
  const uuid = (mode === "last" ? "a" : "b").repeat(32), operation = JSON.stringify(["todo", root, uuid]);
  expect(proof.mapping).toEqual(work.tables.todos!.rows.filter(row => !row.done).map(row => {
    const selected = { instance: work.file.instance, id: row.id, session: row.session_id, uuid: row.uuid,
      text: row.text, seq: row.seq, created: row.created_at, updated: row.updated_at };
    return { instance: work.file.instance, id: row.id, session: root, uuid, digest: evidenceDigest(selected),
      workId: `work:${operation}`, number: 1 };
  }));
  expect(proof.mapping).toHaveLength(mode === "empty" ? 0 : 1);
  expect(proof.value).toMatchObject({ after: 3, through, count: proof.mapping.length, history: { count: 1 } });
  expect(readRoot(target.db, key, root)).toMatchObject({ kind: "waiting", expected: null });
  const lost = await sync.sync();
  expect(steps, JSON.stringify(lost)).toEqual(["expect", "verify"]);
  expect(lost.some(r => r.code)).toBe(true);
  const receipt = readAck(target.db, key, box);
  expect(receipt).toMatchObject({ cuts: [proof.value.home], entries: [{ kind: "verified", root, result: proof.value.result }] });
  expect(readRelease(source.globalDb, key, root)).toBeUndefined();
  expect(head(target.db)).toBe(through);
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  expect(imports).toHaveLength(mode === "empty" ? 0 : 1);
  const repo = "repo:fixture-repo";
  const emptyCut = confirmedCut(originals.find(file => file.scope === "repo")!);
  expect(emptyCut.through).toBe(0);
  expect(readBinding(target.stores.openStore(repo).db)?.hubCut).toEqual(emptyCut);
  expect(readAck(source.globalDb, repo, box)).toMatchObject({ cuts: [emptyCut], entries: [] });
  const released = assertReleased(source.globalDb, key, root);
  expect(readRelease(source.db, key, root)).toEqual(released);
  expect(readRelease(target.db, key, root)).toBeUndefined();
  for (const holder of readPlan(source.globalDb).holders) {
    const local = holder.machine === hub ? source : target;
    const ack = readAck(source.globalDb, holder.key, holder.machine);
    expect(ack).toBeDefined();
    expect(readAck(local.stores.openStore(holder.key).db, holder.key, holder.machine)).toEqual(ack);
  }
  expect(readAck(source.globalDb, key, hub)).toEqual(readAck(source.db, key, hub));
  expect(readAck(source.globalDb, key, box)).toEqual(receipt);
  expect(readAck(target.db, key, box)).toEqual(receipt);
  expect(() => assertMoveBinding(source.globalDb, source.db, root)).not.toThrow();
  const expected = mode === "empty" ? [] : [{ goal: mode === "last" ? "A" : "B", display_number: 1 }];
  for (const db of [source.db, target.db]) {
    expect(db.prepare("SELECT goal,display_number FROM ledger_work").all()).toEqual(expected);
    expect(db.prepare("SELECT revision,next_number FROM ledger_owners").all()).toEqual(expected.length ? [{ revision: 1, next_number: 2 }] : []);
    expect(db.prepare("SELECT change_id FROM roam_changes WHERE seq>3 ORDER BY seq").pluck().all()).toEqual(proof.value.ids);
    expect(db.prepare("SELECT id,phase,source_event_id FROM ledger_events").all()).toEqual(expected.length ?
      [{ id: `event:${operation}`, phase: "add", source_event_id: `parent:${operation}` }] : []);
    expect(db.prepare("SELECT operation_id FROM ledger_operations").pluck().all()).toEqual(expected.length ? [operation] : []);
    expect(db.prepare(`SELECT v.change_id FROM roam_versions v JOIN roam_changes c ON c.change_id=v.change_id
      WHERE v.entity LIKE 'ledger_%' AND v.deleted=0 ORDER BY c.seq`).pluck().all()).toEqual(proof.value.ids);
    expect(head(db)).toBe(through);
  }
});

it("delivers an edit made to converted work before the first sync", async () => {
  const { base, apply } = cohort("first");
  apply(hub); apply(box);
  const { source, target, sync } = connect(base, false);
  const owner = { project: key, sessionId: root };
  const id = source.db.prepare("SELECT id FROM ledger_work").pluck().get() as string;
  commitChange(source.db, owner, { op: "record", id, operationId: "early-edit", expectedRevision: 1, checkpoint: "Checked" });
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  expect(readWork(target.db, owner, id)).toMatchObject({ revision: 2, checkpoint: "Checked" });
  expect(() => assertMoveBinding(source.globalDb, source.db, root)).not.toThrow();
});

const sessionId = root as SessionId;
async function releasedPair(stateOnly = false) {
  const { base, apply } = cohort("first");
  if (stateOnly) {
    // These cases check committed state, not crash durability. Keep real writes
    // and flushes outside this case's private fixture root.
    const fds = new Set<number>();
    const { openSync, closeSync, fsyncSync } = nodeFs;
    const open = vi.spyOn(nodeFs, "openSync").mockImplementation((file, flags, mode) => {
      const fd = openSync(file, flags, mode);
      if (typeof file === "string" && (file === base || file.startsWith(base + sep))) fds.add(fd);
      return fd;
    });
    const close = vi.spyOn(nodeFs, "closeSync").mockImplementation(fd => { fds.delete(fd); closeSync(fd); });
    const flush = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => { if (!fds.has(fd)) fsyncSync(fd); });
    syncBuiltinESMExports();
    onTestFinished(() => { flush.mockRestore(); close.mockRestore(); open.mockRestore(); syncBuiltinESMExports(); });
  }
  apply(hub); apply(box);
  const pair = connect(base, false);
  if (stateOnly) {
    // These cases read committed records, not recovery after all connections close.
    // Keep a reader open so each journal operation does not checkpoint on close.
    for (const { root } of [pair.source, pair.target]) {
      const reader = openDbReadOnly(join(root, "roam", "journal.db"));
      if (!reader) throw new Error("Missing fixture journal");
      onTestFinished(() => reader.close());
      reader.prepare("SELECT 1 FROM roam_operations LIMIT 1").get();
    }
  }
  expect((await pair.sync.sync()).filter(r => r.code)).toEqual([]);
  expect(seedSession(pair.source.db, root, 1, key, 65_536, pair.source.globalDb).complete).toBe(true);
  expect((await pair.sync.sync()).filter(r => r.code)).toEqual([]);
  expect(moveRows(pair.source.db, key, root)).toEqual(moveRows(pair.target.db, key, root));
  return { base, ...pair };
}

it("releases a new hub session after conversion without changing the original receipt", async () => {
  const { source, target, sync } = await releasedPair(true);
  const original = assertReleased(source.globalDb, key, root);
  const id = "new-parent";
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,0,?)").run(id, hub);
  expect(readRoot(source.db, key, id)).toMatchObject({ kind: "home", mapping: [],
    value: { count: 0, ids: [], epoch: 1, history: { count: 0 } } });
  // A failed move check rolls back its transaction. Sync still has to discover this root.
  source.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('unseen',0,?)").run(hub);
  const inspect = source.db.raw.transaction(() => assertMoveBinding(source.globalDb, source.db, "unseen"));
  expect(() => inspect()).toThrow();
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  expect(assertReleased(source.globalDb, key, "unseen")).toMatchObject({ tip: { count: 0 } });
  expect(assertReleased(source.globalDb, key, root)).toEqual(original);
  expect(assertReleased(source.globalDb, key, id)).toMatchObject({ root: id, tip: { count: 0 } });
  expect(readRoot(target.db, key, id)).toMatchObject({ kind: "waiting", expected: { count: 0 } });
  expect(() => assertMoveBinding(source.globalDb, source.db, id)).not.toThrow();
  const proof = readRoot(source.db, key, id);
  if (proof.kind !== "home") throw new Error("Missing new home proof");
  const holders = readPlan(source.globalDb).holders.filter(pin => pin.key === key);
  const sender = holders.find(pin => pin.machine === hub)!, receiver = holders.find(pin => pin.machine === box)!;
  const { generation, manifest } = readAck(source.globalDb, key, box)!;
  const cut = ledgerMoveCut(source.globalDb, source.db, sender, proof.value, proof.value.history, holders);
  const observed = await sync.exchangeSeed(source.config.peers[0], key, { version: 1, kind: "verify", sender, receiver,
    operation: randomUUID(), generation, manifest, cuts: [cut], results: [proof.value] });
  expect(observed).toMatchObject({ kind: "verify", ack: { cuts: [cut] } });
  expect(source.globalDb.prepare("SELECT * FROM session_homes WHERE session_id=?").get(id)).toBeUndefined();
  expect(seedSession(source.db, id, 1, key, 65536, source.globalDb).complete).toBe(true);
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
});

it.each([false, true])("moves work written before the first proof round, restart: %s", async restart => {
  const pair = await releasedPair(true), { base } = pair;
  let { source, target, sync } = pair;
  const id = "box-before-proof" as SessionId;
  target.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,0,?)").run(id, box);
  const owner = { project: key, sessionId: id };
  const receipt = commitChange(target.db, owner, { op: "add", operationId: "before-proof", goal: "own work",
    doneWhen: "Verified", next: "Check" });
  expect(target.db.prepare("SELECT count(*) FROM roam_changes WHERE writer_session=? AND entity LIKE 'ledger_%'").pluck().get(id)).toBe(0);
  expect(seedSession(target.db, id, 1, key, 65536, target.globalDb).complete).toBe(true);
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  expect(source.db.prepare("SELECT id FROM ledger_work WHERE session_id=?").pluck().all(id)).toEqual([receipt.id]);
  source.globalDb.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination)
    VALUES (?,?,1,NULL,1,'running',NULL)`).run(id, box);
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  expect(readWork(target.db, owner, receipt.id).revision).toBe(1);
  expect(moveRows(source.db, key, id)).toEqual(moveRows(target.db, key, id));
  expect(assertReleased(source.globalDb, key, id)).toMatchObject({ root: id });

  const identity = vi.spyOn(handoff, "processStartIdentity").mockReturnValue("ledger-fixture-process");
  const boot = vi.spyOn(idLock, "localBootId").mockResolvedValue("00000000-0000-4000-8000-000000000003");
  onTestFinished(() => { identity.mockRestore(); boot.mockRestore(); });
  let homes = createHomeStore({ db: source.globalDb, hubMachineId: hub, localMachineId: hub });
  const initial = await homes.read(id);
  if (initial?.state !== "running") throw new Error("Missing box home");
  const moveId = `v0-${randomUUID()}` as RelocateId;
  const moving: MovingHome = { ...initial, moveId, state: "moving", destination: hub, epoch: 2, updatedAt: 2 };
  const arrival: RunningHome = { ...initial, moveId, machineId: hub, epoch: 3, updatedAt: 3 };
  const request = { sessionId: id, destinationMachine: hub };
  const streamId = readScopedStoreIdentity(target.db).store.stream;
  const through = Number(head(target.db));
  const makeGate = () => createLedgerGate(source.globalDb, { journal: source.journal, open: k => source.stores.openStore(k).db,
    peer: () => source.config.peers[0], syncGlobal: sync.syncGlobal, exchange: sync.exchangeSeed,
    movement: () => ({ source: initial, destination: hub, installed: true, compareRows: true, startedAt: 2,
      capture: [{ key, sender: box, streamId, through }] }) });
  let gate = makeGate();
  source.journal.begin({ id: moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 1, args: {} });
  await withLedgerOperation(async () => {
    expect(await gate(request, initial, "mark")).toEqual({ ok: true, value: undefined });
    expect(await homes.compareAndSwap(initial, moving)).toMatchObject({ kind: "applied" });
    target.db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(id);
    expect(() => commitChange(target.db, owner, { op: "record", id: receipt.id, operationId: "frozen",
      expectedRevision: 1, checkpoint: "Should fail" })).toThrow(/frozen/i);
  });
  if (restart) {
    for (const side of [source, target]) { side.stores.close(); side.globalDb.close(); }
    ({ source, target, sync } = connect(base, false));
    homes = createHomeStore({ db: source.globalDb, hubMachineId: hub, localMachineId: hub });
    gate = makeGate();
    expect(() => commitChange(target.db, owner, { op: "record", id: receipt.id, operationId: "still-frozen",
      expectedRevision: 1, checkpoint: "Should fail" })).toThrow(/frozen/i);
  }
  await withLedgerOperation(async () => {
    expect(await gate(request, moving, "commit")).toEqual({ ok: true, value: undefined });
    expect(await homes.compareAndSwap(moving, arrival)).toMatchObject({ kind: "applied" });
    expect(await gate(request, arrival, "resume")).toEqual({ ok: true, value: undefined });
    expect(await gate(request, arrival, "resume")).toEqual({ ok: true, value: undefined });
  });
  expect(() => assertLedgerArrival(source.globalDb, source.db, hub, arrival)).not.toThrow();
  source.db.prepare(`INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,3,'active')
    ON CONFLICT(session_id) DO UPDATE SET epoch=3,state='active'`).run(id);
  commitChange(source.db, owner, { op: "record", id: receipt.id, operationId: "after-move",
    expectedRevision: 1, checkpoint: "Arrived" });
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  for (const db of [source.db, target.db]) {
    expect(db.prepare("SELECT id FROM ledger_work WHERE session_id=?").pluck().all(id)).toEqual([receipt.id]);
    expect(readWork(db, owner, receipt.id)).toMatchObject({ revision: 2, checkpoint: "Arrived" });
  }
});

it.each(["running", null])("requires the hub's initial box assignment before releasing a new box session, state: %s", async state => {
  const { source, target, sync } = await releasedPair(true);
  const original = assertReleased(source.globalDb, key, root);
  const id = "box-parent" as SessionId;
  target.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,0,?)").run(id, box);
  expect(() => readRoot(target.db, key, id)).toThrow();
  expect(() => assertMoveBinding(target.globalDb, target.db, id)).toThrow();
  expect(readRelease(source.globalDb, key, id)).toBeUndefined();
  source.globalDb.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination)
    VALUES (?,?,1,NULL,1,?,NULL)`).run(id, box, state);
  expect(seedSession(target.db, id, 1, key, 65536, target.globalDb).complete).toBe(true);
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  const local = readRoot(target.db, key, id);
  expect(local).toMatchObject({ kind: "home", value: { count: 0, epoch: 1, home: { machine: box } } });
  if (local.kind !== "home") throw new Error("Missing assigned home");
  expect(readRoot(source.db, key, id)).toMatchObject({ kind: "waiting", expected: local.value });
  const decision = assertReleased(source.globalDb, key, id);
  expect(decision.tip).toEqual(homeHistory(source.globalDb, hub, id));
  expect(readRelease(target.db, key, id)).toEqual(decision);
  expect(() => assertMoveBinding(target.globalDb, target.db, id)).not.toThrow();
  expect(() => assertMoveBinding(source.globalDb, source.db, id)).not.toThrow();
  expect(assertReleased(source.globalDb, key, root)).toEqual(original);
  expect((await sync.sync()).filter(r => r.code)).toEqual([]);
  if (state !== null) return;
  const candidate: RunningHome = { sessionId: id, machineId: box, state: "running", epoch: 1, moveId: null, destination: null, updatedAt: 0 };
  const homes = createHomeStore({ db: source.globalDb, hubMachineId: hub, localMachineId: hub });
  const peer = source.config.peers[0];
  const gate = createLedgerGate(source.globalDb, { journal: source.journal, open: k => source.stores.openStore(k).db,
    peer: () => peer, syncGlobal: sync.syncGlobal, exchange: sync.exchangeSeed, movement() { throw new Error("No movement"); } });
  const running = await withLedgerOperation(async () => {
    expect(await gate({ sessionId: id, destinationMachine: box }, candidate, "initialize")).toEqual({ ok: true, value: undefined });
    return homes.initialize(id, box);
  });
  await sync.syncGlobal(peer);
  const advanced = assertReleased(source.globalDb, key, id);
  expect(advanced.tip.count).toBe(2);
  const holders = readPlan(source.globalDb).holders.filter(pin => pin.key === key);
  const sender = holders.find(pin => pin.machine === hub)!, receiver = holders.find(pin => pin.machine === box)!;
  const { generation, manifest } = readAck(source.globalDb, key, box)!;
  const send = () => sync.exchangeSeed(peer, key, { version: 1, kind: "release", sender, receiver,
    operation: randomUUID(), generation, manifest, decisions: [advanced] });
  await expect(send()).resolves.toMatchObject({ kind: "release", roots: [id] });
  await expect(send()).resolves.toMatchObject({ kind: "release", roots: [id] });
  expect(() => assertLedgerArrival(target.globalDb, target.db, hub, running)).not.toThrow();
});

function movePorts({ source, sync }: ReturnType<typeof connect>, initial: RunningHome) {
  const { globalDb, journal } = source;
  const homes = createHomeStore({ db: globalDb, hubMachineId: hub, localMachineId: hub });
  const request = { sessionId, destinationMachine: box };
  const moveId = "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as RelocateId;
  const moving: MovingHome = { ...initial, moveId, epoch: 2, state: "moving", updatedAt: 2, destination: box };
  const arrival: RunningHome = { ...initial, moveId, epoch: 3, updatedAt: 3, machineId: box };
  const streamId = readScopedStoreIdentity(source.db).store.stream;
  const access: LedgerAccess = { journal, open: k => source.stores.openStore(k).db, peer: () => source.config.peers[0],
    syncGlobal: sync.syncGlobal, exchange: sync.exchangeSeed,
    movement(id) {
      if (id !== moveId) throw new Error("Unexpected movement");
      return { source: initial, destination: box, startedAt: moving.updatedAt, installed: true, compareRows: true,
        capture: [{ key, sender: hub, streamId, through: Number(head(source.db)) }] };
    } };
  return { gate: createLedgerGate(globalDb, access), homes, request, moving, arrival, moveId, access };
}

it("advances an atomic home tip, restarts before commit, and verifies the next move after an edit", async () => {
  const identity = vi.spyOn(handoff, "processStartIdentity").mockReturnValue("ledger-fixture-process");
  const boot = vi.spyOn(idLock, "localBootId").mockResolvedValue("00000000-0000-4000-8000-000000000003");
  onTestFinished(() => { identity.mockRestore(); boot.mockRestore(); });
  const pair = await releasedPair();
  const { source, target } = pair;
  const homes = createHomeStore({ db: source.globalDb, hubMachineId: hub, localMachineId: hub });
  const initial = await homes.read(sessionId);
  if (initial?.state !== "running") throw new Error("Missing running home");
  const start = movePorts(pair, initial);
  const release = assertReleased(source.globalDb, key, root);
  const receipts = [hub, box].map(machine => readAck(source.globalDb, key, machine));
  const decision = (db: Db) => {
    const tip = homeHistory(db, hub, root);
    expect(assertReleased(db, key, root)).toEqual({ ...release, tip });
    expect([hub, box].map(machine => readAck(db, key, machine))).toEqual(receipts);
    return tip.count;
  };
  source.journal.begin({ id: start.moveId, kind: "relocate-v0", machineId: box, expectedEpoch: 1, args: {} });
  await withLedgerOperation(async () => {
    expect(await start.gate(start.request, initial, "mark")).toEqual({ ok: true, value: undefined });
    await expect(homes.compareAndSwap(initial, start.moving, undefined, () => { throw new Error("after tip"); })).rejects.toThrow("after tip");
    expect(await homes.read(sessionId)).toEqual(initial);
    expect(decision(source.globalDb)).toBe(1);
    expect(await homes.compareAndSwap(initial, start.moving)).toMatchObject({ kind: "applied" });
    expect(decision(source.globalDb)).toBe(2);
  });
  source.db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(root);
  for (const side of [source, target]) { side.stores.close(); side.globalDb.close(); }
  const restarted = connect(pair.base, false);
  const { gate, request, moving, arrival, homes: reopened, access } = movePorts(restarted, initial);
  const { source: local, target: remote } = restarted;
  expect(() => assertMoveBinding(local.globalDb, local.db, root)).not.toThrow();
  const frozenId = local.db.prepare("SELECT id FROM ledger_work WHERE session_id=?").pluck().get(root) as string;
  expect(() => commitChange(local.db, { project: key, sessionId: root }, { op: "record", id: frozenId,
    operationId: "frozen-source", expectedRevision: 1, checkpoint: "Rejected" })).toThrow(/frozen/i);
  await withLedgerOperation(async () => {
    expect(await gate(request, moving, "resume")).toEqual({ ok: true, value: undefined });
    expect(await gate(request, moving, "commit")).toEqual({ ok: true, value: undefined });
    expect(await reopened.compareAndSwap(moving, arrival)).toMatchObject({ kind: "applied" });
    expect(decision(local.globalDb)).toBe(3);
  });
  expect(() => assertLedgerArrival(remote.globalDb, remote.db, hub, arrival)).toThrow();
  expect(await gate(request, arrival, "resume")).toEqual({ ok: true, value: undefined });
  await restarted.sync.syncGlobal(local.config.peers[0]);
  expect(readRelease(remote.db, key, root)).toBeUndefined();
  expect(() => assertLedgerArrival(remote.globalDb, remote.db, hub, arrival)).not.toThrow();
  const inactiveId = remote.db.prepare("SELECT id FROM ledger_work WHERE session_id=?").pluck().get(root) as string;
  expect(() => commitChange(remote.db, { project: key, sessionId: root }, { op: "record", id: inactiveId,
    operationId: "inactive-destination", expectedRevision: 1, checkpoint: "Rejected" })).toThrow(/retired|frozen/i);
  remote.db.prepare("UPDATE roam_sessions SET state='active', epoch=3 WHERE session_id=?").run(root);
  remote.db.prepare("UPDATE ledger_owners SET revision=revision+1 WHERE session_id=?").run(root);
  expect((await restarted.sync.sync()).filter(r => r.code)).toEqual([]);
  expect(local.db.prepare("SELECT revision FROM ledger_owners").pluck().get()).toBe(2);
  const back = { sessionId, destinationMachine: hub };
  const disabled = createSync({ ...local, config: { ...local.config, enabled: false },
    transport: restarted.transport, clock: { now: Date.now, later() { throw new Error("Unexpected timer"); } } });
  const unavailable = async (): Promise<never> => { throw new Error("must not activate"); };
  const locate = vi.fn(unavailable);
  const result = await setHome({ ...back, force: true, confirmation: `reassign ${root} to ${hub}; source will not run` }, {
    homes: reopened, withSession: (_id, run) => withLedgerOperation(run), newMoveId: () => start.moveId,
    verifyLedger: createLedgerGate(local.globalDb, { ...access, syncGlobal: disabled.syncGlobal, exchange: disabled.exchangeSeed }),
    locate, activate: unavailable, publishHome: unavailable, start: unavailable, confirm: unavailable,
  }, { enabled: false, machineId: hub });
  expect(result).toMatchObject({ ok: false, refusal: { code: "destination-copy-missing" } });
  expect(locate).toHaveBeenCalledOnce();
  expect(await reopened.read(sessionId)).toEqual(arrival);
  await withLedgerOperation(async () => {
    expect(await gate(back, arrival, "mark")).toEqual({ ok: true, value: undefined });
    const next: MovingHome = { ...arrival, epoch: 4, state: "moving", destination: hub, updatedAt: 4,
      moveId: "v0-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" as RelocateId };
    expect(await reopened.compareAndSwap(arrival, next)).toMatchObject({ kind: "applied" });
    expect(decision(local.globalDb)).toBe(4);
    local.journal.begin({ id: next.moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 3, args: {} });
    const { store } = readScopedStoreIdentity(remote.db);
    const returning = createLedgerGate(local.globalDb, { ...access, movement: () => ({ source: arrival,
      destination: hub, installed: true, compareRows: true, startedAt: next.updatedAt,
      capture: [{ key, sender: box, streamId: store.stream, through: Number(head(remote.db)) }] }) });
    expect(await returning(back, next, "commit")).toEqual({ ok: true, value: undefined });
    const returned = { ...initial, moveId: next.moveId, epoch: 5, updatedAt: 5 };
    expect(await reopened.compareAndSwap(next, returned)).toMatchObject({ kind: "applied" });
    expect(decision(local.globalDb)).toBe(5);
    expect(await returning(back, returned, "resume")).toEqual({ ok: true, value: undefined });
    expect(() => assertLedgerArrival(local.globalDb, local.db, hub, returned)).not.toThrow();
    local.db.prepare("UPDATE roam_sessions SET state='active',epoch=5 WHERE session_id=?").run(root);
    const seed = local.db.prepare("SELECT change_id FROM roam_changes WHERE entity='ledger_owners' ORDER BY seq LIMIT 1").pluck().get();
    expect(local.db.prepare("DELETE FROM roam_changes WHERE change_id=?").run(seed).changes).toBe(1);
    expect(() => assertLedgerArrival(local.globalDb, local.db, hub, returned)).toThrow();
    expect(await returning(request, returned, "mark")).toMatchObject({ ok: false, refusal: { code: "home-unavailable" } });
  });
});

async function movingPair() {
  const identity = vi.spyOn(handoff, "processStartIdentity").mockReturnValue("ledger-fixture-process");
  const boot = vi.spyOn(idLock, "localBootId").mockResolvedValue("00000000-0000-4000-8000-000000000003");
  onTestFinished(() => { identity.mockRestore(); boot.mockRestore(); });
  const pair = await releasedPair(true), { source, target } = pair;
  const homes = createHomeStore({ db: source.globalDb, hubMachineId: hub, localMachineId: hub });
  const initial = await homes.read(sessionId);
  if (initial?.state !== "running") throw new Error("Missing home");
  const { access, request } = movePorts(pair, initial);
  async function move(from: RunningHome, to: typeof source, moveId: RelocateId) {
    const destination = to.config.machineId, epoch = from.epoch + 1;
    const moving: MovingHome = { ...from, state: "moving", destination, moveId, epoch, updatedAt: epoch };
    const arrival: RunningHome = { ...from, machineId: destination, moveId, epoch: epoch + 1, updatedAt: epoch + 1 };
    const db = to === target ? source.db : target.db;
    const capture = [{ key, sender: from.machineId, streamId: readScopedStoreIdentity(db).store.stream, through: Number(head(db)) }] as const;
    const gate = createLedgerGate(source.globalDb, { ...access, movement: () => ({ source: from, destination,
      installed: true, compareRows: true, startedAt: moving.updatedAt, capture }) });
    const req = { sessionId, destinationMachine: destination };
    source.journal.begin({ id: moveId, kind: "relocate-v0", machineId: destination, expectedEpoch: from.epoch, args: {} });
    await withLedgerOperation(async () => {
      expect(await gate(req, from, "mark")).toEqual({ ok: true, value: undefined });
      expect(await homes.compareAndSwap(from, moving)).toMatchObject({ kind: "applied" });
      db.prepare("UPDATE roam_sessions SET state='frozen' WHERE session_id=?").run(root);
      expect(await gate(req, moving, "commit")).toEqual({ ok: true, value: undefined });
      expect(await homes.compareAndSwap(moving, arrival)).toMatchObject({ kind: "applied" });
      expect(await gate(req, arrival, "resume")).toEqual({ ok: true, value: undefined });
    });
    if (to === target) await pair.sync.syncGlobal(source.config.peers[0]);
    expect(() => assertLedgerArrival(to.globalDb, to.db, hub, arrival)).not.toThrow();
    to.db.prepare("UPDATE roam_sessions SET state='active',epoch=? WHERE session_id=?").run(arrival.epoch, root);
    return arrival;
  }
  return { pair, source, target, homes, initial, access, request, move };
}

it("releases the same box after a round trip", async () => {
  const { pair, source, target, initial, move } = await movingPair();
  const first = await move(initial, target, `v0-${randomUUID()}` as RelocateId);
  expect((await pair.sync.sync()).filter(r => r.code)).toEqual([]);
  const back = await move(first, source, `v0-${randomUUID()}` as RelocateId);
  expect(readRelease(target.db, key, root)).toBeUndefined();
  await move(back, target, `v0-${randomUUID()}` as RelocateId);
  expect(readRelease(source.globalDb, key, root)?.tip.count).toBe(7);
});

it("releases the box again after Stop and Start", async () => {
  const { pair, source, target, homes, initial, access, request, move } = await movingPair();
  const arrival = await move(initial, target, `v0-${randomUUID()}` as RelocateId);
  const stopped = { ...arrival, epoch: 4, updatedAt: 4, state: "stopped" as const };
  const started = { ...arrival, epoch: 5, updatedAt: 5 };
  expect(await homes.compareAndSwap(arrival, stopped)).toMatchObject({ kind: "applied" });
  const gate = createLedgerGate(source.globalDb, access);
  await withLedgerOperation(async () => {
    expect(await gate(request, stopped, "commit")).toEqual({ ok: true, value: undefined });
    expect(await homes.compareAndSwap(stopped, started)).toMatchObject({ kind: "applied" });
    expect(await gate(request, started, "resume")).toEqual({ ok: true, value: undefined });
  });
  expect(readRelease(target.db, key, root)).toBeUndefined();
  await pair.sync.syncGlobal(source.config.peers[0]);
  expect(() => assertLedgerArrival(target.globalDb, target.db, hub, started)).not.toThrow();
});

it("holds an unresolved gap even with an earlier verified receiver receipt", async () => {
  const pair = await releasedPair(), { source, target } = pair;
  const homes = createHomeStore({ db: source.globalDb, hubMachineId: hub, localMachineId: hub });
  const initial = await homes.read(sessionId);
  if (initial?.state !== "running") throw new Error("Missing home");
  const { gate, request } = movePorts(pair, initial);
  expect(await gate(request, initial, "mark")).toEqual({ ok: true, value: undefined });
  const project = source.globalDb.prepare("UPDATE roam_changes SET schema_version=? WHERE entity='session_homes' AND row_key=? AND schema_version=?");
  expect(project.run(15, root, 14).changes).toBe(1);
  expect(await gate(request, initial, "mark")).toMatchObject({ ok: false, refusal: { code: "home-unavailable" } });
  expect(project.run(14, root, 15).changes).toBe(1);
  expect(await gate(request, initial, "mark")).toEqual({ ok: true, value: undefined });
  const row = source.db.prepare("SELECT *, coalesce(wire_json,body_json) AS portable_json FROM roam_changes WHERE seq=4").get() as ScopedLedgerRow;
  const change = portableEnvelope(row, key);
  if (change.schema !== 15) throw new Error("Expected a converted Ledger slot");
  target.db.raw.transaction(() => recordUnresolved(target.db, { protocol: 1, schema: 15, batchId: "gap", senderMachine: hub,
    senderStream: change.clock.stream, storeKey: key, after: 3, through: 7, count: 4 }, change, "unresolved")).immediate();
  expect(() => moveRows(target.db, key, root)).toThrow();
  expect(await homes.read(sessionId)).toEqual(initial);
});

function nativePair(empty: boolean) {
  const global = legacyReplica("global", hub), project = legacyReplica("worktree", hub);
  const scratchRoot = process.env.SPIDER_GLOBAL_ROOT!;
  const directory = global.root;
  claimMachineIdentity(directory, hub);
  writeFileSync(join(directory, "roam", "config.json"), JSON.stringify({ enabled: true, machineId: hub,
    hubMachineId: hub, role: "hub", peers: [], coreUnit: "fixture.service" }), { mode: 0o600 });
  project.db.exec("UPDATE roam_meta SET store_key=NULL");
  project.db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(root, hub);
  if (!empty) project.db.prepare("INSERT INTO todos(id,session_id,seq,uuid,text,created_at) VALUES (1,?,1,?,'Keep',1)")
    .run(root, "a".repeat(32));
  const inputs = [global, project].map(store => {
    const file = store.db.raw.name;
    store.db.close();
    const result = inspectLegacyFile(file, store === global ? "global" : "worktree", { scratchRoot,
      ...(store === project && { nativeProject: project.root }) });
    if (result.kind !== "present") throw new Error("Missing original");
    return { inventory: result.inventory, machine: hub, globalRoot: directory };
  });
  const facts: ReplayedCut = { release: releaseAt(directory), generation: evidenceDigest(inputs), hub: null,
    writers: [hub], observed: [hub], pins: [], placements: [], operations: [], missing: [], backup: [], limit: 65536,
    owners: [{ machine: hub, session: root, root, project: project.root, instance: inputs[1].inventory.file.instance }] };
  upgradeLocal(checkedCut(inputs, facts, evidenceDigest(facts), []), hub);
  const [globalDb, db] = inputs.map(({ inventory }) => openDb(inventory.file.path, { fileMustExist: true }));
  onTestFinished(() => { db.close(); globalDb.close(); });
  return enrollNative(globalDb, db, directory, project.root, empty);
}

function convertedNative(empty: boolean) {
  const f = nativeInput(!empty), source = f.sources[0], directory = source.globalRoot;
  chmodSync(join(directory, "roam"), 0o700);
  vi.stubEnv("PI_CODING_AGENT_DIR", f.root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const globalDb = openDb(join(directory, "spider.db")), db = openDb(f.workFiles[0]);
  onTestFinished(() => { db.close(); globalDb.close(); });
  const options = { machineId: hub, globalRoot: directory }, projectKey = source.projects[0].project;
  migrate(globalDb, "global", options);
  migrate(db, "worktree", { ...options, projectKey });
  expect(() => assertOwner(db, { project: projectKey, sessionId: root })).not.toThrow();
  return { globalDb, db, directory, projectKey };
}

it("syncs a native hub with only a global holder without inventing a roaming cut", async () => {
  const { globalDb, directory } = convertedNative(true);
  const { store, instance } = readScopedStoreIdentity(globalDb);
  const holders = [{ machine: hub, key: store.storeKey, stream: store.stream, instance }];
  const plan = { hub, digest: evidenceDigest(holders), holders };
  globalDb.raw.transaction(() => {
    putPlan(globalDb, plan);
    globalDb.exec("UPDATE roam_meta SET capture_enabled=1");
  }).immediate();
  expect(readUpgrade(globalDb)).toMatchObject({ kind: "native", cut: null });
  expect(upgradePlan(globalDb)).toEqual(plan);
  const roam = join(directory, "roam");
  writeFileSync(join(roam, "config.json"), JSON.stringify({ enabled: true, machineId: hub,
    hubMachineId: hub, role: "hub", peers: [], coreUnit: "fixture.service" }), { mode: 0o600 });
  const config = readLocalIdentity(directory), stagingRoot = join(roam, "staging");
  const stores = createStorePort(config, globalDb, { stagingRoot });
  onTestFinished(() => stores.close());
  const unexpected = (): never => { throw new Error("A sole native holder needs no remote read"); };
  const service = createSync({ globalDb, config, stores, stagingRoot, journal: openJournal(join(roam, "journal.db")),
    clock: { now: Date.now, later: unexpected }, transport: { resolve: unexpected, bootstrapProbe: unexpected,
      exec: unexpected, run: unexpected, read: unexpected, write: unexpected } });
  onTestFinished(() => service.stop());
  expect(await service.sync()).toEqual([]);
  expect(readAck(globalDb, "global", hub)).toBeUndefined();
});

it("admits a new local session after automatic native conversion without depending on root proof", () => {
  const { db, projectKey } = convertedNative(false);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('new',0,?)").run(hub);
  expect(() => assertOwner(db, { project: projectKey, sessionId: "new" })).not.toThrow();
  expect(readRoot(db, projectKey, "new")).toMatchObject({ kind: "native", mapping: [], enrollment: null });
  expect(db.prepare("DELETE FROM roam_ledger_upgrade WHERE k=?").run(JSON.stringify(["root", projectKey, root])).changes).toBe(1);
  expect(() => readRoot(db, projectKey, root)).toThrow();
  expect(() => assertOwner(db, { project: projectKey, sessionId: "new" })).not.toThrow();
});

function nativeStartup(empty: boolean) {
  const { globalDb, db, directory, projectKey } = convertedNative(empty);
  return enrollNative(globalDb, db, directory, projectKey, empty);
}

function enrollNative(globalDb: Db, db: Db, directory: string, projectKey: string, empty: boolean) {
  const original = readRoot(db, projectKey, root);
  expect(original).toMatchObject({ kind: "native", enrollment: null });
  let complete = false;
  for (let page = 0; !complete && page < 8; page++) complete = seedSession(db, root, 1, key, 1, globalDb).complete;
  expect(complete).toBe(true);
  expect(readRoot(db, projectKey, root)).toEqual(original);
  expect(readRoot(db, key, root)).toMatchObject({ kind: "native", enrollment: { count: empty ? 0 : 1 } });
  const stat = lstatSync(db.raw.name, { bigint: true });
  writeRoamMachineRole(globalDb, { version: 1, role: "hub", machineId: hub, hubMachineId: hub });
  linkVerifiedStore(globalDb, { key, file: db.raw.name, storage: "native", machineId: hub,
    streamId: readScopedStoreIdentity(db).store.stream, dev: String(stat.dev), ino: String(stat.ino) });
  const holders = [globalDb, db].map(file => {
    const { store, instance } = readScopedStoreIdentity(file);
    return { machine: store.machineId, key: store.storeKey, stream: store.stream, instance };
  });
  // Only a confirmed plan can say this is a sole holder. Do not derive one
  // inside the gate from the peer list or the absence of a remote receipt.
  const authorize = (remote = false) => globalDb.raw.transaction(() => {
    const pins = remote ? [holders[0], { ...holders[0], machine: box }, holders[1]] : holders;
    putPlan(globalDb, { hub, digest: evidenceDigest(pins), holders: pins });
    globalDb.exec("UPDATE roam_meta SET capture_enabled=1");
  }).immediate();
  const unexpected = (): never => { throw new Error("A sole native holder needs no remote read"); };
  const gate = createLedgerGate(globalDb, { open: () => db, peer: unexpected, exchange: unexpected,
    movement: unexpected, syncGlobal: unexpected, journal: openJournal(join(directory, "roam", "journal.db")) });
  const request = { sessionId, destinationMachine: hub };
  const homes = createHomeStore({ db: globalDb, hubMachineId: hub, localMachineId: hub });
  return { globalDb, db, authorize, homes, gate, request };
}

const nativeCases = [false, true].flatMap(empty => [nativePair, nativeStartup].map(open => ({ empty, open, entry: open.name })));
it.each(nativeCases)("initializes only the confirmed sole native holder after a committed seed, $entry, empty: $empty", async ({ empty, open }) => {
  const { globalDb, db, authorize, homes, gate, request } = open(empty);
  const ack = readAck(db, key, hub);
  expect(ack?.entries[0].kind).toBe("verified");
  await withLedgerOperation(async () => {
    expect(await gate(request, null, "enter")).toMatchObject({ ok: false });
    expect(readRelease(globalDb, key, root)).toBeUndefined();
    authorize();
    expect(await gate(request, null, "enter")).toEqual({ ok: true, value: undefined });
    const before = assertReleased(globalDb, key, root);
    expect(before.tip.count).toBe(0);
    expect(readAck(globalDb, key, hub)).toEqual(ack);
    const candidate: RunningHome = { sessionId, machineId: hub, state: "running", epoch: 1, moveId: null, destination: null, updatedAt: 0 };
    expect(await gate(request, candidate, "initialize")).toEqual({ ok: true, value: undefined });
    const home = await homes.initialize(sessionId, hub);
    expect(assertReleased(globalDb, key, root)).toEqual({ ...before, tip: homeHistory(globalDb, hub, root) });
    expect(() => assertLedgerArrival(globalDb, db, hub, home)).not.toThrow();
  });
});

it("enrolls and activates native work edited before its first roaming proof", async () => {
  const { globalDb, db, directory, projectKey } = convertedNative(false);
  const id = db.prepare("SELECT id FROM ledger_work WHERE session_id=?").pluck().get(root) as string;
  const before = { project: projectKey, sessionId: root };
  const edit = commitChange(db, before, { op: "record", id, operationId: "before-native-enrollment",
    expectedRevision: 1, checkpoint: "Checked" });
  expect(edit.revision).toBe(2);
  expect(db.prepare("SELECT count(*) FROM roam_changes WHERE entity LIKE 'ledger_%'").pluck().get()).toBe(0);
  const { authorize, homes, gate, request } = enrollNative(globalDb, db, directory, projectKey, false);
  expect(seedSession(db, root, 1, key, 65536, globalDb).complete).toBe(true);
  expect(db.prepare("SELECT id FROM ledger_work WHERE session_id=?").pluck().all(root)).toEqual([id]);
  expect(readWork(db, { project: key, sessionId: root }, id)).toMatchObject({ revision: 2, checkpoint: "Checked" });
  authorize();
  await withLedgerOperation(async () => {
    expect(await gate(request, null, "enter")).toEqual({ ok: true, value: undefined });
    const candidate: RunningHome = { sessionId, machineId: hub, state: "running", epoch: 1, moveId: null, destination: null, updatedAt: 0 };
    expect(await gate(request, candidate, "initialize")).toEqual({ ok: true, value: undefined });
    const home = await homes.initialize(sessionId, hub);
    expect(() => assertLedgerArrival(globalDb, db, hub, home)).not.toThrow();
  });
  expect(readWork(db, { project: key, sessionId: root }, id)).toMatchObject({ revision: 2, checkpoint: "Checked" });
});

it("does not issue a sole holder release from a damaged native seed", async () => {
  const { globalDb, db, authorize, homes, gate, request } = nativePair(false);
  authorize();
  expect(db.prepare("UPDATE roam_seed_progress SET complete=0 WHERE entity='ledger_work' AND session_id=?").run(root).changes).toBe(1);
  await withLedgerOperation(async () => {
    expect(await gate(request, null, "enter")).toMatchObject({ ok: false, refusal: { code: "home-unavailable" } });
    expect(await homes.read(sessionId)).toBeNull();
    expect(readAck(globalDb, key, hub)).toBeUndefined();
    expect(readRelease(globalDb, key, root)).toBeUndefined();
    expect(readRelease(db, key, root)).toBeUndefined();
  });
});

it("does not admit a remote machine from native proof alone", async () => {
  const { globalDb, db, authorize, gate, request } = nativeStartup(true);
  authorize(true);
  await withLedgerOperation(async () => {
    expect(await gate(request, null, "enter")).toMatchObject({ ok: false, refusal: { code: "home-unavailable" } });
    expect(readRelease(globalDb, key, root)).toBeUndefined();
    expect(readRelease(db, key, root)).toBeUndefined();
  });
});
