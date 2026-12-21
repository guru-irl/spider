import { assignStoreKey, ledgerProjects } from "./ledger-seed";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, type Dirent } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertTestDbPath, openDb, openDbReadOnly, type Db } from "../db";
import { migrate, SCHEMA_VERSION } from "../migrate";
import { gitCommonDir } from "../native-paths";
import { readLocalRoamMachineRole, type ProjectInfo } from "../registry";
import { mappingRedirect, openRoamPathReadOnly, openRoamStoreReadOnly, pendingSnapshotMessage, roamStorePath, type RoamCatalogSource } from "./reads";
import { localEntries, readLocal, writeLocal } from "./local-state";
import { commandEnv } from "../command-env";
import { applyMappingBatch, CursorMismatchError, FENCE_MACHINE, FENCE_STREAM, FENCE_TARGET, fenceReplicaForMapping, type MappingFenceTarget } from "./apply";
import { inspectStoreIdentity, validateRoamLayout } from "./layout";
import { compareHlc } from "./hlc";
import { catalogReplica, replicaPath } from "./catalog";
import { isRoamUuid, storeScope, validateBatch } from "./codec";
import { createReplicaEffects } from "./effects";
import { createExportPolicy } from "./event-policy";
import { exportBatch } from "./export";
import { canonicalOrigin, repoIdentity } from "./identity";
import { readRoamMachineRole } from "./machine-role";
import { associateFolder, isPrivateStorePath, linkVerifiedStore, matchesSavedInodeAtSamePath, openLinkedStore, readStoreLink, verifyAssociatedFolder, verifyStoreLink, withStoreLinkFence, type StoreLink } from "./store-links";
import { enforcePrivateSqliteMode, reserveSqliteFile } from "./sqlite-file";
import { canonicalScopedJson, scopedFileIdentity } from "./scoped-prefix";
import { assertPlannedStore, assertStoreMayCreate, bindNewPrivateStore, readUpgrade } from "./upgrade-state";
import type { Home, MachineId, Scope, StoreKey } from "./types";

interface Intent { kind: string; identity: string; target_path: string; store_key: StoreKey; command_json: string | null; attempt_id?: string }
interface Version { entity: string; row_key: string; change_id: string; hlc_ms: number; hlc_count: number; origin_machine: string; origin_stream: string; deleted: number }

const intentKey = (kind: string, identity: string) => JSON.stringify([kind, identity]);

function localHome(db: Db, sessionId: string): Home | null {
  const row = db.prepare("SELECT machine_id,epoch,move_id,updated_at FROM session_homes WHERE session_id = ?")
    .get(sessionId) as { machine_id: string; epoch: number; move_id: string | null; updated_at: number } | undefined;
  return row?.machine_id ? { sessionId, machineId: row.machine_id, epoch: row.epoch, moveId: row.move_id, updatedAt: row.updated_at } : null;
}

function exists(file: string): boolean {
  try { lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function guardMappingFile(globalDb: Db, file: string, key: StoreKey): void {
  if (!exists(file)) { assertStoreMayCreate(globalDb, key); return; }
  const snapshot = openDbReadOnly(file);
  if (!snapshot) throw new Error("Mapping destination disappeared");
  try {
    if (Number(snapshot.pragma("user_version")) === SCHEMA_VERSION) assertPlannedStore(globalDb, key, snapshot);
    else assertStoreMayCreate(globalDb, key);
  } finally { snapshot.close(); }
}

function openTarget(globalDb: Db, file: string, scope: Scope, key: StoreKey, assignKey = false): Db {
  guardMappingFile(globalDb, file, key);
  const directory = dirname(file);
  assertTestDbPath(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(directory) !== directory ||
    typeof process.getuid === "function" && parent.uid !== process.getuid()) throw new Error("Unsafe mapping destination");
  chmodSync(directory, 0o700);
  const policy = { unsafe: () => new Error("Unsafe mapping destination") };
  enforcePrivateSqliteMode(file, reserveSqliteFile(file, policy), policy);
  const machine = (globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id = 1").get() as { machine_id: string }).machine_id;
  const db = openDb(file);
  try {
    migrate(db, scope, { machineId: machine, globalRoot: dirname(globalDb.raw.name) });
    const meta = db.prepare("SELECT store_key FROM roam_meta WHERE id = 1").get() as { store_key: string | null };
    if (meta.store_key !== null && meta.store_key !== key) throw new Error("Mapping destination belongs to another store");
    if (assignKey && meta.store_key === null) assignStoreKey(db, key);
    assertPlannedStore(globalDb, key, db);
    return db;
  } catch (error) { db.close(); throw error; }
}

function validateTarget(db: Db, globalDb: Db, scope: Scope, key: StoreKey): void {
  const machine = (globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: string }).machine_id;
  const meta = db.prepare("SELECT machine_id,store_key,roamable,problem,importing FROM roam_meta WHERE id=1").get() as
    { machine_id: string; store_key: string | null; roamable: number; problem: string | null; importing: number } | undefined;
  if (!meta || meta.machine_id !== machine || meta.roamable !== 1 || meta.problem !== null || meta.importing !== 0)
    throw new Error("Mapping destination store is not ready for roaming");
  if (meta.store_key !== null && meta.store_key !== key) throw new Error("Mapping destination belongs to another store");
  // A resumed import may already contain the incoming project's rows.
  if (scope === "worktree" && meta.store_key === null && ledgerProjects(db).some(project => project !== key))
    throw new Error("Mapping destination contains native Ledger work; choose another checkout");
  const layout = validateRoamLayout(db, scope, "inspect");
  if (!layout.captureSafe) throw new Error(`Mapping destination is not roamable: ${layout.diagnostic ?? "invalid layout"}`);
}

function checkExistingStore(file: string): void {
  assertTestDbPath(file);
  const directory = dirname(file), parent = lstatSync(directory), target = lstatSync(file);
  if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(directory) !== directory ||
      !target.isFile() || target.isSymbolicLink() ||
      typeof process.getuid === "function" && (parent.uid !== process.getuid() || target.uid !== process.getuid()))
    throw new Error("Unsafe mapping destination");
}

function preflightTarget(globalDb: Db, file: string, scope: Scope, key: StoreKey, create: boolean): void {
  if (exists(file)) {
    checkExistingStore(file);
    const snapshot = openDbReadOnly(file)!;
    try {
      const version = Number(snapshot.pragma("user_version"));
      if (version > SCHEMA_VERSION) throw new Error(`Cannot open future core schema ${version}`);
      if (version === SCHEMA_VERSION) { validateTarget(snapshot, globalDb, scope, key); return; }
    } finally { snapshot.close(); }
  } else if (!create) return;
  const target = openTarget(globalDb, file, scope, key);
  try { validateTarget(target, globalDb, scope, key); }
  finally { target.close(); }
}

function requirePending(globalDb: Db, expected: Intent, targetFile: string): boolean {
  const pending = readLocal<Intent>(globalDb, "mapping-intent", intentKey(expected.kind, expected.identity));
  if (!pending) {
    if (mappingRedirect(globalDb, expected.store_key) === targetFile && mappingPublished(globalDb, expected.store_key)) return false;
    throw new Error("Pending mapping disappeared or changed");
  }
  if (pending.target_path !== expected.target_path || pending.store_key !== expected.store_key || pending.command_json !== expected.command_json ||
      pending.attempt_id !== expected.attempt_id) throw new Error("Pending mapping disappeared or changed");
  return true;
}

async function merge(globalDb: Db, key: StoreKey, destination: string, scope: Scope, intent: Intent): Promise<boolean> {
  const sourceFile = replicaPath(globalDb, key);
  if (!exists(sourceFile)) {
    if (!exists(destination)) return false;
    const snapshot = openDbReadOnly(destination)!;
    let assigned: boolean;
    try { assigned = (snapshot.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: string | null }).store_key !== null; }
    finally { snapshot.close(); }
    if (assigned) return false;
    // An empty replica carries the fence locator when a target needs an identity.
    const empty = openTarget(globalDb, sourceFile, scope, key, true);
    empty.close();
  }
  const source = openTarget(globalDb, sourceFile, scope, key, true);
  let target: Db | undefined;
  try {
    target = openTarget(globalDb, destination, scope, key);
    validateTarget(target, globalDb, scope, key);
    const pending = globalDb.raw.transaction(() => {
      if (!requirePending(globalDb, intent, destination)) return false;
      const meta = target!.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: string | null };
      const targetStat = statSync(destination, { bigint: true });
      fenceReplicaForMapping(source, key, { file: destination, device: String(targetStat.dev), inode: String(targetStat.ino), clearOnCancel: meta.store_key === null });
      return true;
    }).immediate();
    if (!pending) return false;
    const meta = source.prepare("SELECT machine_id,stream_id FROM roam_meta WHERE id = 1").get() as { machine_id: string; stream_id: string };
    const hubMachine = (globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id = 1").get() as { machine_id: string }).machine_id;
    const effects = createReplicaEffects(() => {});
    const policy = createExportPolicy((_path, origin) => ({ machineId: origin, reference: "unavailable" }));
    for (;;) {
      const cursor = target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?")
        .get(meta.machine_id, meta.stream_id) as { last_seq: number } | undefined;
      const artifact = await exportBatch(source, { after: cursor?.last_seq ?? 0, targetBytes: 4 * 1024 * 1024, batchId: randomUUID() }, policy);
      if (artifact.header.count === 0) break;
      const now = Date.now();
      const valid = await validateBatch(artifact, { storeKey: key, senderMachine: meta.machine_id, senderStream: meta.stream_id, now });
      try { applyMappingBatch(target, valid, { hubMachine, effects, now, sessionHome: id => localHome(globalDb, id) }); }
      catch (error) {
        const advanced = target.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?")
          .get(meta.machine_id, meta.stream_id) as { last_seq: number } | undefined;
        if (error instanceof CursorMismatchError && advanced && advanced.last_seq > artifact.header.after) continue;
        throw error;
      }
    }
    const versions = source.prepare("SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted FROM roam_versions").iterate() as IterableIterator<Version>;
    const find = target.prepare("SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted FROM roam_versions WHERE entity = ? AND row_key = ?");
    const clock = (row: Version) => ({ ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream });
    for (const version of versions) {
      const winner = find.get(version.entity, version.row_key) as Version | undefined;
      if (!winner || winner.change_id !== version.change_id && compareHlc(clock(winner), clock(version)) <= 0) {
        throw new Error(`Replica version not contained for ${version.entity}/${version.row_key}`);
      }
    }
    return true;
  } finally { target?.close(); source.close(); }
}

class MissingRepositoryIdentityError extends Error {}
type RootReader = (path: string) => readonly string[];
interface RepositoryFacts { common: string; fingerprint: string; originKey: string | null; rootKey: string | null }

function readRoots(path: string): readonly string[] {
  const output = execFileSync("git", ["rev-list", "--max-parents=0", "--all"], { cwd: path, env: commandEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  return output ? output.split(/\r?\n/) : [];
}

function repositoryFacts(path: string, roots: RootReader | null): RepositoryFacts | null {
  const common = gitCommonDir(path);
  if (!common) return null;
  let origin: string | null = null;
  try { origin = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: path, env: commandEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }
  catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
  const originKey = origin && canonicalOrigin(origin) ? repoIdentity({ origin, roots: [] }) : null;
  const stat = statSync(common);
  const fingerprint = JSON.stringify([String(stat.dev), String(stat.ino), originKey]);
  const values = roots ? roots(path) : [];
  return { common, fingerprint, originKey, rootKey: values.length ? repoIdentity({ origin: null, roots: values }) : null };
}

function cacheInitialFacts(globalDb: Db, facts: RepositoryFacts): RepositoryFacts {
  return globalDb.raw.transaction(() => {
    const existing = readLocal<RepositoryFacts>(globalDb, "repository-cache", facts.common);
    if (existing && existing.fingerprint !== facts.fingerprint) throw new Error("Repository changed and requires an explicit map");
    if (existing) return existing;
    writeLocal(globalDb, "repository-cache", facts.common, facts);
    return facts;
  }).immediate();
}

export function resolveRepositoryKey(globalDb: Db, path: string, options?: { readRoots?: RootReader }): string {
  const absolute = realpathSync(path);
  const rows = globalDb.prepare("SELECT repo_key,path,origin_fingerprint,root_fingerprint FROM roam_repo_maps").all() as Array<{ repo_key: string; path: string; origin_fingerprint: string | null; root_fingerprint: string | null }>;
  const facts = repositoryFacts(absolute, null);
  const mapped = rows.find(row => row.path === absolute || facts && gitCommonDir(row.path) === facts.common);
  if (!facts) {
    if (mapped?.path === absolute) return mapped.repo_key;
    throw new MissingRepositoryIdentityError("Non-Git repositories require an explicit map");
  }
  const cached = readLocal<RepositoryFacts>(globalDb, "repository-cache", facts.common);
  if (cached && cached.fingerprint !== facts.fingerprint || mapped?.origin_fingerprint && mapped.origin_fingerprint !== facts.fingerprint) {
    throw new Error("Repository changed and requires an explicit map");
  }
  if (mapped) return mapped.repo_key;
  if (facts.originKey) return (cached ?? cacheInitialFacts(globalDb, facts)).originKey!;
  if (cached?.rootKey) return cached.rootKey;
  const rootKey = repositoryFacts(absolute, options?.readRoots ?? readRoots)?.rootKey;
  if (!rootKey) throw new MissingRepositoryIdentityError("An unborn repository requires an explicit key");
  const saved = cacheInitialFacts(globalDb, { ...facts, rootKey });
  if (!saved.rootKey) throw new MissingRepositoryIdentityError("An unborn repository requires an explicit key");
  return saved.rootKey;
}

export function discoverRepository(globalDb: Db, repoKey: string, roots: readonly string[]): string | null {
  const matches = new Set<string>();
  let visited = 0;
  const visit = (directory: string) => {
    if (++visited > 10000) throw new Error("Repository discovery exceeded its limit");
    const entries = readdirSync(directory, { withFileTypes: true });
    if (entries.some(entry => entry.name === ".git" && (entry.isFile() || entry.isDirectory()))) {
      try { if (resolveRepositoryKey(globalDb, directory) === repoKey) matches.add(directory); }
      catch (error) { if (!(error instanceof MissingRepositoryIdentityError)) throw error; }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === ".git" || entry.name === ".spider" || entry.name === "node_modules") continue;
      visit(join(directory, entry.name));
    }
  };
  for (const root of roots) {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe discovery root");
    visit(realpathSync(root));
  }
  if (matches.size > 1) throw new Error("Ambiguous repository discovery");
  return matches.values().next().value ?? null;
}

function stampTarget(globalDb: Db, intent: Intent, file: string, scope: Scope): void {
  // Hold the global writer lock only to serialize cancellation with this target commit.
  globalDb.raw.transaction(() => {
    if (!requirePending(globalDb, intent, file)) return;
    checkExistingStore(file);
    const source = openDbReadOnly(replicaPath(globalDb, intent.store_key));
    if (!source) throw new Error("Mapping fence replica disappeared");
    try {
      const hint = readLocal<MappingFenceTarget>(source, FENCE_TARGET, intent.store_key);
      const stat = statSync(file, { bigint: true });
      if (!hint || hint.file !== file || hint.device !== String(stat.dev) || hint.inode !== String(stat.ino))
        throw new Error("Changed mapping fence target");
    } finally { source.close(); }
    const target = openDb(file, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
    try {
      target.raw.transaction(() => {
        validateTarget(target, globalDb, scope, intent.store_key);
        assignStoreKey(target, intent.store_key);
      }).immediate();
    } finally { target.close(); }
  }).immediate();
}

function catalogMapped(globalDb: Db, key: StoreKey): void {
  if (!key.startsWith("worktree:")) return;
  const db = openRoamStoreReadOnly(globalDb, key);
  if (!db) return;
  try { catalogReplica(globalDb, key, db); } finally { db.close(); }
}

async function map(globalDb: Db, input: { kind: "repo" | "workspace"; identity: string; key: StoreKey; path: string; command: string | null; repoKey: string; workspaceId?: string; facts?: RepositoryFacts | null }): Promise<void> {
  if (lstatSync(input.path).isSymbolicLink()) throw new Error("Unsafe mapping destination");
  const path = realpathSync(input.path);
  const scope = input.kind === "workspace" ? "worktree" : "repo";
  const common = input.kind === "repo" ? gitCommonDir(path) : undefined;
  const targetFile = input.kind === "workspace" ? join(path, ".spider", "project.db")
    : join(common ? join(common, "spider") : join(path, ".spider"), "repo.db");
  guardMappingFile(globalDb, targetFile, input.key);
  const requested: Intent = { kind: input.kind, identity: input.identity, target_path: path, store_key: input.key, command_json: input.command, attempt_id: randomUUID() };
  cleanupOrphanForKey(globalDb, input.key);
  const current = globalDb.raw.transaction(() => {
    if (readStoreLink(globalDb, input.key)) throw new Error("Store key already has a verified link");
    const snapshot = input.kind === "repo" ? readLocal<Intent>(globalDb, "mapping-intent", intentKey("repo-file", input.identity)) : undefined;
    if (snapshot) throw new Error(pendingSnapshotMessage({ key: input.key, targetPath: snapshot.target_path }));
    const pending = readLocal<Intent>(globalDb, "mapping-intent", intentKey(input.kind, input.identity));
    if (pending && (pending.target_path !== path || pending.store_key !== input.key || pending.command_json !== input.command)) {
      throw new Error("Conflicting pending mapping");
    }
    const existing = input.kind === "repo"
      ? globalDb.prepare("SELECT path FROM roam_repo_maps WHERE repo_key = ?").get(input.repoKey) as { path: string } | undefined
      : globalDb.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key = ? AND workspace_id = ?").get(input.repoKey, input.workspaceId) as { path: string } | undefined;
    if (!pending && existing?.path === path) {
      if (input.kind === "repo") {
        globalDb.prepare("UPDATE roam_repo_maps SET root_fingerprint = ?, origin_fingerprint = ?, worktree_command_json = ? WHERE repo_key = ? AND (root_fingerprint IS NOT ? OR origin_fingerprint IS NOT ? OR worktree_command_json IS NOT ?)")
          .run(input.facts?.rootKey ?? null, input.facts?.fingerprint ?? null, input.command, input.repoKey, input.facts?.rootKey ?? null, input.facts?.fingerprint ?? null, input.command);
        if (input.facts) writeLocal(globalDb, "repository-cache", input.facts.common, input.facts);
      }
      return { complete: true } as const;
    }
    if (existing && existing.path !== path) throw new Error("Mapping already exists at another path");
    const occupying = input.kind === "workspace"
      ? globalDb.prepare("SELECT 1 FROM roam_workspace_maps WHERE path = ?").get(path)
      : input.facts && (globalDb.prepare("SELECT path FROM roam_repo_maps WHERE repo_key != ?").all(input.repoKey) as Array<{ path: string }>).some(row => gitCommonDir(row.path) === input.facts!.common);
    const pendingConflict = localEntries<Intent>(globalDb, "mapping-intent").some(row => row.value?.kind === input.kind && typeof row.value.target_path === "string" && row.key !== intentKey(input.kind, input.identity) &&
      (row.value.target_path === path || input.kind === "repo" && input.facts && gitCommonDir(row.value.target_path) === input.facts.common));
    if (occupying || pendingConflict) throw new Error("Checkout is already mapped");
    // Check an existing target, or prepare a new one if there is a replica to merge,
    // before recording the intent or installing the durable source fence.
    preflightTarget(globalDb, targetFile, scope, input.key, exists(replicaPath(globalDb, input.key)));
    if (pending?.attempt_id !== undefined && (typeof pending.attempt_id !== "string" || !pending.attempt_id)) throw new Error("Invalid pending mapping attempt");
    const intent = pending ? { ...pending, attempt_id: pending.attempt_id ?? randomUUID() } : requested;
    if (!pending || pending.attempt_id === undefined) writeLocal(globalDb, "mapping-intent", intentKey(input.kind, input.identity), intent);
    return { complete: false, intent } as const;
  }).immediate();
  if (current.complete) { catalogMapped(globalDb, input.key); return; }
  const intent = current.intent;
  const merged = await merge(globalDb, input.key, targetFile, scope, intent);
  if (merged) stampTarget(globalDb, intent, targetFile, scope);
  preflightTarget(globalDb, targetFile, scope, input.key, false);
  globalDb.raw.transaction(() => {
    const pending = readLocal<Intent>(globalDb, "mapping-intent", intentKey(input.kind, input.identity));
    if (!pending) {
      const existing = input.kind === "repo"
        ? globalDb.prepare("SELECT path FROM roam_repo_maps WHERE repo_key = ?").get(input.repoKey) as { path: string } | undefined
        : globalDb.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key = ? AND workspace_id = ?").get(input.repoKey, input.workspaceId) as { path: string } | undefined;
      const redirect = mappingRedirect(globalDb, input.key);
      if (existing?.path === path && redirect === targetFile) return;
      throw new Error("Pending mapping disappeared before publication");
    }
    if (pending.target_path !== path || pending.store_key !== input.key || pending.command_json !== input.command || pending.attempt_id !== intent.attempt_id)
      throw new Error("Conflicting pending mapping");
    if (input.kind === "repo") {
      globalDb.prepare("INSERT INTO roam_repo_maps(repo_key,path,worktree_command_json,root_fingerprint,origin_fingerprint) VALUES (?, ?, ?, ?, ?)")
        .run(input.repoKey, path, input.command, input.facts?.rootKey ?? null, input.facts?.fingerprint ?? null);
      if (input.facts) writeLocal(globalDb, "repository-cache", input.facts.common, input.facts);
    }
    else globalDb.prepare("INSERT INTO roam_workspace_maps(repo_key,workspace_id,path) VALUES (?, ?, ?)")
      .run(input.repoKey, input.workspaceId, path);
    writeLocal(globalDb, "mapping-redirect", input.key, targetFile);
    writeLocal(globalDb, "mapping-intent", intentKey(input.kind, input.identity), undefined);
    writeLocal(globalDb, "mapping-failure", intentKey(input.kind, input.identity), undefined);
  }).immediate();
  catalogMapped(globalDb, input.key);
}

const REPO_FILE_USAGE = "Pass a repo DB file: spider roam repo map <repo-key> <local-store>.";
export class RepoMapDirectoryError extends Error {
  constructor() { super(REPO_FILE_USAGE); }
}

function fileIdentity(file: string): Pick<StoreLink, "dev" | "ino"> {
  const stat = lstatSync(file, { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function sameFile(a: Pick<StoreLink, "dev" | "ino">, b: Pick<StoreLink, "dev" | "ino">): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

// Compare two observations of the checkout itself strictly, even when the
// saved mapping device may have been renumbered by macOS.
function safeCheckoutIdentity(file: string): Pick<StoreLink, "dev" | "ino"> | undefined {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || typeof process.getuid !== "function" ||
        stat.uid !== BigInt(process.getuid()) || realpathSync(file) !== file) return undefined;
    return { dev: String(stat.dev), ino: String(stat.ino) };
  } catch { return undefined; }
}

function catalogMachineId(catalog: Db): MachineId {
  const machine = catalog.prepare("SELECT machine_id FROM roam_meta WHERE id=1 AND (store_key='global' OR store_key IS NULL)").pluck().get();
  if (!isRoamUuid(machine)) throw new Error("Invalid roaming catalog machine identity");
  return machine;
}

function assertNativePublisher(catalog: Db): void {
  if (readLocalRoamMachineRole() === "box" || readRoamMachineRole(catalog, dirname(catalog.raw.name)) === "box")
    throw new Error("A box cannot publish a native store link");
}

function assertMappingIdle(catalog: Db, key: StoreKey): void {
  const pending = localEntries<Intent>(catalog, "mapping-intent").find(row => row.value?.store_key === key);
  if (pending?.value.kind === "repo-file") throw new Error(pendingSnapshotMessage({ key, targetPath: pending.value.target_path }));
  if (pending) throw new Error(`Pending store mapping for ${key}`);
}

function checkLegacyLocator(catalog: Db, key: StoreKey, file: string, repairing?: true): void {
  assertMappingIdle(catalog, key);
  const selected = repairing ? legacyCutoverLocator(catalog, key) : roamStorePath(catalog, key);
  const privateFile = replicaPath(catalog, key);
  if (selected !== privateFile && selected !== file)
    throw new Error(`Store link conflict: ${key} already has a different locator`);
  if (file !== privateFile && exists(privateFile)) {
    // Only the old mapping protocol may have left a second file, and only its
    // committed redirect plus durable replica fence makes that file inert.
    const before = safeCheckoutIdentity(file);
    const replica = openRoamPathReadOnly(privateFile);
    try {
      if (mappingRedirect(catalog, key) !== file || !replica || !replica.prepare(`SELECT 1 FROM roam_meta WHERE id=1 AND store_key=? AND machine_id=?
          AND EXISTS (SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?)`).get(key, catalogMachineId(catalog), FENCE_MACHINE, FENCE_STREAM))
        throw new Error(`Store link conflict: ${key} already has a different locator`);
      const hint = readLocal<MappingFenceTarget>(replica, FENCE_TARGET, key);
      const target = fileIdentity(file);
      if (!hint || hint.file !== file || hint.inode !== target.ino)
        throw new Error("Changed mapping fence target");
      if (hint.device !== target.dev) {
        const after = safeCheckoutIdentity(file);
        if (typeof hint.device !== "string" || !/^(0|[1-9][0-9]*)$/.test(hint.device) ||
            !before || !after || !sameFile(before, target) || !sameFile(before, after) ||
            !matchesSavedInodeAtSamePath({ dev: hint.device, ino: hint.inode }, target))
          throw new Error("Changed mapping fence target");
      }
    } finally { replica?.close(); }
  }
}

function nativeStoreCandidate(file: string, scope: "repo" | "worktree", machineId: MachineId) {
  const before = fileIdentity(file);
  const db = openRoamPathReadOnly(file);
  if (!db) throw new Error(`Local store file is missing: ${file}`);
  try {
    if (Number(db.pragma("user_version")) !== SCHEMA_VERSION) throw new Error("Unsupported local store schema");
    const meta = inspectStoreIdentity(db, scope, machineId);
    if (!sameFile(before, fileIdentity(file))) throw new Error("Local store file changed while opening");
    return { ...before, ...meta };
  } finally { db.close(); }
}

function publishStore(catalog: Db, file: string, key: StoreKey, storage: StoreLink["storage"], candidate: ReturnType<typeof nativeStoreCandidate>): StoreLink {
  const prior = readStoreLink(catalog, key);
  if (!prior) checkLegacyLocator(catalog, key, file);
  if (candidate.key !== null && candidate.key !== key) throw new Error("Local store belongs to another key");
  if (candidate.key === null) {
    if (prior) throw new Error(`Store link conflict: ${key} already has a different locator or key`);
    const db = openDb(file, { fileMustExist: true, checkpointOnClose: false, maxCoreSchemaVersion: SCHEMA_VERSION });
    try {
      db.raw.transaction(() => {
        const current = inspectStoreIdentity(db, storeScope(key), candidate.machineId);
        if (!sameFile(candidate, fileIdentity(file)) || current.streamId !== candidate.streamId || current.key !== null)
          throw new Error("Local store identity changed before publication");
        assignStoreKey(db, key);
      }).immediate();
    } finally { db.close(); }
  }
  const { machineId, streamId, dev, ino } = candidate;
  const link = { key, file, storage, machineId, streamId, dev, ino };
  linkVerifiedStore(catalog, link);
  return link;
}

function legacyNativeKeys(catalog: Db, project: ProjectInfo): { worktree?: StoreKey; repo?: StoreKey } {
  const redirects = localEntries<string>(catalog, "mapping-redirect");
  const worktrees = catalog.prepare("SELECT repo_key,workspace_id FROM roam_workspace_maps WHERE path=?")
    .all(project.worktreeRoot) as { repo_key: string; workspace_id: string }[];
  const repos = catalog.prepare("SELECT repo_key,path FROM roam_repo_maps ORDER BY repo_key").all() as { repo_key: string; path: string }[];
  const established = (file: string, scope: "repo" | "worktree", mapped: StoreKey[]) => {
    const keys = new Set(mapped);
    for (const row of redirects) if (row.value === file && storeScope(row.key) === scope) keys.add(row.key as StoreKey);
    if (keys.size > 1) throw new Error("Conflicting legacy keys for local store");
    return keys.values().next().value;
  };
  return {
    worktree: established(project.dbPath, "worktree", worktrees.map<StoreKey>(row => `worktree:${row.repo_key}:${row.workspace_id}`)
      .filter(key => roamStorePath(catalog, key) === project.dbPath)),
    repo: established(project.repoDbPath, "repo", repos.filter(row => row.path === project.worktreeRoot ||
      project.gitCommonDir && gitCommonDir(row.path) === project.gitCommonDir).map<StoreKey>(row => `repo:${row.repo_key}`)
      .filter(key => roamStorePath(catalog, key) === project.repoDbPath)),
  };
}

export function ensureNativeStoreLinks(catalog: Db, project: ProjectInfo, machineId: MachineId): { worktree: StoreKey; repo: StoreKey } {
  return withStoreLinkFence(catalog, () => {
    assertNativePublisher(catalog);
    if (project.storage !== "native" || catalogMachineId(catalog) !== machineId ||
        [project.dbPath, project.repoDbPath].some(file => isPrivateStorePath(catalog, file))) throw new Error("Expected a local native project store");
    const repo = nativeStoreCandidate(project.repoDbPath, "repo", machineId);
    const worktree = nativeStoreCandidate(project.dbPath, "worktree", machineId);
    const legacy = legacyNativeKeys(catalog, project);
    const reusedWorktree = worktree.key ?? legacy.worktree;
    if (reusedWorktree && storeScope(reusedWorktree) !== "worktree") throw new Error("Invalid native worktree store key");
    const repoOfWorktree = reusedWorktree && `repo:${reusedWorktree.slice("worktree:".length, reusedWorktree.lastIndexOf(":"))}`;
    const repoKey = (repo.key ?? legacy.repo ?? repoOfWorktree ?? `repo:${randomUUID()}`) as Extract<StoreKey, `repo:${string}`>;
    const worktreeKey = (reusedWorktree ?? `worktree:${repoKey.slice(5)}:${randomUUID()}`) as Extract<StoreKey, `worktree:${string}:${string}`>;
    if (storeScope(repoKey) !== "repo" || repoOfWorktree && repoOfWorktree !== repoKey ||
        legacy.repo && legacy.repo !== repoKey || legacy.worktree && legacy.worktree !== worktreeKey)
      throw new Error("Native project and repo store keys conflict");
    // Reject known conflicts before assigning either DB a new opaque identity.
    checkLegacyLocator(catalog, repoKey, project.repoDbPath);
    checkLegacyLocator(catalog, worktreeKey, project.dbPath);
    const folder = { path: project.worktreeRoot, ...fileIdentity(project.worktreeRoot), gitCommonDir: project.gitCommonDir, worktreeKey, repoKey };
    verifyAssociatedFolder(folder);
    publishStore(catalog, project.repoDbPath, repoKey, "native", repo);
    publishStore(catalog, project.dbPath, worktreeKey, "native", worktree);
    associateFolder(catalog, folder);
    return { worktree: worktreeKey, repo: repoKey };
  });
}

function privateStoreDirectory(catalog: Db): string {
  const root = realpathSync(dirname(catalog.raw.name));
  const directory = join(root, "roam", "stores");
  for (const component of [join(root, "roam"), directory]) {
    try { mkdirSync(component, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(component);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || realpathSync(component) !== component ||
        typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("Unsafe private store directory");
  }
  return directory;
}

export function ensurePrivateStoreLink(catalog: Db, key: StoreKey, machineId: MachineId): StoreLink {
  const scope = storeScope(key);
  if (scope === "global" || catalogMachineId(catalog) !== machineId) throw new Error("Invalid private store identity");
  return withStoreLinkFence(catalog, () => {
    const existing = readStoreLink(catalog, key);
    if (existing) {
      if (existing.storage !== "private") throw new Error(`Store link conflict: ${key} already has a different locator`);
      guardMappingFile(catalog, existing.file, key);
      return verifyStoreLink(catalog, key);
    }
    const file = replicaPath(catalog, key);
    checkLegacyLocator(catalog, key, file);
    if (!exists(file)) assertStoreMayCreate(catalog, key);
    const directory = privateStoreDirectory(catalog);
    if (!exists(file)) {
      const temp = join(directory, `.store-${randomUUID()}.db`);
      closeSync(openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
      try {
        const store = openDb(temp, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
        try {
          migrate(store, scope, { machineId, globalRoot: dirname(catalog.raw.name) });
          // Commit the creation identity on the inode before either name
          // can be observed at the public path. The catalog fence owns it.
          writeLocal(store, "private-publication", key, scopedFileIdentity(temp));
          if (Number(store.pragma("wal_checkpoint(TRUNCATE)")) !== 0) throw new Error("Could not checkpoint private store");
        } finally { store.close(); }
        syncStorePath(temp);
        syncStorePath(directory, true);
        linkSync(temp, file);
      } finally { unlinkSync(temp); }
    }
    const checked = openDb(file, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
    try {
      const previous = readLocal<ReturnType<typeof scopedFileIdentity>>(checked, "private-publication", key);
      if (previous) {
        assertStoreMayCreate(catalog, key);
        const proof = readUpgrade(checked), stat = lstatSync(file);
        if (proof.kind !== "fresh" || proof.machine !== machineId || proof.scope !== scope || proof.instance !== previous.instance ||
            !stat.isFile() || realpathSync(file) !== file) throw new Error("Invalid pending private publication");
        // A crash immediately after linkSync can leave both names. Only
        // finish the unlink of this exact temporary inode in this directory.
        if (stat.nlink === 2 && dirname(previous.path) === directory && /^\.store-[0-9a-f-]+\.db$/.test(basename(previous.path)) &&
            isDeepStrictEqual(scopedFileIdentity(previous.path), previous) && sameFile(fileIdentity(previous.path), fileIdentity(file))) {
          unlinkSync(previous.path);
        }
        checked.raw.transaction(() => {
          bindNewPrivateStore(checked, previous);
          writeLocal(checked, "private-publication", key, undefined);
        }).immediate();
      }
      assertPlannedStore(catalog, key, checked);
    } finally { checked.close(); }
    syncStorePath(file);
    syncStorePath(directory, true);
    return publishStore(catalog, file, key, "private", nativeStoreCandidate(file, scope, machineId));
  });
}

/** Read an old map as migration evidence, not as permission to use its checkout. */
export function legacyCutoverLocator(catalog: Db, key: StoreKey, pending?: Intent, source: RoamCatalogSource = catalog): string {
  const scope = storeScope(key);
  if (scope === "global") throw new Error("Global cannot be a checkout map");
  const split = key.lastIndexOf(":"), repo = scope === "repo" ? key.slice(5) : key.slice(9, split);
  const workspace = key.slice(split + 1);
  const mapped = (scope === "repo"
    ? catalog.prepare("SELECT path FROM roam_repo_maps WHERE repo_key=?").pluck().get(repo)
    : catalog.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?").pluck().get(repo, workspace)) as string | undefined;
  if (pending && (pending.store_key !== key || pending.kind !== (scope === "repo" ? "repo" : "workspace") ||
      pending.identity !== (scope === "repo" ? repo : JSON.stringify([repo, workspace])) ||
      !isAbsolute(pending.target_path) || pending.target_path !== resolve(pending.target_path) ||
      mapped !== undefined && mapped !== pending.target_path)) throw new Error("Conflicting pending checkout map");
  const path = mapped ?? pending?.target_path;
  const redirect = mappingRedirect(catalog, key);
  if (!path) {
    if (redirect) throw new Error("Mapping redirect has no matching map");
    return replicaPath(source, key);
  }
  if (redirect && (!pending || mapped === pending.target_path)) return redirect;
  const common = scope === "repo" && exists(path) ? gitCommonDir(path) : undefined;
  const target = scope === "repo" ? join(common ? join(common, "spider") : join(path, ".spider"), "repo.db") : join(path, ".spider", "project.db");
  if (redirect && redirect !== target) throw new Error("Pending checkout map has a different redirect");
  return target;
}

function proveOldReplica(file: string, key: StoreKey, source: StoreLink, checkout: Db, pending: boolean): void {
  const replica = openRoamPathReadOnly(file);
  if (!replica) throw new Error("The old replica is unavailable");
  try {
    const hint = readLocal<MappingFenceTarget>(replica, FENCE_TARGET, key);
    const renumbered = !!hint && hint.device !== source.dev;
    const ambiguous = () => new Error("The checkout and private replica have ambiguous authority" +
      (renumbered ? ": device renumbered but identity unproved" : ""));
    const checkCheckout = () => {
      try {
        const current = safeCheckoutIdentity(source.file);
        if (!current || !sameFile(current, source)) throw ambiguous();
      } catch { throw ambiguous(); }
    };
    // A reboot may renumber a volume; only relax the saved device at this exact path.
    if (renumbered) checkCheckout();
    const meta = replica.prepare("SELECT machine_id,store_key,stream_id FROM roam_meta WHERE id=1").get() as
      { machine_id: unknown; store_key: unknown; stream_id: string } | undefined;
    if (meta?.machine_id !== source.machineId || meta.store_key !== key || !hint || hint.file !== source.file || hint.inode !== source.ino ||
        (renumbered && (typeof hint.device !== "string" || !/^(0|[1-9][0-9]*)$/.test(hint.device) ||
          !matchesSavedInodeAtSamePath({ dev: hint.device, ino: hint.inode }, source))) ||
        !replica.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(FENCE_MACHINE, FENCE_STREAM)) throw ambiguous();
    if (pending) { // A committed redirect already followed the verified merge.
      const cursor = checkout.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").pluck().get(meta.machine_id, meta.stream_id);
      const last = replica.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
      if (Number(cursor ?? 0) < last) throw new Error("The old checkout merge is unfinished");
      const find = checkout.prepare("SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted FROM roam_versions WHERE entity=? AND row_key=?");
      const clock = (row: Version) => ({ ms: row.hlc_ms, count: row.hlc_count, machine: row.origin_machine, stream: row.origin_stream });
      for (const version of replica.prepare("SELECT entity,row_key,change_id,hlc_ms,hlc_count,origin_machine,origin_stream,deleted FROM roam_versions").iterate() as Iterable<Version>) {
        const winner = find.get(version.entity, version.row_key) as Version | undefined;
        if (!winner || winner.change_id !== version.change_id && compareHlc(clock(winner), clock(version)) <= 0)
          throw new Error("The old checkout merge lacks a replica version");
      }
    }
    if (renumbered) checkCheckout();
  } finally { replica.close(); }
}

const cutoverSourceRecord = "context-cutover-source";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// The path changes twice before publication. Pin the physical copy, not
// the temporary name, so a second copy of the receipt cannot authorize it.
function cutoverIdentity(file: string) {
  const { dev, ino, birthtimeNs } = scopedFileIdentity(file);
  return { dev, ino, birthtimeNs };
}

interface CutoverReceipt {
  source: StoreLink;
  sha256: string;
  proof: ReturnType<typeof readUpgrade>;
  copy: ReturnType<typeof cutoverIdentity>;
}

// A crash can leave the published inode with either proof, even if the
// source fence or catalog transaction has not committed. Check the receipt
// again under the final file's writer lock before changing its proof.
function finishCutoverCopy(catalog: Db, file: string, receipt: CutoverReceipt): StoreLink {
  const { source, copy, proof } = receipt;
  checkExistingStore(file);
  if (!isDeepStrictEqual(copy, cutoverIdentity(file)) || lstatSync(file).nlink !== 1)
    throw new Error("Private cutover copy changed");
  const db = openDb(file, { fileMustExist: true, busyTimeoutMs: 0, maxCoreSchemaVersion: SCHEMA_VERSION });
  try {
    db.raw.transaction(() => {
      const identity = scopedFileIdentity(file);
      if (!sameFile(copy, identity) || copy.birthtimeNs !== identity.birthtimeNs ||
          !isDeepStrictEqual(receipt, readLocal(db, cutoverSourceRecord, source.key))) throw new Error("Private cutover copy changed");
      const observed = inspectStoreIdentity(db, proof.scope, source.machineId);
      if (observed.key !== source.key || observed.streamId !== source.streamId) throw new Error("Private copy identity differs");
      const current = readUpgrade(db), installed = { ...proof, instance: identity.instance };
      if (isDeepStrictEqual(current, proof)) {
        db.prepare("UPDATE main.roam_ledger_upgrade SET proof=? WHERE k=?").run(canonicalScopedJson(installed), '["store"]');
      } else if (!isDeepStrictEqual(current, installed)) throw new Error("Changed private cutover proof");
      assertPlannedStore(catalog, source.key, db);
    }).immediate();
  } finally { db.close(); }
  syncStorePath(file);
  syncStorePath(dirname(file), true);
  return { ...source, dev: copy.dev, ino: copy.ino, storage: "private", file };
}

/** Convert a checkout locator under the catalog and SQLite writer fences. */
export function linkLegacyCutoverStore(catalog: Db, key: StoreKey, role: "hub" | "box", pending?: Intent,
  afterPrivateCopy?: (key: StoreKey) => void): StoreLink | undefined {
  return withStoreLinkFence(catalog, () => {
    const machineId = catalogMachineId(catalog), scope = storeScope(key);
    if (scope === "global" || role === "hub" && readLocalRoamMachineRole(dirname(catalog.raw.name)) !== "hub")
      throw new Error("Cannot prove authority to link the old store");
    const linked = readStoreLink(catalog, key);
    if (linked) return verifyStoreLink(catalog, key);
    const sourcePath = legacyCutoverLocator(catalog, key, pending), destination = replicaPath(catalog, key);
    if (!exists(sourcePath)) {
      if (pending || exists(destination)) throw new Error("The authoritative mapped store is unavailable");
      return undefined;
    }
    const probe = openRoamPathReadOnly(sourcePath);
    if (!probe) throw new Error("The mapped store disappeared");
    probe.close();
    const old = openDb(sourcePath, { fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: 0, maxCoreSchemaVersion: SCHEMA_VERSION });
    let link: StoreLink;
    try {
      link = old.raw.transaction(() => {
        if (Number(old.pragma("user_version")) !== SCHEMA_VERSION) throw new Error("Unsupported mapped store schema");
        const identity = fileIdentity(sourcePath);
        const fenced = old.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(FENCE_MACHINE, FENCE_STREAM);
        // A cutover retry may find this store fenced by the copy just published.
        const previousFence = fenced ? readLocal<MappingFenceTarget>(old, FENCE_TARGET, key) : undefined;
        const meta = fenced ? old.prepare("SELECT store_key AS key,machine_id AS machineId,stream_id AS streamId FROM roam_meta WHERE id=1").get() as
          { key: unknown; machineId: unknown; streamId: string } : inspectStoreIdentity(old, scope, machineId);
        if (meta.machineId !== machineId || meta.key !== null && meta.key !== key || !isRoamUuid(meta.streamId)) throw new Error("Mapped store identity mismatch");
        const source = { key, file: sourcePath, machineId, streamId: meta.streamId, storage: sourcePath === destination ? "private" : "native", ...identity } as const;
        if (role === "hub" || sourcePath === destination) {
          if (fenced) throw new Error("The selected legacy store is fenced");
          if (sourcePath !== destination && exists(destination)) proveOldReplica(destination, key, source, old, !!pending);
          if (meta.key === null) assignStoreKey(old, key);
          return source;
        }
        assertStoreMayCreate(catalog, key);
        const proof = readUpgrade(old);
        if (proof.kind !== "fresh" && proof.kind !== "noLegacy") throw new Error("Cannot copy a converted store proof");
        assertPlannedStore(catalog, key, old);
        const directory = privateStoreDirectory(catalog);
        const archived = join(directory, `.cutover-retired-${basename(destination)}`);
        const staged = join(directory, `.cutover-staged-${basename(destination)}`);
        const knownCopy = (file: string): CutoverReceipt | undefined => {
          const copy = openRoamPathReadOnly(file);
          if (!copy) return undefined;
          try {
            const previous = readLocal<CutoverReceipt>(copy, cutoverSourceRecord, key);
            if (!previous) return undefined;
            const identity = cutoverIdentity(file);
            if (!isDeepStrictEqual(previous.source, source) || !isDeepStrictEqual(previous.proof, proof) ||
                !isDeepStrictEqual(previous.copy, identity) || (fenced
              ? !previousFence || previousFence.file !== destination || previousFence.device !== identity.dev || previousFence.inode !== identity.ino
              : previous.sha256 !== digest(old.raw.serialize()))) throw new Error("The cutover copy no longer matches the checkout");
            const observed = inspectStoreIdentity(copy, scope, machineId);
            if (observed.key !== key || observed.streamId !== source.streamId) throw new Error("Private copy identity differs");
            return previous;
          } finally { copy.close(); }
        };
        let receipt = knownCopy(destination);
        if (receipt) {
          if (exists(staged) && !sameFile(receipt.copy, fileIdentity(staged))) throw new Error("Conflicting staged cutover copy");
        } else {
          if (fenced) throw new Error("The cutover fence has no matching private copy");
          if (exists(archived)) proveOldReplica(archived, key, source, old, !!pending);
          if (exists(destination)) {
            if (exists(archived)) throw new Error("Conflicting retired replica");
            proveOldReplica(destination, key, source, old, !!pending);
            const replica = openDb(destination, { fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: 0 });
            try {
              const result = replica.raw.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
              if (result[0]?.busy !== 0) throw new Error("Old replica is not quiescent");
            } finally { replica.close(); }
            if (["-wal", "-shm", "-journal"].some(suffix => exists(destination + suffix))) throw new Error("Old replica has open sidecars");
            renameSync(destination, archived);
            syncStorePath(directory, true);
          }
          receipt = knownCopy(staged);
          if (!receipt) {
            const bytes = old.raw.serialize();
            const temporary = join(directory, `.cutover-${randomUUID()}.db`);
            try {
              writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
              const saved = openDb(temporary, { fileMustExist: true, busyTimeoutMs: 0 });
              try {
                saved.raw.transaction(() => {
                  if (meta.key === null) assignStoreKey(saved, key);
                  writeLocal<CutoverReceipt>(saved, cutoverSourceRecord, key, { source, sha256: digest(bytes), proof, copy: cutoverIdentity(temporary) });
                }).immediate();
              } finally { saved.close(); }
              syncStorePath(temporary);
              linkSync(temporary, staged);
              syncStorePath(directory, true);
            } finally { if (exists(temporary)) unlinkSync(temporary); }
            receipt = knownCopy(staged);
          }
          if (!receipt) throw new Error("Missing private cutover copy");
          afterPrivateCopy?.(key);
          linkSync(staged, destination);
          syncStorePath(directory, true);
        }
        if (meta.key === null) assignStoreKey(old, key);
        if (!sameFile(source, fileIdentity(sourcePath))) throw new Error("The mapped store changed during cutover");
        fenceReplicaForMapping(old, key, { file: destination, device: receipt.copy.dev, inode: receipt.copy.ino, clearOnCancel: false });
        if (exists(staged)) unlinkSync(staged);
        syncStorePath(directory, true);
        return finishCutoverCopy(catalog, destination, receipt);
      }).immediate();
    } finally { old.close(); }
    writeLocal(catalog, "mapping-redirect", key, link.file);
    linkVerifiedStore(catalog, link);
    if (pending) {
      const stateKey = intentKey(pending.kind, pending.identity);
      writeLocal(catalog, "context-cutover-retired-map", stateKey, pending);
      writeLocal(catalog, "mapping-intent", stateKey, undefined);
      writeLocal(catalog, "mapping-failure", stateKey, undefined);
    }
    return link;
  });
}

type SnapshotSource = Pick<StoreLink, "file" | "dev" | "ino" | "streamId">;
interface SnapshotIntent extends Intent {
  kind: "repo-file";
  attempt_id: string;
  source: SnapshotSource;
  proof: ReturnType<typeof readUpgrade>;
  link: StoreLink;
}

function snapshotFile(catalog: Db, attempt: string): string {
  if (!isRoamUuid(attempt)) throw new Error("Invalid private snapshot attempt");
  return join(privateStoreDirectory(catalog), `.repo-${attempt}.db`);
}

function finishSnapshot(catalog: Db, intent: SnapshotIntent): void {
  const key = intent.store_key, stateKey = intentKey(intent.kind, intent.identity);
  withStoreLinkFence(catalog, () => {
    const pending = readLocal<SnapshotIntent>(catalog, "mapping-intent", stateKey);
    if (!pending) {
      const link = verifyStoreLink(catalog, key);
      if (link.file === intent.link.file && sameFile(link, intent.link)) return;
      throw new Error("Private snapshot intent disappeared");
    }
    if (!isDeepStrictEqual(pending, intent) || intent.link.key !== key || intent.link.storage !== "private" ||
        intent.link.file !== replicaPath(catalog, key) || intent.link.machineId !== catalogMachineId(catalog) ||
        intent.source.file !== intent.target_path || intent.source.streamId !== intent.link.streamId)
      throw new Error("Invalid private snapshot intent");
    const temp = snapshotFile(catalog, intent.attempt_id), file = intent.link.file;
    if (!exists(file)) {
      checkExistingStore(temp);
      if (!sameFile(intent.link, fileIdentity(temp))) throw new Error("Private snapshot file changed");
      linkSync(temp, file);
    }
    if (!sameFile(intent.link, fileIdentity(file))) throw new Error("Private snapshot file changed");
    if (exists(temp)) {
      if (!sameFile(intent.link, fileIdentity(temp))) throw new Error("Private snapshot file changed");
      unlinkSync(temp);
    }
    // The durable intent pins both the verified source proof and the exact
    // backup inode. A retry must not consult a possibly replaced source.
    assertStoreMayCreate(catalog, key);
    checkExistingStore(file);
    const snapshot = openDb(file, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
    try {
      snapshot.raw.transaction(() => {
        const proof = intent.proof, identity = scopedFileIdentity(file);
        if (!proof || proof.scope !== "repo" || proof.kind !== "fresh" && proof.kind !== "noLegacy" ||
            proof.machine !== intent.link.machineId || proof.stream !== intent.link.streamId || !sameFile(intent.link, identity)) {
          throw new Error("Invalid private snapshot proof");
        }
        const installed = { ...proof, instance: identity.instance };
        const current = readUpgrade(snapshot);
        if (isDeepStrictEqual(current, proof)) {
          snapshot.prepare("UPDATE main.roam_ledger_upgrade SET proof=? WHERE k=?")
            .run(canonicalScopedJson(installed), '["store"]');
        } else if (!isDeepStrictEqual(current, installed)) throw new Error("Changed private snapshot proof");
        assertPlannedStore(catalog, key, snapshot);
      }).immediate();
    } finally { snapshot.close(); }
    syncStorePath(file);
    syncStorePath(dirname(file), true);
    linkVerifiedStore(catalog, intent.link);
    writeLocal(catalog, "store-link-snapshot", key, intent.source);
    writeLocal(catalog, "mapping-intent", stateKey, undefined);
    writeLocal(catalog, "mapping-failure", stateKey, undefined);
  });
}

function syncStorePath(file: string, directory = false): void {
  if (directory && process.platform === "win32") return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function existingSnapshot(catalog: Db, key: StoreKey, source: SnapshotSource): boolean {
  if (!readStoreLink(catalog, key)) return false;
  const link = verifyStoreLink(catalog, key);
  const previous = readLocal<SnapshotSource>(catalog, "store-link-snapshot", key);
  if (link.storage === "private" && previous?.file === source.file && previous.streamId === source.streamId && sameFile(previous, source)) return true;
  throw new Error(`Store link conflict: ${key} already has a different locator`);
}

async function mapBoxSnapshot(catalog: Db, key: StoreKey, file: string, machineId: MachineId): Promise<void> {
  const sourceCandidate = nativeStoreCandidate(file, "repo", machineId);
  const source = { file, dev: sourceCandidate.dev, ino: sourceCandidate.ino, streamId: sourceCandidate.streamId };
  const identity = key.slice(5), stateKey = intentKey("repo-file", identity);
  const prior = readLocal<SnapshotIntent>(catalog, "mapping-intent", stateKey);
  if (prior) {
    if (prior.source.file !== file || prior.source.streamId !== source.streamId || !sameFile(prior.source, source)) throw new Error("Conflicting pending mapping");
    return finishSnapshot(catalog, prior);
  }
  if (existingSnapshot(catalog, key, source)) return;
  if (sourceCandidate.key !== null && sourceCandidate.key !== key) throw new Error("Local store belongs to another key");
  // An explicit box map is approval to read a snapshot, not to fence or
  // modify an external DB. Require the owner to stop roaming capture first.
  if (sourceCandidate.captureEnabled) throw new Error("Stop roaming capture on the external repo store before taking a private snapshot");
  const destination = replicaPath(catalog, key);
  checkLegacyLocator(catalog, key, destination);
  if (exists(destination)) throw new Error(`Store link conflict: ${key} already has a different locator`);
  const attempt = randomUUID(), temp = snapshotFile(catalog, attempt);
  const input = openRoamPathReadOnly(file);
  if (!input) throw new Error("Approved repo store disappeared");
  let recorded = false;
  try {
    if (!sameFile(source, fileIdentity(file))) throw new Error("Approved repo store changed");
    assertStoreMayCreate(catalog, key);
    assertPlannedStore(catalog, key, input);
    const proof = readUpgrade(input);
    if (proof.kind !== "fresh" && proof.kind !== "noLegacy") throw new Error("Cannot copy a converted store proof");
    // Online backup includes committed WAL rows and preserves the stream and
    // row IDs. Only the private copy is opened for writes.
    await input.raw.backup(temp);
    const current = nativeStoreCandidate(file, "repo", machineId);
    if (!sameFile(source, current) || current.streamId !== source.streamId || current.key !== sourceCandidate.key || current.captureEnabled)
      throw new Error("Approved repo store changed during snapshot");
    const fd = openSync(temp, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
    const candidate = nativeStoreCandidate(temp, "repo", machineId);
    if (candidate.streamId !== source.streamId || candidate.key !== sourceCandidate.key || candidate.captureEnabled)
      throw new Error("Invalid private repo snapshot identity");
    const copy = openDb(temp, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
    try {
      if (!isDeepStrictEqual(readUpgrade(copy), proof)) throw new Error("Snapshot source proof changed");
      assignStoreKey(copy, key);
    }
    finally { copy.close(); }
    syncStorePath(temp);
    syncStorePath(dirname(temp), true);
    const intent: SnapshotIntent = { kind: "repo-file", identity, store_key: key, target_path: file, command_json: null, attempt_id: attempt, source, proof,
      link: { key, file: destination, machineId, streamId: source.streamId, storage: "private", ...fileIdentity(temp) } };
    recorded = withStoreLinkFence(catalog, () => {
      if (existingSnapshot(catalog, key, source)) return false;
      checkLegacyLocator(catalog, key, destination);
      if (exists(destination)) throw new Error(`Store link conflict: ${key} already has a different locator`);
      writeLocal(catalog, "mapping-intent", stateKey, intent);
      return true;
    });
    if (recorded) finishSnapshot(catalog, intent);
  } finally {
    input.close();
    if (!recorded && exists(temp)) unlinkSync(temp);
  }
}

/** An explicit local command approves reading the given DB, never the surrounding folder. */
export async function mapRepository(catalog: Db, input: { repoKey: string; dbFile: string; role: "hub" | "box" }): Promise<void> {
  const key: StoreKey = `repo:${input.repoKey}`;
  storeScope(key);
  if (key.includes("\0")) throw new Error("Invalid roaming store key");
  if (input.role === "box") {
    // The durable intent already identifies the approved private copy. Finish
    // it by key without reopening a source that may have moved or changed.
    const pending = readLocal<SnapshotIntent>(catalog, "mapping-intent", intentKey("repo-file", input.repoKey));
    if (pending) {
      if (pending.kind !== "repo-file" || pending.identity !== input.repoKey || pending.store_key !== key || pending.command_json !== null)
        throw new Error("Invalid pending private snapshot");
      return finishSnapshot(catalog, pending);
    }
  }
  const stat = lstatSync(input.dbFile, { throwIfNoEntry: false });
  if (stat?.isDirectory()) throw new RepoMapDirectoryError();
  if (!stat?.isFile()) throw new Error("Expected a regular repo DB file");
  const file = realpathSync(input.dbFile), privateFile = replicaPath(catalog, key);
  if (file !== privateFile && isPrivateStorePath(catalog, file)) throw new Error("The private file belongs to another store path");
  const machineId = catalogMachineId(catalog);
  if (input.role === "box" && file !== privateFile) {
    return mapBoxSnapshot(catalog, key, file, machineId);
  }
  withStoreLinkFence(catalog, () => {
    const storage = file === privateFile ? "private" : "native";
    if (storage === "native") assertNativePublisher(catalog);
    const candidate = nativeStoreCandidate(file, "repo", machineId);
    const previous = storage === "native" && candidate.key === key ? readStoreLink(catalog, key) : undefined;
    if (previous?.storage === "native" && previous.machineId === machineId && (previous.file === file
      ? !matchesSavedInodeAtSamePath(previous, candidate) : !lstatSync(previous.file, { throwIfNoEntry: false }))) {
      // A replacement must already carry this key. Preserve its folder
      // associations and leave the old locator alone if proof fails.
      checkLegacyLocator(catalog, key, file, true);
      const { dev, ino, streamId } = candidate;
      openLinkedStore(catalog, { key, file, storage, machineId, streamId, dev, ino }, openDbReadOnly).close();
      catalog.prepare("UPDATE roam_store_links SET file=?,dev=?,ino=?,stream_id=? WHERE store_key=?")
        .run(file, dev, ino, streamId, key);
      return;
    }
    publishStore(catalog, file, key, storage, candidate);
  });
}

/** Only for legacy checkout fixtures and recovery of on-disk checkout intents. */
export async function mapLegacyRepositoryCheckout(globalDb: Db, input: { repoKey: string; path: string; worktreeCommand?: readonly string[] }): Promise<void> {
  const facts = repositoryFacts(input.path, readRoots);
  await map(globalDb, { kind: "repo", identity: input.repoKey, key: `repo:${input.repoKey}`, path: input.path,
    command: input.worktreeCommand ? JSON.stringify(input.worktreeCommand) : null, repoKey: input.repoKey, facts });
}

export function mapWorkspace(globalDb: Db, input: { repoKey: string; workspaceId: string; path: string }): Promise<void> {
  return map(globalDb, { kind: "workspace", identity: JSON.stringify([input.repoKey, input.workspaceId]), key: `worktree:${input.repoKey}:${input.workspaceId}`,
    path: input.path, command: null, repoKey: input.repoKey, workspaceId: input.workspaceId });
}

function mappingPublished(globalDb: Db, key: StoreKey): boolean {
  if (readStoreLink(globalDb, key)) return true;
  if (mappingRedirect(globalDb, key) !== null) return true;
  if (key.startsWith("repo:")) return Boolean(globalDb.prepare("SELECT 1 FROM roam_repo_maps WHERE repo_key=?").get(key.slice(5)));
  if (key.startsWith("worktree:")) {
    const separator = key.lastIndexOf(":");
    return Boolean(globalDb.prepare("SELECT 1 FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?")
      .get(key.slice("worktree:".length, separator), key.slice(separator + 1)));
  }
  return false;
}

/** A locator is part of the fence, not a second journal; retain it until cleanup finishes. */
function cleanupOrphanForKey(globalDb: Db, key: StoreKey): void {
  const file = replicaPath(globalDb, key);
  if (!exists(file)) return;
  globalDb.raw.transaction(() => {
    if (mappingPublished(globalDb, key) || localEntries<Intent>(globalDb, "mapping-intent").some(row => row.value?.store_key === key)) return;
    checkExistingStore(file);
    const snapshot = openDbReadOnly(file)!;
    let fenced: unknown, targetHint: unknown;
    try {
      if (!snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_cursors'").get()) return;
      fenced = snapshot.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(FENCE_MACHINE, FENCE_STREAM);
      targetHint = readLocal<unknown>(snapshot, FENCE_TARGET, key);
      if (!fenced && targetHint === undefined) return;
      const meta = snapshot.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: string | null } | undefined;
      if (!meta || meta.store_key !== key) throw new Error("Mapping fence store does not match the replica");
    } finally { snapshot.close(); }
    if (targetHint !== undefined) {
      if (!targetHint || typeof targetHint !== "object" || Array.isArray(targetHint)) throw new Error("Invalid mapping fence target");
      const hint = targetHint as Partial<MappingFenceTarget>, scope = storeScope(key);
      if (typeof hint.file !== "string" || !isAbsolute(hint.file) || typeof hint.device !== "string" || typeof hint.inode !== "string" ||
          typeof hint.clearOnCancel !== "boolean" ||
          scope === "global" || scope === "worktree" && (basename(hint.file) !== "project.db" || basename(dirname(hint.file)) !== ".spider") ||
          scope === "repo" && (basename(hint.file) !== "repo.db" || !["spider", ".spider"].includes(basename(dirname(hint.file)))))
        throw new Error("Invalid mapping fence target");
      if (hint.clearOnCancel && exists(hint.file)) {
        checkExistingStore(hint.file);
        const targetStat = statSync(hint.file, { bigint: true });
        if (String(targetStat.dev) !== hint.device || String(targetStat.ino) !== hint.inode) throw new Error("Changed mapping fence target");
        for (const other of [file, globalDb.raw.name]) {
          const stat = statSync(other, { bigint: true });
          if (stat.dev === targetStat.dev && stat.ino === targetStat.ino) throw new Error("Invalid mapping fence target");
        }
        const target = openDb(hint.file, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
        try {
          target.raw.transaction(() => {
            const machine = (globalDb.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: string }).machine_id;
            // A local session that has enabled capture has independently claimed its identity.
            target.prepare("UPDATE roam_meta SET store_key=NULL WHERE id=1 AND machine_id=? AND store_key=? AND capture_enabled=0").run(machine, key);
          }).immediate();
        } finally { target.close(); }
      }
    }
    const source = openDb(file, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
    try {
      source.raw.transaction(() => {
        const meta = source.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: string | null } | undefined;
        if (!meta || meta.store_key !== key) throw new Error("Mapping fence store does not match the replica");
        writeLocal(source, FENCE_TARGET, key, undefined);
        source.prepare("DELETE FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").run(FENCE_MACHINE, FENCE_STREAM);
      }).immediate();
    } finally { source.close(); }
  }).immediate();
}

/** Cancel only an unpublished mapping; a committed redirect must keep its fence. */
export function cancelMapping(globalDb: Db, key: StoreKey): void {
  globalDb.raw.transaction(() => {
    if (mappingPublished(globalDb, key)) throw new Error("Cannot cancel a published mapping redirect");
    const pending = localEntries<Intent>(globalDb, "mapping-intent").filter(row => row.value?.store_key === key);
    const snapshot = pending.find(row => row.value.kind === "repo-file");
    if (snapshot) throw new Error(pendingSnapshotMessage({ key, targetPath: snapshot.value.target_path }));
    for (const row of pending) {
      writeLocal(globalDb, "mapping-intent", row.key, undefined);
      writeLocal(globalDb, "mapping-failure", row.key, undefined);
    }
  }).immediate();
  cleanupOrphanForKey(globalDb, key);
}

function recordResumeFailure(globalDb: Db, key: string, storeKey: unknown, error: unknown): void {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  try {
    globalDb.raw.transaction(() => writeLocal(globalDb, "mapping-failure", key, {
      storeKey: typeof storeKey === "string" ? storeKey : null, error: message, at: Date.now(),
    })).immediate();
  } catch (recordError) {
    try { console.error("Could not record pending mapping failure", recordError); } catch { /* diagnostic is best effort */ }
  }
}

function cleanupOrphanedMappings(globalDb: Db): void {
  const directory = dirname(replicaPath(globalDb, "global"));
  let entries: Dirent[];
  try { entries = readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") recordResumeFailure(globalDb, "orphan-scan", null, error);
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^[0-9a-f]{64}\.db$/.test(entry.name)) continue;
    const file = join(directory, entry.name);
    let key: StoreKey | undefined;
    try {
      checkExistingStore(file);
      const snapshot = openDbReadOnly(file)!;
      try {
        if (!snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_meta'").get()) continue;
        key = (snapshot.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: StoreKey | null } | undefined)?.store_key ?? undefined;
      } finally { snapshot.close(); }
      if (!key || storeScope(key) === "global" || replicaPath(globalDb, key) !== file) continue;
      cleanupOrphanForKey(globalDb, key);
      const failureKey = `orphan:${key}`;
      if (readLocal(globalDb, "mapping-failure", failureKey) !== undefined)
        globalDb.raw.transaction(() => writeLocal(globalDb, "mapping-failure", failureKey, undefined)).immediate();
    } catch (error) { recordResumeFailure(globalDb, `orphan:${key ?? entry.name}`, key, error); }
  }
}

export async function resumePendingMappings(globalDb: Db, options?: { snapshotsOnly: boolean }): Promise<void> {
  if (!options?.snapshotsOnly) cleanupOrphanedMappings(globalDb);
  let pending: ReturnType<typeof localEntries<Intent>>;
  try { pending = localEntries<Intent>(globalDb, "mapping-intent"); }
  catch (error) { recordResumeFailure(globalDb, "invalid-intents", null, error); return; }
  for (const row of pending) {
    const intent = row.value;
    if (options?.snapshotsOnly && intent?.kind !== "repo-file") continue;
    try {
      if (intent?.kind === "repo-file" && intent.store_key === `repo:${intent.identity}` && intent.command_json === null &&
          row.key === intentKey(intent.kind, intent.identity)) {
        finishSnapshot(globalDb, intent as SnapshotIntent);
      } else if (intent?.kind === "repo" && intent.store_key === `repo:${intent.identity}`) {
        const command: unknown = intent.command_json === null ? undefined : JSON.parse(intent.command_json);
        if (command !== undefined && (!Array.isArray(command) || command.some(value => typeof value !== "string"))) throw new Error("Invalid pending repository mapping");
        await mapLegacyRepositoryCheckout(globalDb, { repoKey: intent.identity, path: intent.target_path, worktreeCommand: command as string[] | undefined });
      } else if (intent?.kind === "workspace" && intent.command_json === null) {
        const identity: unknown = JSON.parse(intent.identity);
        if (!Array.isArray(identity) || identity.length !== 2 || identity.some(value => typeof value !== "string") || intent.store_key !== `worktree:${identity[0]}:${identity[1]}`) {
          throw new Error("Invalid pending workspace mapping");
        }
        await mapWorkspace(globalDb, { repoKey: identity[0], workspaceId: identity[1], path: intent.target_path });
      } else throw new Error("Invalid pending mapping");
    } catch (error) { recordResumeFailure(globalDb, row.key, intent?.store_key, error); }
  }
}
