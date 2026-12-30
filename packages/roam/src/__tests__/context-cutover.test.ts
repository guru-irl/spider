import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrate, openDb, resolveProjectReadOnlyIn } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { linkLegacyCutoverStore } from "@spider/db-core/roam/repo-map";
import { replicaPath } from "@spider/db-core/roam/catalog";
import { assertPlannedStore, confirmNativeReadback, installCheckedProof, putPlan, readUpgrade, saveBinding } from "@spider/db-core/roam/upgrade-state";
import { confirmedCut, evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import type { Sha } from "@spider/db-core/roam/upgrade-contracts";
import { V13 } from "../../../db-core/src/__tests__/fixtures/historical-schemas";
import { createReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { readFolderAssociation, readStoreLink, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { openJournal } from "../journal";
import { runLocalDoctor } from "../local-diagnostics";
import { sessionStatusText } from "../relocate/cli";
import * as roamReads from "@spider/db-core/roam/reads";
import { assertBoxWritersQuiescent, cutoverBeforePiResolution, cutoverContextRecords, inspectContextCutover } from "../relocate/context-cutover";
import { readLocalRecord } from "../relocate/local-records";
import { createRelocateAdapters } from "../relocate/adapters";
import { handleRelocateAgent } from "../relocate/remote";
import { inspectContextSource } from "../relocate/context-placement";
import * as launchEnvironment from "../relocate/launch-environment";
import { createHomeStore, readManagedHome } from "../relocate/home";
import { json, readLocalArrival } from "../relocate/journal";
import { createLocalRuntime, type LocalIO } from "../relocate/local";
import { openOutgoingStaging } from "../staging";
import { openLocalCore } from "../runtime";
import { DEFAULT_LIMITS, type Peer, type Transport } from "../contracts";
import type { LegacySessionPlacement, RelocateAdapterOptions, RelocateId, SessionId, SessionPlacement, StoppedHome } from "../relocate/types";

const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const repo = "repo:previous";
const worktree = "worktree:previous:old-checkout";
const moveId = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
const outboundId = "v0-44444444-4444-4444-8444-444444444444" as RelocateId;
const returnId = "v0-55555555-5555-4555-8555-555555555555" as RelocateId;
const laterId = "v0-66666666-6666-4666-8666-666666666666" as RelocateId;
const olderId = "v0-77777777-7777-4777-8777-777777777777" as RelocateId;
const stopped = "stopped-legacy" as SessionId;
const running = "running-legacy" as SessionId;

function fixture(role: "hub" | "box", checkout = "checkout") {
  const root = mkdtempSync(join(realpathSync(testTmpDir()), "cutover-"));
  let close = () => {};
  onTestFinished(() => { close(); rmSync(root, { force: true, recursive: true }); });
  const roam = join(root, "roam"), cwd = join(root, checkout), machineId = role === "hub" ? hub : box;
  mkdirSync(roam, { mode: 0o700 });
  mkdirSync(cwd);
  const config = join(roam, "config.json");
  writeFileSync(config, JSON.stringify({ role, machineId, hubMachineId: hub, coreUnit: "fixture", limits: { workspaceBytes: 1234 } }), { mode: 0o600 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  close = () => db.close();
  migrate(db, "global", { machineId, globalRoot: root });
  const repoFile = join(cwd, ".spider", "repo.db"), projectFile = join(cwd, ".spider", "project.db");
  mkdirSync(dirname(repoFile));
  for (const [file, scope, key] of [[repoFile, "repo", repo], [projectFile, "worktree", worktree]] as const) {
    const store = openDb(file);
    try {
      migrate(store, scope, { machineId, globalRoot: root });
      store.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
      if (scope === "repo") enableMemoryCapture(store, repo);
    } finally { store.close(); }
    writeLocal(db, "mapping-redirect", key, file);
  }
  db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("previous", cwd);
  db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run("previous", "old-checkout", cwd);
  db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("unused", join(root, "unused"));
  const journal = openJournal(join(roam, "journal.db"));
  function seed(id: SessionId, state: "running" | "stopped", operation: RelocateId | null = null,
    historyMachine = role === "hub" ? hub : box, file = join(root, `${id}.jsonl`)): LegacySessionPlacement {
    writeFileSync(`${file}.new`, [{ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00Z" },
    { type: "message", id: "entry", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "same history" }] } }].map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
    renameSync(`${file}.new`, file);
    const placement: LegacySessionPlacement = { sessionId: id, machineId, historyMachine, cwd, file, repository: cwd, repoKey: "previous", workspaceId: "old-checkout", stores: ["global", worktree, repo] };
    db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state,move_id) VALUES (?,?,7,123,?,?)").run(id, machineId, state, operation);
    writeLocal(db, "relocate-managed", id, placement);
    const store = openDb(projectFile);
    try {
      store.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES (?,1,?)").run(id, historyMachine);
      store.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,7,?)").run(id, state === "running" ? "active" : "frozen");
    } finally { store.close(); }
    return placement;
  }
  return { root, db, cwd, config, projectFile, repoFile, journal, seed };
}

function settledLegacyMove(journal: ReturnType<typeof openJournal>, id: RelocateId, epoch: number,
  native: LegacySessionPlacement, destination: LegacySessionPlacement, previous: RelocateId | null = null) {
  const source: StoppedHome = { sessionId: native.sessionId, machineId: native.machineId, epoch, state: "stopped", destination: null, updatedAt: 122, moveId: previous };
  const plan = { source, moveId: id, sourcePlacement: native, destinationPlacement: destination, startedAt: 123, destinationPrerequisites: [] };
  const home: StoppedHome = { ...source, machineId: destination.machineId, epoch: epoch + 2, updatedAt: 123, moveId: id };
  const result = { home, disposition: "relocated", moveId: id, stop: {} };
  journal.begin({ id, kind: "relocate-v0", machineId: hub, expectedEpoch: source.epoch, args: json({ plan }) });
  journal.record(id, "relocate-checkpoint", json({ checkpoint: { plan, completed: [], captured: null, installed: null, terminal: null, result } }));
  journal.record(id, "done", json({ value: result }));
  return plan;
}

it("reuses a placement check only until the catalog changes", () => {
  const f = fixture("hub");
  const open = vi.spyOn(roamReads, "openRoamPathReadOnly");
  onTestFinished(() => open.mockRestore());
  expect(cutoverBeforePiResolution(f.root, stopped)).toBe(true);
  expect(cutoverBeforePiResolution(f.root, stopped)).toBe(true);
  expect(open).toHaveBeenCalledTimes(1);
  f.seed(stopped, "stopped");
  expect(cutoverBeforePiResolution(f.root, stopped)).toBe(false);
  expect(cutoverBeforePiResolution(f.root, stopped)).toBe(false);
  expect(open).toHaveBeenCalledTimes(2);
});

it("does not gate ordinary Pi sessions on the roaming configuration", () => {
  const f = fixture("hub");
  f.seed(stopped, "stopped");
  chmodSync(f.config, 0o644);
  expect(cutoverBeforePiResolution(f.root, "never-roamed")).toBe(true);
  expect(cutoverBeforePiResolution(f.root, stopped)).toBe(false);
  rmSync(f.config);
  expect(cutoverBeforePiResolution(f.root, "never-roamed")).toBe(true);
  expect(cutoverBeforePiResolution(f.root, stopped)).toBe(false);
});

it("cuts over a verified stopped home and isolates an unconverted neighbor", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped", moveId);
  vi.stubEnv("HOME", f.root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const away = { ...old, machineId: box, cwd: join(f.root, "generated"), file: join(f.root, "away.jsonl") };
  settledLegacyMove(f.journal, outboundId, 3, old, away);
  settledLegacyMove(f.journal, moveId, 5, away, old, outboundId);
  f.seed(running, "running");
  f.db.prepare("INSERT INTO roam_cursors VALUES ('', ?, 0)").run('spider-local:relocate-managed:["damaged",');
  const before = readManagedHome(f.db, stopped), inode = lstatSync(f.projectFile).ino;
  const inventory = await inspectContextCutover(f.root);
  expect(inventory.sessionBlockers).toMatchObject({ damaged: "legacy-record-unconverted" });
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
  const result = await cutoverContextRecords(f.root);
  expect(result.converted).toEqual([running, stopped]);
  expect(result.sessionBlockers).toMatchObject({ damaged: "legacy-record-unconverted" });
  expect(readManagedHome(f.db, stopped)).toEqual(before);
  expect(readManagedHome(f.db, running)).toMatchObject({ epoch: 7, state: "running" });
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toMatchObject({ version: 1, cwd: old.cwd, file: old.file, logicalPath: ["checkout"], nativeOrigin: {
    machineId: hub, file: old.file, folder: { path: old.cwd, ino: String(lstatSync(old.cwd, { bigint: true }).ino) },
  } });
  expect(verifyStoreLink(f.db, worktree)).toMatchObject({ file: f.projectFile, storage: "native", ino: String(inode) });
  expect(resolveProjectReadOnlyIn(f.db, f.cwd, running).dbPath).toBe(f.projectFile);
  expect(readFileSync(f.config, "utf8")).not.toContain("workspaceBytes");
  expect(f.db.prepare("SELECT path FROM roam_repo_maps WHERE repo_key='unused'").get()).toBeDefined();
});

it("plans a return from a converted legacy box without sending the native folder proof", async () => {
  // This isolates placement and transport: stopped sessions lack live launch proof and are refused in the separate safety tests.
  const limitCheck = vi.spyOn(launchEnvironment, "assertMovableToolLimits").mockResolvedValue(undefined);
  onTestFinished(() => limitCheck.mockRestore());
  const mac = fixture("hub", "native"), remote = fixture("box", "generated-checkout");
  const agent = join(remote.root, "agent"), sessions = join(agent, "sessions", "roaming");
  mkdirSync(sessions, { mode: 0o700, recursive: true });
  mkdirSync(join(remote.root, "herdr"), { mode: 0o700 });
  writeFileSync(join(remote.root, "herdr", "config.json"), JSON.stringify({ mode: "core-only", globalRoot: remote.root,
    agentDirectory: agent, core: { binary: "/fixture/hc", config: "/fixture/core.toml" }, shellRc: "/fixture/shell", machines: [] }));
  const boxed = remote.seed(stopped, "stopped", moveId, hub, join(sessions, `${createHash("sha256").update(stopped).digest("hex")}.jsonl`));
  const native = mac.seed(stopped, "stopped");
  mac.db.prepare("DELETE FROM roam_cursors WHERE peer_machine='' AND peer_stream LIKE 'spider-local:relocate-managed:%'").run();
  mac.db.prepare("UPDATE session_homes SET machine_id=?,move_id=? WHERE session_id=?").run(box, moveId, stopped);
  const plan = settledLegacyMove(mac.journal, moveId, 5, native, boxed);
  remote.journal.begin({ id: moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 5, args: json({ plan }) });
  remote.journal.record(moveId, "relocate-incoming", json({ plan, expectedKey: worktree }));
  remote.journal.record(moveId, "relocate-installed", json({ installed: { placement: boxed, session: { file: boxed.file, cwd: boxed.cwd, sessionId: stopped } } }));
  const peer: Peer = { machineId: box, alias: "legacy-box.invalid", globalRoot: remote.root, node: "/fixture/node", pi: "/fixture/pi", cli: "/fixture/spider", core: "/fixture/hc" };
  vi.stubEnv("HOME", mac.root);
  vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const a = openLocalCore(mac.root);
  onTestFinished(() => a.close());
  const b = openLocalCore(remote.root);
  onTestFinished(() => b.close());
  const home = readManagedHome(a.db, stopped);
  if (home?.state !== "stopped") throw new Error("fixture home must be stopped on the box");
  const unexpected = (): never => { throw new Error("Unexpected effect during return planning"); };
  const options = (core: typeof a, journal: typeof mac.journal): RelocateAdapterOptions => {
    const git: RelocateAdapterOptions["git"] = { run: unexpected, journal, limits: core.config.limits, scratch: core.root, worktreeCommand: null };
    return { ...core, globalDb: core.db, journal, limits: core.config.limits,
      config: { ...core.config, enabled: true, peers: core.config.role === "hub" ? [peer] : [] },
      homes: createHomeStore({ db: core.db, hubMachineId: hub, localMachineId: core.config.machineId }),
      clock: { now: () => 124, later: unexpected },
      sync: { start: unexpected, stop: unexpected, sync: unexpected, barriers: unexpected },
      transport: { resolve: unexpected, bootstrapProbe: unexpected, exec: unexpected, run: unexpected, read: unexpected, write: unexpected },
      git, workspaceImport: { ...git, resolveCommonRepository: unexpected, lastExportedSnapshot: unexpected, verifiedArtifactPath: unexpected },
    };
  };
  const boxOptions = options(b, remote.journal);
  const calls: unknown[] = [];
  const transport = {
    resolve: async (target: Peer) => target,
    async exec(_target: Peer, _args: readonly string[], input: { stdin?: Buffer }) {
      const request: unknown = JSON.parse(input.stdin!.toString());
      calls.push(request);
      process.env.HOME = remote.root;
      try { return Buffer.from(JSON.stringify(await handleRelocateAgent(request, boxOptions))); }
      finally { process.env.HOME = mac.root; }
    },
  } satisfies Pick<Transport, "resolve" | "exec">;
  const hubOptions = options(a, mac.journal);
  const adapters = createRelocateAdapters({ ...hubOptions, transport: { ...hubOptions.transport, ...transport } });
  try {
    const result = await adapters.ports.check({ sessionId: stopped, destinationMachine: hub }, home, returnId);
    expect(result).toMatchObject({ ok: true, value: {
      sourcePlacement: { cwd: boxed.cwd, file: boxed.file, logicalPath: ["native"], nativeOrigin: null },
      destinationPlacement: { cwd: native.cwd, file: native.file, logicalPath: ["native"], nativeOrigin: { machineId: hub } },
    } });
    expect(calls).toEqual([{ version: 1, kind: "hello" }, { version: 1, kind: "source", hubMachineId: hub, moveId: returnId, source: home, logicalPath: ["native"] }]);
    expect(readManagedHome(b.db, stopped)).toEqual(home);
    expect(readManagedHome(a.db, stopped)).toEqual(home);
  } finally { await adapters.dispose(); }
});

function recordLegacyArrival(f: ReturnType<typeof fixture>, old: LegacySessionPlacement) {
  const source: StoppedHome = { sessionId: stopped, machineId: hub, epoch: 5, state: "stopped", updatedAt: 122, moveId: null, destination: null };
  const plan = { source, moveId, sourcePlacement: { ...old, machineId: hub }, destinationPlacement: old, startedAt: 123, destinationPrerequisites: [] };
  f.journal.begin({ id: moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 5, args: json({ plan }) });
  f.journal.record(moveId, "relocate-incoming", json({ plan, expectedKey: worktree }));
  f.journal.record(moveId, "relocate-installed", json({ installed: { placement: old, session: { file: old.file, cwd: old.cwd, sessionId: stopped } } }));
}

it("reports a superseded legacy box arrival without blocking a neighbor", async () => {
  const f = fixture("box"), old = f.seed(stopped, "stopped", moveId, hub);
  f.seed(running, "running");
  recordLegacyArrival(f, old);

  // A stale local view is not proof that the arrival was superseded.
  f.db.prepare("UPDATE session_homes SET machine_id=?,epoch=5,move_id=NULL WHERE session_id=?").run(hub, stopped);
  expect((await inspectContextCutover(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  f.db.prepare("UPDATE session_homes SET epoch=9,move_id=? WHERE session_id=?").run(returnId, stopped);
  const home = readManagedHome(f.db, stopped), journal = f.journal.read(moveId);
  const result = await cutoverContextRecords(f.root);
  expect(result.archivalCandidates).toContain(moveId);
  expect(result.sessionBlockers).not.toHaveProperty(stopped);
  expect(result.converted).toEqual([running]);
  expect(readManagedHome(f.db, stopped)).toEqual(home);
  expect(f.journal.read(moveId)).toEqual(journal);
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
});

function recordLegacySource(f: ReturnType<typeof fixture>) {
  // As on real machines: the hub's machine ID and the move ID in the capture.
  // The hub, not this journal, holds the result.
  f.journal.begin({ id: returnId, kind: "relocate-v0", machineId: hub, expectedEpoch: 7, args: {} });
  f.journal.record(returnId, "workspace-snapshot-refs", { root: f.cwd, refs: [] });
  f.journal.record(returnId, "workspace-bundle", { artifactId: "bundle", byteLength: 1, stage: "final" });
  f.journal.record(returnId, "relocate-capture", { captured: { session: { sessionId: stopped }, workspace: { moveId: returnId } } });
}

/** The departure's final home is on the hub at the expected epoch plus 2. */
const departed = { machine: hub as string, epoch: 9, move: returnId as string | null, state: "stopped", destination: null as string | null };
/** As on real machines: the superseded arrival from the hub, then the
 * capture-only record of the move back, then the given synced home. */
function departure(home: Partial<typeof departed> | undefined) {
  const f = fixture("box"), old = f.seed(stopped, "stopped", moveId, hub);
  recordLegacyArrival(f, old);
  recordLegacySource(f);
  if (home) {
    const h = { ...departed, ...home };
    f.db.prepare("UPDATE session_homes SET machine_id=?,epoch=?,move_id=?,state=?,destination=? WHERE session_id=?")
      .run(h.machine, h.epoch, h.move, h.state, h.destination, stopped);
  } else f.db.prepare("DELETE FROM session_homes WHERE session_id=?").run(stopped);
  // A later move back here installs a current placement, as a real arrival does.
  if (home?.move === laterId) writeLocal(f.db, "relocate-managed", stopped, { version: 1, sessionId: stopped, machineId: box,
    historyMachine: box, cwd: old.cwd, file: old.file, stores: [worktree, repo], logicalPath: ["checkout"], nativeOrigin: null });
  return { f, old };
}

it("does not block a settled legacy departure or change its saved records", async () => {
  const { f, old } = departure({});
  const home = readManagedHome(f.db, stopped), journal = f.journal.read(returnId), arrival = f.journal.read(moveId);
  const operation = { machineId: hub, state: "pending" };
  expect(f.journal.lookupOperation(returnId)).toEqual(operation);

  expect((await inspectContextCutover(f.root)).sessionBlockers).not.toHaveProperty(stopped);
  const result = await cutoverContextRecords(f.root);
  expect(result.sessionBlockers).not.toHaveProperty(stopped);
  expect(result.converted).toEqual([]);
  expect(readManagedHome(f.db, stopped)).toEqual(home);
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
  expect(f.journal.read(returnId)).toEqual(journal);
  expect(f.journal.lookupOperation(returnId)).toEqual(operation);
  expect(f.journal.read(moveId)).toEqual(arrival);
});

it.each([
  ["stopped after it arrived", { epoch: 10 }],
  ["a later move brought it back here", { machine: box, epoch: 11, move: laterId }],
  ["a later move is under way", { state: "moving", destination: box, epoch: 10, move: laterId }],
] as const)("does not block a settled legacy departure: %s", async (_, home) => {
  const { f } = departure(home);

  expect((await inspectContextCutover(f.root)).sessionBlockers).not.toHaveProperty(stopped);
  expect((await cutoverContextRecords(f.root)).sessionBlockers).not.toHaveProperty(stopped);
});

it.each([
  ["moving home", { state: "moving", destination: box }],
  ["home here with this move", { machine: box }],
  ["home one epoch short", { epoch: 8 }],
  ["synced view older than the capture", { epoch: 8, move: olderId }],
  ["later move not past the final epoch", { machine: box, move: laterId }],
  ["missing home, also refused by the arrival record", undefined],
  ["extra action", {}],
  ["second session, refused before this rule", {}],
] as const)("still blocks a legacy departure: %s", async (reason, home) => {
  const { f } = departure(home);
  if (reason === "extra action") f.journal.record(returnId, "unknown-action", {});
  if (reason.startsWith("second session")) f.seed(running, "stopped", returnId);

  const result = await inspectContextCutover(f.root);
  expect(result.sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(result.sessionCauses?.[stopped]).toBe("move-unsettled");
  if (reason.startsWith("second session")) expect(result.sessionCauses?.[running]).toBe("move-unsettled");
});

it("retries a failed private copy without changing the saved home or stream", async () => {
  const f = fixture("box"), old = f.seed(stopped, "stopped");
  const source = openDb(f.projectFile);
  const stream = source.prepare("SELECT stream_id FROM roam_meta").pluck().get();
  source.close();
  const before = readManagedHome(f.db, stopped);
  const interrupt = vi.fn((key: string) => { if (key === worktree) throw new Error("interrupted"); });
  const reasons = vi.fn<(sessionId: string, cause: unknown) => void>();
  const blocked = await cutoverContextRecords(f.root, { afterPrivateCopy: interrupt, onConversionRefused: reasons });
  expect(blocked.sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(reasons).toHaveBeenCalledExactlyOnceWith(stopped, expect.objectContaining({ message: "interrupted" }));
  expect(interrupt).toHaveBeenCalledWith(worktree);
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
  expect((await cutoverContextRecords(f.root)).converted).toEqual([stopped]);
  const linked = verifyStoreLink(f.db, worktree);
  expect(linked).toMatchObject({ key: worktree, machineId: box, streamId: stream, storage: "private" });
  expect(linked.file).not.toBe(f.projectFile);
  expect(resolveProjectReadOnlyIn(f.db, f.cwd, stopped).dbPath).toBe(linked.file);
  expect(readManagedHome(f.db, stopped)).toEqual(before);
  for (const key of [repo, worktree] as const) {
    const reopened = openDb(verifyStoreLink(f.db, key).file, { fileMustExist: true });
    try { assertPlannedStore(f.db, key, reopened); } finally { reopened.close(); }
  }
});

it("reopens the same private file after publication outlives the catalog transaction", () => {
  const f = fixture("box");
  const destination = replicaPath(f.db, repo);
  expect(() => f.db.raw.transaction(() => {
    linkLegacyCutoverStore(f.db, repo, "box");
    throw new Error("catalog interrupted");
  }).immediate()).toThrow("catalog interrupted");
  expect(readStoreLink(f.db, repo)).toBeUndefined();
  const inode = lstatSync(destination, { bigint: true }).ino;
  linkLegacyCutoverStore(f.db, repo, "box");
  const linked = verifyStoreLink(f.db, repo);
  expect(linked.ino).toBe(String(inode));
  const reopened = openDb(linked.file, { fileMustExist: true });
  try { assertPlannedStore(f.db, repo, reopened); } finally { reopened.close(); }
});

it("reopens a verified noLegacy worktree but not a copy substituted for the source", () => {
  const f = fixture("box"), original = join(f.cwd, ".spider", "old.db");
  const source = openDb(original), options = { machineId: box, globalRoot: f.root };
  try {
    source.exec(V13.worktree);
    source.raw.pragma("user_version = 13");
    migrate(source, "worktree", options);
    expect(readUpgrade(source).kind).toBe("noLegacy");
  } finally { source.close(); }
  const other = `${original}.other`;
  copyFileSync(original, other);
  writeLocal(f.db, "mapping-redirect", worktree, other);
  expect(() => linkLegacyCutoverStore(f.db, worktree, "box")).toThrow(/proof does not match/i);
  expect(readStoreLink(f.db, worktree)).toBeUndefined();
  writeLocal(f.db, "mapping-redirect", worktree, original);
  linkLegacyCutoverStore(f.db, worktree, "box");
  const reopened = openDb(verifyStoreLink(f.db, worktree).file, { fileMustExist: true });
  try {
    migrate(reopened, "worktree", options);
    expect(readUpgrade(reopened).kind).toBe("noLegacy");
    assertPlannedStore(f.db, worktree, reopened);
  } finally { reopened.close(); }
});

it("refuses a byte copy substituted for the interrupted staging file", () => {
  const f = fixture("box");
  expect(() => linkLegacyCutoverStore(f.db, repo, "box", undefined, () => { throw new Error("interrupted"); })).toThrow("interrupted");
  const destination = replicaPath(f.db, repo);
  const staged = join(dirname(destination), `.cutover-staged-${basename(destination)}`);
  copyFileSync(staged, `${staged}.other`);
  renameSync(`${staged}.other`, staged);
  expect(() => linkLegacyCutoverStore(f.db, repo, "box")).toThrow(/cutover copy/i);
  expect(readStoreLink(f.db, repo)).toBeUndefined();
});

it("refuses publication if the staged copy loses its source receipt", () => {
  const f = fixture("box"), destination = replicaPath(f.db, repo);
  const staged = join(dirname(destination), `.cutover-staged-${basename(destination)}`);
  expect(() => linkLegacyCutoverStore(f.db, repo, "box", undefined, () => {
    const db = openDb(staged, { fileMustExist: true });
    try { writeLocal(db, "context-cutover-source", repo, undefined); } finally { db.close(); }
  })).toThrow(/cutover copy/i);
  expect(readStoreLink(f.db, repo)).toBeUndefined();
});

it("does not replace a planned holder with a private copy", () => {
  const f = fixture("box"), source = openDb(f.repoFile);
  const { instance, stream } = readUpgrade(source);
  source.close();
  if (!stream) throw new Error("Missing repo stream");
  const holders = [{ key: repo, machine: box, instance, stream }] as const;
  f.db.raw.transaction(() => putPlan(f.db, { hub: box, digest: evidenceDigest(holders), holders })).immediate();
  expect(() => linkLegacyCutoverStore(f.db, repo, "box")).toThrow(/planned store/i);
  expect(readStoreLink(f.db, repo)).toBeUndefined();
});

it.each(["native", "upgrade"])("holds a box copy of a checked %s worktree", kind => {
  const f = fixture("box");
  function original(machine: string) {
    const legacy = createReplica("worktree", machine), file = legacy.db.raw.name;
    legacy.db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(kind === "native" ? null : worktree);
    legacy.db.close();
    const observed = inspectLegacyFile(file, "worktree", { scratchRoot: f.root, nativeProject: f.cwd });
    if (observed.kind !== "present") throw new Error("Missing legacy worktree");
    return observed.inventory;
  }
  const inventory = original(box), file = inventory.file.path;
  const hubCut = kind === "upgrade" ? confirmedCut(original(hub)) : undefined;
  const digest = evidenceDigest(inventory);
  const upgrade = { inventory, globalRoot: f.root, machine: box, manifest: digest, generation: digest,
    release: evidenceDigest("fixture"), roots: [], dispositions: [], homes: [], plan: null };
  const db = openDb(file);
  try {
    migrate(db, "worktree", { machineId: box, globalRoot: f.root, projectKey: f.cwd }, { upgrade, installUpgrade(target, backup) {
      installCheckedProof(target, upgrade, createHash("sha256").update(readFileSync(backup)).digest("hex") as Sha);
      saveBinding(target, { generation: digest, hub, ...(hubCut ? { hubCut } : {}) });
    } });
    if (kind === "native") confirmNativeReadback(db);
    expect(readUpgrade(db).kind).toBe(kind);
  } finally { db.close(); }
  writeLocal(f.db, "mapping-redirect", worktree, file);
  expect(() => linkLegacyCutoverStore(f.db, worktree, "box")).toThrow(/cannot copy.*proof/i);
  expect(readStoreLink(f.db, worktree)).toBeUndefined();
});

it.each([true, false])("waits for all mapped worktree writers before copying a box repo (has placement: %s)", async hasPlacement => {
  const f = fixture("box");
  if (hasPlacement) f.seed(stopped, "stopped");
  const sibling = join(f.root, "sibling"), siblingState = join(sibling, ".spider");
  mkdirSync(siblingState, { recursive: true });
  const db = openDb(join(siblingState, "project.db"));
  try {
    migrate(db, "worktree", { machineId: box, globalRoot: f.root });
    db.prepare("UPDATE roam_meta SET store_key='worktree:previous:sibling' WHERE id=1").run();
    db.prepare("INSERT INTO sessions(id,started_at) VALUES ('sibling-session',1)").run();
  } finally { db.close(); }
  f.db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('previous','sibling',?)").run(sibling);
  const locks = join(f.root, "herdr", "id-locks");
  mkdirSync(locks, { recursive: true });
  const lock = join(locks, `${createHash("sha256").update("sibling-session").digest("hex")}.json`);
  writeFileSync(lock, "{}", { flag: "wx" });

  const blocked = await cutoverContextRecords(f.root);
  expect(blocked.blockedStores).toContain(repo);
  if (hasPlacement) expect(blocked.sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(readStoreLink(f.db, repo)).toBeUndefined();
  // The fixture only simulates the sibling releasing its own lock.
  rmSync(lock);
  await cutoverContextRecords(f.root);
  expect(verifyStoreLink(f.db, repo).storage).toBe("private");
});

it("distinguishes an inaccessible unrelated process from an unverified Pi writer", () => {
  const parent = mkdtempSync(join(realpathSync(testTmpDir()), "cutover-proc-"));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const checkout = join(parent, "checkout"), proc = join(parent, "proc");
  const pid = String(process.pid + 1), processDir = join(proc, pid), fdDir = join(processDir, "fd");
  mkdirSync(checkout);
  mkdirSync(fdDir, { recursive: true });
  symlinkSync(parent, join(processDir, "cwd"));
  const comm = join(processDir, "comm"), file = join(checkout, "repo.db");
  const denied = Object.assign(new Error("Process descriptors are unreadable"), { code: "EACCES" });
  const scan = (directory: string) => {
    if (directory === proc) return [pid];
    if (directory === fdDir) throw denied;
    throw new Error("Unexpected process inventory path");
  };
  writeFileSync(comm, "unrelated\n");
  expect(() => assertBoxWritersQuiescent([file], [checkout], proc, scan)).not.toThrow();
  writeFileSync(comm, "pi\n");
  expect(() => assertBoxWritersQuiescent([file], [checkout], proc, scan)).toThrow(denied);

  const sibling = join(parent, "sibling");
  mkdirSync(sibling);
  rmSync(join(processDir, "cwd"));
  symlinkSync(sibling, join(processDir, "cwd"));
  const inventory = (dir: string) => dir === proc ? [pid] : [];
  expect(() => assertBoxWritersQuiescent([file], [checkout], proc, inventory)).not.toThrow();
  expect(() => assertBoxWritersQuiescent([file], [checkout, sibling], proc, inventory)).toThrow(/Pi process is still in a mapped checkout/);
});

it("refuses an unfinished legacy move and retains its placement and journal", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped", moveId);
  const other = { ...old, machineId: box }, source = { ...readManagedHome(f.db, stopped)!, epoch: 5, moveId: null };
  const plan = { source, moveId, sourcePlacement: old, destinationPlacement: other, startedAt: 123, destinationPrerequisites: [] };
  f.journal.begin({ id: moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 5, args: json({ plan }) });
  f.journal.record(moveId, "relocate-checkpoint", json({ checkpoint: { plan, completed: [], captured: null, installed: null, terminal: null, result: null } }));
  const before = f.journal.read(moveId);
  expect((await cutoverContextRecords(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
  expect(f.journal.read(moveId)).toEqual(before);

});

it("keeps a config hold on its old worktree without clearing its row", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped");
  const key = JSON.stringify([hub, worktree]);
  const hold = { generation: moveId, hold: { reason: "workspace-config-changed", paths: [".pi/settings.json"] } };
  writeLocal(f.db, "relocate-workspace-config-hold", key, hold);
  const result = await cutoverContextRecords(f.root);
  expect(result.sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(result.sessionCauses?.[stopped]).toBe("config-hold");
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
  expect(readLocal(f.db, "relocate-workspace-config-hold", key)).toEqual(hold);
  const doctor = await runLocalDoctor({ root: f.root, inspectCutover: true });
  expect(doctor.diagnostics).toContainEqual(expect.objectContaining({ severity: "block",
    reason: expect.stringMatching(/legacy-record-unconverted: session stopped-legacy \(config-hold\).*#resolve-old-holds/),
  }));
});

it("points status for an old config hold at the upgrade guide", () => {
  const text = sessionStatusText({ sessionId: stopped, machineId: hub, homeEpoch: 7, homeState: "stopped", status: "stopped", observedAt: null, reason: null,
    workspaceConfigHold: { reason: "workspace-config-changed", paths: [".pi/settings.json"] } });
  expect(text).toContain(".pi/settings.json");
  expect(text).toContain("docs/guide/roaming-upgrade.md#resolve-old-holds");
});

it("does not create a replacement DB for a stale map needed by a home", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped");
  const moved = join(f.root, "missing-project.db");
  writeLocal(f.db, "mapping-redirect", worktree, moved);
  const before = await inspectContextCutover(f.root);
  expect(before.sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(before.sessionCauses?.[stopped]).toBe("store-unproved");
  const after = await cutoverContextRecords(f.root);
  expect(after.sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(after.sessionCauses?.[stopped]).toBe("store-unproved");
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
  expect(lstatSync(moved, { throwIfNoEntry: false })).toBeUndefined();
});

it("does not use a Task 8 install without a note as proof of a finalized arrival", async () => {
  const f = fixture("box"), legacy = f.seed(stopped, "stopped", moveId);
  const placement = { version: 1 as const, sessionId: stopped, machineId: box, historyMachine: box, cwd: legacy.cwd, file: legacy.file,
    stores: [worktree, repo] as const, logicalPath: ["checkout"] as const, nativeOrigin: null };
  writeLocal(f.db, "relocate-managed", stopped, placement);
  const home = readManagedHome(f.db, stopped)!;
  if (home.state === "moving") throw new Error("fixture home must be settled");
  const plan = { version: 1, source: { ...home, machineId: hub, epoch: 5, moveId: null }, moveId,
    sourcePlacement: { ...placement, machineId: hub }, destinationPlacement: placement, startedAt: home.updatedAt };
  f.journal.begin({ id: moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 5, args: json({ plan }) });
  f.journal.record(moveId, "relocate-incoming", json({ plan, expectedKeys: placement.stores }));
  f.journal.record(moveId, "relocate-installed", json({ installed: { placement } }));
  expect((await inspectContextCutover(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(() => readLocalArrival(f.journal, home, placement)).toThrow();
});

it("converts before a CLI or supervisor opens the local runtime", () => {
  const f = fixture("hub");
  f.seed(running, "running");
  const core = openLocalCore(f.root);
  try { expect(readLocal(core.db, "relocate-managed", running)).toMatchObject({ version: 1 }); }
  finally { core.close(); }
});


it("converts a pending checkout map without replaying its checkout command", async () => {
  const f = fixture("hub");
  const intent = { kind: "repo", identity: "previous", target_path: f.cwd, store_key: repo, command_json: null };
  const name = JSON.stringify(["repo", "previous"]);
  writeLocal(f.db, "mapping-intent", name, intent);
  await cutoverContextRecords(f.root);
  expect(verifyStoreLink(f.db, repo)).toMatchObject({ file: f.repoFile, storage: "native" });
  expect(readLocal(f.db, "mapping-intent", name)).toBeUndefined();
  expect(readLocal(f.db, "context-cutover-retired-map", name)).toEqual(intent);
  expect(verifyStoreLink(f.db, worktree)).toMatchObject({ file: f.projectFile, storage: "native" });
  expect(readFolderAssociation(f.db, f.cwd)).toBeUndefined();
});

it("inventories old workspace artifact rows without treating them as context data", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped");
  const staging = join(f.root, "roam", "staging");
  openOutgoingStaging(staging, DEFAULT_LIMITS).close();
  const quota = openDb(join(staging, "outgoing", "quota.db"));
  try { quota.prepare("INSERT INTO outgoing_artifacts VALUES ('old-bundle','workspace',NULL,NULL,1)").run(); }
  finally { quota.close(); }
  const inventory = await inspectContextCutover(f.root);
  expect(inventory.workspaceArtifacts).toEqual(["old-bundle"]);
  expect(inventory.archivalCandidates).not.toContain("old-bundle");
  expect(readLocal(f.db, "relocate-managed", stopped)).toEqual(old);
});

it("starts the exact settled legacy copy after conversion without a new arrival note", async () => {
  const f = fixture("box"), old = f.seed(running, "running", moveId);
  const home = readManagedHome(f.db, running)!;
  if (home.state !== "running") throw new Error("fixture home must be running");
  const source = { ...home, machineId: hub, epoch: 5, moveId: null };
  const plan = { source, moveId, sourcePlacement: { ...old, machineId: hub }, destinationPlacement: old, startedAt: home.updatedAt, destinationPrerequisites: [] };
  f.journal.begin({ id: moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 5, args: json({ plan }) });
  f.journal.record(moveId, "relocate-incoming", json({ plan, expectedKey: worktree }));
  f.journal.record(moveId, "relocate-installed", json({ installed: { placement: old, session: { file: old.file, cwd: old.cwd, sessionId: running } } }));
  const transcript = readFileSync(old.file);
  const core = openLocalCore(f.root);
  try {
    const launch = vi.fn<LocalIO["launch"]>(async (_request, beforeSpawn) => { await beforeSpawn?.(); return { terminal: "old-session" }; });
    const io = { inspect: async () => null, terminals: async () => [], writerBlockers: async () => [], fileLease: async () => null, launch } as unknown as LocalIO;
    const options = { ...core, globalDb: core.db, journal: f.journal, limits: core.config.limits,
      homes: createHomeStore({ db: core.db, hubMachineId: hub, localMachineId: box }),
      clock: { now: () => 1, later: () => () => {} },
    } as unknown as RelocateAdapterOptions;
    const local = createLocalRuntime(options, io);
    const placement = readLocal<SessionPlacement>(core.db, "relocate-managed", running)!;
    expect(await local.start(home, placement)).toEqual({ ok: true, value: { terminal: "old-session" } });
    expect(launch).toHaveBeenCalledExactlyOnceWith({ home, placement: expect.objectContaining({ version: 1, cwd: old.cwd, file: old.file }) }, expect.any(Function), expect.any(Function), expect.any(Function));
    expect(readFileSync(old.file)).toEqual(transcript);
    if (placement.version !== 1) throw new Error("fixture was not converted");
    await expect(inspectContextSource(placement, home, options)).rejects.toMatchObject({ code: "legacy-record-unconverted" });
    // An extra link invalidates the proof even though the linked inode still matches.
    linkSync(verifyStoreLink(core.db, worktree).file, join(f.root, "extra-link.db"));
    expect(await local.start(home, placement)).toMatchObject({ ok: false, refusal: {
      code: "destination-copy-missing", message: expect.stringContaining("Ledger home or store proof"),
    } });
    expect(launch).toHaveBeenCalledTimes(1);
  } finally { core.close(); }
});
