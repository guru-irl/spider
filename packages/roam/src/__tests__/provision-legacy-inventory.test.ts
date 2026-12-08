import { afterEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, renameSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileFunction } from "node:vm";
import { migrate, openDb } from "@spider/db-core";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { linkVerifiedStore } from "@spider/db-core/roam/store-links";
import * as bootstrap from "../bootstrap-script";
import { openJournal } from "../journal";
import { inspectLegacyPairServices } from "../legacy-pair-upgrade";
import { inspectLegacyUpgrade } from "../legacy-upgrade";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// Run the emitted helper with real paths and SQLite. Supply the service reply
// in process and schedule activity between the two observations, not by time.
const loadBuiltin = createRequire(import.meta.url);
const runPairInventory = compileFunction(stripTypeScriptTypes(`
  const inspect = inspectPairEvidence;
  inspectPairEvidence = (root, home) => { onPass(); return inspect(root, home, limits); };
  ${bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT.replace(/^import (\{.*\}) from ("node:[^"]+");$/gm,
    (_match, bindings: string, specifier: string) => `const ${bindings.replaceAll(" as ", ": ")} = load(${specifier});`).replace(/^export /gm, "")}
`), ["load", "process", "onPass", "limits", "performance"]);

function fixture() {
  const scratch = resolve(".spider/scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "legacy-pair-bootstrap-")); roots.push(root);
  const home = join(root, "home"), globalRoot = join(home, "spider"), bin = join(home, "bin");
  for (const dir of [home, globalRoot, bin]) mkdirSync(dir, { mode: 0o700 });
  const systemctl = join(bin, "systemctl");
  writeFileSync(systemctl, `#!/bin/sh
if [ "$FIXTURE_MANAGER" = unavailable ]; then exit 1; fi
if [ "$FIXTURE_MANAGER" = active ] && [ "$2" = list-units ]; then
  printf '%s\\n' 'spider-pair-pair-1-host.service loaded active running old pair'
fi
if [ "$FIXTURE_MANAGER" = failed ] && [ "$2" = list-units ]; then
  printf '%s\\n' '● spider-pair-pair-1-host.service loaded failed failed old pair'
fi
if [ "$2" = list-unit-files ]; then
  case "$FIXTURE_MANAGER" in
    empty) exit 1 ;;
    file) printf '%s\\n' 'spider-pair-pair-1-host.service enabled enabled' ;;
    bad-output) printf '%s\\n' 'unexpected output'; exit 1 ;;
    error) exit 2 ;;
    stderr) printf '%s\\n' 'manager error' >&2; exit 1 ;;
  esac
fi
`, { mode: 0o700 });
  function write(relative: string, value: string): string {
    const file = join(home, relative); mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, value, { mode: 0o600 }); return file;
  }
  function inspect(manager = "ready") {
    const source = (bootstrap as { BOOTSTRAP_LEGACY_PAIR_SCRIPT?: string }).BOOTSTRAP_LEGACY_PAIR_SCRIPT;
    expect(source).toBeTypeOf("string");
    const result = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", source!], {
      input: JSON.stringify({ home, globalRoot }), encoding: "utf8", timeout: 5000,
      env: { ...process.env, HOME: home, PATH: bin, FIXTURE_MANAGER: manager },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(root);
    expect(result.stdout).not.toContain("fixture-secret");
    return JSON.parse(result.stdout);
  }
  function inspectInProcess({ change, afterStat, beforeSqliteRead, limits, now = () => performance.now() }: {
    change?: () => void; afterStat?: string; beforeSqliteRead?: true; now?: () => number;
    limits?: { operations?: number; actions?: number; decodedBytes?: number; milliseconds?: number };
  } = {}) {
    let passes = 0, changed = false, reply = "", fixtureError: unknown;
    const onExit: Array<() => void> = [];
    function applyChange() {
      if (!change || changed) return;
      changed = true;
      try { change(); } catch (error) { fixtureError = error; throw error; }
    }
    const load = (name: string) => {
      const actual = loadBuiltin(name);
      if (name === "node:fs") return { ...actual, readFileSync: (file: string | number, options?: unknown) => file === 0
        ? JSON.stringify({ home, globalRoot }) : actual.readFileSync(file, options),
        lstatSync: (file: string, options?: unknown) => {
          const stat = actual.lstatSync(file, options);
          if (file === afterStat) applyChange();
          return stat;
        } };
      if (name === "node:os") return { ...actual, homedir: () => home };
      if (name === "node:sqlite" && beforeSqliteRead) return { ...actual, DatabaseSync: class extends DatabaseSync {
        override prepare(sql: string) { applyChange(); return super.prepare(sql); }
      } };
      if (name === "node:child_process") return { ...actual, spawnSync: (file: string) => {
        if (file !== "systemctl") throw new Error("Unexpected inventory command");
        return { status: 0, stdout: "", stderr: "" };
      } };
      return actual;
    };
    const mode = process.umask();
    try {
      runPairInventory(load, { env: process.env, getuid: process.getuid, platform: process.platform, execPath: process.execPath,
        umask: process.umask.bind(process), once: (event: string, cleanup: () => void) => {
          if (event !== "exit") throw new Error("Unexpected inventory process event");
          onExit.push(cleanup);
        }, stdout: { write: (value: string) => { reply += value; } } }, () => {
        if (++passes === 2 && !afterStat && !beforeSqliteRead) applyChange();
      }, limits, { now });
    } finally {
      process.umask(mode);
      for (const cleanup of onExit) cleanup();
    }
    if (fixtureError) throw fixtureError;
    if (change) expect(changed).toBe(true);
    if (change && !afterStat && !beforeSqliteRead) expect(passes).toBe(2);
    return JSON.parse(reply);
  }
  return { root, home, globalRoot, write, inspect, inspectInProcess };
}

it("the destination inventory starts and returns a refusal for an invalid request", () => {
  const result = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT], {
    input: "null", encoding: "utf8", timeout: 5000, env: {},
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified" });
});

it("the destination inventory fits in one Linux command argument", () => {
  expect(Buffer.byteLength(bootstrap.BOOTSTRAP_LEGACY_PAIR_SCRIPT)).toBeLessThan(128 * 1024);
});

it("remote pair inventory rejects an orphaned pair unit", () => {
  const f = fixture(), content = "[Unit]\nDescription=old pair fixture-secret\n";
  const file = f.write(".config/systemd/user/spider-pair-pair-1-host.service", content);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  expect(readFileSync(file, "utf8")).toBe(content);
});

it("remote pair inventory rejects an orphaned tagged authorization", () => {
  const f = fixture(), content = "ssh-ed25519 fixture-secret spider-intercom:pair-1\n";
  const file = f.write(".ssh/authorized_keys", content);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  expect(readFileSync(file, "utf8")).toBe(content);
});

it("remote pair inventory rejects retained roaming-root material", () => {
  const f = fixture(), content = "fixture-secret";
  const directory = join(f.globalRoot, "roam/intercom/pairs/pair-1");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "key"); writeFileSync(file, content, { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  expect(readFileSync(file, "utf8")).toBe(content);
});

it.each([false, true])("remote pair inventory reads a valid box configuration (old pair mode: %s)", legacy => {
  const f = fixture(), directory = join(f.globalRoot, "roam"); mkdirSync(directory, { mode: 0o700 });
  const machineId = "00000000-0000-4000-8000-000000000002", hubMachineId = "00000000-0000-4000-8000-000000000001";
  writeFileSync(join(directory, "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(join(directory, "config.json"), JSON.stringify({ enabled: false, role: "box", machineId, hubMachineId, coreUnit: "fixture.service",
    ...(legacy ? { intercom: { enabled: true, mode: "peers", machineAlias: "build-box", routes: [] } } : {}) }), { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: legacy ? "legacy-upgrade-blocked" : "legacy-upgrade-ready" });
});

it.each(["pending", "historical", "malformed"] as const)("remote pair inventory checks %s enrollment journal evidence", state => withLiveJournal((f, file) => {
  const suffixes = ["", "-wal", "-shm", "-journal"], bytes = () => suffixes.map(suffix => existsSync(file + suffix) ? readFileSync(file + suffix) : null);
  const before = bytes();
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: state === "pending" ? "legacy-upgrade-blocked" :
    state === "malformed" ? "legacy-upgrade-unverified" : "legacy-upgrade-ready" });
  expect(bytes()).toEqual(before);
}, journal => {
  const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222", third = "33333333-3333-4333-8333-333333333333";
  const id = "pair-operation", pairId = "pair-fixture", graph = "a".repeat(64);
  journal.begin({ id, machineId: hub, expectedEpoch: null, kind: "intercom-enrollment", args: { graphDigest: graph } });
  journal.record(id, "intercom-peer-consent", state === "malformed" ? { approved: true, graphDigest: graph, pairs: [pairId] } :
    { approved: true, graphDigest: graph, actor: "fixture", at: 1, fences: { [pairId]: null }, pairs: [{ pairId, edgeEpoch: "edge-fixture",
      source: { machineId: box, alias: "first.invalid" }, target: { machineId: third, alias: "second.invalid" },
      connector: { tunnelId: "tunnel-fixture", session: "fixture", remotePort: 2222 } }] });
  if (state === "historical") journal.record(id, "done", { code: 0, reason: "intercom-enrolled", operationId: id,
    home: null, epoch: null, repairCommand: null, value: { pairs: [pairId] } });
}));

function withLiveJournal(run: (f: ReturnType<typeof fixture>, file: string, writer: DatabaseSync) => void,
  seed?: (journal: ReturnType<typeof openJournal>) => void) {
  const f = fixture(), file = join(f.globalRoot, "roam", "journal.db"), journal = openJournal(file);
  seed?.(journal);
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA synchronous=OFF; PRAGMA wal_autocheckpoint=0; CREATE TABLE ordinary (value INTEGER); INSERT INTO ordinary VALUES (1)");
    run(f, file, writer);
  } finally { writer.close(); }
}

it.each(["between observations", "after WAL metadata is read"])("allows an unrelated journal commit %s", when => withLiveJournal((f, file, writer) => {
  const second = new DatabaseSync(file);
  try {
    second.exec("PRAGMA synchronous=OFF; PRAGMA wal_autocheckpoint=0");
    const result = f.inspectInProcess({ afterStat: when === "between observations" ? undefined : `${file}-wal`, change: () => {
      second.exec("BEGIN; INSERT INTO ordinary VALUES (2); COMMIT");
      expect(writer.prepare("SELECT value FROM ordinary WHERE value=2").get()?.value).toBe(2);
    } });
    expect(result).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  } finally { second.close(); }
}));

it.each(["between observations", "after SHM metadata is read"])("allows a WAL reader and SHM timestamp changes %s", when => withLiveJournal((f, file) => {
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    const shm = `${file}-shm`, wal = readFileSync(`${file}-wal`);
    const result = f.inspectInProcess({ afterStat: when === "between observations" ? undefined : shm, change: () => {
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT value FROM ordinary").get()?.value).toBe(1);
      // mmap read marks need not update mtime on every filesystem. Model that
      // timestamp change without changing journal rows or any WAL frame.
      utimesSync(shm, 1, 1);
    } });
    expect(readFileSync(`${file}-wal`)).toEqual(wal);
    expect(result).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  } finally { reader.close(); }
}));

it.each(["symlink", "hard link", "wrong mode", "rollback journal", "orphan WAL", "orphan SHM"])("refuses journal evidence with a %s", kind => {
  const f = fixture(), file = join(f.globalRoot, "roam", "journal.db");
  if (kind === "orphan WAL" || kind === "orphan SHM") f.write(`spider/roam/journal.db-${kind === "orphan WAL" ? "wal" : "shm"}`, "orphan");
  else {
    openJournal(file);
    if (kind === "symlink") { renameSync(file, `${file}.original`); symlinkSync(`${file}.original`, file); }
    if (kind === "hard link") linkSync(file, `${file}.original`);
    if (kind === "wrong mode") chmodSync(file, 0o644);
    if (kind === "rollback journal") f.write("spider/roam/journal.db-journal", "rollback evidence");
  }
  expect(f.inspectInProcess()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified" });
});

it.each(["both", "WAL", "SHM"])("leaves a closed WAL journal unchanged without %s sidecars", missing => {
  const f = fixture(), file = join(f.globalRoot, "roam", "journal.db");
  openJournal(file);
  if (missing === "WAL") f.write("spider/roam/journal.db-shm", "");
  if (missing === "SHM") f.write("spider/roam/journal.db-wal", "");
  const entries = () => readdirSync(dirname(file)).sort().map(name => {
    const stat = lstatSync(join(dirname(file), name), { bigint: true });
    return [name, stat.dev, stat.ino, stat.mode];
  });
  const before = entries();
  expect(f.inspectInProcess()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-journal-sidecars-absent" });
  expect(entries()).toEqual(before);
});

it("holds and names an empty sidecar if the last journal holder closes before the read", () => {
  const f = fixture(), directory = join(f.globalRoot, "roam"), file = join(directory, "journal.db");
  openJournal(file);
  const before = readFileSync(file), holder = new DatabaseSync(file);
  try {
    // No outstanding frames: the holder's own last close won't alter the main DB.
    holder.prepare("SELECT 1 FROM roam_operations LIMIT 1").get();
    expect(readdirSync(directory).sort()).toEqual(["journal.db", "journal.db-shm", "journal.db-wal"]);
    const reply = f.inspectInProcess({ beforeSqliteRead: true, change: () => {
      expect(process.umask()).toBe(0o077);
      holder.close();
      expect(readdirSync(directory).sort()).toEqual(["journal.db"]);
    } });
    expect(reply).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-journal-sidecar-changed-during-probe",
      createdSidecars: ["journal.db-wal"] });
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(directory).sort()).toEqual(["journal.db", "journal.db-wal"]);
    const wal = lstatSync(`${file}-wal`);
    expect(wal.size).toBe(0);
    expect(wal.mode & 0o7777).toBe(0o600);
    expect(wal.uid).toBe(process.getuid?.());
  } finally { if (holder.isOpen) holder.close(); }
});

it.each([
  ["operations", { operations: 1 }],
  ["actions", { actions: 1 }],
  ["decoded bytes", { decodedBytes: 900 }],
] as const)("holds when relevant journal evidence exceeds the %s budget", (_name, limits) => withLiveJournal(f => {
  expect(f.inspectInProcess()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  expect(f.inspectInProcess({ limits })).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified" });
}, journal => {
  for (const id of ["retired-a", "retired-b"]) {
    journal.begin({ id, machineId: "11111111-1111-4111-8111-111111111111", expectedEpoch: null,
      kind: "intercom-enrollment", args: {} });
    journal.record(id, "done", { cancelled: true, note: "é".repeat(100) });
  }
}));

it("holds when the journal proof reaches its deadline", () => withLiveJournal(f => {
  let now = 0;
  expect(f.inspectInProcess({ limits: { milliseconds: 1 }, now: () => now++ })).toEqual({
    version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified",
  });
}));

it("remote pair inventory reads committed enrollment from a live journal WAL", () => {
  const f = fixture(), directory = join(f.globalRoot, "roam"); mkdirSync(directory, { mode: 0o700 });
  const file = join(directory, "journal.db"), held = openDb(file), hub = "11111111-1111-4111-8111-111111111111";
  try {
    chmodSync(file, 0o600); held.pragma("journal_mode = WAL"); held.exec("CREATE TABLE fixture_wal(value INTEGER)");
    const journal = openJournal(file), graph = "a".repeat(64), pairId = "pair-fixture";
    journal.begin({ id: "pending-wal", machineId: hub, expectedEpoch: null, kind: "intercom-enrollment", args: { graphDigest: graph } });
    journal.record("pending-wal", "intercom-peer-consent", { approved: true, graphDigest: graph, actor: "fixture", at: 1,
      fences: { [pairId]: null }, pairs: [{ pairId, edgeEpoch: "edge-fixture",
        source: { machineId: "22222222-2222-4222-8222-222222222222", alias: "first.invalid" },
        target: { machineId: "33333333-3333-4333-8333-333333333333", alias: "second.invalid" },
        connector: { tunnelId: "tunnel-fixture", session: "fixture", remotePort: 2222 } }] });
    expect(existsSync(`${file}-wal`)).toBe(true); expect(existsSync(`${file}-shm`)).toBe(true);
    const suffixes = ["", "-wal", "-shm"], before = suffixes.map(suffix => readFileSync(file + suffix));
    expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
    expect(suffixes.map(suffix => readFileSync(file + suffix))).toEqual(before);
  } finally { held.close(); }
});

it.each([
  ["matching", false, "legacy-upgrade-ready"],
  ["mismatched", true, "legacy-upgrade-blocked"],
] as const)("remote pair inventory classifies a %s global mailbox route like the local inventory", async (_label, mismatch, expected) => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), machineId = "00000000-0000-4000-8000-000000000001";
  const roam = join(f.globalRoot, "roam"); mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(join(roam, "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId, hubMachineId: machineId, coreUnit: "fixture.service" }), { mode: 0o600 });
  const db = openDb(file);
  try {
    migrate(db, "global", { machineId, globalRoot: f.globalRoot });
    db.prepare("INSERT INTO message_mirror (id,from_session,to_session,kind,body,created_at) VALUES (?,?,?,?,?,?)")
      .run(1, "sender", "recipient", "notify", "fixture-secret", 123);
  } finally { db.close(); }
  chmodSync(file, 0o600);
  const digest = createHash("sha256").update(JSON.stringify([file, 1, "sender", "recipient", "notify", "fixture-secret", 123])).digest("hex");
  const routes = join(f.globalRoot, "intercom-routes"); mkdirSync(routes, { mode: 0o700 });
  const proof = join(routes, `1-${mismatch ? "0".repeat(64) : digest}.json`);
  writeFileSync(proof, JSON.stringify({ kind: "local", messageId: "fixture-message" }), { mode: 0o600 });
  const before = [readFileSync(file), readFileSync(proof)];
  expect((await inspectLegacyUpgrade(f.globalRoot)).status).toBe(expected);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: expected });
  expect([readFileSync(file), readFileSync(proof)]).toEqual(before);
});

it.each(["local", "bridge"] as const)("compares a new %s mailbox route against the existing proof", kind => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try {
    migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000001", globalRoot: f.globalRoot });
    chmodSync(file, 0o600);
    const insert = (id: number, route: "local" | "bridge") => {
      db.prepare("INSERT INTO message_mirror (id,from_session,to_session,kind,body,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, "sender", "recipient", "notify", "fixture-secret", 123);
      const digest = createHash("sha256").update(JSON.stringify([file, id, "sender", "recipient", "notify", "fixture-secret", 123])).digest("hex");
      f.write(`spider/intercom-routes/${id}-${digest}.json`, JSON.stringify({ kind: route, messageId: "fixture-message" }));
    };
    insert(1, "local");
    const result = f.inspectInProcess({ change: () => {
      db.prepare("UPDATE message_mirror SET delivered_at=124,read_at=125 WHERE id=1").run();
      insert(2, kind);
    } });
    // The two observations disagree when a bridge route appears. That is a
    // hold, not proof that the installation can proceed.
    expect(result).toEqual({ version: 1, kind: "legacy-pair", value: kind === "local" ? "legacy-upgrade-ready" : "legacy-upgrade-unverified" });
  } finally { db.close(); }
});

it("does not exempt a detached global mailbox receipt without a matching row", () => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try { migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000001", globalRoot: f.globalRoot }); }
  finally { db.close(); }
  chmodSync(file, 0o600);
  f.write(`spider/intercom-routes/1-${"0".repeat(64)}.json`, JSON.stringify({ kind: "local", messageId: "fixture-message" }));
  expect(f.inspectInProcess()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
});

it("remote pair inventory blocks a global route when the mailbox is missing", () => {
  const f = fixture(), routes = join(f.globalRoot, "intercom-routes"); mkdirSync(routes, { mode: 0o700 });
  writeFileSync(join(routes, `1-${"0".repeat(64)}.json`), JSON.stringify({ kind: "local", messageId: "fixture-message" }), { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
});

it.each([false, true])("remote pair inventory checks registered project route ledgers (present: %s)", present => {
  const f = fixture(), workspace = join(f.root, "project"), project = join(workspace, ".spider"), projectDb = join(project, "project.db");
  mkdirSync(project, { recursive: true, mode: 0o700 });
  if (present) { const routes = join(project, "intercom-routes"); mkdirSync(routes, { mode: 0o700 }); writeFileSync(join(routes, "route"), "old route", { mode: 0o600 }); }
  const machineId = "00000000-0000-4000-8000-000000000002", db = openDb(join(f.globalRoot, "spider.db"));
  try { migrate(db, "global", { machineId, globalRoot: f.globalRoot });
    db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)").run("fixture-project", workspace, projectDb);
  } finally { db.close(); }
  const file = join(f.globalRoot, "spider.db"); chmodSync(file, 0o600);
  const before = readFileSync(file);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: present ? "legacy-upgrade-blocked" : "legacy-upgrade-ready" });
  expect(readFileSync(file)).toEqual(before);
});

it.each(["worktree", "repository", "redirect", "replica"] as const)("remote pair inventory checks a %s route ledger", kind => {
  const f = fixture(), workspace = join(f.root, "workspace"), common = join(f.root, "git-common"), redirected = join(f.root, "redirected");
  mkdirSync(workspace, { mode: 0o700 }); mkdirSync(common, { mode: 0o700 }); mkdirSync(redirected, { mode: 0o700 });
  const parent = kind === "worktree" ? join(workspace, ".spider") : kind === "repository" ? join(common, "spider") :
    kind === "redirect" ? redirected : join(f.globalRoot, "roam", "stores");
  const routes = join(parent, "intercom-routes"); mkdirSync(routes, { recursive: true, mode: 0o700 });
  const marker = join(routes, "route"); writeFileSync(marker, "fixture-secret", { mode: 0o600 });
  const file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try { migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000002", globalRoot: f.globalRoot });
    if (kind === "worktree") db.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?,?,?)").run("repo", "workspace", workspace);
    if (kind === "repository") {
      db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("repo", workspace);
      writeLocal(db, "mapping-redirect", "repo:repo", join(common, "spider", "repo.db"));
    }
    if (kind === "redirect") writeLocal(db, "mapping-redirect", "worktree:repo:workspace", join(redirected, "project.db"));
  } finally { db.close(); }
  chmodSync(file, 0o600);
  const before = readFileSync(file);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  expect(readFileSync(file)).toEqual(before); expect(readFileSync(marker, "utf8")).toBe("fixture-secret");
});

it("verifies a recorded store locator rather than discovering it through Git", () => {
  const f = fixture(), machineId = "00000000-0000-4000-8000-000000000002", key = "repo:fixture";
  const global = openDb(join(f.globalRoot, "spider.db"));
  const directory = join(f.root, "linked"), file = join(directory, "repo.db");
  mkdirSync(directory, { mode: 0o700 });
  const repo = openDb(file);
  try {
    migrate(global, "global", { machineId, globalRoot: f.globalRoot });
    migrate(repo, "repo", { machineId, globalRoot: f.globalRoot });
    repo.prepare("UPDATE roam_meta SET store_key=?").run(key);
    const streamId = repo.prepare("SELECT stream_id FROM roam_meta").pluck().get() as string;
    const stat = lstatSync(file, { bigint: true });
    chmodSync(file, 0o600);
    linkVerifiedStore(global, { file, key, storage: "native", dev: String(stat.dev), ino: String(stat.ino), streamId, machineId });
  } finally { repo.close(); global.close(); }
  chmodSync(join(f.globalRoot, "spider.db"), 0o600);
  const routes = join(directory, "intercom-routes");
  mkdirSync(routes, { mode: 0o700 });
  writeFileSync(join(routes, "route"), "fixture-secret", { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
  renameSync(file, `${file}.original`);
  writeFileSync(file, readFileSync(`${file}.original`), { mode: 0o600 });
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified" });
});

it("remote pair inventory refuses an unavailable mapped repository", () => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try { migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000002", globalRoot: f.globalRoot });
    db.prepare("INSERT INTO roam_repo_maps(repo_key,path) VALUES (?,?)").run("repo", join(f.root, "missing"));
  } finally { db.close(); }
  chmodSync(file, 0o600);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-mapped-repository-unavailable" });
});

it("names the 256 MiB global-store size limit", () => {
  const f = fixture(), file = join(f.globalRoot, "spider.db");
  writeFileSync(file, "", { mode: 0o600 }); truncateSync(file, 256 * 1024 * 1024 + 1);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-store-size-limit-256-mib" });
});

it("names the 1024 catalog-entry limit", () => {
  const f = fixture(), file = join(f.globalRoot, "spider.db"), db = openDb(file);
  try {
    migrate(db, "global", { machineId: "00000000-0000-4000-8000-000000000002", globalRoot: f.globalRoot });
    const insert = db.prepare("INSERT INTO projects(project_key,real_path,db_path,created_at,last_seen_at) VALUES (?,?,?,1,1)");
    db.exec("BEGIN");
    for (let i = 0; i < 1025; i++) insert.run(`project-${i}`, join(f.root, `project-${i}`), join(f.root, `project-${i}`, "project.db"));
    db.exec("COMMIT");
  } finally { db.close(); }
  chmodSync(file, 0o600);
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified-catalog-entry-limit-1024" });
});

it.each([
  ["empty", "legacy-upgrade-ready"],
  ["file", "legacy-upgrade-blocked"],
  ["failed", "legacy-upgrade-blocked"],
  ["bad-output", "legacy-upgrade-unverified"],
  ["error", "legacy-upgrade-unverified"],
  ["stderr", "legacy-upgrade-unverified"],
] as const)("remote pair inventory classifies service-manager output: %s", (manager, value) => {
  expect(fixture().inspect(manager)).toEqual({ version: 1, kind: "legacy-pair", value });
});

it("recognizes the plain failed-service marker", () => {
  expect(inspectLegacyPairServices(() => ({ status: 0, stdout: "* spider-pair-pair-1-host.service loaded failed failed old pair\n", stderr: "" })))
    .toBe("legacy-upgrade-blocked");
});

it.each([
  { status: 0, stdout: "", stderr: "warning" },
  { status: null, stdout: "", stderr: "", signal: "SIGTERM" },
  { status: null, stdout: "", stderr: "", error: new Error("unavailable") },
])("fails closed on ambiguous service manager outcomes", result => {
  expect(inspectLegacyPairServices(() => result)).toBe("legacy-upgrade-unverified");
});

it("remote pair inventory detects a loaded pair service without a unit file", () => {
  const f = fixture();
  expect(f.inspect("active")).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-blocked" });
});

it("remote pair inventory permits unrelated authorized keys and services", () => {
  const f = fixture(), key = f.write(".ssh/authorized_keys", "ssh-ed25519 fixture-secret other-key\n");
  const unit = f.write(".config/systemd/user/unrelated.service", "unrelated fixture-secret\n");
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-ready" });
  expect(readFileSync(key, "utf8")).toBe("ssh-ed25519 fixture-secret other-key\n");
  expect(readFileSync(unit, "utf8")).toBe("unrelated fixture-secret\n");
});

it("remote pair inventory fails closed when host resources cannot be inspected", () => {
  const f = fixture();
  expect(f.inspect("unavailable")).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified" });
});

it("remote pair inventory fails closed on a symlinked authorization file", () => {
  const f = fixture(), target = f.write("other-key", "fixture-secret\n");
  mkdirSync(join(f.home, ".ssh"), { mode: 0o700 });
  symlinkSync(target, join(f.home, ".ssh/authorized_keys"));
  expect(f.inspect()).toEqual({ version: 1, kind: "legacy-pair", value: "legacy-upgrade-unverified" });
  expect(readFileSync(target, "utf8")).toBe("fixture-secret\n");
});
