import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { migrate, openDb, resolveProjectReadOnlyIn } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { readFolderAssociation, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { openJournal } from "../journal";
import * as roamReads from "@spider/db-core/roam/reads";
import { assertBoxWritersQuiescent, cutoverBeforePiResolution, cutoverContextRecords, inspectContextCutover } from "../relocate/context-cutover";
import { readLocalRecord } from "../relocate/local-records";
import { inspectContextSource } from "../relocate/context-placement";
import { createHomeStore, readManagedHome } from "../relocate/home";
import { json, readLocalArrival } from "../relocate/journal";
import { createLocalRuntime, type LocalIO } from "../relocate/local";
import { openOutgoingStaging } from "../staging";
import { openLocalCore } from "../runtime";
import { DEFAULT_LIMITS } from "../contracts";
import type { RelocateAdapterOptions, RelocateId, SessionId, SessionPlacement } from "../relocate/types";

const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const repo = "repo:previous";
const worktree = "worktree:previous:old-checkout";
const moveId = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
const stopped = "stopped-legacy" as SessionId;
const running = "running-legacy" as SessionId;

function fixture(role: "hub" | "box") {
  const root = mkdtempSync(join(realpathSync(testTmpDir()), "cutover-"));
  let close = () => {};
  onTestFinished(() => { close(); rmSync(root, { force: true, recursive: true }); });
  const roam = join(root, "roam"), cwd = join(root, "checkout"), machineId = role === "hub" ? hub : box;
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
  function seed(id: SessionId, state: "running" | "stopped", operation: RelocateId | null = null) {
    const file = join(root, `${id}.jsonl`), historyMachine = role === "hub" ? hub : box;
    writeFileSync(file, [{ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00Z" },
    { type: "message", id: "entry", parentId: null, timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "same history" }] } }].map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
    const placement = { sessionId: id, machineId, historyMachine, cwd, file, repository: cwd, repoKey: "previous", workspaceId: "old-checkout", stores: ["global", worktree, repo] };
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
  const f = fixture("hub"), old = f.seed(stopped, "stopped");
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
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toMatchObject({ version: 1, cwd: old.cwd, file: old.file, logicalPath: null, nativeOrigin: null });
  expect(verifyStoreLink(f.db, worktree)).toMatchObject({ file: f.projectFile, storage: "native", ino: String(inode) });
  expect(resolveProjectReadOnlyIn(f.db, f.cwd, running).dbPath).toBe(f.projectFile);
  expect(readFileSync(f.config, "utf8")).not.toContain("workspaceBytes");
  expect(f.db.prepare("SELECT path FROM roam_repo_maps WHERE repo_key='unused'").get()).toBeDefined();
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
  expect(() => assertBoxWritersQuiescent([file], checkout, proc, scan)).not.toThrow();
  writeFileSync(comm, "pi\n");
  expect(() => assertBoxWritersQuiescent([file], checkout, proc, scan)).toThrow(denied);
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
  expect((await cutoverContextRecords(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(readLocalRecord(f.db, "relocate-managed", stopped).value).toEqual(old);
  expect(readLocal(f.db, "relocate-workspace-config-hold", key)).toEqual(hold);
});

it("does not create a replacement DB for a stale map needed by a home", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped");
  const moved = join(f.root, "missing-project.db");
  writeLocal(f.db, "mapping-redirect", worktree, moved);
  expect((await inspectContextCutover(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect((await cutoverContextRecords(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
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
    expect(launch).toHaveBeenCalledExactlyOnceWith({ home, placement: expect.objectContaining({ version: 1, cwd: old.cwd, file: old.file }) }, expect.any(Function));
    expect(readFileSync(old.file)).toEqual(transcript);
    if (placement.version !== 1) throw new Error("fixture was not converted");
    await expect(inspectContextSource(placement, home, options)).rejects.toMatchObject({ code: "legacy-record-unconverted" });
  } finally { core.close(); }
});
