import nodeFs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { join, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb, openDbReadOnly, type Db } from "../db";
import { migrate } from "../migrate";
import { installInitialUpgrade, readUpgrade } from "../roam/upgrade-state";
import * as upgradeState from "../roam/upgrade-state";
import { canonicalScopedJson, readScopedStoreIdentity } from "../roam/scoped-prefix";
import { homeHistory } from "../roam/upgrade-history";
import { inspectLegacyFile } from "../roam/upgrade-input";
import { V13 } from "./fixtures/historical-schemas";
import { createReplica } from "./roam-v14-replica";
import { ensurePrivateStoreLink, mapWorkspace } from "../roam/repo-map";
import type { CheckedFile, Plan, Release, RootProof, Sha, StoreAck } from "../roam/upgrade-contracts";
import type { MachineId, StoreKey } from "../roam/types";

const machine = "11111111-1111-4111-8111-111111111111";

it("loads the upgrade guard in Node's strip-only TypeScript runtime", () => {
  const script = `
    import { registerHooks } from 'node:module';
    import { pathToFileURL } from 'node:url';
    registerHooks({ resolve(specifier, context, next) {
      try { return next(specifier, context); }
      catch (error) {
        if (error.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(specifier + '.ts', context);
        throw error;
      }
    }});
    await import(pathToFileURL(process.argv[1] + '/packages/db-core/src/roam/upgrade-state.ts').href);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, process.cwd()], { encoding: "utf8" });
  expect(child.status, child.stderr).toBe(0);
}, 5000);

it.each(["machine_id", "stream_id"])("reports invalid %s before an upgrade hold", column => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-bad-meta-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).not.toThrow();
  db.exec("DROP TRIGGER roam_meta_clock_bu");
  db.exec(`UPDATE roam_meta SET ${column} = ''`);
  const before = db.prepare("SELECT * FROM roam_meta").all();
  const proof = db.prepare("SELECT * FROM roam_ledger_upgrade").all();
  const changes = db.prepare("SELECT total_changes() AS n").get();
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).toThrow("Invalid core roaming metadata");
  expect(db.prepare("SELECT * FROM roam_meta").all()).toEqual(before);
  expect(db.prepare("SELECT * FROM roam_ledger_upgrade").all()).toEqual(proof);
  expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
});

it("rechecks the original inventory under the migration writer lock", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-live-recheck-")), file = join(root, "project.db");
  const initial = openDb(file);
  try { initial.exec(V13.worktree); initial.raw.pragma("user_version = 13");
    initial.exec("INSERT INTO sessions(id,started_at) VALUES ('old',1)"); } finally { initial.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch });
  if (observed.kind !== "present") throw new Error("Missing legacy fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const db = openDb(file, { fileMustExist: true });
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const api = upgradeState as typeof upgradeState & { assertCheckedTransaction?: (db: Db, file: CheckedFile) => void };
  const recheck = () => db.raw.transaction(() => api.assertCheckedTransaction?.(db, checked)).immediate();
  expect(recheck).not.toThrow();
  db.exec("INSERT INTO sessions(id,started_at) VALUES ('late',2)");
  const changes = db.prepare("SELECT total_changes() AS n").get();
  expect(recheck).toThrow(/confirmed.*changed/i);
  expect(db.prepare("SELECT id FROM sessions ORDER BY id").pluck().all()).toEqual(["late", "old"]);
  expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
  expect(db.pragma("user_version")).toBe(13);
});

it("rechecks omitted events and locator rows inside the writer transaction", () => {
  const f = createReplica("worktree", machine), file = f.db.raw.name;
  f.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'owner',1,'message','before')").run("a".repeat(32));
  f.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'owner',2,'child_transcript','locator')").run("b".repeat(32));
  f.db.close();
  const result = inspectLegacyFile(file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 });
  if (result.kind !== "present") throw new Error("Missing fixture");
  const inventory = result.inventory;
  const db = openDb(file, { fileMustExist: true });
  onTestFinished(() => db.close());
  const check = () => db.raw.transaction(() => upgradeState.assertInventoryTransaction(db, inventory, machine)).immediate();
  expect(check).not.toThrow();
  db.prepare("UPDATE run_events SET payload='after' WHERE type='message'").run();
  expect(check).toThrow(/changed/i);
  db.prepare("UPDATE run_events SET payload='before' WHERE type='message'").run();
  expect(check).not.toThrow();
  inventory.tables.run_events!.rows[0].payload = "substituted";
  expect(check).toThrow(/changed/i);
  expect(db.prepare("SELECT count(*) AS n FROM run_events").get()).toEqual({ n: 2 });
});

it("refuses a same-count event mutation between preflight and migration", () => {
  const f = createReplica("worktree", machine), file = f.db.raw.name;
  f.db.prepare("INSERT INTO run_events(uuid,session_id,ts,type,payload) VALUES (?,'owner',1,'message','before')").run("a".repeat(32));
  f.db.close();
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: process.env.SPIDER_GLOBAL_ROOT!, format: 2 });
  if (observed.kind !== "present") throw new Error("Missing fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: f.root, machine, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const db = openDb(file, { fileMustExist: true });
  onTestFinished(() => db.close());
  let mutated = false;
  const original = nodeFs.linkSync;
  const spy = vi.spyOn(nodeFs, "linkSync").mockImplementation((source, destination) => {
    original(source, destination);
    if (!mutated && typeof destination === "string" && destination.includes(`${sep}roam${sep}backups${sep}`) && destination.endsWith(".db")) {
      mutated = true;
      db.prepare("UPDATE run_events SET payload='after' WHERE uuid=?").run("a".repeat(32));
    }
  });
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: f.root }, { upgrade: checked,
    installUpgrade() { throw new Error("The changed source reached installation"); } })).toThrow(/confirmed rows changed/i);
  expect(mutated).toBe(true);
  expect(db.pragma("user_version")).toBe(14);
  expect(db.prepare("SELECT payload FROM run_events").pluck().get()).toBe("after");
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='roam_ledger_upgrade'").get()).toBeUndefined();
});

it("never treats a projected pre-v14 event table as empty", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-old-projection-")), file = join(root, "project.db");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const db = openDb(file);
  try {
    db.exec(V13.worktree);
    db.exec("INSERT INTO run_events(session_id,ts,type,payload) VALUES ('owner',1,'message','old')");
    db.raw.pragma("user_version = 13");
  } finally { db.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch, nativeProject: root });
  if (observed.kind !== "present") throw new Error("Missing fixture");
  const events = observed.inventory.tables.run_events!;
  expect(events.rows).toHaveLength(1);
  events.rows = [];
  events.projection = { kind: "locators-v1", total: 1, allRowsSha256: "a".repeat(64), owners: [["event", "owner"]] };
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  expect(() => upgradeState.assertConvertibleInput(checked)).toThrow(/empty native store/i);
  events.projection.total = 0;
  events.projection.owners = [];
  expect(() => upgradeState.assertConvertibleInput(checked)).toThrow(/empty native store/i);
});

it("installs an empty checked proof and binding only in the migration transaction", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-checked-proof-")), file = join(root, "project.db");
  const initial = openDb(file);
  try { initial.exec(V13.worktree); initial.raw.pragma("user_version = 13"); } finally { initial.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch, nativeProject: root });
  if (observed.kind !== "present") throw new Error("Missing legacy fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const db = openDb(file, { fileMustExist: true });
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  db.exec("DROP TABLE roam_ledger_upgrade; PRAGMA user_version=13");
  const api = upgradeState as typeof upgradeState & { installCheckedProof?: (db: Db, file: CheckedFile, backup: Sha) => void };
  const install = () => {
    api.installCheckedProof?.(db, checked, digest);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='roam_ledger_upgrade'").get()).toBeDefined();
    upgradeState.saveBinding(db, { generation: digest, hub: machine });
  };
  expect(() => db.raw.transaction(() => { install(); throw new Error("rollback"); }).immediate()).toThrow();
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='roam_ledger_upgrade'").get()).toBeUndefined();
  db.raw.transaction(install).immediate();
  expect(readUpgrade(db)).toMatchObject({ kind: "native", instance: checked.inventory.file.instance, inventory: checked.inventory.digest,
    backup: digest, manifest: digest, release: digest, key: root });
  expect(upgradeState.readBinding(db)).toEqual({ generation: digest, hub: machine });
  expect(db.pragma("user_version")).toBe(13);
});

it("does not install an empty proof over an unclassified session", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-unclassified-session-")), file = join(root, "project.db");
  const initial = openDb(file);
  try { initial.exec(V13.worktree); initial.raw.pragma("user_version = 13");
    initial.exec("INSERT INTO sessions(id,started_at) VALUES ('unknown',1)"); } finally { initial.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch, nativeProject: root });
  if (observed.kind !== "present") throw new Error("Missing legacy fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const db = openDb(file, { fileMustExist: true });
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  db.exec("DROP TABLE roam_ledger_upgrade; PRAGMA user_version=13");
  expect(() => db.raw.transaction(() => upgradeState.installCheckedProof(db, checked, digest)).immediate())
    .toThrow(/confirmed empty native store/i);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='roam_ledger_upgrade'").get()).toBeUndefined();
  expect(db.prepare("SELECT id FROM sessions").pluck().all()).toEqual(["unknown"]);
});

it("commits a checked empty migration and proof with the version or rolls them all back", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-checked-migrate-")), file = join(root, "project.db");
  const initial = openDb(file);
  try { initial.exec(V13.worktree); initial.raw.pragma("user_version = 13"); } finally { initial.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch, nativeProject: root });
  if (observed.kind !== "present") throw new Error("Missing legacy fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const db = openDb(file, { fileMustExist: true });
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const run = migrate as (db: Db, scope: "worktree", options: { machineId: MachineId; globalRoot: string }, behavior: {
    upgrade: CheckedFile; installUpgrade: (db: Db, backup: string) => void;
  }) => void;
  const install = (target: Db, backup: string) => {
    const sha = createHash("sha256").update(readFileSync(backup)).digest("hex") as Sha;
    upgradeState.installCheckedProof(target, checked, sha);
    upgradeState.saveBinding(target, { generation: digest, hub: machine });
  };
  expect(() => run(db, "worktree", { machineId: machine, globalRoot: root }, { upgrade: checked,
    installUpgrade(target, backup) { install(target, backup); throw new Error("injected rollback"); } })).toThrow("injected rollback");
  expect(db.pragma("user_version")).toBe(13);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='todos'").get()).toBeDefined();
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='roam_ledger_upgrade'").get()).toBeUndefined();
  run(db, "worktree", { machineId: machine, globalRoot: root }, { upgrade: checked, installUpgrade: install });
  expect(db.pragma("user_version")).toBe(15);
  expect(readUpgrade(db)).toMatchObject({ kind: "native", instance: checked.inventory.file.instance, inventory: checked.inventory.digest });
  expect(upgradeState.readBinding(db)).toEqual({ generation: digest, hub: machine });
});

it("holds an unversioned populated store before backup or schema changes", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-unversioned-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL)");
  db.exec("INSERT INTO sessions VALUES ('owner', 1)");
  const schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
  let error: unknown;
  try { migrate(db, "worktree", { machineId: machine, globalRoot: root }); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ name: "LedgerUpgradeHold", hold: { code: "migration-required" } });
  expect(db.pragma("user_version")).toBe(0);
  expect(db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(schema);
  expect(db.prepare("SELECT * FROM sessions").all()).toEqual([{ id: "owner", started_at: 1 }]);
  expect(existsSync(join(root, "roam"))).toBe(false);
});

it("still initializes a genuinely fresh store", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-fresh-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  expect(db.pragma("user_version")).toBe(15);
  expect(db.prepare("SELECT machine_id FROM roam_meta").get()).toEqual({ machine_id: machine });
});

it("records a fresh store proof in the migration transaction", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-proof-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='roam_ledger_upgrade'").get())
    .toEqual({ name: "roam_ledger_upgrade" });
  const row = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]') as { proof: string };
  const meta = db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").get() as { stream_id: string };
  expect(JSON.parse(row.proof)).toMatchObject({ version: 1, kind: "fresh", scope: "worktree", machine, stream: meta.stream_id });
});

it("holds a same stream copy substituted at the original path", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-copy-"));
  const path = join(root, "project.db");
  let db = openDb(path);
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  const original = db.prepare("SELECT stream_id FROM roam_meta").get();
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).not.toThrow();
  db.close();
  copyFileSync(path, join(root, "copy.db"));
  renameSync(join(root, "copy.db"), path);
  db = openDb(path);
  expect(db.prepare("SELECT stream_id FROM roam_meta").get()).toEqual(original);
  let error: unknown;
  try { migrate(db, "worktree", { machineId: machine, globalRoot: root }); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ name: "LedgerUpgradeHold", hold: { code: "migration-required" } });
});

it("reads a retained upgrade proof instead of treating it as fresh", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-record-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run("worktree:repo:tree");
  const row = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]') as { proof: string };
  const proof = { ...JSON.parse(row.proof), kind: "upgrade", key: "worktree:repo:tree",
    release: "a".repeat(64), manifest: "b".repeat(64), backup: "c".repeat(64),
    inventory: "d".repeat(64), roots: "e".repeat(64), cut: null, dispositions: [] };
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
  expect(readUpgrade(db)).toEqual(proof);
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).toThrow();
});

it("reads a local generation and hub only from a valid bound store proof", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-binding-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const readBinding = (upgradeState as typeof upgradeState & {
    readBinding?: (db: Db) => { generation: string; hub: string } | undefined;
  }).readBinding;
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  expect(readBinding?.(db)).toBeUndefined();
  db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run("worktree:repo:tree");
  const row = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]') as { proof: string };
  const binding = { generation: "f".repeat(64), hub: "22222222-2222-4222-8222-222222222222" };
  const proof = { ...JSON.parse(row.proof), kind: "upgrade", key: "worktree:repo:tree",
    release: "a".repeat(64), manifest: "b".repeat(64), backup: "c".repeat(64),
    inventory: "d".repeat(64), roots: "e".repeat(64), cut: null, dispositions: [], binding };
  const save = (value: unknown) => db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
    .run(canonicalScopedJson(value), '["store"]');
  save(proof);
  expect(readBinding?.(db)).toEqual(binding);
  save({ ...proof, binding: { ...binding, generation: "not a digest" } });
  expect(() => readBinding?.(db)).toThrow();
  save({ ...proof, binding: { ...binding, hub: "not-a-uuid" } });
  expect(() => readBinding?.(db)).toThrow();
  save(proof);
  db.prepare("UPDATE roam_meta SET stream_id=? WHERE id=1").run("replaced-stream");
  expect(() => readBinding?.(db)).toThrow();
});

it("writes a binding once to the local upgraded store proof", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-save-binding-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  const api = upgradeState as typeof upgradeState & {
    saveBinding?: (db: Db, binding: { generation: Sha; hub: MachineId }) => void;
  };
  const digest = "a".repeat(64) as Sha;
  const binding = { generation: digest, hub: "22222222-2222-4222-8222-222222222222" };
  const put = (value: typeof binding) => db.raw.transaction(() => api.saveBinding?.(db, value)).immediate();
  db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run("worktree:repo:tree");
  const row = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]') as { proof: string };
  const proof = { ...JSON.parse(row.proof), kind: "upgrade", key: "worktree:repo:tree",
    release: digest, manifest: digest, backup: digest, inventory: digest, roots: digest, cut: null, dispositions: [] };
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
  expect(upgradeState.readBinding(db)).toBeUndefined();
  expect(() => put({ ...binding, hub: "not-a-uuid" })).toThrow();
  expect(upgradeState.readBinding(db)).toBeUndefined();
  put(binding);
  expect(upgradeState.readBinding(db)).toEqual(binding);
  expect(() => put(binding)).not.toThrow();
  expect(() => put({ ...binding, hub: machine })).toThrow();
  expect(() => api.saveBinding?.(db, binding)).toThrow();
  expect(upgradeState.readBinding(db)).toEqual(binding);
  const fresh = openDb(join(root, "fresh.db"));
  try {
    migrate(fresh, "worktree", { machineId: machine, globalRoot: root });
    expect(() => fresh.raw.transaction(() => api.saveBinding?.(fresh, binding)).immediate()).toThrow();
  } finally { fresh.close(); }
});

it("pins root proofs by exact key and rejects changed replays", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-root-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  const api = upgradeState as typeof upgradeState & {
    putRoot?: (db: Db, key: string, root: string, proof: RootProof) => void;
    readRoot?: (db: Db, key: string, root: string) => RootProof;
  };
  const digest = "a".repeat(64) as Sha;
  const proof: RootProof = { kind: "waiting", expected: null, origin: {
    project: "worktree:repo:tree", root: "owner", input: digest,
    home: { machine, key: "worktree:repo:tree", instance: digest, stream: "stream", through: 4, digest },
    epoch: 1, history: { count: 1, sha256: digest },
  } };
  const put = (value: RootProof) => db.raw.transaction(() => api.putRoot?.(db, "worktree:repo:tree", "owner", value)).immediate();
  put(proof);
  expect(api.readRoot?.(db, "worktree:repo:tree", "owner")).toEqual(proof);
  expect(() => put(proof)).not.toThrow();
  expect(() => api.readRoot?.(db, "worktree:repo:other", "owner")).toThrow();
  expect(() => api.putRoot?.(db, "worktree:repo:tree", "owner", proof)).toThrow();
  expect(() => put({ ...proof, origin: { ...proof.origin, input: "b".repeat(64) as Sha } })).toThrow();
  expect(api.readRoot?.(db, "worktree:repo:tree", "owner")).toEqual(proof);
  const expected = { ...proof.origin, after: 4, through: 8, count: 1, ids: ["id-d", "id-c", "id-b", "id-a"],
    envelopes: [digest, digest, digest, digest], rows: digest, result: digest };
  const pinned: RootProof = { ...proof, expected };
  put(pinned);
  expect(api.readRoot?.(db, "worktree:repo:tree", "owner")).toEqual(pinned);
  expect(() => put(pinned)).not.toThrow();
  expect(() => put(proof)).toThrow();
  expect(() => put({ ...proof, expected: { ...expected, result: "b".repeat(64) as Sha } })).toThrow();
});

it("retains zero home and native mappings without losing their identities", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-root-kinds-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  const digest = "a".repeat(64) as Sha;
  const empty = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945" as Sha;
  const key: StoreKey = "worktree:repo:tree";
  const origin = { project: key, root: "home", input: digest,
    home: { machine, key, instance: digest, stream: "stream", through: 4, digest },
    epoch: 1, history: { count: 1, sha256: digest } };
  const home: RootProof = { kind: "home", value: { ...origin, after: 4, through: 4, count: 0,
    ids: [], envelopes: [], rows: empty, result: digest }, mapping: [] };
  const native: RootProof = { kind: "native", owner: { project: key, root: "native", input: digest },
    rows: digest, enrollment: null, mapping: [{ instance: digest, id: 5, session: "native", uuid: "legacy",
      digest, workId: "work-one", number: 1 }] };
  const put = (id: string, value: RootProof) => db.raw.transaction(() => upgradeState.putRoot(db, key, id, value)).immediate();
  put("home", home);
  put("native", native);
  expect(upgradeState.readRoot(db, key, "home")).toEqual(home);
  expect(upgradeState.readRoot(db, key, "native")).toEqual(native);
  const enrolled: RootProof = { ...native, enrollment: { ...origin, root: "native", after: 4, through: 8,
    count: 1, ids: ["1", "2", "3", "4"], envelopes: [digest, digest, digest, digest], rows: digest, result: digest } };
  put("native", enrolled);
  expect(upgradeState.readRoot(db, key, "native")).toEqual(enrolled);
  expect(() => put("native", native)).toThrow();
  const mapping = { instance: digest, id: 5, session: "coalesced", uuid: "legacy", digest, workId: "work-one", number: 1 };
  const coalesced: Extract<RootProof, { kind: "home" }> = { kind: "home", value: { ...origin, root: "coalesced", after: 4, through: 8,
    count: 1, ids: ["1", "2", "3", "4"], envelopes: [digest, digest, digest, digest], rows: digest, result: digest },
    mapping: [mapping, { ...mapping, instance: "b".repeat(64) as Sha, id: 9 }] };
  put("coalesced", coalesced);
  expect(upgradeState.readRoot(db, key, "coalesced")).toEqual(coalesced);
  const conflicting = { ...coalesced, value: { ...coalesced.value, root: "conflicting" },
    mapping: [mapping, { ...mapping, instance: "b".repeat(64) as Sha, id: 9, number: 2 }] };
  expect(() => put("conflicting", conflicting)).toThrow();
});

it("merges store acknowledgments without replacing verified results", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-ack-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "global", { machineId: machine, globalRoot: root });
  const api = upgradeState as typeof upgradeState & {
    readAck?: (db: Db, key: StoreKey, receiver: MachineId) => StoreAck | undefined;
    saveAck?: (db: Db, ack: StoreAck) => void;
  };
  const key = "worktree:repo:tree" as const, receiver = "22222222-2222-4222-8222-222222222222";
  const digest = "a".repeat(64) as Sha;
  const first: StoreAck = { receiver: { kind: "present", instance: digest,
    store: { storeKey: key, machineId: receiver, stream: "stream" } }, manifest: digest, generation: digest,
    cuts: [{ key, machine, instance: digest, stream: "home-stream", through: 4, digest }],
    entries: [{ kind: "held", root: "alpha", result: digest, reason: "awaiting rows" }] };
  const put = (value: StoreAck) => db.raw.transaction(() => api.saveAck?.(db, value)).immediate();
  expect(api.readAck?.(db, key, receiver)).toBeUndefined();
  put(first);
  expect(api.readAck?.(db, key, receiver)).toEqual(first);
  const next: StoreAck = { ...first, entries: [{ kind: "verified", root: "beta", result: digest, rows: digest }] };
  put(next);
  expect(api.readAck?.(db, key, receiver)).toEqual({ ...first, entries: [...first.entries, ...next.entries] });
  const verified: StoreAck = { ...first, entries: [{ kind: "verified", root: "alpha", result: digest, rows: digest }] };
  put(verified);
  expect(api.readAck?.(db, key, receiver)).toEqual({ ...first, entries: [...verified.entries, ...next.entries] });
  expect(() => put(verified)).not.toThrow();
  expect(() => put({ ...verified, entries: [{ kind: "verified", root: "alpha", result: digest, rows: "b".repeat(64) as Sha }] })).toThrow();
  expect(() => put({ ...verified, generation: "b".repeat(64) as Sha })).toThrow();
  expect(() => api.saveAck?.(db, verified)).toThrow();
});

it("pins a release to its exact store and root", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-release-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "global", { machineId: machine, globalRoot: root });
  const api = upgradeState as typeof upgradeState & {
    readRelease?: (db: Db, key: StoreKey, root: string) => Release | undefined;
    saveRelease?: (db: Db, key: StoreKey, value: Release) => void;
  };
  const key = "worktree:repo:tree" as const, digest = "a".repeat(64) as Sha;
  const decision: Release = { root: "owner", result: digest, generation: digest, receipts: digest,
    tip: { count: 1, sha256: digest } };
  const put = (value: Release) => db.raw.transaction(() => api.saveRelease?.(db, key, value)).immediate();
  expect(api.readRelease?.(db, key, "owner")).toBeUndefined();
  put(decision);
  expect(api.readRelease?.(db, key, "owner")).toEqual(decision);
  expect(api.readRelease?.(db, key, "another")).toBeUndefined();
  expect(() => put(decision)).not.toThrow();
  expect(() => put({ ...decision, receipts: "b".repeat(64) as Sha })).toThrow();
  expect(() => api.saveRelease?.(db, key, decision)).toThrow();
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run('{"broken":true}', '["release","worktree:repo:tree","owner"]');
  expect(() => api.readRelease?.(db, key, "owner")).toThrow();
});

it("stores one immutable holder plan only on its hub global", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-plan-"));
  const db = openDb(join(root, "global.db"));
  const box = openDb(join(root, "box.db"));
  onTestFinished(() => { db.close(); box.close(); rmSync(root, { recursive: true, force: true }); });
  const peer = "22222222-2222-4222-8222-222222222222";
  migrate(db, "global", { machineId: machine, globalRoot: root });
  migrate(box, "global", { machineId: peer, globalRoot: root });
  const api = upgradeState as typeof upgradeState & {
    readPlan?: (db: Db) => Plan;
    putPlan?: (db: Db, value: Plan) => void;
  };
  const digest = "a".repeat(64) as Sha;
  const plan: Plan = { digest, hub: machine, holders: [
    { key: "global", machine, instance: digest, stream: "hub-stream" },
    { key: "global", machine: peer, instance: digest, stream: "box-stream" },
  ] };
  const put = (target: Db, value: Plan) => target.raw.transaction(() => api.putPlan?.(target, value)).immediate();
  put(db, plan);
  expect(api.readPlan?.(db)).toEqual(plan);
  expect(() => put(db, plan)).not.toThrow();
  expect(() => put(db, { ...plan, digest: "b".repeat(64) as Sha })).toThrow();
  expect(() => put(box, plan)).toThrow();
  expect(() => api.putPlan?.(db, plan)).toThrow();
  expect(() => api.readPlan?.(box)).toThrow();
});

it("checks a planned file against its pin while leaving an unrelated fresh file usable", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-planned-"));
  const global = openDb(join(root, "global.db"));
  const path = join(root, "project.db");
  let target = openDb(path);
  const sibling = openDb(join(root, "sibling.db"));
  onTestFinished(() => { global.close(); target.close(); sibling.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  migrate(target, "worktree", { machineId: machine, globalRoot: root });
  migrate(sibling, "worktree", { machineId: machine, globalRoot: root });
  const key = "worktree:repo:tree" as const, other = "worktree:repo:other" as const;
  target.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
  sibling.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(other);
  const store = readUpgrade(target);
  const api = upgradeState as typeof upgradeState & {
    assertPlannedStore?: (globalDb: Db, key: StoreKey, db: Db) => void;
  };
  const digest = "a".repeat(64) as Sha;
  const plan: Plan = { digest, hub: machine, holders: [{ key, machine, instance: store.instance, stream: store.stream! }] };
  global.raw.transaction(() => upgradeState.putPlan(global, plan)).immediate();
  expect(() => api.assertPlannedStore?.(global, key, target)).not.toThrow();
  expect(() => api.assertPlannedStore?.(global, other, sibling)).not.toThrow();
  target.close();
  copyFileSync(path, join(root, "copy.db"));
  renameSync(join(root, "copy.db"), path);
  target = openDb(path);
  expect(() => api.assertPlannedStore?.(global, key, target)).toThrow();
  expect(() => api.assertPlannedStore?.(global, other, sibling)).not.toThrow();
});

it("requires matching local bindings when a box has no hub plan", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-box-"));
  const global = openDb(join(root, "global.db")), target = openDb(join(root, "project.db"));
  onTestFinished(() => { global.close(); target.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  migrate(target, "worktree", { machineId: machine, globalRoot: root });
  const key = "worktree:repo:tree" as const, digest = "a".repeat(64);
  const binding = { generation: digest, hub: "22222222-2222-4222-8222-222222222222" };
  const makeProof = (db: Db, storeKey: string, localBinding: { generation: string; hub: string }) => {
    db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(storeKey);
    const prior = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]') as { proof: string };
    const proof = { ...JSON.parse(prior.proof), kind: "upgrade", key: storeKey, release: digest, manifest: digest,
      backup: digest, inventory: digest, roots: digest, cut: null, dispositions: [], binding: localBinding };
    db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
  };
  makeProof(global, "global", binding);
  expect(() => upgradeState.assertPlannedStore(global, key, target)).toThrow();
  makeProof(target, key, binding);
  expect(() => upgradeState.assertPlannedStore(global, key, target)).not.toThrow();
  makeProof(target, key, { ...binding, generation: "b".repeat(64) });
  expect(() => upgradeState.assertPlannedStore(global, key, target)).toThrow();
});

it("reopens a newly published private store using its final file identity", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-private-"));
  const global = openDb(join(root, "global.db"));
  onTestFinished(() => { global.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  global.exec("UPDATE roam_meta SET store_key='global'");
  const key = "worktree:repo:private" as const;
  const link = ensurePrivateStoreLink(global, key, machine);
  const db = openDb(link.file, { fileMustExist: true });
  try {
    expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).not.toThrow();
    expect(() => upgradeState.assertPlannedStore(global, key, db)).not.toThrow();
  } finally { db.close(); }
});

it.each([false, true])("finishes private publication after linking, temporary name retained: %s", retained => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-private-retry-"));
  const global = openDb(join(root, "global.db"));
  onTestFinished(() => { global.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  const key = "worktree:repo:private";
  let temp = "", file = "";
  const { linkSync, unlinkSync } = nodeFs;
  const link = vi.spyOn(nodeFs, "linkSync").mockImplementation((from, to) => {
    linkSync(from, to);
    if (String(from).includes("/.store-")) {
      temp = String(from); file = String(to);
      throw new Error("interrupted publication");
    }
  });
  const unlink = vi.spyOn(nodeFs, "unlinkSync").mockImplementation(path => {
    if (!retained || String(path) !== temp) unlinkSync(path);
  });
  syncBuiltinESMExports();
  const restore = () => { link.mockRestore(); unlink.mockRestore(); syncBuiltinESMExports(); };
  onTestFinished(restore);
  expect(() => ensurePrivateStoreLink(global, key, machine)).toThrow("interrupted publication");
  restore();
  expect(existsSync(temp)).toBe(retained);
  const inode = nodeFs.statSync(file, { bigint: true }).ino;
  const resumed = ensurePrivateStoreLink(global, key, machine);
  expect(resumed).toMatchObject({ file, ino: String(inode) });
  expect(existsSync(temp)).toBe(false);
  expect(ensurePrivateStoreLink(global, key, machine)).toEqual(resumed);
});

it("does not construct a private substitute for a missing planned store", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-private-missing-"));
  const global = openDb(join(root, "global.db"));
  onTestFinished(() => { global.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  global.exec("UPDATE roam_meta SET store_key='global'");
  const key = "worktree:repo:missing" as const, digest = "a".repeat(64) as Sha;
  const plan: Plan = { digest, hub: machine, holders: [{ key, machine, instance: digest, stream: "planned" }] };
  global.raw.transaction(() => upgradeState.putPlan(global, plan)).immediate();
  expect(() => ensurePrivateStoreLink(global, key, machine)).toThrow();
  expect(global.prepare("SELECT store_key FROM roam_store_links WHERE store_key=?").get(key)).toBeUndefined();
  expect(existsSync(join(root, "roam", "stores"))).toBe(false);
});

it("does not map a missing planned store as an empty workspace", async () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-map-missing-"));
  const global = openDb(join(root, "global.db"));
  onTestFinished(() => { global.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  global.exec("UPDATE roam_meta SET store_key='global'");
  const key = "worktree:repo:planned" as const, digest = "a".repeat(64) as Sha;
  const plan: Plan = { digest, hub: machine, holders: [{ key, machine, instance: digest, stream: "planned" }] };
  global.raw.transaction(() => upgradeState.putPlan(global, plan)).immediate();
  const planned = join(root, "planned"), healthy = join(root, "healthy");
  mkdirSync(planned); mkdirSync(healthy);
  await expect(mapWorkspace(global, { repoKey: "repo", workspaceId: "planned", path: planned })).rejects.toThrow(/planned store/i);
  expect(global.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key='repo' AND workspace_id='planned'").get()).toBeUndefined();
  expect(existsSync(join(planned, ".spider", "project.db"))).toBe(false);
  await expect(mapWorkspace(global, { repoKey: "repo", workspaceId: "healthy", path: healthy })).resolves.toBeUndefined();
});

it("holds upgraded roots while seed-history verification is unavailable", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-root-access-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  const key = "worktree:repo:tree" as const, digest = "a".repeat(64) as Sha;
  const empty = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945" as Sha;
  db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1 WHERE id=1").run(key);
  db.exec("INSERT INTO sessions(id,started_at) VALUES ('ready',1),('waiting',1)");
  db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('ready',1,'active')");
  const initial = readUpgrade(db), stream = initial.stream!;
  const api = upgradeState as typeof upgradeState & { assertLedgerReady?: (db: Db, project: string, session: string) => void };
  expect(() => api.assertLedgerReady?.(db, key, "ready")).not.toThrow();
  const stored = { ...initial, kind: "upgrade", key, release: digest, manifest: digest, backup: digest,
    inventory: digest, roots: digest, cut: null, dispositions: [], binding: { generation: digest, hub: machine } };
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(stored), '["store"]');
  const origin = { project: key, root: "ready", input: digest,
    home: { machine, key, instance: initial.instance, stream, through: 4, digest },
    epoch: 1, history: { count: 1, sha256: digest } };
  const ready: RootProof = { kind: "home", value: { ...origin, after: 4, through: 4, count: 0,
    ids: [], envelopes: [], rows: empty, result: digest }, mapping: [] };
  const waiting: RootProof = { kind: "waiting", origin: { ...origin, root: "waiting" }, expected: null };
  db.raw.transaction(() => { upgradeState.putRoot(db, key, "ready", ready); upgradeState.putRoot(db, key, "waiting", waiting); }).immediate();
  expect(() => api.assertLedgerReady?.(db, key, "waiting")).toThrow();
  expect(() => api.assertLedgerReady?.(db, key, "ready")).toThrow();
  db.raw.transaction(() => upgradeState.saveRelease(db, key, { root: "ready", result: digest, generation: digest,
    receipts: digest, tip: { count: 1, sha256: digest } })).immediate();
  expect(() => api.assertLedgerReady?.(db, key, "ready")).toThrow();
  expect(() => api.assertLedgerReady?.(db, key, "waiting")).toThrow();
  db.exec("UPDATE roam_sessions SET state='frozen' WHERE session_id='ready'");
  expect(() => api.assertLedgerReady?.(db, key, "ready")).toThrow();
});

it("checks both local and global identities before a bound grant", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-bound-grant-"));
  const global = openDb(join(root, "global.db")), local = openDb(join(root, "project.db"));
  onTestFinished(() => { local.close(); global.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  migrate(local, "worktree", { machineId: machine, globalRoot: root });
  global.exec("UPDATE roam_meta SET store_key='global'");
  local.exec("UPDATE roam_meta SET store_key='worktree:repo:tree'");
  local.exec("INSERT INTO sessions(id,started_at) VALUES ('session',1)");
  const api = upgradeState as typeof upgradeState & { assertBoundUpgrade?: (global: Db, db: Db, session: string) => void };
  expect(() => api.assertBoundUpgrade?.(global, local, "session")).not.toThrow();
  expect(() => api.assertBoundUpgrade?.(global, local, "missing")).toThrow();
  global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at) VALUES ('session',?,2,1)").run(machine);
  expect(() => api.assertBoundUpgrade?.(global, local, "session")).toThrow();
  local.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('session',2,'active'); UPDATE roam_meta SET capture_enabled=1");
  expect(() => api.assertBoundUpgrade?.(global, local, "session")).not.toThrow();
  local.exec("UPDATE roam_sessions SET state='frozen' WHERE session_id='session'");
  expect(() => api.assertBoundUpgrade?.(global, local, "session")).toThrow();
  local.exec("UPDATE roam_sessions SET state='active' WHERE session_id='session'");
  const replacement = join(root, "replacement.db");
  global.prepare("VACUUM INTO ?").run(replacement);
  renameSync(replacement, global.raw.name);
  expect(() => api.assertBoundUpgrade?.(global, local, "session")).toThrow();
});

it("holds an existing current schema without a recorded store proof", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-unrecorded-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  db.exec("DROP TABLE IF EXISTS roam_ledger_upgrade");
  expect(() => installInitialUpgrade(db, "worktree", "fresh")).toThrow();
  const schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
  let error: unknown;
  try { migrate(db, "worktree", { machineId: machine, globalRoot: root }); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ name: "LedgerUpgradeHold", hold: { code: "migration-required" } });
  expect(db.pragma("user_version")).toBe(15);
  expect(db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(schema);
});

function hashProof(value: unknown): Sha {
  return createHash("sha256").update(canonicalScopedJson(value)).digest("hex") as Sha;
}

function authorityStores() {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-authority-"));
  const db = openDb(join(root, "project.db")), global = openDb(join(root, "global.db"));
  onTestFinished(() => { db.close(); global.close(); rmSync(root, { recursive: true, force: true }); });
  migrate(db, "worktree", { machineId: machine, globalRoot: root });
  migrate(global, "global", { machineId: machine, globalRoot: root });
  const initial = readUpgrade(db), digest = hashProof("manifest"), empty = hashProof([]);
  const stored = { ...initial, release: digest, manifest: digest, backup: digest, inventory: digest,
    dispositions: [], binding: { generation: digest, hub: machine } };
  return { db, global, root, stored, digest, empty };
}

it("reopens a verified native conversion and binds only its original parent", () => {
  const { db, global, root, stored, digest, empty } = authorityStores();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  const proof: RootProof = { kind: "native", owner: { project: root, root: "parent", input: digest },
    mapping: [], rows: empty, enrollment: null };
  db.raw.transaction(() => upgradeState.putRoot(db, root, "parent", proof)).immediate();
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...stored,
    kind: "native", key: root, cut: null, roots: hashProof([proof]) }), '["store"]');
  expect(() => upgradeState.assertLedgerReady(db, root, "parent")).toThrow();
  upgradeState.confirmNativeReadback(db);
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).not.toThrow();
  expect(() => upgradeState.assertLedgerReady(db, root, "parent")).not.toThrow();
  expect(() => upgradeState.assertBoundUpgrade(global, db, "parent")).not.toThrow();
  expect(() => upgradeState.assertLedgerReady(db, root + "/other", "parent")).toThrow();
  db.exec("UPDATE sessions SET parent_session_id='other' WHERE id='parent'");
  expect(() => upgradeState.assertBoundUpgrade(global, db, "parent")).toThrow();
});

it("holds a waiting root while allowing a separately released home", () => {
  const { db, root, stored, digest, empty } = authorityStores();
  const key = "worktree:repo:tree" as const, peer = "22222222-2222-4222-8222-222222222222";
  db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(key);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('ready',1,?),('waiting',1,?)").run(machine, peer);
  db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('ready',1,'active')");
  const receiver = readScopedStoreIdentity(db);
  const cut = { machine, key, instance: stored.instance, stream: receiver.store.stream, through: 0, digest: empty };
  const origin = { project: key, root: "ready", input: digest, home: cut, epoch: 1, history: { count: 1, sha256: digest } };
  const description = { ...origin, after: 0, through: 0, count: 0, ids: [], envelopes: [], rows: empty };
  const ready: RootProof = { kind: "home", value: { ...description, result: hashProof(description) }, mapping: [] };
  const waiting: RootProof = { kind: "waiting", origin: { ...origin, root: "waiting", home: { ...cut, machine: peer } }, expected: null };
  const other = { ...description, ...waiting.origin }, expected = { ...other, result: hashProof(other) };
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...stored,
    kind: "upgrade", key, cut, roots: hashProof([ready, waiting]) }), '["store"]');
  const ack: StoreAck = { receiver, manifest: digest, generation: digest, cuts: [cut],
    entries: [{ kind: "verified", root: "ready", result: ready.value.result, rows: empty }] };
  db.raw.transaction(() => {
    upgradeState.putRoot(db, key, "ready", ready);
    upgradeState.putRoot(db, key, "waiting", waiting);
    upgradeState.saveAck(db, ack);
  }).immediate();
  expect(() => upgradeState.assertLedgerReady(db, key, "ready")).toThrow();
  db.raw.transaction(() => upgradeState.saveRelease(db, key, { root: "ready", result: ready.value.result,
    generation: digest, receipts: digest, tip: origin.history })).immediate();
  expect(() => upgradeState.assertLedgerReady(db, key, "ready")).not.toThrow();
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).not.toThrow();
  const snapshot = join(root, "diagnostic.db");
  db.prepare("VACUUM INTO ?").run(snapshot);
  const view = openDbReadOnly(snapshot)!;
  try {
    const diagnose = (session: string, source = db.raw.name) =>
      upgradeState.diagnoseSnapshotRoot(view, source, key, session);
    expect(diagnose("ready")).toBe(true);
    expect(diagnose("waiting")).toBe(false);
    expect(diagnose("missing-zero")).toBe(false);
    expect(diagnose("ready", snapshot)).toBe(false);
    expect(() => upgradeState.assertLedgerReady(view, key, "ready")).toThrow();
    expect(view.prepare("SELECT total_changes()").pluck().get()).toBe(0);
  } finally { view.close(); }
  expect(() => upgradeState.assertLedgerReady(db, key, "waiting")).toThrow();
  db.raw.transaction(() => upgradeState.putRoot(db, key, "waiting", { ...waiting, expected })).immediate();
  expect(() => upgradeState.assertLedgerReady(db, key, "waiting")).toThrow();
  db.raw.transaction(() => upgradeState.saveAck(db, { ...ack, cuts: [cut, waiting.origin.home], entries: [...ack.entries,
    { kind: "verified", root: "waiting", result: expected.result, rows: empty }] })).immediate();
  expect(() => upgradeState.assertLedgerReady(db, key, "waiting")).not.toThrow();
  db.exec("UPDATE roam_sessions SET state='frozen' WHERE session_id='ready'");
  expect(() => upgradeState.assertLedgerReady(db, key, "ready")).toThrow();
  db.exec("DELETE FROM roam_ledger_upgrade WHERE k LIKE '[\"root\",%'");
  expect(() => migrate(db, "worktree", { machineId: machine, globalRoot: root })).toThrow();
});

it("binds a fresh native parent before assignment without inventing a store key", () => {
  const { db, global } = authorityStores();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  expect(() => upgradeState.assertBoundUpgrade(global, db, "parent")).not.toThrow();
  expect(() => upgradeState.assertBoundUpgrade(global, db, "missing")).toThrow();
  db.exec("UPDATE sessions SET parent_session_id='other'");
  expect(() => upgradeState.assertBoundUpgrade(global, db, "parent")).toThrow();
});

it("holds an unassigned parent with a proof for a different file or no proof", () => {
  const { db, global } = authorityStores();
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  expect(() => upgradeState.assertBoundUpgrade(global, db, "parent")).not.toThrow();
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...readUpgrade(db),
    instance: hashProof("other file") }), '["store"]');
  expect(() => upgradeState.assertBoundUpgrade(global, db, "parent")).toThrow();
  db.exec("DELETE FROM roam_ledger_upgrade");
  expect(() => upgradeState.assertBoundUpgrade(global, db, "parent")).toThrow();
});

it("binds each box store to the immutable cut of the same key on its hub", () => {
  const { db, global, digest, empty } = authorityStores();
  const hub = "22222222-2222-4222-8222-222222222222", key = "worktree:repo:tree" as const;
  for (const [store, project] of [[global, "global"], [db, key]] as const) {
    store.prepare("UPDATE roam_meta SET store_key=?").run(project);
    const initial = readUpgrade(store);
    const cut = { machine, key: project, stream: initial.stream!, instance: initial.instance, through: 0, digest: empty };
    store.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...initial,
      kind: "upgrade", key: project, cut, roots: empty, manifest: digest, release: digest, backup: digest,
      inventory: digest, dispositions: [] }), '["store"]');
    const binding = { generation: digest, hub, hubCut: { ...cut, machine: hub, instance: hashProof(project), stream: hub } };
    const save = (value: typeof binding) => store.raw.transaction(() => upgradeState.saveBinding(store, value)).immediate();
    expect(() => save({ ...binding, hubCut: { ...binding.hubCut, machine } })).toThrow();
    expect(() => save({ ...binding, hubCut: { ...binding.hubCut, key: project === key ? "global" : key } })).toThrow();
    save(binding); save(binding);
    expect(upgradeState.readBinding(store)).toEqual(binding);
    expect(() => save({ ...binding, hubCut: { ...binding.hubCut, through: 1 } })).toThrow();
  }
  expect(() => upgradeState.assertPlannedStore(global, key, db)).not.toThrow();
});

it("allows a bound hub holder to move without edits and advances only one home record atomically", () => {
  const { db, global, stored, digest, empty } = authorityStores();
  const key = "worktree:repo:tree" as const, peer = "22222222-2222-4222-8222-222222222222";
  global.exec("UPDATE roam_meta SET store_key='global',capture_enabled=1");
  global.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES ('away',?,1,1,'running')").run(peer);
  db.prepare("UPDATE roam_meta SET store_key=?,capture_enabled=1").run(key);
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('away',1,?)").run(peer);
  db.exec("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('away',1,'retired')");
  const history = homeHistory(global, machine, "away");
  const pin = { machine, key, instance: stored.instance, stream: stored.stream! };
  const cut = { ...pin, through: 0, digest: empty }, home = { ...cut, machine: peer, instance: hashProof(peer), stream: peer };
  const origin = { project: key, root: "away", input: digest, home, epoch: 1, history };
  const description = { ...origin, after: 0, through: 0, count: 0, ids: [], envelopes: [], rows: empty };
  const expected = { ...description, result: hashProof(description) };
  const waiting: RootProof = { kind: "waiting", origin, expected: null };
  db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...stored,
    kind: "upgrade", key, cut, roots: hashProof([waiting]) }), '["store"]');
  const initial = readUpgrade(global), globalPin = { machine, key: "global" as const, instance: initial.instance, stream: initial.stream! };
  global.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson({ ...stored, ...initial,
    kind: "upgrade", key: "global", cut: { ...globalPin, through: 1, digest }, roots: empty }), '["store"]');
  const holders = [globalPin, pin];
  const release = { root: "away", result: expected.result, generation: digest, receipts: digest, tip: history };
  global.raw.transaction(() => {
    upgradeState.putPlan(global, { digest: hashProof(holders), hub: machine, holders });
    upgradeState.saveRelease(global, key, release);
  }).immediate();
  db.raw.transaction(() => upgradeState.putRoot(db, key, "away", { ...waiting, expected })).immediate();
  const bound = () => upgradeState.assertBoundUpgrade(global, db, "away");
  expect(bound).toThrow();
  db.raw.transaction(() => upgradeState.saveAck(db, { receiver: readScopedStoreIdentity(db), manifest: digest,
    generation: digest, cuts: [home], entries: [{ kind: "verified", root: "away", result: expected.result, rows: empty }] })).immediate();
  expect(bound).not.toThrow();
  expect(() => upgradeState.assertLedgerReady(db, key, "away")).toThrow();
  const advance = (patch: Partial<Release>, rollback = false) => global.raw.transaction(() => {
    global.exec("UPDATE session_homes SET state='stopped',epoch=2,updated_at=2 WHERE session_id='away'");
    const tip = homeHistory(global, machine, "away");
    upgradeState.saveRelease(global, key, { ...release, tip, ...patch });
    if (rollback) throw new Error("rollback advance");
    return tip;
  }).immediate();
  for (const patch of [{ receipts: empty }, { generation: empty }, { result: empty }, { tip: { count: 3, sha256: empty } }]) {
    expect(() => advance(patch)).toThrow();
  }
  expect(() => advance({}, true)).toThrow("rollback advance");
  expect(upgradeState.readRelease(global, key, "away")).toEqual(release);
  expect(homeHistory(global, machine, "away")).toEqual(history);
  const tip = advance({});
  expect(upgradeState.readRelease(global, key, "away")).toEqual({ ...release, tip });
  expect(bound).not.toThrow();
});
