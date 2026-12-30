import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, openDb, paths } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { claimIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { installHubService, hubServiceFile } from "../launchd";
import { renderSupervisorUnit } from "../systemd";
import { configureV0Service } from "../production-controls";
import { openFreezeJournal, openJournal } from "../journal";
import { installLocalV0Supervisor } from "../relocate/service-install";
import { main } from "../cli";
import { createIntentStore } from "../intent";
import { revokeMachine } from "../revocation";
import * as snapshots from "../diagnostic-snapshot";
import * as pairRegistry from "../intercom-registry";
import * as legacyUpgrade from "../legacy-upgrade";
import * as pairUpgrade from "../legacy-pair-upgrade";
import { runLocalDoctor } from "../local-diagnostics";
import { contextRelocateFixture, destination, id as movingSession, mac as origin } from "./fixtures/stopped-relocate";
import type { RunningHome, SessionPlacement, StoppedHome } from "../relocate/types";

it("starts and stops an old peer without enabling old relocation", async () => {
  const f = await contextRelocateFixture();
  f.oldBox();
  const oldControlCalls: string[] = [], moveEffects: string[] = [];
  const oldPlacement: SessionPlacement = {
    sessionId: movingSession, machineId: destination, historyMachine: origin,
    cwd: f.boxHome, file: f.boxTranscript, repository: f.boxHome,
    repoKey: "fixture", workspaceId: "fixture", stores: ["global"],
  };
  f.hooks(async (input, run) => {
    switch (input.kind) {
      case "hello": return run();
      case "locate": return { ok: true, value: { version: 1, placement: oldPlacement } };
      case "ensure-stopped":
        oldControlCalls.push("stop");
        return { ok: true, value: { version: 1, pending: true } };
      case "start":
        oldControlCalls.push("start");
        return { ok: true, value: { version: 1, terminal: "old-terminal" } };
      default:
        moveEffects.push(input.kind);
        throw new Error("An old peer must not receive move traffic");
    }
  });
  const home: StoppedHome = { sessionId: movingSession, machineId: destination, epoch: 1,
    updatedAt: 1, state: "stopped", destination: null, moveId: null };
  expect(await f.runtime.adapters.stop.ensureStopped(home, "graceful")).toEqual({ ok: true, value: undefined });
  expect(await f.runtime.adapters.start.checkStart(home)).toEqual({ ok: true, value: oldPlacement });
  const running: RunningHome = { ...home, state: "running" };
  expect(await f.runtime.adapters.start.start(running, oldPlacement)).toEqual({ ok: true, value: { terminal: "old-terminal" } });
  const move = await f.relocate();
  expect(oldControlCalls).toEqual(['stop', 'start']);
  expect(moveEffects).toEqual([]);
  expect(move).toMatchObject({ ok: false, refusal: { code: "destination-upgrade-required" } });
  expect(await f.runtime.homes.read(movingSession)).toBeNull();
  expect(f.arrivalExists()).toBe(false);
});

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(role: "hub" | "box") {
  vi.spyOn(pairUpgrade, "inspectLegacyPairServices").mockReturnValue("legacy-upgrade-ready");
  const root = mkdtempSync(join(paths.scratch("worktree", process.cwd()), "vsc-")); roots.push(root);
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
  const machineId = role === "hub" ? hub : box;
  const configFile = join(root, "roam", "config.json"), coreUnit = "herdr-core.service";
  writeFileSync(configFile, JSON.stringify({ enabled: false, role, machineId, hubMachineId: hub, coreUnit }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  try { migrate(db, "global", { machineId, globalRoot: root }); } finally { db.close(); }
  const cli = join(root, "cli.mjs"), supervisor = join(root, "supervisor.mjs");
  const release = join(root, "extension.js");
  writeFileSync(release, "// SPIDER_BUILD_ID=01234567@2026-01-01T00:00:00.000Z v0.1.0\n", { mode: 0o600 });
  writeFileSync(cli, "", { mode: 0o700 }); writeFileSync(supervisor, "");
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root); vi.stubEnv("SPIDER_ROAM_PI", process.execPath);
  const calls: string[][] = [];
  const launchd = { plistDir: join(root, "LaunchAgents"), serviceHome: root, async launchctl(argv: readonly string[]) { calls.push([...argv]); } };
  const systemd = { unitDir: join(root, "units"), async run(argv: readonly string[]) { calls.push([...argv]); } };
  const options = { resolveCli: () => cli, bundleUrl: pathToFileURL(release), launchd, systemd,
    inspectLegacyPairServices: async () => "legacy-upgrade-ready" as const };
  return { root, options, calls, launchd, systemd, cli, supervisor, coreUnit, hub, box, machineId,
    enabled: () => JSON.parse(readFileSync(configFile, "utf8")).enabled };
}

it("an identity mismatch is unverified and refuses enable without touching the service", async () => {
  const f = fixture("hub"), identity = join(f.root, "roam", "machine.json"), config = join(f.root, "roam", "config.json"), global = join(f.root, "spider.db");
  writeFileSync(identity, JSON.stringify({ machineId: f.box }), { mode: 0o600 });
  const files = [identity, config, global], before = files.map(file => readFileSync(file)), io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "doctor", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  expect.soft(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ reason: "roaming-config-unavailable", value: { enabled: null,
    diagnostics: [expect.objectContaining({ severity: "block", reason: expect.stringMatching(/cannot read the local roaming configuration or machine identity/i) })] } });
  expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: "legacy-upgrade-unverified" });
  expect(files.map(file => readFileSync(file))).toEqual(before);
  expect(f.calls).toEqual([]);
});

it("status does not report disabled when the local machine identity is unknown", async () => {
  const f = fixture("hub");
  writeFileSync(join(f.root, "roam", "machine.json"), JSON.stringify({ machineId: f.box }), { mode: 0o600 });
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "status", "--json"], io)).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ reason: "status-unavailable", code: 1 });
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).not.toHaveProperty("enabled", false);
});

it.each([
  ["journal", "legacy journal exceeds the 4096 MiB snapshot limit"],
  ["journal and WAL", "legacy journal exceeds the 4096 MiB snapshot limit"],
  ["WAL", "legacy journal sidecar exceeds the 64 MiB snapshot limit"],
  ["SHM", "legacy journal sidecar exceeds the 64 MiB snapshot limit"],
] as const)("enable explains when the legacy %s snapshot is too large", async (kind, message) => {
  const f = fixture("hub"), journal = join(f.root, "roam", "journal.db"), config = join(f.root, "roam", "config.json");
  openJournal(journal);
  if (kind === "journal") truncateSync(journal, 4096 * 1024 * 1024 + 4096);
  else {
    if (kind === "journal and WAL") truncateSync(journal, 4096 * 1024 * 1024 - 4096);
    writeFileSync(`${journal}-wal`, Buffer.alloc(8192), { mode: 0o600 });
    writeFileSync(`${journal}-shm`, Buffer.alloc(32768), { mode: 0o600 });
    if (kind === "WAL") truncateSync(`${journal}-wal`, 64 * 1024 * 1024 + 4096);
    if (kind === "SHM") truncateSync(`${journal}-shm`, 64 * 1024 * 1024 + 4096);
  }
  const files = [config, join(f.root, "spider.db")], before = files.map(file => readFileSync(file));
  const sizes = [journal, `${journal}-wal`, `${journal}-shm`].map(file => lstatSync(file, { throwIfNoEntry: false })?.size ?? null);
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: "legacy-upgrade-unverified",
    message: expect.stringContaining(message) });
  expect(files.map(file => readFileSync(file))).toEqual(before);
  expect([journal, `${journal}-wal`, `${journal}-shm`].map(file => lstatSync(file, { throwIfNoEntry: false })?.size ?? null)).toEqual(sizes);
  expect(f.calls).toEqual([]);
  expect(f.enabled()).toBe(false);
  expect(existsSync(hubServiceFile(f.root, f.launchd.plistDir, "v0"))).toBe(false);
});

it.each(["unsafe journal", "orphan WAL"] as const)("enable does not attribute an oversized %s solely to size", async kind => {
  const f = fixture("hub"), journal = join(f.root, "roam", "journal.db"), file = kind === "unsafe journal" ? journal : `${journal}-wal`;
  if (kind === "unsafe journal") openJournal(journal);
  else writeFileSync(file, "", { mode: 0o600 });
  truncateSync(file, (kind === "unsafe journal" ? 4096 : 64) * 1024 * 1024 + 4096);
  if (kind === "unsafe journal") chmodSync(file, 0o644);
  const files = [join(f.root, "roam", "config.json"), join(f.root, "spider.db")], before = files.map(path => readFileSync(path));
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  const report = JSON.parse(io.out.mock.calls.at(-1)![0]);
  expect(report).toMatchObject({ code: 1, reason: "legacy-upgrade-unverified", message: expect.stringContaining("local evidence unavailable") });
  expect(report.message).not.toContain("snapshot limit");
  expect(files.map(path => readFileSync(path))).toEqual(before);
  expect(f.calls).toEqual([]);
  expect(f.enabled()).toBe(false);
});

it("repeat enable explains an oversized journal without touching the v0 hub", async () => {
  const f = fixture("hub");
  expect((await configureV0Service(f.root, true, f.options)).code).toBe(0);
  const journal = join(f.root, "roam", "journal.db");
  openJournal(journal); truncateSync(journal, 4096 * 1024 * 1024 + 4096);
  const config = join(f.root, "roam", "config.json"), plist = hubServiceFile(f.root, f.launchd.plistDir, "v0");
  const before = [config, plist].map(file => readFileSync(file));
  f.calls.length = 0;
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: "legacy-upgrade-unverified",
    message: expect.stringContaining("legacy journal exceeds the 4096 MiB snapshot limit") });
  expect([config, plist].map(file => readFileSync(file))).toEqual(before);
  expect(f.calls).toEqual([]);
  expect(f.enabled()).toBe(true);
});

it("enables a large journal twice but refuses a legacy move committed only in WAL", async () => {
  const f = fixture("hub"), file = join(f.root, "roam", "journal.db");
  openJournal(file);
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`PRAGMA wal_autocheckpoint=0;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<512)
      INSERT INTO roam_operations(operation_id,machine_id,kind,digest,result_json)
      SELECT 'sync-' || i, '${f.hub}', 'ledger-proof', 'digest', json_object('value',printf('%0140000d',0)) FROM n;
      PRAGMA wal_checkpoint(TRUNCATE);`);
    expect(lstatSync(file).size).toBeGreaterThan(64 * 1024 * 1024);
    expect((await configureV0Service(f.root, true, f.options)).code).toBe(0);
    expect((await configureV0Service(f.root, true, f.options)).code).toBe(0);
    writer.prepare("INSERT INTO roam_operations(operation_id,machine_id,expected_epoch,kind,digest) VALUES (?,?,1,'move','digest')")
      .run("pending-wal-move", f.hub);
    expect(lstatSync(`${file}-wal`).size).toBeGreaterThan(0);
    const mainCopy = join(f.root, "main-only.db");
    copyFileSync(file, mainCopy, constants.COPYFILE_FICLONE);
    const main = new DatabaseSync(mainCopy, { readOnly: true });
    try { expect(main.prepare("SELECT 1 FROM roam_operations WHERE operation_id='pending-wal-move'").get()).toBeUndefined(); }
    finally { main.close(); }
    const files = [join(f.root, "roam", "config.json"), join(f.root, "spider.db"), hubServiceFile(f.root, f.launchd.plistDir, "v0")];
    const before = files.map(path => readFileSync(path));
    f.calls.length = 0;
    expect(await configureV0Service(f.root, true, f.options)).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked" });
    expect(files.map(path => readFileSync(path))).toEqual(before);
    expect(f.calls).toEqual([]);
  } finally { writer.close(); }
});

it("enables with more journal operations than the machine setup check allows", async () => {
  const f = fixture("hub"), file = join(f.root, "roam", "journal.db");
  openJournal(file);
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<140000)
      INSERT INTO roam_operations(operation_id,machine_id,kind,digest,result_json)
      SELECT 'sync-' || i, '${f.hub}', 'ledger-proof', 'digest', '{}' FROM n`);
  } finally { writer.close(); }
  expect((await configureV0Service(f.root, true, f.options)).code).toBe(0);
});

it("repeat enable of a v0 hub still refuses an unfinished legacy move", async () => {
  const f = fixture("hub");
  expect((await configureV0Service(f.root, true, f.options)).code).toBe(0);
  const journal = openJournal(join(f.root, "roam", "journal.db"));
  journal.begin({ id: "pending-old-move", kind: "move", machineId: f.hub, expectedEpoch: 1, args: {} });
  const config = join(f.root, "roam", "config.json"), plist = hubServiceFile(f.root, f.launchd.plistDir, "v0");
  const before = [config, plist].map(file => readFileSync(file));
  f.calls.length = 0;
  expect(await configureV0Service(f.root, true, f.options)).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked" });
  expect([config, plist].map(file => readFileSync(file))).toEqual(before);
  expect(f.calls).toEqual([]);
});

it("a missing global database is unverified and refuses enable without creating a replacement", async () => {
  const f = fixture("hub"), global = join(f.root, "spider.db"), config = join(f.root, "roam", "config.json");
  rmSync(global);
  const before = readFileSync(config), io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "doctor", "--json"], io, { v0: { lifecycle: f.options } })).toBe(0);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ reason: "roaming-disabled" });
  expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: "legacy-upgrade-unverified" });
  expect(existsSync(global)).toBe(false);
  expect(readFileSync(config)).toEqual(before);
  expect(f.calls).toEqual([]);
});

it.each(["missing", "corrupt"] as const)("unrelated %s project is a warning and does not prevent enable", async condition => {
  const f = fixture("hub"), checkout = join(f.root, "deleted-project"), directory = join(checkout, ".spider"), file = join(directory, "project.db");
  mkdirSync(directory, { recursive: true });
  if (condition === "corrupt") writeFileSync(file, "corrupt project fixture");
  const global = openDb(join(f.root, "spider.db"));
  try {
    global.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run("deleted-project", checkout, file);
    global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run("fixture-repo", "deleted", checkout);
    writeLocal(global, "mapping-redirect", "worktree:fixture-repo:deleted", file);
  } finally { global.close(); }
  const before = condition === "corrupt" ? readFileSync(file) : null, io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "doctor", "--json"], io, { v0: { lifecycle: f.options } })).toBe(0);
  const diagnostics = JSON.parse(io.out.mock.calls.at(-1)![0]).value.diagnostics;
  expect(diagnostics).toContainEqual(expect.objectContaining({ severity: "warning", reason: expect.stringContaining(file) }));
  expect(diagnostics).not.toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-/) }));
  expect(diagnostics.some((row: { severity: string }) => row.severity === "block")).toBe(false);
  const result = await configureV0Service(f.root, true, f.options);
  expect(result.code, result.message).toBe(0);
  expect(f.enabled()).toBe(true);
  if (before) expect(readFileSync(file)).toEqual(before); else expect(existsSync(file)).toBe(false);
});

it.each(["missing", "corrupt"] as const)("a %s project named in an unfinished freeze remains unverified", async condition => {
  const f = fixture("hub"), checkout = join(f.root, "needed-project"), directory = join(checkout, ".spider"), file = join(directory, "project.db"), key = "worktree:fixture-repo:needed";
  mkdirSync(directory, { recursive: true });
  if (condition === "corrupt") writeFileSync(file, "corrupt required fixture");
  const global = openDb(join(f.root, "spider.db"));
  try { global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run("fixture-repo", "needed", checkout); }
  finally { global.close(); }
  const freeze = openFreezeJournal(join(f.root, "roam", "journal.db"));
  freeze.beginFreeze("session-needed", "move-needed", 1);
  freeze.bindFreezeRoster("session-needed", "move-needed", 1, ["global", key]);
  const files = [join(f.root, "spider.db"), join(f.root, "roam", "journal.db"), join(f.root, "roam", "config.json")], before = files.map(path => readFileSync(path));
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "doctor", "--json"], io, { v0: { lifecycle: f.options } })).toBe(0);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0]).value.diagnostics).toContainEqual(
    expect.objectContaining({ severity: "warning", reason: expect.stringContaining(file) }),
  );
  expect(await configureV0Service(f.root, true, f.options)).toMatchObject({
    reason: "legacy-upgrade-unverified", message: expect.stringContaining(key),
  });
  expect(files.map(path => readFileSync(path))).toEqual(before);
  expect(f.calls).toEqual([]); expect(f.enabled()).toBe(false);
  if (condition === "corrupt") expect(readFileSync(file, "utf8")).toBe("corrupt required fixture"); else expect(existsSync(file)).toBe(false);
});

it.each(["hub", "box"] as const)("enable refuses an adopted pending launch without changing %s evidence or services", async role => {
  const f = fixture(role), stateRoot = join(f.root, "herdr"), file = join(f.root, "session.jsonl"), journalFile = join(f.root, "roam", "journal.db");
  writeFileSync(file, "fixture transcript\n", { mode: 0o600 });
  await createIntentStore(f.root).update("session-adopted", null, {
    intent: { sessionId: "session-adopted", epoch: 1, desired: "running", suspended: null, file, cwd: f.root, moveId: null },
    failures: [], supervision: { kind: "launching", operationId: "launch-adopted", phase: "invoking" },
  });
  const journal = openJournal(journalFile);
  journal.begin({ id: "launch-adopted", kind: "exact-session-launch", machineId: f.machineId, expectedEpoch: 1, args: { sessionId: "session-adopted" } });
  journal.record("launch-adopted", "done", { code: 0, reason: "ready" });
  const boot = await localBootId(), startIdentity = processStartIdentity(process.pid);
  expect(boot).toBeTruthy(); expect(startIdentity).toBeTruthy();
  const launcher = { pid: 98765, startIdentity: "fixture-launcher" }, adopted = { pid: process.pid, startIdentity: startIdentity! };
  const probe = async (pid: number) => pid === launcher.pid ? { kind: "live" as const, startIdentity: launcher.startIdentity }
    : { kind: "live" as const, startIdentity: adopted.startIdentity };
  const lock = await claimIdLock(stateRoot, "session-adopted", launcher, probe, { bootId: async () => boot });
  const handoff = await lock.prepareHandoff("launch-adopted", file, "fixture-core");
  await claimIdLock(stateRoot, "session-adopted", adopted, probe, { bootId: async () => boot, handoff });
  const leases = createSessionLeases(stateRoot);
  await leases.claim(file, adopted, { leases, presence: createProcessPresence(stateRoot), processes: async () => [], probe },
    { mode: "cutover", bootId: boot });
  const legacy = role === "hub" ? hubServiceFile(f.root, f.launchd.plistDir) : join(f.systemd.unitDir, "spider-roam-supervisor.service");
  mkdirSync(role === "hub" ? f.launchd.plistDir : f.systemd.unitDir, { recursive: true });
  writeFileSync(legacy, "existing legacy unit\n", { mode: 0o600 });
  const tree = (directory: string): Array<[string, string]> => readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? tree(path) : [[path, readFileSync(path).toString("base64")] as [string, string]];
  });
  const files = [join(f.root, "spider.db"), journalFile, join(f.root, "roam", "config.json"), join(f.root, "roam", "machine.json"), legacy];
  const before = [...files.map(path => [path, readFileSync(path).toString("base64")] as [string, string]), ...tree(stateRoot), ...tree(join(f.root, "roam", "intents"))];
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked" });
  expect([...files.map(path => [path, readFileSync(path).toString("base64")] as [string, string]), ...tree(stateRoot), ...tree(join(f.root, "roam", "intents"))]).toEqual(before);
  expect(f.calls).toEqual([]);
  expect(f.enabled()).toBe(false);
  expect(existsSync(role === "hub" ? hubServiceFile(f.root, f.launchd.plistDir, "v0") : join(f.systemd.unitDir, "spider-roam-supervisor-v0.service"))).toBe(false);
});

it.each(["hub", "box"] as const)("%s enable refuses each freeze-only and map-only blocker without changing evidence", async role => {
  for (const kind of ["freeze", "map"] as const) {
    const f = fixture(role), journalFile = join(f.root, "roam", "journal.db"), globalFile = join(f.root, "spider.db");
    openJournal(journalFile);
    if (kind === "freeze") {
      const freeze = openFreezeJournal(journalFile);
      freeze.beginFreeze("session-freeze-only", "freeze-only", 1);
      freeze.bindFreezeRoster("session-freeze-only", "freeze-only", 1, ["global"]);
    } else {
      const directory = join(f.root, "repository"); mkdirSync(directory);
      const global = openDb(globalFile);
      try { writeLocal(global, "mapping-intent", JSON.stringify(["repo", "fixture-repo"]), { kind: "repo", identity: "fixture-repo",
        target_path: directory, store_key: "repo:fixture-repo", command_json: null, attempt_id: "attempt-only" }); } finally { global.close(); }
    }
    const files = [globalFile, journalFile, join(f.root, "roam", "config.json")], before = files.map(file => readFileSync(file));
    const io = { out: vi.fn(), err: vi.fn() };
    const doctorCode = await main(["roam", "doctor", "--json"], io, { v0: { lifecycle: f.options } });
    const report = JSON.parse(io.out.mock.calls.at(-1)![0]);
    expect(report.value.diagnostics).not.toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-/) }));
    expect(doctorCode, `${role}: ${kind}`).toBe(role === "box" ? 1 : 0);
    expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
    expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ reason: "legacy-upgrade-blocked" });
    expect(files.map(file => readFileSync(file))).toEqual(before);
    expect(f.calls).toEqual([]);
    expect(f.enabled()).toBe(false);
    expect(existsSync(role === "hub" ? hubServiceFile(f.root, f.launchd.plistDir, "v0") : join(f.systemd.unitDir, "spider-roam-supervisor-v0.service"))).toBe(false);
  }
});

it("enable sees a legacy move written while waiting for the configuration lock", async () => {
  const f = fixture("hub"), roam = join(f.root, "roam"), journal = openJournal(join(roam, "journal.db"));
  const input = join(f.root, "hold-lock.ts"), runner = join(f.root, "hold-lock.mjs");
  writeFileSync(input, `
    import { once } from 'node:events';
    import { withProcessLock } from ${JSON.stringify(resolve("packages/herdr/src/sessions/registry.ts"))};
    await withProcessLock(process.argv[2], 'roam-configuration', async () => {
      const released = once(process.stdin, 'end');
      process.stdin.resume();
      process.stdout.write('locked\\n');
      await released;
    });
  `);
  const { rolldown } = await import('rolldown');
  const bundle = await rolldown({ input, platform: "node", external: [/^node:/, "better-sqlite3", "sqlite-vec"] });
  try { await bundle.write({ file: runner, format: "es" }); }
  finally { await bundle.close(); }
  const child = spawn(process.execPath, [runner, roam], { stdio: "pipe" });
  let stderr = "";
  child.stderr.on("data", bytes => { stderr += String(bytes); });
  const exited = once(child, "close");
  let enabling: ReturnType<typeof configureV0Service> | undefined;
  try {
    const ready = once(child.stdout, "data").then(([bytes]) => String(bytes));
    await expect(Promise.race([ready, exited.then(([code]) => { throw new Error(`Lock holder exited (${code}): ${stderr}`); })]))
      .resolves.toBe("locked\n");
    // Observe the actual liveness probe for the holder, without faking the lock
    // or letting an arbitrary delay decide when to write the move.
    let waiting!: () => void;
    const waitingOnChild = new Promise<void>(resolve => { waiting = resolve; });
    const kill = process.kill;
    const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === child.pid && signal === 0) waiting();
      return kill.call(process, pid, signal);
    });
    try {
      enabling = configureV0Service(f.root, true, f.options);
      await Promise.race([waitingOnChild, enabling.then(result => { throw new Error(`Enable did not wait for the lock: ${result.reason}`); })]);
      journal.begin({ id: "move-during-enable", kind: "move", machineId: f.hub, expectedEpoch: 1, args: {} });
    } finally { probe.mockRestore(); }
    child.stdin.end();
    await expect(exited).resolves.toEqual([0, null]);
    expect(await enabling).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked", message: expect.stringContaining("move-during-enable") });
    expect(f.enabled()).toBe(false);
    expect(f.calls).toEqual([]);
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end();
    await exited;
    await enabling;
  }
});

it.each(["hub", "box"] as const)("enable refuses pending legacy work before changing a %s service", async role => {
  const f = fixture(role), journalFile = join(f.root, "roam", "journal.db");
  const journal = openJournal(journalFile);
  journal.begin({ id: "legacy-move-1", machineId: f.machineId, expectedEpoch: 1, kind: "move", args: { sessionId: "session-1" } });
  journal.record("legacy-move-1", "move-source-cleanup-pending", { sessionId: "session-1", sourceMachine: f.machineId,
    sourceCleanup: { status: "pending", reason: "move-cleanup-pending", blockers: ["move-cleanup-pending"] } });
  const files = [join(f.root, "spider.db"), journalFile, join(f.root, "roam", "config.json")];
  const before = files.map(file => readFileSync(file));
  const io = { out: vi.fn(), err: vi.fn() };
  expect(await main(["roam", "enable", "--json"], io, { v0: { lifecycle: f.options } })).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: "legacy-upgrade-blocked" });
  expect(f.calls).toEqual([]);
  expect(f.enabled()).toBe(false);
  expect(files.map(file => readFileSync(file))).toEqual(before);
  expect(existsSync(role === "hub" ? hubServiceFile(f.root, f.launchd.plistDir, "v0")
    : join(f.systemd.unitDir, "spider-roam-supervisor-v0.service"))).toBe(false);
});

it.each(["terminal receipt", "v0 frozen source", "v0 checkpoint map", "v0 incoming map"] as const)(
  "enable accepts %s without treating it as unfinished legacy work", async kind => {
    const f = fixture("hub"), key = "worktree:fixture-repo:workspace-1", checkout = join(f.root, "checkout"), other = join(f.root, "other"), id = "v0-33333333-3333-4333-8333-333333333333";
    mkdirSync(checkout); mkdirSync(other);
    const journal = openJournal(join(f.root, "roam", "journal.db"));
    if (kind === "terminal receipt") {
      journal.begin({ id: "old-settled", kind: "move", machineId: f.hub, expectedEpoch: 1, args: {} });
      journal.record("old-settled", "done", { code: 0, reason: "moved", value: { sourceCleanup: { status: "done" } } });
    } else if (kind === "v0 frozen source") {
      const directory = join(checkout, ".spider"); mkdirSync(directory);
      const project = openDb(join(directory, "project.db"));
      try {
        migrate(project, "worktree", { machineId: f.hub, globalRoot: f.root });
        project.prepare("UPDATE roam_meta SET machine_id=?,store_key=? WHERE id=1").run(f.hub, key);
        project.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES (?,1,'frozen')").run("session-v0");
      } finally { project.close(); }
      const global = openDb(join(f.root, "spider.db"));
      try {
        global.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run("fixture-repo", "workspace-1", checkout);
        global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,2,?,1,'running',NULL)")
          .run("session-v0", f.box, id);
      } finally { global.close(); }
    } else {
      const sourceLocal = kind === "v0 checkpoint map", sourceMachine = sourceLocal ? f.hub : f.box, destinationMachine = sourceLocal ? f.box : f.hub;
      const placement = (machineId: string, root: string) => ({ sessionId: "session-v0", machineId, historyMachine: sourceMachine,
        repoKey: "fixture-repo", workspaceId: "workspace-1", repository: root, cwd: root, file: join(root, "session.jsonl"),
        stores: ["global", "repo:fixture-repo", key] });
      const plan = { moveId: id, source: { sessionId: "session-v0", machineId: sourceMachine, epoch: 1, updatedAt: 1,
        state: "running", destination: null, moveId: null }, sourcePlacement: placement(sourceMachine, sourceLocal ? checkout : other),
        destinationPlacement: placement(destinationMachine, sourceLocal ? other : checkout), destinationPrerequisites: [], startedAt: 1 };
      journal.begin({ id, kind: "relocate-v0", machineId: f.hub, expectedEpoch: 1, args: { plan } });
      if (sourceLocal) journal.record(id, "relocate-checkpoint", { checkpoint: { plan, completed: [], captured: null, installed: null, terminal: null, result: null } });
      else journal.record(id, "relocate-incoming", { plan, expectedKey: key });
      const global = openDb(join(f.root, "spider.db")), identity = JSON.stringify(["fixture-repo", "workspace-1"]);
      try {
        writeLocal(global, "mapping-intent", JSON.stringify(["workspace", identity]), { kind: "workspace", identity, target_path: checkout,
          store_key: key, command_json: null, attempt_id: "attempt-v0" });
        if (sourceLocal) global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,2,?,1,'moving',?)")
          .run("session-v0", sourceMachine, id, destinationMachine);
        else writeLocal(global, "relocate-incoming", key, { moveId: id });
      } finally { global.close(); }
    }
    const result = await configureV0Service(f.root, true, f.options);
    expect(result.code, result.message).toBe(0);
    expect(result.reason).toBe("roaming-enabled");
    expect(f.enabled()).toBe(true);
    expect(existsSync(hubServiceFile(f.root, f.launchd.plistDir, "v0"))).toBe(true);
    expect(f.calls.some(call => call[0] === "bootstrap")).toBe(true);
  },
);

it.each(["hub", "box"] as const)("enable pins the local Herdr installation in the %s service", async role => {
  const f=fixture(role), binary=join(f.root,"bin","hc"), socket=join(f.root,"socket"), agentDirectory=join(f.root,"agent");
  mkdirSync(join(f.root,"herdr"));mkdirSync(join(f.root,"bin"));
  writeFileSync(binary,"#!/bin/sh\nexit 1\n",{mode:0o700});
  writeFileSync(join(f.root,"herdr","config.json"),JSON.stringify({mode:"core-only",core:{binary,config:join(f.root,"core.toml")},
    globalRoot:f.root,agentDirectory,shellRc:join(f.root,"shell.rc"),machines:[]}));
  vi.stubEnv("SPIDER_ROAM_HC",undefined);vi.stubEnv("PI_CODING_AGENT_DIR",undefined);
  vi.stubEnv("HC_SESSION","work");vi.stubEnv("HC_SOCKET",socket);
  vi.stubEnv("PATH",`/fixture/login/bin:${process.env.PATH}`);
  const result=await configureV0Service(f.root,true,f.options);
  expect(result.code,result.message).toBe(0);
  const file=role==="hub"?hubServiceFile(f.root,f.launchd.plistDir,"v0"):join(f.systemd.unitDir,"spider-roam-supervisor-v0.service");
  const text=readFileSync(file,"utf8");
  expect(text).toContain(binary);expect(text).toContain(socket);expect(text).toContain("/fixture/login/bin");
  if(role==="box") {
    expect(text).toContain('Environment="HC_SESSION=work"');
    expect(text).toContain(`Environment="PI_CODING_AGENT_DIR=${agentDirectory}"`);
  }
});

it("enable removes the scoped legacy hub before starting v0 and disable removes v0", async () => {
  const f = fixture("hub");
  const legacy = hubServiceFile(f.root, f.launchd.plistDir);
  const v0 = hubServiceFile(f.root, f.launchd.plistDir, "v0");
  await installHubService({ node: process.execPath, cli: f.cli, globalRoot: f.root, pi: process.execPath }, f.launchd);
  f.calls.length = 0;
  const enabled = await configureV0Service(f.root, true, f.options);
  expect(enabled).toMatchObject({ code: 0, reason: "roaming-enabled", message: expect.stringMatching(/removed.*legacy.*hub/i) });
  expect(f.enabled()).toBe(true);
  expect(existsSync(legacy)).toBe(false);
  expect(readFileSync(v0, "utf8")).toContain("<string>hub-v0</string>");
  expect(f.calls[0]).toEqual(["bootout", expect.any(String), legacy]);
  expect(f.calls.at(-1)).toEqual(["bootstrap", expect.any(String), v0]);
  expect(await configureV0Service(f.root, false, f.options)).toMatchObject({ code: 0, reason: "roaming-disabled" });
  expect(f.enabled()).toBe(false);
  expect(f.calls.at(-1)).toEqual(["bootout", expect.any(String), v0]);
  expect(existsSync(v0)).toBe(false);
  expect(await configureV0Service(f.root, false, f.options)).toMatchObject({ code: 0 });
});

it("enable refuses a non-executable CLI from the configured hub service before changing it", async () => {
  const f = fixture("hub");
  const enabled = await configureV0Service(f.root, true, f.options);
  expect(enabled.code, enabled.message).toBe(0);
  const plist = hubServiceFile(f.root, f.launchd.plistDir, "v0"), before = readFileSync(plist, "utf8");
  chmodSync(f.cli, 0o600);
  f.calls.length = 0;
  const result = await configureV0Service(f.root, true, f.options);
  expect(result).toMatchObject({ code: 1, message: expect.stringContaining("CLI executable is missing or inaccessible.") });
  expect(f.calls).toEqual([]);
  expect(readFileSync(plist, "utf8")).toBe(before);
});

it("enable preserves an existing 0755 systemd user directory", async () => {
  const f = fixture("box"), io = { out: vi.fn(), err: vi.fn() };
  vi.stubEnv("HOME", resolve("."));
  f.systemd.unitDir = join(f.root, ".config", "systemd", "user");
  mkdirSync(f.systemd.unitDir, { recursive: true, mode: 0o755 });
  chmodSync(f.systemd.unitDir, 0o755);

  expect(await main(["roam", "enable"], io, { v0: { lifecycle: f.options } }), io.err.mock.calls.flat().join("")).toBe(0);
  expect(f.enabled()).toBe(true);
  expect(lstatSync(f.systemd.unitDir).mode & 0o7777).toBe(0o755);
  expect(existsSync(join(f.systemd.unitDir, "spider-roam-supervisor-v0.service"))).toBe(true);
});

it.each([0o750, 0o711])("enable preserves other safe systemd user directory modes: %o", async mode => {
  const f = fixture("box"), io = { out: vi.fn(), err: vi.fn() };
  vi.stubEnv("HOME", resolve("."));
  mkdirSync(f.systemd.unitDir, { mode });
  chmodSync(f.systemd.unitDir, mode);

  expect(await main(["roam", "enable"], io, { v0: { lifecycle: f.options } }), io.err.mock.calls.flat().join("")).toBe(0);
  expect(f.enabled()).toBe(true);
  expect(lstatSync(f.systemd.unitDir).mode & 0o7777).toBe(mode);
});

it.each([0o775, 0o757])("enable tightens an existing unsafe systemd user directory with mode %o", async mode => {
  const f = fixture("box"), io = { out: vi.fn(), err: vi.fn() };
  vi.stubEnv("HOME", resolve("."));
  mkdirSync(f.systemd.unitDir, { mode });
  chmodSync(f.systemd.unitDir, mode);

  expect(await main(["roam", "enable"], io, { v0: { lifecycle: f.options } }), io.err.mock.calls.flat().join("")).toBe(0);
  expect(f.enabled()).toBe(true);
  expect(lstatSync(f.systemd.unitDir).mode & 0o7777).toBe(0o700);
  expect(existsSync(join(f.systemd.unitDir, "spider-roam-supervisor-v0.service"))).toBe(true);
});

it("enable creates a missing systemd user directory with mode 0700", async () => {
  const f = fixture("box"), io = { out: vi.fn(), err: vi.fn() };
  vi.stubEnv("HOME", resolve("."));
  expect(existsSync(f.systemd.unitDir)).toBe(false);

  expect(await main(["roam", "enable"], io, { v0: { lifecycle: f.options } }), io.err.mock.calls.flat().join("")).toBe(0);
  expect(lstatSync(f.systemd.unitDir).mode & 0o7777).toBe(0o700);
  expect(existsSync(join(f.systemd.unitDir, "spider-roam-supervisor-v0.service"))).toBe(true);
});

it("enable refuses a symlinked systemd user directory without changing its target", async () => {
  const f = fixture("box"), io = { out: vi.fn(), err: vi.fn() }, target = join(f.root, "target");
  vi.stubEnv("HOME", resolve("."));
  mkdirSync(target, { mode: 0o755 }); chmodSync(target, 0o755);
  symlinkSync(target, f.systemd.unitDir);

  expect(await main(["roam", "enable"], io, { v0: { lifecycle: f.options } })).not.toBe(0);
  expect(io.err.mock.calls.flat().join("")).toMatch(/symlink|canonical/i);
  expect(f.enabled()).toBe(false);
  expect(lstatSync(target).mode & 0o7777).toBe(0o755);
  expect(existsSync(join(target, "spider-roam-supervisor-v0.service"))).toBe(false);
});

it("enable refuses a symlink in a systemd directory parent", async () => {
  const f = fixture("box"), io = { out: vi.fn(), err: vi.fn() }, target = join(f.root, "target");
  vi.stubEnv("HOME", resolve("."));
  mkdirSync(join(target, "user"), { recursive: true, mode: 0o755 });
  symlinkSync(target, join(f.root, "redirect"));
  f.systemd.unitDir = join(f.root, "redirect", "user");

  expect(await main(["roam", "enable"], io, { v0: { lifecycle: f.options } })).not.toBe(0);
  expect(io.err.mock.calls.flat().join("")).toMatch(/symlink|canonical/i);
  expect(f.enabled()).toBe(false);
  expect(existsSync(join(target, "user", "spider-roam-supervisor-v0.service"))).toBe(false);
});

it("refuses a systemd user directory owned by another user", async () => {
  const f = fixture("box"), uid = process.getuid?.();
  if (uid === undefined) return;
  mkdirSync(f.systemd.unitDir, { mode: 0o755 });
  const getuid = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
  try {
    await expect(installLocalV0Supervisor(f.systemd, "root", "unit")).rejects.toThrow(/owner/i);
    expect(existsSync(join(f.systemd.unitDir, "spider-roam-supervisor-v0.service"))).toBe(false);
  } finally { getuid.mockRestore(); }
});

it("a Linux box enables and disables only its configured local v0 supervisor", async () => {
  const f = fixture("box");
  // The test runner's real home in CI is outside the permitted fixture paths.
  vi.stubEnv("HOME", resolve("."));
  // A box has no launchd service even when this fixture runs on a Mac.
  vi.stubEnv("SPIDER_TEST_ROAM_LAUNCHCTL", join(f.root, "unused-launchctl"));
  const legacyName = "spider-roam-supervisor.service", v0Name = "spider-roam-supervisor-v0.service";
  const legacy = join(f.systemd.unitDir, legacyName), v0 = join(f.systemd.unitDir, v0Name);
  mkdirSync(f.systemd.unitDir, { mode: 0o700 });
  writeFileSync(legacy, renderSupervisorUnit({ node: process.execPath, supervisor: f.supervisor, globalRoot: f.root, coreUnit: f.coreUnit }), { mode: 0o600 });
  const io = { out: vi.fn(), err: vi.fn() }, cliOptions = { v0: { lifecycle: f.options } };
  expect(await main(["roam", "enable"], io, cliOptions), io.err.mock.calls.flat().join("")).toBe(0);
  expect(io.out.mock.calls.flat().join("")).toContain(legacyName);
  expect(f.enabled()).toBe(true);
  expect(existsSync(legacy)).toBe(false);
  expect(readFileSync(v0, "utf8")).toMatch(/ExecStart=.* --v0/);
  expect(f.calls).toEqual([["--user", "disable", "--now", legacyName], ["--user", "daemon-reload"], ["--user", "enable", "--now", v0Name]]);
  expect(await main(["roam", "disable"], io, cliOptions)).toBe(0);
  expect(f.enabled()).toBe(false);
  expect(existsSync(v0)).toBe(false);
  expect(f.calls.slice(-2)).toEqual([["--user", "disable", "--now", v0Name], ["--user", "daemon-reload"]]);
});

it.each([
  ["hub", "source"], ["hub", "destination"], ["box", "source"], ["box", "destination"],
] as const)("disable leaves the %s running while it is the moving home's %s", async (role, side) => {
  const f = fixture(role), io = { out: vi.fn(), err: vi.fn() }, options = { v0: { lifecycle: f.options } };
  expect(await main(["roam", "enable"], io, options)).toBe(0);
  const other = role === "hub" ? f.box : f.hub;
  const [source, destination] = side === "source" ? [f.machineId, other] : [other, f.machineId];
  const db = openDb(join(f.root, "spider.db"));
  try {
    db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,2,?,1,'moving',?)")
      .run("session-a", source, "v0-33333333-3333-4333-8333-333333333333", destination);
  } finally { db.close(); }
  f.calls.length = 0;
  expect(await main(["roam", "disable"], io, options)).toBe(1);
  const refusal = io.err.mock.calls.flat().join("");
  expect(refusal).toContain(`spider roam relocate session-a ${destination}`);
  expect(refusal).toContain(`spider roam relocate session-a ${source}`);
  expect(refusal).toContain(`spider roam set-home session-a ${source} --force`);
  expect(await main(["roam", "disable", "--json"], io, options)).toBe(1);
  expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: "v0-move-in-progress",
    operationId: "v0-33333333-3333-4333-8333-333333333333", nextStep: expect.stringContaining(`spider roam relocate session-a ${destination}`) });
  expect(f.enabled()).toBe(true);
  expect(f.calls).toEqual([]);
});

it("retired legacy CLI move aliases name relocate before trying to contact a hub", async () => {
  const f = fixture("hub");
  const io = { out: vi.fn(), err: vi.fn() };
  for (const args of [["move", "session-a", "mac"], ["roam", "move", "session-a", "mac"]]) {
    io.err.mockClear();
    expect(await main(args, io)).toBe(1);
    expect(io.err.mock.calls.flat().join("")).toContain("spider roam relocate");
  }
  expect(f.calls).toEqual([]);
});

it.each(["ready", "blocked", "unverified"] as const)("omits the %s legacy verdict and keeps current pair diagnostics", async state => {
  const f = fixture("hub"), configFile = join(f.root, "roam", "config.json"), directory = join(f.root, "roam", "intercom"), queue = join(directory, "queue.db");
  const config = JSON.parse(readFileSync(configFile, "utf8")); config.enabled = true;
  if (state !== "ready") {
    config.intercom = { enabled: true, mode: "peers", machineAlias: "fixture.invalid" };
    mkdirSync(directory, { mode: 0o700 });
    if (state === "blocked") writeFileSync(queue, "retained private queue", { mode: 0o600 });
    else symlinkSync(join(f.root, "missing-queue"), queue);
  }
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const inspector = vi.fn(async () => [{ severity: "warning" as const, reason: "existing-pair-diagnostic", repairCommand: null }]);
  const options = { root: f.root, inspectIntercomDoctor: true, intercomDoctor: inspector, hubLaunchd: f.launchd };
  const report = await runLocalDoctor({ ...options, inspectCutover: true });
  expect(report.diagnostics).not.toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-/) }));
  if (state !== "ready") expect(report.diagnostics).toContainEqual({ severity: "warning", reason: "existing-pair-diagnostic", repairCommand: null });
});

it("retains the existing readiness diagnostics on a clean box", async () => {
  const f = fixture("box"), readiness = vi.fn(async () => ({ intercomUnique: true, legacyDrained: true, intercomLink: true,
    intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-private-agent", intercomLink: "intercom-link-v1", otherExtensions: [] } }));
  const options = { root: f.root, inspectIntercomDoctor: true, intercomReadiness: readiness };
  const before = await runLocalDoctor(options), after = await runLocalDoctor({ ...options, inspectCutover: true });
  expect(after.diagnostics).toEqual(before.diagnostics);
  expect(readiness).toHaveBeenCalledTimes(2);
});

type PairEvidence = "enabled block" | "disabled routes" | "disabled peer mode" | "disabled connector" | "enrollment" | "orphan pair" | "empty queue" | "terminal queue" |
  "corrupt queue" | "queue sidecars" | "runtime marker" | "route ledger";

function seedPairEvidence(f: ReturnType<typeof fixture>, kind: PairEvidence): string[] {
  const config = join(f.root, "roam", "config.json"), state = join(f.root, "roam", "intercom"), files: string[] = [];
  if (["enabled block", "disabled routes", "disabled peer mode", "disabled connector"].includes(kind)) {
    const value = JSON.parse(readFileSync(config, "utf8"));
    const peer = { machineId: f.box, alias: "peer.invalid", node: "/fixture/node", pi: "/fixture/pi", cli: "/fixture/cli",
      core: "/fixture/hc", globalRoot: "/fixture/global" };
    value.intercom = kind === "enabled block" ? { enabled: true, machineAlias: "hub.invalid" }
      : kind === "disabled routes" ? { enabled: false, machineAlias: "hub.invalid", routes: [{ kind: "direct", peer, edgeEpoch: "edge-fixture" }] }
      : kind === "disabled peer mode" ? { enabled: false, mode: "peers", machineAlias: "hub.invalid" }
      : { enabled: false, machineAlias: "hub.invalid", connector: { check: ["/fixture/check"], host: ["/fixture/host"], connect: ["/fixture/connect"], localPort: 2222 } };
    writeFileSync(config, JSON.stringify(value), { mode: 0o600 });
    return files;
  }
  if (kind === "route ledger") {
    const directory = join(f.root, "intercom-routes"); mkdirSync(directory, { mode: 0o700 });
    const file = join(directory, "route.json"); writeFileSync(file, "private fixture body", { mode: 0o600 });
    return [directory, file];
  }
  mkdirSync(state, { mode: 0o700 }); files.push(state);
  if (kind === "enrollment" || kind === "orphan pair") {
    const directory = join(state, kind === "enrollment" ? "enrollments" : "pairs"); mkdirSync(directory, { mode: 0o700 });
    const file = join(directory, "retained.json"); writeFileSync(file, "private fixture body", { mode: 0o600 });
    return [...files, directory, file];
  }
  if (kind === "runtime marker") {
    const file = join(state, "helper.json"); writeFileSync(file, "private fixture body", { mode: 0o600 });
    return [...files, file];
  }
  const queue = join(state, "queue.db");
  if (kind === "corrupt queue") writeFileSync(queue, "not a database", { mode: 0o600 });
  else {
    // Build a synthetic historical database; the upgrade itself must not open it.
    const db = new DatabaseSync(queue);
    try {
      db.exec(readFileSync(join(process.cwd(), "packages", "roam", "src", "__tests__", "fixtures", "e1304471-intercom.sql"), "utf8"));
      db.prepare("INSERT INTO intercom_meta(id,machine_id,version,last_clock) VALUES (1,?,7,0)").run(f.machineId);
      if (kind === "terminal queue") {
        const from = { sessionId: "sender", scopeId: null }, to = { sessionId: "recipient", scopeId: null }, messageDigest = "a".repeat(64);
        const identity = { id: "terminal", from, to, digest: messageDigest, sequence: 1, askId: null, originMachineId: f.machineId };
        const endpoint = { address: to, machineId: f.box, homeEpoch: 1, activationEpoch: "activation" };
        db.prepare("INSERT INTO intercom_messages(id,from_key,to_key,digest,pair_sequence,identity_json,is_ask,ask_state) VALUES (?,?,?,?,1,?,0,?)")
          .run("terminal", JSON.stringify([f.machineId, JSON.stringify([null, "sender"])]), JSON.stringify([null, "recipient"]), messageDigest, JSON.stringify(identity), "none");
        db.prepare("INSERT INTO intercom_copies(direction,id,endpoint_json,peer,payload_json,payload_bytes,state,deadline_at,last_clock,ack_kind,transmitted) VALUES (?,?,?,?,NULL,0,?,1,1,?,1)")
          .run("outbound", "terminal", JSON.stringify(endpoint), f.box, "cancelled", "tombstone");
      }
    } finally { db.close(); }
    chmodSync(queue, 0o600);
  }
  files.push(queue);
  if (kind === "queue sidecars") for (const suffix of ["-wal", "-shm"]) {
    const file = `${queue}${suffix}`; writeFileSync(file, `private fixture ${suffix}`, { mode: 0o600 }); files.push(file);
  }
  return files;
}

type EvidenceBytes = { file: string; kind: string; mode?: number; value?: Buffer | string | null };
function evidenceBytes(files: readonly string[]): EvidenceBytes[] {
  return files.map(file => {
    try {
      const stat = lstatSync(file), mode = stat.mode & 0o7777;
      return { file, mode, kind: stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : stat.isDirectory() ? "directory" : stat.isSocket() ? "socket" : "other",
        value: stat.isSymbolicLink() ? readlinkSync(file) : stat.isFile() && (mode & 0o400) !== 0 ? readFileSync(file) : null };
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file, kind: "absent" }; throw error; }
  });
}

async function expectPairRefusal(f: ReturnType<typeof fixture>, expected: "legacy-upgrade-blocked" | "legacy-upgrade-unverified", extra: readonly string[], expectedDoctorCode: 0 | 1) {
  const config = join(f.root, "roam", "config.json"), journal = join(f.root, "roam", "journal.db"), global = join(f.root, "spider.db");
  const legacy = hubServiceFile(f.root, f.launchd.plistDir);
  await installHubService({ node: process.execPath, cli: f.cli, globalRoot: f.root, pi: process.execPath }, f.launchd);
  f.calls.length = 0;
  openJournal(journal);
  const files = [config, join(f.root, "roam", "machine.json"), global, `${global}-wal`, `${global}-shm`, journal, `${journal}-wal`, `${journal}-shm`, legacy, ...extra];
  const before = evidenceBytes(files), io = { out: vi.fn(), err: vi.fn() }, queue = join(f.root, "roam", "intercom", "queue.db");
  const registry = vi.spyOn(pairRegistry, "createIntercomRegistry"), snapshot = vi.spyOn(snapshots, "openDiagnosticSnapshot");
  const resolveCli = vi.spyOn(f.options, "resolveCli"), intercomDoctor = vi.fn(async () => []);
  try {
    const options = { v0: { lifecycle: f.options }, intercomDoctor };
    expect((await legacyUpgrade.inspectLegacyUpgrade(f.root)).status).toBe(expected);
    expect(registry).not.toHaveBeenCalled();
    expect(snapshot.mock.calls.some(([file]) => file === queue)).toBe(false);
    expect(await main(["roam", "doctor", "--json"], io, options)).toBe(expectedDoctorCode);
    const report = JSON.parse(io.out.mock.calls.at(-1)![0]);
    expect(report.value.diagnostics).not.toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-/) }));
    expect(JSON.stringify(report)).not.toContain("private fixture body");
    registry.mockClear(); snapshot.mockClear(); intercomDoctor.mockClear();
    expect(await main(["roam", "enable", "--json"], io, options)).toBe(1);
    expect(JSON.parse(io.out.mock.calls.at(-1)![0])).toMatchObject({ code: 1, reason: expected });
    const after = evidenceBytes(files);
    for (let index = 0; index < before.length; index++) {
      const prior = before[index], current = after[index];
      expect(current.kind, prior.file).toBe(prior.kind);
      expect(current.mode, prior.file).toBe(prior.mode);
      const unchanged = Buffer.isBuffer(prior.value) ? Buffer.isBuffer(current.value) && current.value.equals(prior.value) : current.value === prior.value;
      expect(unchanged, `Evidence changed: ${prior.file}`).toBe(true);
    }
    expect(f.calls).toEqual([]);
    expect(resolveCli).not.toHaveBeenCalled();
    expect(intercomDoctor).not.toHaveBeenCalled();
    expect(registry).not.toHaveBeenCalled();
    expect(snapshot.mock.calls.some(([file]) => file === queue)).toBe(false);
  } finally { registry.mockRestore(); snapshot.mockRestore(); resolveCli.mockRestore(); }
}

it.each<PairEvidence>(["enabled block", "disabled routes", "disabled peer mode", "disabled connector", "enrollment", "orphan pair", "empty queue", "terminal queue",
  "corrupt queue", "queue sidecars", "runtime marker", "route ledger"])(
  "enable refuses %s and doctor preserves the evidence", async kind => {
    const f = fixture("hub"), evidence = seedPairEvidence(f, kind);
    await expectPairRefusal(f, "legacy-upgrade-blocked", evidence, 0);
    expect(f.enabled()).toBe(false);
  },
);

it("an already-enabled root with pair evidence refuses without starting old intercom", async () => {
  const f = fixture("hub"), evidence = seedPairEvidence(f, "terminal queue"), config = join(f.root, "roam", "config.json");
  const value = JSON.parse(readFileSync(config, "utf8")); value.enabled = true;
  value.intercom = { enabled: true, machineAlias: "hub.invalid" }; writeFileSync(config, JSON.stringify(value), { mode: 0o600 });
  await expectPairRefusal(f, "legacy-upgrade-blocked", evidence, 1);
  expect(f.enabled()).toBe(true);
});

it.each(["symlink", "orphan sidecar", "inaccessible directory", "malformed config", "unreadable config"] as const)(
  "enable refuses an unverified %s and doctor preserves the evidence", async kind => {
    const f = fixture("hub"), state = join(f.root, "roam", "intercom"), config = join(f.root, "roam", "config.json"), files: string[] = [];
    const originalConfig = readFileSync(config);
    if (kind === "malformed config") writeFileSync(config, "{broken", { mode: 0o600 });
    else if (kind === "unreadable config") chmodSync(config, 0o000);
    else {
      mkdirSync(state, { mode: 0o700 }); files.push(state);
      if (kind === "symlink") {
        const target = join(f.root, "unrelated"); mkdirSync(target, { mode: 0o700 });
        writeFileSync(join(target, "sentinel"), "unrelated data", { mode: 0o600 });
        symlinkSync(target, join(state, "pairs"), "dir"); files.push(join(state, "pairs"), join(target, "sentinel"));
      } else if (kind === "orphan sidecar") {
        writeFileSync(join(state, "queue.db-shm"), "orphan sidecar", { mode: 0o600 }); files.push(join(state, "queue.db-shm"));
      } else chmodSync(state, 0o000);
    }
    const expectedDoctorCode = kind === "malformed config" || kind === "unreadable config" ? 1 : 0;
    try { await expectPairRefusal(f, "legacy-upgrade-unverified", files, expectedDoctorCode); }
    finally {
      if (kind === "unreadable config") { chmodSync(config, 0o600); expect(readFileSync(config)).toEqual(originalConfig); }
      if (kind === "inaccessible directory") chmodSync(state, 0o700);
    }
  },
);

it.each(["empty legacy directory", "v0 routes", "alias only", "local mailbox and v0 revocation"] as const)(
  "doctor and enable allow %s without the guard opening the old pair registry", async kind => {
    const f = fixture("hub"), config = join(f.root, "roam", "config.json"), agent = join(f.root, "agent");
    const value = JSON.parse(readFileSync(config, "utf8"));
    if (kind === "empty legacy directory") mkdirSync(join(f.root, "roam", "intercom"), { mode: 0o700 });
    if (kind === "v0 routes") writeFileSync(join(f.root, "roam", "intercom-v0.json"),
      JSON.stringify({ version: 2, sendTo: [], acceptFrom: [], relays: [], linkTo: [] }), { mode: 0o600 });
    if (kind === "alias only") { value.intercom = { enabled: false, machineAlias: "hub.invalid" }; writeFileSync(config, JSON.stringify(value), { mode: 0o600 }); }
    if (kind === "local mailbox and v0 revocation") {
      mkdirSync(join(agent, "intercom"), { recursive: true, mode: 0o700 });
      writeFileSync(join(agent, "intercom", "local-mailbox.db"), "ordinary local mailbox", { mode: 0o600 });
      vi.stubEnv("PI_CODING_AGENT_DIR", agent);
      const journal = join(f.root, "roam", "journal.db"); openJournal(journal);
      const db = openDb(journal);
      try { revokeMachine(db, f.box); } finally { db.close(); }
    }
    const io = { out: vi.fn(), err: vi.fn() }, registry = vi.spyOn(pairRegistry, "createIntercomRegistry");
    try {
      expect((await legacyUpgrade.inspectLegacyUpgrade(f.root)).status).toBe("legacy-upgrade-ready");
      expect(registry).not.toHaveBeenCalled();
      expect(await main(["roam", "doctor", "--json"], io, { v0: { lifecycle: f.options } })).toBe(0);
      expect(JSON.parse(io.out.mock.calls.at(-1)![0]).value.diagnostics).not.toContainEqual(
        expect.objectContaining({ reason: expect.stringMatching(/^legacy-upgrade-/) }),
      );
      registry.mockClear();
      const result = await configureV0Service(f.root, true, f.options);
      expect(registry).not.toHaveBeenCalled();
      expect(result.code, result.message).toBe(0);
      expect(f.enabled()).toBe(true);
      expect(f.calls.some(call => call[0] === "bootstrap")).toBe(true);
      if (kind === "local mailbox and v0 revocation") expect(readFileSync(join(agent, "intercom", "local-mailbox.db"), "utf8")).toBe("ordinary local mailbox");
    } finally { registry.mockRestore(); }
  },
);

it.each(["doctor", "enable"] as const)("%s tolerates an unrelated WAL appearing in the roam root during inspection", async command => {
  const f = fixture("hub"), journal = join(f.root, "roam", "journal.db"), wal = join(f.root, "roam", "v0-cache.db-wal");
  openJournal(journal);
  const openSnapshot = snapshots.openDiagnosticSnapshot;
  const snapshot = vi.spyOn(snapshots, "openDiagnosticSnapshot").mockImplementation(file => {
    if (file === journal && !existsSync(wal)) writeFileSync(wal, "unrelated WAL", { mode: 0o600 });
    return openSnapshot(file);
  });
  const io = { out: vi.fn(), err: vi.fn() };
  try {
    const code = await main(["roam", command, "--json"], io, { v0: { lifecycle: f.options } });
    const report = JSON.parse(io.out.mock.calls.at(-1)![0]);
    expect(readFileSync(wal, "utf8")).toBe("unrelated WAL");
    expect(code, JSON.stringify(report)).toBe(0);
    expect(report.reason).toBe(command === "doctor" ? "roaming-disabled" : "roaming-enabled");
  } finally { snapshot.mockRestore(); }
});

it("refuses an owned legacy move socket without connecting to or unlinking it", async () => {
  const f = fixture("hub"), file = join(f.root, "roam", "move.sock"), connections = vi.fn();
  const server = createServer(socket => { connections(); socket.destroy(); });
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(file, () => { server.off("error", reject); done(); }); });
  chmodSync(file, 0o600);
  try {
    await expectPairRefusal(f, "legacy-upgrade-blocked", [file], 0);
    expect(connections).not.toHaveBeenCalled();
    expect(lstatSync(file).isSocket()).toBe(true);
  } finally { await new Promise<void>(done => server.close(() => done())); }
});
