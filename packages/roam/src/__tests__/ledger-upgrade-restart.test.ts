import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import nodeUrl from "node:url";
import { syncBuiltinESMExports } from "node:module";
import { expect, it, onTestFinished, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate, openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { readLocal } from "@spider/db-core/roam/local-state";
import { claimMachineIdentity } from "@spider/db-core/roam/machine";
import { createReplica } from "@spider/db-core/testutil";
import { replicaPath } from "@spider/db-core/roam/catalog";
import type { CheckedFile, Plan, Sha } from "@spider/db-core/roam/upgrade-contracts";
import type { MachineId } from "@spider/db-core/roam/types";
import { installCheckedProof, putPlan, readBinding, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { canonicalScopedJson, scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { inspectLegacyFile } from "@spider/db-core/roam/upgrade-input";
import { checkedCut, evidenceDigest } from "@spider/db-core/roam/upgrade-evidence";
import { createReplica as legacyReplica } from "../../../db-core/src/__tests__/roam-v14-replica";
import { V13 } from "../../../db-core/src/__tests__/fixtures/historical-schemas";
import { DEFAULT_LIMITS, disabledIntercom } from "../contracts";
import { createStorePort } from "../stores";
import { openLocalCore } from "../runtime";
import * as upgrade from "../ledger-upgrade";
import { main } from "../cli";

const hub = "11111111-1111-4111-8111-111111111111";
const config = { enabled: false, role: "hub" as const, machineId: hub, hubMachineId: hub, peers: [],
  discoveryRoots: [], coreUnit: "core", syncMs: 120_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };

it("binds the confirmed release to the shipped CLI entries and package version", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "upgrade-release-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "dist", "roam"), { recursive: true, mode: 0o700 });
  const manifest = join(root, "package.json"), cli = join(root, "dist", "roam", "cli.mjs"),
    mainEntry = join(root, "dist", "roam", "cli-main.mjs"), agentEntry = join(root, "dist", "roam", "agent-main.mjs");
  writeFileSync(manifest, JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(cli, "entry"); writeFileSync(mainEntry, "main"); writeFileSync(agentEntry, "agent");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const expected = hash(canonicalScopedJson({ version: "1.2.3", entries: [
    { path: "dist/roam/agent-main.mjs", sha256: hash("agent") },
    { path: "dist/roam/cli-main.mjs", sha256: hash("main") }, { path: "dist/roam/cli.mjs", sha256: hash("entry") },
  ] }));
  const api = upgrade as typeof upgrade & { releaseDigest?: (root: string) => Sha;
    assertConfirmedRelease?: (files: readonly CheckedFile[], root: string) => void };
  expect(api.releaseDigest?.(root)).toBe(expected);
  const digest = expected as Sha;
  const checked: CheckedFile = { globalRoot: root, machine: hub, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: { version: 13, scope: "worktree", machine: null,
      stream: null, storeKey: null, nativeProject: root, head: null, digest, schema: [], tables: {},
      file: { path: join(root, "old.db"), dev: "1", ino: "2", birthtimeNs: null, instance: digest, sha256: digest } } };
  expect(() => api.assertConfirmedRelease?.([checked], root)).not.toThrow();
  writeFileSync(mainEntry, "modified");
  expect(api.releaseDigest?.(root)).not.toBe(expected);
  expect(() => api.assertConfirmedRelease?.([checked], root)).toThrow(/release.*changed|release.*match/i);
  writeFileSync(mainEntry, "main"); writeFileSync(manifest, JSON.stringify({ name: "@guru-irl/spider", version: "1.2.4" }));
  expect(() => api.assertConfirmedRelease?.([checked], root)).toThrow(/release.*changed|release.*match/i);
  rmSync(cli); symlinkSync(mainEntry, cli);
  expect(() => api.releaseDigest?.(root)).toThrow();
});

it("applies a confirmed empty native file only for the running release", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "upgrade-empty-apply-")));
  const pkg = join(root, "package"), entries = join(pkg, "dist", "roam"), project = join(root, "project");
  mkdirSync(entries, { recursive: true, mode: 0o700 }); mkdirSync(project, { mode: 0o700 });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  writeFileSync(join(entries, "cli.mjs"), "entry"); writeFileSync(join(entries, "cli-main.mjs"), "main");
  writeFileSync(join(entries, "agent-main.mjs"), "agent");
  const original = nodeUrl.fileURLToPath;
  const spy = vi.spyOn(nodeUrl, "fileURLToPath").mockImplementation((value, options) =>
    String(value).endsWith("/packages/roam/src/ledger-upgrade.ts") ? join(entries, "cli-main.mjs") : original(value, options));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });
  claimMachineIdentity(root, hub);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role: "hub",
    machineId: hub, hubMachineId: hub, coreUnit: "fixture.service" }), { mode: 0o600 });
  const file = join(project, "project.db"), source = openDb(file);
  try { source.exec(V13.worktree); source.raw.pragma("user_version = 13"); } finally { source.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch, nativeProject: project });
  if (observed.kind !== "present") throw new Error("Missing legacy fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine: hub, release: upgrade.releaseDigest(pkg), manifest: digest,
    generation: digest, roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const before = readFileSync(file);
  expect(() => upgrade.upgradeLocal([{ ...checked, release: digest }], hub)).toThrow(/release.*match/i);
  expect(readFileSync(file)).toEqual(before);
  expect(existsSync(join(root, "roam", "backups"))).toBe(false);
  let failure: unknown;
  try { upgrade.upgradeLocal([checked], hub); } catch (error) { failure = error; }
  const result = openDbReadOnly(file)!;
  try {
    expect(result.pragma("user_version"), String(failure)).toBe(15);
    expect(readUpgrade(result)).toMatchObject({ kind: "native", instance: checked.inventory.file.instance,
      release: checked.release, manifest: digest, inventory: checked.inventory.digest });
    expect(readBinding(result)).toEqual({ generation: digest, hub });
  } finally { result.close(); }
});

it("dispatches offline apply only after the named cohort and digest are confirmed", async () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "upgrade-cli-apply-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  claimMachineIdentity(root, hub);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role: "hub",
    machineId: hub, hubMachineId: hub, coreUnit: "fixture.service" }), { mode: 0o600 });
  const manifest = join(root, "manifest.json"), digest = "a".repeat(64) as Sha;
  writeFileSync(manifest, JSON.stringify({ version: 1, cohort: "one", parts: [] }), { mode: 0o600 });
  const checked: CheckedFile = { globalRoot: root, machine: hub, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: { version: 13, scope: "worktree", machine: null,
      stream: null, storeKey: null, nativeProject: null, head: null, digest, schema: [], tables: {},
      file: { path: join(root, "old.db"), dev: "1", ino: "2", birthtimeNs: null, instance: digest, sha256: digest } } };
  const calls: Array<{ files: readonly CheckedFile[]; confirmedHub: MachineId }> = [];
  const ports = {
    confirm: (bundle: unknown, cohort: string, confirmation: string) => {
      if ((bundle as { cohort?: string }).cohort !== cohort || cohort !== "one" || confirmation !== digest) throw new Error("Unconfirmed");
      return { files: [checked], manifestHub: hub };
    },
    apply: (files: readonly CheckedFile[], confirmedHub: MachineId) => { calls.push({ files, confirmedHub }); },
  };
  const run = main as (argv: readonly string[], io: { out(text: string): void; err(text: string): void },
    options: { ledgerUpgrade: typeof ports }) => Promise<number>;
  let errors = "";
  const io = { out: (_text: string) => {}, err: (text: string) => { errors += text; } };
  expect(await run(["control", "migrate", "apply", "--manifest", manifest, "--cohort", "one", "--confirm", digest], io,
    { ledgerUpgrade: ports })).toBe(0);
  expect(calls).toEqual([{ files: [checked], confirmedHub: hub }]);
  calls.length = 0;
  expect(await run(["control", "migrate", "apply", "--manifest", manifest, "--cohort", "one", "--confirm", "b".repeat(64)], io,
    { ledgerUpgrade: ports })).not.toBe(0);
  expect(await run(["control", "migrate", "apply", "--manifest", manifest, "--cohort", "one"], io,
    { ledgerUpgrade: ports })).not.toBe(0);
  const mismatch = { ...ports, confirm: (bundle: unknown, cohort: string, confirmation: string) =>
    ({ ...ports.confirm(bundle, cohort, confirmation), manifestHub: "22222222-2222-4222-8222-222222222222" }) };
  expect(await run(["control", "migrate", "apply", "--manifest", manifest, "--cohort", "one", "--confirm", digest], io,
    { ledgerUpgrade: mismatch })).not.toBe(0);
  expect(calls).toEqual([]);
  expect(errors.length).toBeGreaterThan(0);
});

it("collects and resolves offline evidence without replacing an output", async () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "upgrade-cli-evidence-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "sources.json"), manifest = join(root, "manifest.json"), resolved = join(root, "resolved.json");
  writeFileSync(source, JSON.stringify({ machine: hub }), { mode: 0o600 });
  const collected = { version: 1, cohort: "one", machine: hub }, digest = "a".repeat(64);
  const choices: unknown[] = [];
  const ports = {
    confirm: () => { throw new Error("not used"); },
    apply: () => { throw new Error("not used"); },
    collect: (input: unknown, cohort: string) => {
      expect(input).toEqual({ machine: hub }); expect(cohort).toBe("one"); return collected;
    },
    inspect: (bundle: unknown) => ({ digest, bundle }),
    resolve: (bundle: unknown, choice: unknown) => { choices.push(choice); return { bundle, choice }; },
  };
  const run = main as (argv: readonly string[], io: { out(text: string): void; err(text: string): void },
    options: { ledgerUpgrade: typeof ports }) => Promise<number>;
  let output = "";
  const io = { out: (text: string) => { output += text; }, err: (_text: string) => {} };
  const collect = ["control", "migrate", "collect", "--cohort", "one", "--sources", source, "--out", manifest];
  expect(await run(collect, io, { ledgerUpgrade: ports })).toBe(0);
  expect(JSON.parse(readFileSync(manifest, "utf8"))).toEqual(collected);
  expect(await run(collect, io, { ledgerUpgrade: ports })).not.toBe(0);
  expect(JSON.parse(readFileSync(manifest, "utf8"))).toEqual(collected);
  expect(await run(["control", "migrate", "inspect", "--manifest", manifest], io, { ledgerUpgrade: ports })).toBe(0);
  expect(output).toContain(digest);
  const args = ["control", "migrate", "resolve", "--manifest", manifest, "--session", "child", "--store", "worktree:r:w",
    "--root", "parent", "--disposition", "convert", "--home", hub, "--out", resolved];
  expect(await run(args, io, { ledgerUpgrade: ports })).toBe(0);
  expect(choices).toEqual([{ session: "child", store: "worktree:r:w", root: "parent", disposition: "convert", home: hub }]);
  expect(JSON.parse(readFileSync(resolved, "utf8"))).toEqual({ bundle: collected, choice: choices[0] });
  expect(await run(args, io, { ledgerUpgrade: ports })).not.toBe(0);
  const link = join(root, "link.json"); symlinkSync(source, link);
  expect(await run(["control", "migrate", "collect", "--cohort", "one", "--sources", source, "--out", link], io,
    { ledgerUpgrade: ports })).not.toBe(0);
  expect(JSON.parse(readFileSync(source, "utf8"))).toEqual({ machine: hub });
});

it("reinspects every confirmed input before backing up or changing the first", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "upgrade-all-before-write-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  claimMachineIdentity(root, hub);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role: "hub",
    machineId: hub, hubMachineId: hub, coreUnit: "fixture.service" }), { mode: 0o600 });
  const files = [join(root, "one.db"), join(root, "two.db")];
  for (const file of files) {
    const db = openDb(file);
    try { db.exec(V13.worktree); db.raw.pragma("user_version = 13"); } finally { db.close(); }
  }
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile[] = files.map(file => {
    const found = inspectLegacyFile(file, "worktree", { scratchRoot: scratch });
    if (found.kind !== "present") throw new Error("Missing legacy fixture");
    return { globalRoot: root, machine: hub, release: digest, manifest: digest, generation: digest,
      roots: [], dispositions: [], homes: [], plan: null, inventory: found.inventory };
  });
  const api = upgrade as typeof upgrade & {
    preflightConfirmedLocal?: (files: readonly CheckedFile[], hub: MachineId) => { generation: Sha; hub: MachineId };
  };
  expect(api.preflightConfirmedLocal?.([checked[0]], hub)).toEqual({ generation: digest, hub });
  const other = openDb(files[1], { fileMustExist: true });
  try { other.exec("INSERT INTO sessions(id,started_at) VALUES ('changed',1)"); } finally { other.close(); }
  const before = readFileSync(files[0]);
  expect(() => (upgrade.upgradeLocal as (files: readonly CheckedFile[], hub: MachineId) => void)(checked, hub))
    .toThrow(/confirmed input changed/i);
  expect(readFileSync(files[0])).toEqual(before);
  expect(existsSync(join(root, "roam", "backups"))).toBe(false);
  const first = openDbReadOnly(files[0])!;
  try {
    expect(first.pragma("user_version")).toBe(13);
    expect(first.prepare("SELECT 1 FROM sqlite_master WHERE name='roam_ledger_upgrade'").get()).toBeUndefined();
  } finally { first.close(); }
});

it("backs up the exact confirmed logical source without changing it", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "upgrade-backup-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  claimMachineIdentity(root, hub);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role: "hub",
    machineId: hub, hubMachineId: hub, coreUnit: "fixture.service" }), { mode: 0o600 });
  const file = join(root, "old.db"), source = openDb(file);
  try { source.exec(V13.worktree); source.raw.pragma("user_version = 13");
    source.exec("INSERT INTO sessions(id,started_at) VALUES ('source',1)"); } finally { source.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch });
  if (observed.kind !== "present") throw new Error("Missing legacy fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine: hub, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const before = readFileSync(file);
  const api = upgrade as typeof upgrade & { prepareConfirmedBackups?: (files: readonly CheckedFile[], hub: MachineId) =>
    readonly { file: CheckedFile; path: string; sha256: Sha }[] };
  const backups = api.prepareConfirmedBackups?.([checked], hub);
  expect(backups).toHaveLength(1);
  expect(backups?.[0].file).toBe(checked);
  expect(backups?.[0].sha256).toBe(createHash("sha256").update(readFileSync(backups![0].path)).digest("hex"));
  expect(readFileSync(file)).toEqual(before);
  const backup = openDbReadOnly(backups![0].path)!;
  try {
    expect(backup.pragma("user_version")).toBe(13);
    expect(backup.prepare("SELECT id FROM sessions").pluck().all()).toEqual(["source"]);
  } finally { backup.close(); }
});

it("does not switch a confirmed source out of its original journal mode", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "upgrade-delete-journal-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  claimMachineIdentity(root, hub);
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role: "hub",
    machineId: hub, hubMachineId: hub, coreUnit: "fixture.service" }), { mode: 0o600 });
  const file = join(root, "old.db"), source = new Database(file);
  try { source.exec(V13.worktree); source.pragma("user_version = 13"); } finally { source.close(); }
  const observed = inspectLegacyFile(file, "worktree", { scratchRoot: scratch });
  if (observed.kind !== "present") throw new Error("Missing legacy fixture");
  const digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: root, machine: hub, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: observed.inventory };
  const before = readFileSync(file);
  expect(() => upgrade.prepareConfirmedBackups([checked], hub)).toThrow(/not already in WAL mode/i);
  expect(readFileSync(file)).toEqual(before);
  expect(existsSync(join(root, "roam", "backups"))).toBe(false);
});

it("requires the confirmed hub to match the local configuration before apply", () => {
  const box = "22222222-2222-4222-8222-222222222222", digest = "a".repeat(64) as Sha;
  const checked: CheckedFile = { globalRoot: "/fixture/global", machine: box, release: digest, manifest: digest,
    generation: digest, roots: [], dispositions: [], homes: [], plan: null,
    inventory: { version: 14, scope: "worktree", machine: box, stream: "stream", storeKey: "worktree:repo:box",
      nativeProject: null, head: 0, digest, schema: [], tables: {}, file: { path: "/fixture/global/project.db",
        dev: "1", ino: "2", birthtimeNs: null, instance: digest, sha256: digest } } };
  const api = upgrade as typeof upgrade & {
    confirmedLocalBinding?: (files: readonly CheckedFile[], manifestHub: MachineId | undefined,
      config: (root: string) => { machineId: MachineId; hubMachineId: MachineId } | undefined) => { generation: Sha; hub: MachineId };
  };
  const configForBox = (root: string) => root === checked.globalRoot ? { machineId: box, hubMachineId: hub } : undefined;
  expect(api.confirmedLocalBinding?.([checked], hub, configForBox)).toEqual({ generation: digest, hub });
  expect(() => api.confirmedLocalBinding?.([checked], undefined, configForBox)).toThrow();
  expect(() => api.confirmedLocalBinding?.([checked], box, configForBox)).toThrow();
  expect(() => api.confirmedLocalBinding?.([checked], hub, () => undefined)).toThrow();
  expect(() => api.confirmedLocalBinding?.([{ ...checked, machine: hub }], hub, configForBox)).toThrow();
  expect(() => api.confirmedLocalBinding?.([checked, { ...checked, generation: "b".repeat(64) as Sha }], hub, configForBox)).toThrow();
});

it("saves the checked hub binding in the store transaction only after agreement", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "upgrade-confirmed-binding-"));
  const db = openDb(join(root, "project.db"));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const box = "22222222-2222-4222-8222-222222222222", digest = "a".repeat(64) as Sha;
  migrate(db, "worktree", { machineId: box, globalRoot: root });
  const key = "worktree:repo:box" as const;
  db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
  const initial = readUpgrade(db), file = scopedFileIdentity(db.raw.name);
  const store = { ...initial, kind: "upgrade", key, release: digest, manifest: digest, backup: digest,
    inventory: digest, roots: digest, cut: null, dispositions: [] };
  const setStore = () => db.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?")
    .run(canonicalScopedJson(store), '["store"]');
  setStore();
  const checked: CheckedFile = { globalRoot: root, machine: box, release: digest, manifest: digest, generation: digest,
    roots: [], dispositions: [], homes: [], plan: null, inventory: { version: 14, scope: "worktree", machine: box,
      stream: initial.stream, storeKey: key, nativeProject: null, head: 0, digest, schema: [], tables: {}, file: { ...file, sha256: digest } } };
  const api = upgrade as typeof upgrade & {
    installConfirmedBinding?: (db: Db, files: readonly CheckedFile[], manifestHub: MachineId | undefined,
      config: (root: string) => { machineId: MachineId; hubMachineId: MachineId } | undefined) => void;
  };
  const local = () => ({ machineId: box, hubMachineId: hub });
  const apply = (confirmedHub: MachineId | undefined, readConfig = local) =>
    db.raw.transaction(() => api.installConfirmedBinding?.(db, [checked], confirmedHub, readConfig)).immediate();
  apply(hub);
  expect(readBinding(db)).toEqual({ generation: digest, hub });
  setStore();
  const before = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]');
  expect(() => apply(box)).toThrow();
  expect(db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]')).toEqual(before);
  expect(() => apply(undefined)).toThrow();
  expect(db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").get('["store"]')).toEqual(before);
});

it("refuses a replaced cached file and keeps an unrelated store usable", () => {
  const global = createReplica("global", hub);
  const stores = createStorePort(config, global.db);
  onTestFinished(() => { stores.close(); global.close(); });
  const key = "worktree:fixture:one" as const, other = "worktree:fixture:two" as const;
  const original = stores.openStore(key).db;
  expect(stores.openStore(key).db).toBe(original);
  stores.openStore(other);
  const stream = original.prepare("SELECT stream_id FROM roam_meta WHERE id=1").get();
  const file = original.raw.name, copy = join(dirname(file), "replacement.db");
  original.prepare("VACUUM INTO ?").run(copy);
  const replacement = openDbReadOnly(copy);
  expect(replacement?.prepare("SELECT stream_id FROM roam_meta WHERE id=1").get()).toEqual(stream);
  replacement?.close();
  renameSync(copy, file);
  expect(() => stores.openStore(key)).toThrow();
  expect(() => stores.openStore(other)).not.toThrow();
});

it("checks a global file before publishing its role on startup", () => {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const roots: string[] = [];
  let started: ReturnType<typeof openLocalCore> | undefined, unsafe: ReturnType<typeof openLocalCore> | undefined;
  onTestFinished(() => { started?.close(); unsafe?.close(); for (const root of roots) rmSync(root, { recursive: true, force: true }); });
  const fixture = () => {
    const root = realpathSync(mkdtempSync(join(scratch, "upgrade-core-"))); roots.push(root);
    claimMachineIdentity(root, hub);
    writeFileSync(join(root, "roam", "config.json"), JSON.stringify({ enabled: false, peers: [], role: "hub",
      machineId: hub, hubMachineId: hub, coreUnit: "fixture.service" }), { mode: 0o600 });
    const db = openDb(join(root, "spider.db"));
    try { migrate(db, "global", { globalRoot: root, machineId: hub }); db.exec("UPDATE roam_meta SET store_key='global'"); }
    finally { db.close(); }
    return root;
  };
  const healthy = fixture();
  started = openLocalCore(healthy);
  expect(readLocal(started.db, "machine-role", "local")).toMatchObject({ role: "hub" });
  started.close(); started = undefined;
  const pending = fixture(), pendingFile = join(pending, "spider.db"), pendingDb = openDb(pendingFile);
  try {
    const digest = "a".repeat(64), initial = readUpgrade(pendingDb);
    const proof = { ...initial, kind: "upgrade", key: "global", release: digest, manifest: digest, backup: digest,
      inventory: digest, roots: digest, cut: null, dispositions: [], binding: { generation: digest, hub } };
    pendingDb.prepare("UPDATE roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(proof), '["store"]');
  } finally { pendingDb.close(); }
  const pendingPortDb = openDb(pendingFile);
  try { expect(() => createStorePort(config, pendingPortDb)).toThrow(); }
  finally { pendingPortDb.close(); }
  expect(() => { unsafe = openLocalCore(pending); }).toThrow();
  const pendingView = openDbReadOnly(pendingFile)!;
  try { expect(readLocal(pendingView, "machine-role", "local")).toBeUndefined(); }
  finally { pendingView.close(); }
  const replaced = fixture(), file = join(replaced, "spider.db"), copy = join(replaced, "copy.db");
  copyFileSync(file, copy); renameSync(copy, file);
  expect(() => { unsafe = openLocalCore(replaced); }).toThrow();
  const observed = openDbReadOnly(file)!;
  try { expect(readLocal(observed, "machine-role", "local")).toBeUndefined(); }
  finally { observed.close(); }
});

it("does not create a replacement for a missing planned store", () => {
  const global = createReplica("global", hub);
  const key = "worktree:fixture:missing" as const, other = "worktree:fixture:new" as const;
  const digest = "a".repeat(64) as Sha;
  const plan: Plan = { digest, hub, holders: [{ key, machine: hub, instance: digest, stream: "pinned-stream" }] };
  global.db.raw.transaction(() => putPlan(global.db, plan)).immediate();
  const stores = createStorePort(config, global.db);
  onTestFinished(() => { stores.close(); global.close(); });
  const file = replicaPath(global.db, key);
  expect(existsSync(file)).toBe(false);
  expect(() => stores.openStore(key)).toThrow();
  expect(existsSync(file)).toBe(false);
  expect(() => stores.openStore(other)).not.toThrow();
});

it("carries each checked hub cut including zero into the matching box transaction", () => {
  const box = "22222222-2222-4222-8222-222222222222", digest = evidenceDigest("joined");
  const files = [hub, box].flatMap(machine => (["global", "worktree"] as const).map(scope => {
    const { db, root } = legacyReplica(scope, machine);
    db.exec("UPDATE roam_meta SET capture_enabled=1");
    const path = db.raw.name;
    db.close();
    const observed = inspectLegacyFile(path, scope);
    if (observed.kind !== "present") throw new Error("Expected fixture inventory");
    return { machine, globalRoot: root, inventory: observed.inventory };
  }));
  const pins = files.map(({ machine, inventory }) => ({ machine, instance: inventory.file.instance,
    key: inventory.storeKey!, stream: inventory.stream! }));
  const selected = checkedCut(files, { hub, release: digest, generation: digest, limit: 65536, writers: [hub, box],
    observed: [hub, box], pins, owners: [], missing: [], operations: [], backup: [], placements: [] }, digest, []);
  for (const file of selected.filter(f => f.machine === box)) {
    const db = openDb(file.inventory.file.path, { fileMustExist: true });
    try {
      const bind = (target: Db, candidate: CheckedFile) => upgrade.installConfirmedBinding(target, [candidate], hub,
        () => ({ machineId: box, hubMachineId: hub }));
      migrate(db, file.inventory.scope, { machineId: box, globalRoot: file.globalRoot }, { upgrade: file,
        installUpgrade(target) {
          installCheckedProof(target, file, digest);
          expect(() => bind(target, structuredClone(file))).toThrow();
          expect(readBinding(target)).toBeUndefined();
          bind(target, file);
        } });
      const pin = pins.find(p => p.key === file.inventory.storeKey && p.machine === hub);
      expect(readBinding(db)).toEqual({ hub, generation: digest, hubCut: { ...pin, through: 0, digest: evidenceDigest([]) } });
      migrate(db, file.inventory.scope, { machineId: box, globalRoot: file.globalRoot });
    } finally { db.close(); }
  }
});
