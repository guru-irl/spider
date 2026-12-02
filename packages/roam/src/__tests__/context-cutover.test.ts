import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { migrate, openDb, resolveProjectReadOnlyIn } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { verifyStoreLink } from "@spider/db-core/roam/store-links";
import { openJournal } from "../journal";
import { cutoverContextRecords, inspectContextCutover } from "../relocate/context-cutover";
import { readManagedHome } from "../relocate/home";
import { json, readLocalArrival } from "../relocate/journal";
import { openLocalCore } from "../runtime";
import { DEFAULT_LIMITS } from "../contracts";
import type { RelocateId, SessionId } from "../relocate/types";

const hub = "11111111-1111-4111-8111-111111111111";
const box = "22222222-2222-4222-8222-222222222222";
const repo = "repo:previous";
const worktree = "worktree:previous:old-checkout";
const moveId = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
const stopped = "stopped-legacy" as SessionId;
const running = "running-legacy" as SessionId;

function fixture(role: "hub" | "box") {
  const root = mkdtempSync(join(realpathSync(testTmpDir()), "cutover-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const roam = join(root, "roam"), cwd = join(root, "checkout"), machineId = role === "hub" ? hub : box;
  mkdirSync(roam, { mode: 0o700 });
  mkdirSync(cwd);
  const config = join(roam, "config.json");
  writeFileSync(config, JSON.stringify({ role, machineId, hubMachineId: hub, coreUnit: "fixture", limits: { workspaceBytes: 1234 } }), { mode: 0o600 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  onTestFinished(() => db.close());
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
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00Z" }) + "\n", { mode: 0o600 });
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

it("cuts over a verified stopped home and isolates an unconverted neighbor", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped");
  f.seed(running, "running");
  f.db.prepare("INSERT INTO roam_cursors VALUES ('', ?, 0)").run('spider-local:relocate-managed:["damaged",');
  const before = readManagedHome(f.db, stopped), inode = lstatSync(f.projectFile).ino;
  const inventory = await inspectContextCutover(f.root);
  expect(inventory.sessionBlockers).toMatchObject({ damaged: "legacy-record-unconverted" });
  expect(readLocal(f.db, "relocate-managed", stopped)).toEqual(old);
  const result = await cutoverContextRecords(f.root);
  expect(result.converted).toEqual([running, stopped]);
  expect(result.sessionBlockers).toMatchObject({ damaged: "legacy-record-unconverted" });
  expect(readManagedHome(f.db, stopped)).toEqual(before);
  expect(readManagedHome(f.db, running)).toMatchObject({ epoch: 7, state: "running" });
  expect(readLocal(f.db, "relocate-managed", stopped)).toMatchObject({ version: 1, cwd: old.cwd, file: old.file, logicalPath: null, nativeOrigin: null });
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
  expect((await cutoverContextRecords(f.root, { afterPrivateCopy(key) { if (key === worktree) throw new Error("interrupted"); } })).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(readLocal(f.db, "relocate-managed", stopped)).toEqual(old);
  expect((await cutoverContextRecords(f.root)).converted).toEqual([stopped]);
  const linked = verifyStoreLink(f.db, worktree);
  expect(linked).toMatchObject({ key: worktree, machineId: box, streamId: stream, storage: "private" });
  expect(linked.file).not.toBe(f.projectFile);
  expect(resolveProjectReadOnlyIn(f.db, f.cwd, stopped).dbPath).toBe(linked.file);
  expect(readManagedHome(f.db, stopped)).toEqual(before);
});

it("refuses an unfinished legacy move and retains its placement and hold", async () => {
  const f = fixture("hub"), old = f.seed(stopped, "stopped", moveId);
  const other = { ...old, machineId: box }, source = { ...readManagedHome(f.db, stopped)!, epoch: 5, moveId: null };
  const plan = { source, moveId, sourcePlacement: old, destinationPlacement: other, startedAt: 123, destinationPrerequisites: [] };
  f.journal.begin({ id: moveId, kind: "relocate-v0", machineId: hub, expectedEpoch: 5, args: json({ plan }) });
  f.journal.record(moveId, "relocate-checkpoint", json({ checkpoint: { plan, completed: [], captured: null, installed: null, terminal: null, result: null } }));
  const before = f.journal.read(moveId);
  expect((await cutoverContextRecords(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(readLocal(f.db, "relocate-managed", stopped)).toEqual(old);
  expect(f.journal.read(moveId)).toEqual(before);
  const key = JSON.stringify([hub, worktree]);
  const hold = { generation: moveId, hold: { reason: "workspace-config-changed", paths: [".pi/settings.json"] } };
  writeLocal(f.db, "relocate-workspace-config-hold", key, hold);
  expect((await inspectContextCutover(f.root)).sessionBlockers[stopped]).toBe("legacy-record-unconverted");
  expect(readLocal(f.db, "relocate-workspace-config-hold", key)).toEqual(hold);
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
