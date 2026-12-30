import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { bindSession, migrate, openDb } from "@spider/db-core";
import { scratchDbPath } from "@spider/db-core/testutil";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { enableMemoryCapture, seedSession } from "@spider/db-core/roam/seed";
import { HerdrError } from "@spider/herdr/client/parse";
import type { HcClient } from "@spider/herdr/contracts";
import { parsePaneTarget } from "@spider/herdr/panes/codec";
import { createPanePlacementStore } from "@spider/herdr/panes/store";
import { createRoamPlacement, rememberRoamSlot } from "@spider/herdr/roam-placement";
import type { TerminalRegistry } from "@spider/herdr/sessions/registry";
import { cleanDisplayName } from "../../../herdr/assets/shared/feed.js";
import { main } from "../cli";
import { openJournal } from "../journal";
import { writeEnabledConfig } from "./fixtures/enabled-config";

const HUB = "00000000-0000-4000-8000-000000000001", BOX = "00000000-0000-4000-8000-000000000002";
const key = "worktree:fixture-repo:fixture-workspace";
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): string {
  const root = mkdtempSync(join(dirname(scratchDbPath("roam-status")), "roam-status-")); roots.push(root);
  vi.stubEnv("HOME", root); vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("PATH", root);
  return root;
}
function configure(root: string, enabled = true): void {
  writeEnabledConfig(root, { enabled, peers: [{ machineId: BOX, alias: "box-1.invalid", node: "/fixture/node",
    pi: "/fixture/pi", cli: "/fixture/spider", core: "/fixture/hc", globalRoot: "/fixture/global" }] });
}
function snapshot(root: string, directory = root): Array<[string, string]> {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? snapshot(root, path) : [[relative(root, path), createHash("sha256").update(readFileSync(path)).digest("hex")] as [string, string]];
  }).sort((a, b) => a[0].localeCompare(b[0]));
}

it("reports real cached status and leaves stores, sidecars, journal and config unchanged", async () => {
  const root = fixture(); configure(root);
  const global = openDb(join(root, "spider.db")), project = openDb(join(root, "project.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    migrate(project, "worktree", { machineId: HUB, globalRoot: root });
    global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run("fixture-project", root, project.raw.name);
    global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('session-a',?,3,NULL,100)").run(BOX);
    global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at) VALUES ('conflict','',1,NULL,100)").run();
    project.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('session-a','before',1)").run();
    expect(seedSession(project, "session-a", 3, key, 4_194_304).complete).toBe(true);
    project.prepare("UPDATE sessions SET name='after' WHERE id='session-a'").run();
    const globalStream = (global.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id;
    const projectStream = (project.prepare("SELECT stream_id FROM roam_meta").get() as { stream_id: string }).stream_id;
    const head = (project.prepare("SELECT max(seq) AS head FROM roam_changes").get() as { head: number }).head;
    writeLocal(global, "sync-peer", BOX, { failures: 0, pulled: true, targetBytes: 4_194_304, pending: {}, observation: {
      machineId: BOX, observedAt: Date.now() - 4_000, connected: true, lastSyncAt: Date.now() - 5_000,
      cursors: [{ storeKey: "global", stream: globalStream, through: 0 }, { storeKey: key, stream: projectStream, through: head - 1 }],
    } });
    writeLocal(global, "hub-peer", BOX, { since: 500, unreachable: { id: "notice-a", delivered: true, clearing: false },
      suspensions: [{ id: "notice-b", delivered: true, clearing: false, sessionId: "session-a", epoch: 3 }] });
    const journal = openJournal(join(root, "roam", "journal.db"));
    journal.begin({ id: "op-1", machineId: BOX, expectedEpoch: null, kind: "sync", args: {} });
    journal.begin({ id: "op-2", machineId: BOX, expectedEpoch: null, kind: "sync", args: {} });
    journal.record("op-2", "done", { ok: true });
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    const exit = await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) });
    expect(exit).toBe(0); expect(err).toEqual([]);
    const status = JSON.parse(out.join(""));
    expect(status).toMatchObject({ enabled: true, role: "hub", hubMachineId: HUB, cached: true, homes: [{ sessionId: "session-a", machineId: BOX, epoch: 3 }],
      homeConflicts: ["conflict"], incompleteOperations: [expect.objectContaining({ id: "op-1", machineId: BOX })] });
    expect(status.peers[0]).toMatchObject({ machineId: BOX, connected: true, backlog: null });
    expect(status.peers[0].lastSyncAt).toBeGreaterThan(0);
    expect(status.peers[0].observationAgeMs).toBeGreaterThanOrEqual(4_000);
    expect(status.stores.map((row: { key: string }) => row.key)).toEqual(["global"]);
    expect(status).toMatchObject({ complete: false, reason: "status-incomplete" });
    expect(status.diagnostics).toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/project stores.*doctor/i) }));
    expect(status.warnings).toContainEqual({ machineId: BOX, kind: "unreachable" });
    expect(status.suspensions).toContainEqual({ machineId: BOX, sessionId: "session-a", epoch: 3 });
    out.length = 0;
    expect(await main(["roam", "status"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(out.join("")).toContain(`Peer box-1.invalid (${BOX}): connected`);
    expect(err).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  } finally { project.close(); global.close(); }
});

it("shows cached conversation coverage and the blocked sequence range without opening a repo", async () => {
  const root = fixture(); configure(root);
  const db = openDb(join(root, "spider.db"));
  try {
    migrate(db, "global", { machineId: HUB, globalRoot: root });
    const observed = { machineId: BOX, epoch: 3, moveId: "v0-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", storeKey: "repo:fixture-repo",
      targetStream: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    for (const scope of ["partial", "caught-up", "not-offered", "outdated"]) {
      db.prepare(`INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination)
        VALUES (?,?,?,?,100,'stopped',NULL)`).run(scope, BOX, scope === "outdated" ? 4 : 3, observed.moveId);
      if (scope !== "not-offered") writeLocal(db, "conversation-feed-coverage", scope, { ...observed, scope,
        position: scope === "partial" ? { cursor: 3, head: 8, collision: { seq: 5, through: 6 } } : { cursor: 3, head: 3, collision: null } });
    }
  } finally { db.close(); }
  const before = snapshot(root), out: string[] = [], err: string[] = [];
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
  expect(await main(["roam", "status", "partial", "--json"], io)).toBe(0);
  expect(JSON.parse(out.join("")).conversationFeeds).toEqual([{ sessionId: "partial", state: "blocked", position: { cursor: 3, head: 8, collision: { seq: 5, through: 6 } } }]);
  out.length = 0;
  expect(await main(["roam", "status"], io)).toBe(0);
  const text = out.join("");
  expect(text).toContain("Conversation index partial: blocked (conflict at sequence 5; blocked range 4–6).");
  expect(text).toContain("Conversation index caught-up: ready.");
  expect(text).toContain("Conversation index not-offered: not shared.");
  expect(text).toContain("Conversation index outdated: not shared.");
  expect(err).toEqual([]);
  expect(snapshot(root)).toEqual(before);
});

it("recognizes a historical provision before a writable journal open repairs it", async () => {
  const root = fixture(); configure(root);
  const db = openDb(join(root, "spider.db"));
  try { migrate(db, "global", { machineId: HUB, globalRoot: root }); } finally { db.close(); }
  const file = join(root, "roam", "journal.db"), journal = openJournal(file), releaseHash = "a".repeat(64);
  const operation = { id: "trial", machineId: BOX, expectedEpoch: null, kind: "provision-cli", args: {} };
  journal.begin(operation);
  journal.begin({ ...operation, id: "trial-install", kind: "provision" });
  journal.record("trial", "human-consent", { actor: "fixture-user", at: 123, operationId: "trial", machineId: BOX,
    target: "box-1.invalid", consent: "destination-auth", providers: [], files: [], releaseHash, settingsFingerprint: null, settingsKeys: [] });
  journal.record("trial-install", "done", { code: 0, reason: "installed", operationId: "trial-install",
    value: { hostingReady: true, permissionTightenings: 0 }, home: null, epoch: null, repairCommand: null });
  journal.record("trial", "provision-completed", { installOperationId: "trial-install", releaseHash, contextDigest: "b".repeat(64) });
  const incompleteIds = async () => {
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(err).toEqual([]);
    expect(snapshot(root)).toEqual(before);
    return (JSON.parse(out.join("")).incompleteOperations as { id: string }[]).map(row => row.id);
  };
  expect(await incompleteIds()).not.toContain("trial");
  openJournal(file);
  expect(await incompleteIds()).not.toContain("trial");
});

it("shows the last local supervisor refusal without treating it as a current failure", async () => {
  const root=fixture();configure(root);
  const db=openDb(join(root,"spider.db"));
  try {
    migrate(db,"global",{machineId:HUB,globalRoot:root});
    writeLocal(db,"relocate-supervisor-refusal","session\u001b-a",{
      code:"session-busy",message:"Pause\nremaining work.",nextStep:"Close pi, then rerun relocate.",
    });
  } finally {db.close();}
  const out:string[]=[], io={out:(text:string)=>out.push(text),err:()=>{}};
  const reason="Last supervisor refusal for session?-a (session-busy): Pause?remaining work. Close pi, then rerun relocate.";
  expect(await main(["roam","status","--json"],io)).toBe(0);
  expect(JSON.parse(out.join("")).diagnostics).toContainEqual(expect.objectContaining({severity:"warning",reason}));
  out.length=0;
  expect(await main(["roam","status"],io)).toBe(0);
  expect(out.join("")).toContain(reason);
});

it("checks verified unmapped replicas in doctor without status opening them", async () => {
  const root = fixture(), directory = join(root, "roam", "stores"), replicaKey = "repo:fixture-repo";
  configure(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, `${createHash("sha256").update(replicaKey).digest("hex")}.db`);
  const global = openDb(join(root, "spider.db")), repo = openDb(file);
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    migrate(repo, "repo", { machineId: HUB, globalRoot: root });
    enableMemoryCapture(repo, replicaKey);
    repo.exec("DROP TRIGGER roam_memory_capture_ai");
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "doctor"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
    expect(out.join("")).toContain("roam_memory_capture_ai");
    expect(out.join("")).toMatch(/capture.*unsafe/i);
    expect(err).toEqual([]);
    expect(snapshot(root)).toEqual(before);
    out.length = 0;
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join("")).stores.map((row: { key: string }) => row.key)).toEqual(["global"]);
    expect(snapshot(root)).toEqual(before);
  } finally { repo.close(); global.close(); }
});

it("doctor checks mapped worktrees through the original catalog path", async () => {
  const root = fixture(), checkout = join(root, "checkout"), directory = join(checkout, ".spider");
  configure(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const global = openDb(join(root, "spider.db")), project = openDb(join(directory, "project.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    migrate(project, "worktree", { machineId: HUB, globalRoot: root });
    global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(checkout);
    project.prepare("INSERT INTO sessions(id,name,started_at) VALUES ('session-a','fixture',1)").run();
    expect(seedSession(project, "session-a", 1, key, 4_194_304).complete).toBe(true);
    project.exec("DROP TRIGGER roam_sessions_capture_ai");
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "doctor"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
    expect(out.join("")).toContain("roam_sessions_capture_ai");
    expect(err).toEqual([]); expect(snapshot(root)).toEqual(before);
    out.length = 0;
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join("")).stores.map((row: { key: string }) => row.key)).toEqual(["global"]);
    expect(snapshot(root)).toEqual(before);
  } finally { project.close(); global.close(); }
});

it("doctor inspects a redirected mapped store and reports a cached peer failure", async () => {
  const root = fixture(); configure(root);
  const global = openDb(join(root, "spider.db")), project = openDb(join(root, "relocated.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    migrate(project, "worktree", { machineId: HUB, globalRoot: root });
    global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(join(root, "checkout"));
    writeLocal(global, "mapping-redirect", key, project.raw.name);
    writeLocal(global, "sync-peer", BOX, { observation: { machineId: BOX, observedAt: Date.now() - 10,
      connected: null, lastSyncAt: null, cursors: [], failure: "Peer command failed (spawn_failed)" } });
    project.prepare("INSERT INTO sessions(id,started_at) VALUES ('session-a',1)").run();
    expect(seedSession(project, "session-a", 1, key, 4_194_304).complete).toBe(true);
    project.exec("DROP TRIGGER roam_sessions_capture_ai");
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "doctor"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
    expect(out.join("")).toContain("roam_sessions_capture_ai");
    expect(out.join("")).toContain("spawn_failed");
    expect(err).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  } finally { project.close(); global.close(); }
});

it("doctor reports an unverifiable replica while status says it is unchecked", async () => {
  const root = fixture(), directory = join(root, "roam", "stores"), replicaKey = "repo:fixture-repo";
  configure(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, `${createHash("sha256").update(replicaKey).digest("hex")}.db`);
  const source = join(root, "source.db"), global = openDb(join(root, "spider.db")), repo = openDb(source);
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    migrate(repo, "repo", { machineId: HUB, globalRoot: root });
    enableMemoryCapture(repo, replicaKey);
    copyFileSync(source, target); copyFileSync(`${source}-wal`, `${target}-wal`); // Deliberately omit the index.
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ cached: true, complete: false,
      diagnostics: [expect.objectContaining({ reason: expect.stringMatching(/project stores.*doctor/i) })] });
    expect(snapshot(root)).toEqual(before);
    out.length = 0;
    expect(await main(["roam", "doctor"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
    expect(out.join("")).toMatch(/cannot inspect.*store.*WAL index is missing.*opening or closing/i);
    expect(err).toEqual([]); expect(snapshot(root)).toEqual(before);
  } finally { repo.close(); global.close(); }
});

it("does not report a complete inventory when a mapped store is unavailable", async () => {
  const root = fixture(), global = openDb(join(root, "spider.db"));
  configure(root);
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    const path = join(root, "corrupt-checkout"); mkdirSync(join(path, ".spider"), { recursive: true });
    writeFileSync(join(path, ".spider", "project.db"), "not sqlite");
    global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(path);
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ cached: true, available: true, complete: false,
      diagnostics: [expect.objectContaining({ reason: expect.stringMatching(/project stores.*doctor/i) })] });
    expect(snapshot(root)).toEqual(before);
    out.length = 0;
    expect(await main(["roam", "doctor"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
    expect(out.join("")).toMatch(/cannot inspect.*store/i);
    expect(err).toEqual([]); expect(snapshot(root)).toEqual(before);
  } finally { global.close(); }
});

it("status defers a missing mapped store to doctor", async () => {
  const root = fixture(), global = openDb(join(root, "spider.db")); configure(root);
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES ('fixture-repo','fixture-workspace',?)").run(join(root, "missing-checkout"));
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ cached: true, available: true, complete: false, diagnostics: [
      expect.objectContaining({ reason: expect.stringMatching(/project stores.*doctor/i) }),
    ] });
    expect(snapshot(root)).toEqual(before); expect(err).toEqual([]);
    out.length = 0;
    await main(["roam", "doctor", "--json"], { out: text => out.push(text), err: text => err.push(text) });
    expect(JSON.parse(out.join("")).value.diagnostics).toContainEqual(expect.objectContaining({ severity: "warning",
      reason: expect.stringMatching(/^store-missing:worktree:enoent:/), repairCommand: expect.stringContaining("Restore or mount") }));
    expect(snapshot(root)).toEqual(before); expect(err).toEqual([]);
  } finally { global.close(); }
});

it("status and doctor show the cached broken peer without contacting it", async () => {
  const root = fixture(); configure(root); const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    writeLocal(global, "sync-peer", BOX, { observation: { machineId: BOX, observedAt: Date.now() - 10,
      connected: null, lastSyncAt: null, cursors: [], failure: "Peer command failed (spawn_failed)" } });
    const out: string[] = [], err: string[] = [], io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
    expect(await main(["roam", "status", "--json"], io)).toBe(0);
    expect(JSON.parse(out.join("")).peers[0]).toMatchObject({ failure: "Peer command failed (spawn_failed)" });
    out.length = 0;
    expect(await main(["roam", "status"], io)).toBe(0);
    expect(out.join("")).toContain("spawn_failed");
    out.length = 0;
    expect(await main(["roam", "doctor"], io)).toBe(1);
    expect(out.join("")).toContain("spawn_failed");
    expect(err).toEqual([]);
  } finally { global.close(); }
});

it("does not present malformed cached observations as a healthy connection", async () => {
  const root = fixture(); configure(root); const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    writeLocal(global, "sync-peer", BOX, { observation: { machineId: BOX, observedAt: Date.now() + 60_000,
      connected: true, lastSyncAt: null, cursors: [] } });
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ complete: false,
      peers: [expect.objectContaining({ machineId: BOX, connected: null, backlog: null, observationAgeMs: null })],
      diagnostics: expect.arrayContaining([expect.objectContaining({ reason: expect.stringMatching(/observation.*invalid/i) })]) });
    expect(err).toEqual([]); expect(snapshot(root)).toEqual(before);
  } finally { global.close(); }
});

it.each((['known', 'unreadable'] as const).flatMap(evidence =>
  (['doctor-json', 'doctor-text', 'status-json', 'status-text', 'enable-json'] as const).map(command => ({ evidence, command }))))
('keeps $evidence old move evidence for $command without suggesting retired repairs', async ({ evidence, command }) => {
  const root = fixture(); configure(root, false);
  const global = openDb(join(root, "spider.db")), journalFile = join(root, "roam", "journal.db");
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    writeLocal(global, "recovery-diagnostic", "move-a", { reason: "move-destination-pending" });
    if (evidence === "known") openJournal(journalFile).begin({ id: "move-a", machineId: HUB, expectedEpoch: 1, kind: "move", args: {} });
    else writeFileSync(journalFile, "unreadable journal", { mode: 0o600 });
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    const invoke = async (...args: string[]) => {
      out.length = err.length = 0;
      return main(["roam", ...args], { out: text => out.push(text), err: text => err.push(text) });
    };
    const retired = /spider roam (?:recover|cancel|claim)\b/;
    const upgrade = evidence === "known" ? "legacy-upgrade-blocked" : "legacy-upgrade-unverified";
    const doctorCode = evidence === "known" ? 1 : 0;
    if (command === "doctor-json") {
      expect(await invoke("doctor", "--json")).toBe(doctorCode);
      expect.soft(JSON.parse(out.join("")).value.diagnostics).not.toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-/) }));
      expect.soft(JSON.parse(out.join("")).value.diagnostics).toEqual(expect.arrayContaining([
        evidence === "known"
          ? expect.objectContaining({ severity: "block", reason: expect.stringMatching(/move-pending:.*move-a.*preflight/), repairCommand: null })
          : expect.objectContaining({ severity: "warning", reason: expect.stringContaining("pending-moves-unavailable"), repairCommand: null }),
      ]));
      expect.soft(out.join("")).not.toMatch(retired);
    } else if (command === "doctor-text") {
      expect(await invoke("doctor")).toBe(doctorCode);
      expect.soft(out.join("")).toMatch(/pre-cut release.*roaming-upgrade\.md/);
      expect.soft(out.join("")).not.toMatch(retired);
    } else if (command === "status-json") {
      expect(await invoke("status", "--json")).toBe(0);
      const status = JSON.parse(out.join(""));
      expect(status.incompleteOperations).toEqual(evidence === "known" ? [expect.objectContaining({ id: "move-a", kind: "move" })] : null);
      expect.soft(status.diagnostics).toContainEqual({ severity: "warning",
        reason: expect.stringMatching(/Move recovery pending:.*move-a.*move-destination-pending.*pre-cut release.*roaming-upgrade\.md/), repairCommand: null });
      expect.soft(out.join("")).not.toMatch(retired);
    } else if (command === "status-text") {
      expect(await invoke("status")).toBe(0);
      expect.soft(out.join("")).toMatch(/Move recovery pending:.*move-a.*pre-cut release/);
      expect.soft(out.join("")).not.toMatch(retired);
    } else {
      expect(await invoke("enable", "--json")).toBe(1);
      expect(JSON.parse(out.join(""))).toMatchObject({ code: 1, reason: upgrade });
    }
    expect(err).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  } finally { global.close(); }
});

it("reports incomplete operations as unknown when the journal cannot be read", async () => {
  const root = fixture(); configure(root); const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    writeFileSync(join(root, "roam", "journal.db"), "not a database", { mode: 0o600 });
    const before = snapshot(root), out: string[] = [], err: string[] = [];
    expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ complete: false, incompleteOperations: null });
    expect(err).toEqual([]); expect(snapshot(root)).toEqual(before);
  } finally { global.close(); }
});

it("doctor shows an actual failed proxy launch and clears it after a successful retry", async () => {
  const path = process.env.PATH, root = fixture(), directory = join(root, "roam", "placement");
  vi.stubEnv("PATH", path);
  configure(root);
  await rememberRoamSlot(directory, "session-a", { space: "s1", tab: "tb1" } as Parameters<typeof rememberRoamSlot>[2]);
  let calls = 0;
  const hc = {
    async identity() { return { coreId: "local-core" }; },
    async run() {
      calls++;
      if (calls === 1) throw new HerdrError("missing-hc", "fixture launch did not start", { pid: undefined });
      return { address: "proxy-1", coreId: "local-core" };
    },
    events() { return { ready: Promise.resolve(), subscribe(callback: (event: unknown) => void) {
      queueMicrotask(() => callback({ type: "snapshot", terminals: [] })); return () => {};
    } }; },
  } as unknown as HcClient;
  const registry = { async list() { return []; } } as unknown as TerminalRegistry;
  const store = createPanePlacementStore(directory);
  await store.update(state => ({ ...state, attempts: [{ session: "session-a", remote: "box-1.invalid/t1", core: "remote-core", proxy: null, closed: false, localOwners: [], failure: { attempts: 1, retryable: true } }] }));
  const delegated: unknown[] = [];
  let available = false;
  const target = parsePaneTarget({ coreId: "remote-core", terminalId: "t1", address: "remote-core/t1", createdMs: 10, identityLabels: { "spider.session": "session-a", "spider.generation": "gen-1" }, alias: "box-1.invalid", machineId: null, kind: "session", sessionId: "session-a", generation: "gen-1", homeEpoch: 1, runId: null, consoleId: null, name: null, cwd: "/fixture" });
  const placement = createRoamPlacement({ hc, app: null, registry, hcBinary: join(root, "fixture-hc"), stateRoot: directory, presentation: {
    resolveTarget: async () => target,
    async presentReadyTarget(target) { delegated.push({ target, slot: (await store.read()).slots[0] }); return { status: available ? "complete" : "pending", reason: "service", presentation: null }; },
  } });
  const row = { origin: "hub-operation" as const, opId: "op-1", sessionId: "session-a", epoch: 1, cwd: "/fixture", file: "/fixture/session.jsonl", core: "remote-core", terminal: "box-1.invalid/t1" };
  expect(await placement.reconcile([row])).toEqual({ pending: ["box-1.invalid/t1"] });
  expect(delegated).toEqual([{ target, slot: { session: "session-a", space: "s1", tab: "tb1" } }]);
  expect(calls).toBe(0);
  const before = snapshot(root), output: string[] = [];
  expect(await main(["roam", "doctor"], { out: text => output.push(text), err: text => output.push(text) })).toBe(1);
  expect(output.join("")).toMatch(/session-a.*proxy.*retry/i);
  expect(snapshot(root)).toEqual(before);
  available = true;
  expect(await placement.reconcile([row])).toEqual({ pending: [] });
  expect(delegated).toEqual([{ target, slot: { session: "session-a", space: "s1", tab: "tb1" } }, { target, slot: { session: "session-a", space: "s1", tab: "tb1" } }]);
  output.length = 0;
  expect(await main(["roam", "doctor"], { out: text => output.push(text), err: text => output.push(text) })).toBe(1);
  expect(output.join("")).not.toMatch(/session-a.*proxy/i);
});

it("doctor reports failed and uncertain proxy placement without changing its state", async () => {
  const root = fixture(), directory = join(root, "roam", "placement");
  configure(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const attempt = (session: string, remote: string, failure: { attempts: number; retryable: boolean }) =>
    ({ session, remote, core: "remote-core", proxy: null, closed: false, localOwners: [], failure });
  writeFileSync(join(directory, "roam-placement.json"), JSON.stringify({ version: 1, slots: [], attempts: [
    attempt("retry-session", "box-1.invalid/t1", { attempts: 1, retryable: true }),
    attempt("exhausted-session", "box-1.invalid/t2", { attempts: 2, retryable: true }),
    attempt("unknown-session", "box-1.invalid/t3", { attempts: 1, retryable: false }),
  ] }), { mode: 0o600 });
  const before = snapshot(root), out: string[] = [], err: string[] = [];
  expect(await main(["roam", "doctor"], { out: text => out.push(text), err: text => err.push(text) })).toBe(1);
  expect(out.join("")).toMatch(/retry-session.*proxy.*retry/i);
  expect(out.join("")).toMatch(/exhausted-session.*proxy.*retries.*stopped/i);
  expect(out.join("")).toMatch(/unknown-session.*proxy.*uncertain/i);
  expect(err).toEqual([]);
  expect(snapshot(root)).toEqual(before);
});

it("shows disabled, unavailable cached state without creating files", async () => {
  const root = fixture(), out: string[] = [], err: string[] = [];
  expect(await main(["roam", "status"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
  expect(out.join("")).toContain("Roaming is disabled.");
  expect(out.join("")).toMatch(/cached/i);
  expect(out.join("")).toMatch(/unavailable|unknown/i);
  expect(err).toEqual([]);
  expect(existsSync(join(root, "roam"))).toBe(false);
  expect(existsSync(join(root, "spider.db"))).toBe(false);
});

it("unconfigured status still reports cached state with unreadable old evidence", async () => {
  const root = fixture(), directory = join(root, "roam"), journal = join(directory, "journal.db");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(journal, "invalid journal", { mode: 0o600 });
  const out: string[] = [], err: string[] = [];
  expect(await main(["roam", "status", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
  const status = JSON.parse(out.join(""));
  expect(status).toMatchObject({ enabled: false, cached: true, available: false, incompleteOperations: null });
  expect(status).not.toHaveProperty("reason");
  expect(err).toEqual([]);
  expect(readFileSync(journal, "utf8")).toBe("invalid journal");
});

it("shows launch causes and terminal status in doctor and cached status", async () => {
  const root = fixture(); configure(root, false);
  const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    writeLocal(global, "supervisor-hosting-error", "session-local", { code: "supervisor-hosting-error", check: "launch", since: 1,
      count: 3, causeCode: "launch-pending", exitCode: 23 });
    writeLocal(global, "peer-hosting-warnings", BOX, [{ sessionId: "session-remote", code: "supervisor-hosting-error", check: "launch", since: 1,
      count: 1, causeCode: "participant-exited-before-readiness", signal: 9 }]);
    for (const command of ["doctor", "status"]) {
      const out: string[] = [];
      await main(["roam", command, "--json"], { out: text => out.push(text), err() {} });
      const parsed = JSON.parse(out.join("")), diagnostics = command === "doctor" ? parsed.value.diagnostics : parsed.diagnostics;
      expect(diagnostics).toContainEqual(expect.objectContaining({ code: "supervisor-hosting-error", severity: "warning",
        reason: expect.stringMatching(/session-local.*launch-pending.*exit code 23/) }));
      if (command === "status") expect(diagnostics).toContainEqual(expect.objectContaining({ code: "supervisor-hosting-error",
        reason: expect.stringMatching(/session-remote.*participant-exited-before-readiness.*signal 9/) }));
    }
  } finally { global.close(); }
});

it.each([true, false])("shows non-stopping hosting warnings in doctor and text and JSON status without modifying state; enabled=%s", async enabled => {
  const root = fixture(); configure(root, enabled);
  const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    const warning = { code: "supervisor-hosting-error", check: "restart", since: 1, count: 3 };
    writeLocal(global, "supervisor-hosting-error", "session-local", warning);
    writeLocal(global, "peer-hosting-warnings", BOX, [{ ...warning, sessionId: "session-remote" }]);
    const before = snapshot(root);
    for (const command of [["status", "--json"], ["status"], ["doctor", "--json"]]) {
      const out: string[] = [];
      await main(["roam", ...command], { out: text => out.push(text), err() {} });
      const text = out.join("");
      expect(text).toContain("supervisor-hosting-error");
      expect(text).toContain("restart");
      expect(text).toContain("session-local");
      if (command[0] === "status") expect(text).toContain("session-remote");
      if (command.includes("--json")) {
        const parsed = JSON.parse(text), report = command[0] === "doctor" ? parsed.value : parsed;
        expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "supervisor-hosting-error", severity: "warning", repairCommand: null,
          reason: expect.stringMatching(/session-local.*supervisor-hosting-error.*restart/) }));
        if (command[0] === "status") expect(report.suspensions).toEqual([]);
      }
      expect(snapshot(root)).toEqual(before);
    }
  } finally { global.close(); }
});


it("shows safe inspection causes and legacy guidance in doctor and cached status", async () => {
  const root = fixture(); configure(root, false);
  const global = openDb(join(root, "spider.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    writeLocal(global, "supervisor-hosting-error", "session-local", { code: "supervisor-hosting-error", check: "inspection", since: 1,
      count: 3, causeCode: "EACCES" });
    writeLocal(global, "peer-hosting-warnings", BOX, [{ sessionId: "session-remote", code: "supervisor-hosting-error", check: "inspection", since: 1,
      count: 3, causeCode: "participant-capture-uninitialized" }]);
    const before = snapshot(root);
    for (const command of ["doctor", "status"]) {
      const out: string[] = [];
      await main(["roam", command, "--json"], { out: text => out.push(text), err() {} });
      const parsed = JSON.parse(out.join("")), diagnostics = command === "doctor" ? parsed.value.diagnostics : parsed.diagnostics;
      expect(diagnostics).toContainEqual(expect.objectContaining({ code: "supervisor-hosting-error", severity: "warning",
        reason: expect.stringMatching(/session-local.*inspection.*EACCES.*roaming-upgrade\.md#settle-old-work-only-after-approval/), repairCommand: "spider roam doctor" }));
      if (command === "status") expect(diagnostics).toContainEqual(expect.objectContaining({ code: "supervisor-hosting-error",
        reason: expect.stringMatching(/session-remote.*participant-capture-uninitialized.*roaming-upgrade\.md#settle-old-work-only-after-approval/), repairCommand: "spider roam doctor" }));
      expect(snapshot(root)).toEqual(before);
    }
  } finally { global.close(); }
});

it("lets the machine menu move a catalog session without a home row", async () => {
  const root = fixture(); configure(root);
  const global = openDb(join(root, "spider.db")), project = openDb(join(root, "project.db"));
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    migrate(project, "worktree", { machineId: HUB, globalRoot: root });
    global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run(root, root, project.raw.name);
    project.prepare("INSERT INTO sessions(id,name,started_at,origin_machine) VALUES ('fresh','Fresh',1,?)").run(HUB);
    bindSession(global, "fresh", root);
    const out: string[] = [], err: string[] = [];
    expect(await main(["roam", "status", "fresh", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(err).toEqual([]);
    const reply = JSON.parse(out.join(""));
    expect(reply.sessions).toEqual([expect.objectContaining({ sessionId: "fresh", machineId: HUB, homeEpoch: 1, homeState: "running", status: null })]);
    const source = readFileSync(new URL("../../../herdr/assets/agent-machine/roam-actions.js", import.meta.url), "utf8").replace(/^import .*;[ \t]*$/gm, "").replace(/export /g, "");
    const create = new Function("cleanDisplayName", `${source}; return createAgentRoamActions;`)(cleanDisplayName);
    const adapter = create({ version: 1, nodePath: "/node", roamCliPath: "/cli" }, async () => ({ code: 0, stdout: out.join("") }));
    expect(await adapter.status("fresh")).toMatchObject({ kind: "ready", home: { id: HUB }, state: "running", epoch: 1,
      machines: expect.arrayContaining([expect.objectContaining({ id: BOX, label: "box-1.invalid" })]) });
    out.length = 0;
    expect(await main(["roam", "status", "missing", "--json"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join("")).sessions).toEqual([]);
  } finally { project.close(); global.close(); }
});

it("a session status reads only the global store and that one session", async () => {
  const root = fixture(); configure(root);
  const global = openDb(join(root, "spider.db")), broken = join(root, "broken-project.db");
  try {
    migrate(global, "global", { machineId: HUB, globalRoot: root });
    writeFileSync(broken, "not a database");
    global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run("broken-project", root, broken);
    for (const [id, epoch] of [["session-a", 3], ["session-b", 2]] as const)
      global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,NULL,100,'running',NULL)").run(id, BOX, epoch);
  } finally { global.close(); }
  const run = async (argv: string[]) => {
    const out: string[] = [], err: string[] = [];
    const exit = await main(argv, { out: text => out.push(text), err: text => err.push(text) });
    return { exit, err, reply: JSON.parse(out.join("")) };
  };
  const full = await run(["roam", "status", "--json"]);
  expect(full.exit).toBe(0);
  expect(JSON.stringify(full.reply.diagnostics)).not.toContain("broken-project");
  const doctor = await run(["roam", "doctor", "--json"]);
  expect(JSON.stringify(doctor.reply.value.diagnostics)).toContain("broken-project");
  expect(full.reply.sessions.map((row: { sessionId: string }) => row.sessionId).sort()).toEqual(["session-a", "session-b"]);
  const scoped = await run(["roam", "status", "session-a", "--json"]);
  expect(scoped.exit).toBe(0); expect(scoped.err).toEqual([]);
  expect(scoped.reply).toMatchObject({ enabled: true, role: "hub", hubMachineId: HUB, available: true });
  expect(scoped.reply.sessions).toEqual([expect.objectContaining({ sessionId: "session-a", machineId: BOX, homeEpoch: 3, homeState: "running" })]);
  expect(scoped.reply.peers).toEqual([expect.objectContaining({ machineId: BOX, alias: "box-1.invalid" })]);
  expect(scoped.reply.stores.map((store: { key: string }) => store.key)).toEqual(["global"]);
  expect(JSON.stringify(scoped.reply.diagnostics)).not.toContain("broken-project");
});
