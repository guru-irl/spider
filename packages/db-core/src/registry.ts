// packages/db-core/src/registry.ts
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { join, dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openDb, openMemoryDb, openDbReadOnly, assertTestDbPath, type Db } from "./db";
import { REPO_SCHEMA, WORKTREE_SCHEMA_V15 } from "./schema";
import { migrate, SCHEMA_VERSION } from "./migrate";
import { discoverGit } from "./native-paths";
import { paths, type Scope } from "./paths";
import { getBinding, bindSession } from "./bindings";
import {
  containsPath, findFolderAssociation, hasFolderAssociations, hasStoreLinkSchema, isPrivateStorePath, openLinkedStore, privateStateRoot,
  NativeStoreFenceError, readFolderAssociation, readLocalStorePlacement, readStoreLink, StoreProofError, verifyAssociatedFolder,
  verifyStoreLink, withStoreLinkFence, type FolderAssociation, type LinkedStorePlacement, type StoreLink,
} from "./roam/store-links";
import { readRoamMachineRole } from "./roam/machine-role";
import { FENCE_MACHINE, FENCE_STREAM } from "./roam/apply";
import type { StoreKey } from "./roam/types";
export { openRoamStoreReadOnly, roamReplicaPath } from "./roam/reads";

export interface ProjectInfo {
  /** Canonical local root, not a replication key. */
  projectKey: string;
  realPath: string;
  /** Actual cwd before applying a session binding or placement. */
  cwd: string;
  worktreeRoot: string;
  gitCommonDir?: string;
  repoKey?: string;
  dbPath: string;
  repoDbPath: string;
  stateRoot: string;
  storage: "native" | "private";
  storeKeys?: { worktree: StoreKey; repo: StoreKey };
  /** Native read-only fallback; session bindings could not be checked. */
  catalogUnavailable?: true;
  name?: string;
}

export interface ResolveProjectOptions {
  sessionId?: string;
  explicitCwd?: boolean;
  mode?: "register" | "read-only";
}

export interface StoreOpenOptions {
  busyTimeoutMs?: number;
  /** Stop maintenance opens at the first busy best-effort index creation. */
  abortOnIndexBusy?: boolean;
}

type ProjectRegistration = Pick<ProjectInfo, "projectKey" | "realPath" | "gitCommonDir" | "repoKey" | "dbPath" | "name">;
type EffectiveProject = { info: ProjectInfo; worktree?: StoreLink; repo?: StoreLink; staleNativeAssociation?: true };
// Release A can identify the shared private repo without granting an unrelated
// sibling the arrival's project DB. A project allocation needs its own association.
type FolderResolution = EffectiveProject | { info?: never; repo: StoreLink };

type RegistryConnection = { handle: Db; dev: number; ino: number; openDb: typeof openDb; close(): void; handles?: Set<WeakRef<Db["raw"]>> };
// A rebuilt extension reloads this module without restarting the process.
const REGISTRIES = Symbol.for("spider.db-core.registry-connections.v2");
const host = globalThis as typeof globalThis & { [REGISTRIES]?: Map<string, RegistryConnection> };
const registries = host[REGISTRIES] ??= new Map<string, RegistryConnection>();


let _globalDbPathOverride: string | null = null;
/** Test-only: inject a scratch global DB path. Pass null to reset. */
export function setGlobalDbPathForTests(path: string | null): void {
  if (_globalDbPathOverride !== null && path !== _globalDbPathOverride) {
    registries.get(_globalDbPathOverride)?.close();
  }
  _globalDbPathOverride = path;
}
function globalDbPath(): string {
  return _globalDbPathOverride ?? join(paths.globalRoot, "spider.db");
}

export { repoRoot } from "./paths";

/**
 * Borrow the shared registry connection. `close()` does nothing.
 * Use `db.transaction(fn)`, not manual transactions. Do not change connection
 * state with pragmas, functions, extensions, ATTACH, or temporary tables.
 * Do not keep an iterator open across calls.
 */
export function openGlobal(): Db {
  const path = globalDbPath();
  const existing = registries.get(path);
  if (existing?.handle.raw.open) {
    assertTestDbPath(path);
    const identity = statSync(path, { throwIfNoEntry: false });
    if (identity && identity.dev === existing.dev && identity.ino === existing.ino && existing.openDb === openDb) {
      accessSync(path, constants.R_OK | constants.W_OK);
      // Another process may have upgraded or repaired the registry since we opened it.
      migrate(existing.handle, "global");
      return existing.handle;
    }
  }
  assertTestDbPath(path);
  if (existsSync(path)) accessSync(path, constants.R_OK | constants.W_OK);
  // SQLite owns checkpointing; do not force a TRUNCATE behind a reader.
  const db = openDbAt(path, "global", { checkpointOnClose: false });
  let identity: Stats;
  try { identity = statSync(path); } catch (error) { db.close(); throw error; }
  // Borrowers may outlive a reload. The exit hook must close live writers
  // without keeping retired writers alive after their last borrower is gone.
  const handles = existing?.handles ?? new Set<WeakRef<Db["raw"]>>();
  // An older bundle tracked only its current writer, with a separate hook.
  if (existing && !existing.handles) handles.add(new WeakRef(existing.handle.raw));
  for (const ref of handles) if (!ref.deref()?.open) handles.delete(ref);
  handles.add(new WeakRef(db.raw));
  const handle: Db = { ...db, close() {} };
  function close() {
    if (registries.get(path)?.close !== close) return;
    registries.delete(path);
    process.off("exit", close);
    for (const ref of handles) {
      const connection = ref.deref();
      if (connection?.open) connection.close();
    }
    handles.clear();
  }
  if (existing) process.off("exit", existing.close);
  registries.set(path, { handle, dev: identity.dev, ino: identity.ino, openDb, close, handles });
  process.once("exit", close);
  return handle;
}

function lacksRoamEntry(globalFile: string): boolean {
  // Uncertain access and dangling symlinks are not proof of absence.
  try { return lstatSync(join(dirname(globalFile), "roam"), { throwIfNoEntry: false }) === undefined; }
  catch { return false; }
}

/** No create, migration, pragma, or checkpoint on snapshot reads. */
type CatalogReadOptions = StoreOpenOptions & { mode?: "resolve-paths"; onUnavailable?: () => void };
function openRegistryReadOnly(options: CatalogReadOptions = {}): Db | undefined {
  const path = globalDbPath();
  assertTestDbPath(path);
  const { mode, onUnavailable, ...open } = options;
  try {
    // SQLite may reuse a descriptor from the shared writer.
    if (existsSync(path)) accessSync(path, constants.R_OK);
    return openDbReadOnly(path, open);
  } catch (error) {
    if (mode === "resolve-paths" && lacksRoamEntry(path)) {
      onUnavailable?.();
      return undefined;
    }
    throw error;
  }
}
export const openGlobalReadOnly = (options?: StoreOpenOptions): Db | undefined => openRegistryReadOnly(options);
/** Native roaming links and stale-link fallback require a known non-box role. */
export function readLocalRoamMachineRole(root: string = paths.globalRoot): ReturnType<typeof readRoamMachineRole> {
  try {
    const db = root === paths.globalRoot ? openGlobalReadOnly() : openDbReadOnly(join(root, "spider.db"));
    try { return readRoamMachineRole(db, root); }
    finally { db?.close(); }
  } catch { return "box"; }
}

function assertNativeFallbackAllowed(catalog: Db): void {
  if (readRoamMachineRole(catalog, dirname(catalog.raw.name)) === "box")
    throw new StoreProofError("A box cannot fall back to a stale native store link");
}

export const openRoamingCatalogReadOnly = (): Db | undefined => openRegistryReadOnly();
export const openDbReadOnlyAt = (dbPath: string): Db | undefined => openDbReadOnly(dbPath);

function readCatalog<T>(read: (catalog?: Db) => T, options: CatalogReadOptions = {}): T {
  const catalog = openRegistryReadOnly(options);
  if (!catalog) return read();
  // Read every catalog row for this selection from one committed generation.
  try { return catalog.raw.transaction(() => read(catalog)).deferred(); }
  finally { catalog.close(); }
}

type DiscoverGit = (cwd: string) => Pick<ReturnType<typeof discoverGit>, "root" | "common">;
class NeedsGitDiscovery extends Error {
  readonly cwd: string;
  constructor(cwd: string) { super(); this.cwd = cwd; }
}

// A binding, placement or registered row can supply another cwd. If so, end
// the snapshot before running Git, then repeat against the current catalog.
function withGitDiscovery<T>(run: (git: DiscoverGit) => T, ...initial: string[]): T {
  const discovered = new Map<string, ReturnType<DiscoverGit>>();
  const discover = (cwd: string) => discovered.set(resolve(cwd), discoverGit(cwd));
  for (const cwd of initial) if (!discovered.has(resolve(cwd))) discover(cwd);
  for (;;) {
    try {
      return run(cwd => {
        const git = discovered.get(resolve(cwd));
        if (!git) throw new NeedsGitDiscovery(cwd);
        return git;
      });
    } catch (error) {
      if (!(error instanceof NeedsGitDiscovery)) throw error;
      discover(error.cwd);
    }
  }
}

type StoreLocator = { file: string; link?: StoreLink };

/** Box cutover may retire an old native DB without associating its cwd. */
function assertNativeStoresUnfenced(catalog: Db | undefined, options: StoreOpenOptions, ...files: string[]): void {
  const root = dirname(catalog?.raw.name ?? globalDbPath());
  if (readRoamMachineRole(catalog, root) !== "box") return;
  for (const file of files) {
    const db = openDbReadOnly(file, options);
    if (!db) continue;
    try {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roam_cursors'").get() &&
          db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(FENCE_MACHINE, FENCE_STREAM)) {
        throw new NativeStoreFenceError(file);
      }
    } finally { db.close(); }
  }
}

type Locate = (catalog?: Db) => StoreLocator;
function openWithCatalogFence(scope: "worktree" | "repo", locate: Locate, options?: StoreOpenOptions): Db;
function openWithCatalogFence(scope: "worktree" | "repo", locate: Locate, options: StoreOpenOptions, existingOnly: true): Db | undefined;
function openWithCatalogFence(scope: "worktree" | "repo", locate: Locate, options: StoreOpenOptions = {}, existingOnly = false): Db | undefined {
  const native = readCatalog(catalog => {
    const { file, link } = locate(catalog);
    if (existingOnly && !link && !lstatSync(file, { throwIfNoEntry: false })) return null;
    const linkedCatalog = catalog !== undefined && hasStoreLinkSchema(catalog);
    // Open an existing unlinked file in the read snapshot without taking a
    // writer lock. Fence creation once the catalog can publish associations.
    if (link || (linkedCatalog && !existsSync(file))) return undefined;
    assertNativeStoresUnfenced(catalog, options, file);
    return openUnmigratedDbAt(file, { fileMustExist: existingOnly || linkedCatalog, busyTimeoutMs: options.busyTimeoutMs,
      checkpointOnClose: options.busyTimeoutMs === undefined ? undefined : false });
  }, options);
  if (native === null) return;
  if (native) return migrateOpened(native, scope, options);
  const path = globalDbPath();
  const identity = statSync(path);
  accessSync(path, constants.R_OK | constants.W_OK);
  const borrowed = registries.get(path);
  const shared = options.busyTimeoutMs === undefined && borrowed?.handle.raw.open && borrowed.openDb === openDb && borrowed.dev === identity.dev && borrowed.ino === identity.ino;
  const catalog = shared ? borrowed.handle : openDb(path, { fileMustExist: true, checkpointOnClose: false,
    busyTimeoutMs: options.busyTimeoutMs, maxCoreSchemaVersion: SCHEMA_VERSION });
  let db: Db;
  try {
    db = withStoreLinkFence(catalog, () => {
      const { file, link } = locate(catalog);
      if (!link) assertNativeStoresUnfenced(catalog, options, file);
      return link ? openLinkedStore(catalog, link, file => openDb(file, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION,
        busyTimeoutMs: options.busyTimeoutMs, checkpointOnClose: options.busyTimeoutMs === undefined ? undefined : false }))
        : openUnmigratedDbAt(file, { fileMustExist: existingOnly, busyTimeoutMs: options.busyTimeoutMs,
          checkpointOnClose: options.busyTimeoutMs === undefined ? undefined : false });
    });
  }
  finally { if (!shared) catalog.close(); }
  return migrateOpened(db, scope, options);
}

type FolderContext = { canonical?: string; actualCwd?: string };

function nativeProject(cwd: string, context: FolderContext, discover: DiscoverGit): EffectiveProject {
  const git = discover(cwd);
  // Preserve the old resolveProject spelling: Git discovery uses the caller's
  // cwd; the registered DB path uses its canonical equivalent. Path helpers
  // keep their prior missing-cwd fallback and use one Git query per lookup.
  const worktreeRoot = git.root ?? cwd;
  const realPath = context.canonical ?? cwd;
  const stateRoot = join(context.canonical ? discover(realPath).root ?? realPath : worktreeRoot, ".spider");
  return { info: { projectKey: worktreeRoot, realPath, cwd: context.actualCwd ?? realPath, worktreeRoot,
    gitCommonDir: git.common, repoKey: git.common, dbPath: join(stateRoot, "project.db"),
    repoDbPath: join(git.common ? join(git.common, "spider") : stateRoot, "repo.db"), stateRoot, storage: "native" } };
}

function linkedProject(root: string, realPath: string, actualCwd: string, common: string | undefined,
  worktree: StoreLink, repo: StoreLink, stateRoot: string): EffectiveProject {
  return { worktree, repo, info: {
    projectKey: root, realPath, cwd: actualCwd, worktreeRoot: root, gitCommonDir: common, repoKey: repo.key.slice("repo:".length),
    dbPath: worktree.file, repoDbPath: repo.file, stateRoot, storage: worktree.storage, storeKeys: { worktree: worktree.key, repo: repo.key },
  } };
}

function proveAssociation(catalog: Db, folder: FolderAssociation, fromCommon: boolean, cwd: string, canonical?: string,
  options: StoreOpenOptions = {}): { worktree: StoreLink; repo: StoreLink; realPath: string } | undefined {
  const worktree = readStoreLink(catalog, folder.worktreeKey), repo = readStoreLink(catalog, folder.repoKey);
  if (!worktree || !repo) throw new StoreProofError(`Missing store link for folder association ${folder.path}`);
  if (worktree.storage !== repo.storage) throw new Error("Folder association has mixed storage");
  try {
    verifyAssociatedFolder(folder);
    const realPath = canonical ?? realpathSync(cwd);
    if (!fromCommon && !containsPath(folder.path, realPath)) throw new StoreProofError(`Folder association no longer contains ${cwd}`);
    // Only the repo is shared by a native sibling. The arrival's private
    // project is never re-used by a sibling as its own project.
    const openSnapshot = (file: string) => openDbReadOnly(file, options);
    if (!fromCommon || worktree.storage === "private") openLinkedStore(catalog, worktree, openSnapshot).close();
    openLinkedStore(catalog, repo, openSnapshot).close();
    return { worktree, repo, realPath };
  } catch (error) {
    // A stale native identity can fall back on the hub. An unsafe path,
    // busy store, or mapping fence still blocks ordinary work.
    if (worktree.storage === "native" && error instanceof StoreProofError) return undefined;
    throw error;
  }
}

function resolveFolder(catalog: Db | undefined, cwd: string, discover: DiscoverGit, context: FolderContext = {},
  options: StoreOpenOptions = {}): FolderResolution {
  if (catalog) {
    const match = findFolderAssociation(catalog, cwd, discover(cwd).common);
    if (match) {
      const { folder, fromCommon } = match;
      const verified = proveAssociation(catalog, folder, fromCommon, cwd, context.canonical, options);
      if (verified) {
        const { worktree, repo, realPath } = verified;
        if (fromCommon && (worktree.storage === "native" || readRoamMachineRole(catalog, dirname(catalog.raw.name)) === "box")) {
          // If local preparation fails, the sibling still needs its own
          // native project; only the separately proved repo is shared.
          const { info } = nativeProject(cwd, context, discover);
          return { repo, info: { ...info, repoKey: repo.key.slice("repo:".length), repoDbPath: repo.file } };
        }
        if (fromCommon) return { repo };
        const stateRoot = worktree.storage === "private" ? privateStateRoot(catalog, folder.worktreeKey) : dirname(worktree.file);
        return linkedProject(folder.path, realPath, context.actualCwd ?? realPath, discover(cwd).common, worktree, repo, stateRoot);
      }
      assertNativeFallbackAllowed(catalog);
      return { ...nativeProject(cwd, context, discover), staleNativeAssociation: true as const };
    }
  }
  return nativeProject(cwd, context, discover);
}

function requireProject(result: FolderResolution, cwd: string): EffectiveProject {
  if (!result.info) throw new Error(`Private project store is not associated with worktree ${cwd}`);
  return result;
}

/** Path-only callers do not register projects or acquire a writable catalog. */
export function resolveCatalogPaths(cwd: string): Pick<ProjectInfo, "worktreeRoot" | "stateRoot" | "repoKey" | "repoDbPath" | "storage"> {
  return withGitDiscovery(discover => readCatalog(catalog => requireProject(resolveFolder(catalog, cwd, discover), cwd).info, { mode: "resolve-paths" }), cwd);
}

export function resolveCatalogRepoRoot(cwd: string): string | undefined {
  return withGitDiscovery(discover => readCatalog(catalog => {
    const result = resolveFolder(catalog, cwd, discover);
    if (!result.info) return dirname(result.repo.file);
    return result.info.repoKey === undefined ? undefined : dirname(result.info.repoDbPath);
  }, { mode: "resolve-paths" }), cwd);
}

function staleNativePlacement(target: string, actualCwd: string, discover: DiscoverGit): EffectiveProject {
  const canonical = realpathSync(target);
  return { ...nativeProject(target, { canonical, actualCwd }, discover), staleNativeAssociation: true };
}

function resolvePlacement(catalog: Db, placement: LinkedStorePlacement, cwd: string,
  binding: string | undefined, discover: DiscoverGit, options: StoreOpenOptions): EffectiveProject {
  const worktree = readStoreLink(catalog, placement.worktreeKey), repo = readStoreLink(catalog, placement.repoKey);
  if (!worktree || !repo) throw new StoreProofError("Missing store link for local placement");
  if (worktree.storage !== repo.storage) throw new Error("Local store placement has mixed storage");
  try {
    return provePlacement(catalog, placement.cwd, cwd, worktree, repo, discover, options);
  } catch (error) {
    if (worktree.storage !== "native" || !(error instanceof StoreProofError)) throw error;
    assertNativeFallbackAllowed(catalog);
    const target = binding || (statSync(placement.cwd, { throwIfNoEntry: false })?.isDirectory() ? placement.cwd : cwd);
    return staleNativePlacement(target, cwd, discover);
  }
}

function provePlacement(catalog: Db, placementCwd: string, cwd: string, worktree: StoreLink, repo: StoreLink,
  discover: DiscoverGit, options: StoreOpenOptions): EffectiveProject {
  const worktreeKey = worktree.key, repoKey = repo.key;
  const open = (file: string) => openDbReadOnly(file, options);
  openLinkedStore(catalog, worktree, open).close();
  openLinkedStore(catalog, repo, open).close();
  let canonical: string;
  try { canonical = realpathSync(placementCwd); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new StoreProofError("Local store placement cwd is missing", { cause: error });
  }
  if (canonical !== placementCwd) throw new StoreProofError("Local store placement cwd changed");
  const folder = readFolderAssociation(catalog, placementCwd);
  if (folder?.worktreeKey === worktreeKey && folder.repoKey === repoKey) {
    verifyAssociatedFolder(folder);
    const stateRoot = worktree.storage === "private" ? privateStateRoot(catalog, folder.worktreeKey) : dirname(worktree.file);
    return linkedProject(folder.path, placementCwd, cwd, discover(placementCwd).common, worktree, repo, stateRoot);
  }
  if (worktree.storage === "private") throw new StoreProofError("Local store placement has no matching folder association");
  // A returning session may launch from its original cwd while using a native
  // binding's stores elsewhere. Use the proved file, not the old binding row.
  const root = dirname(dirname(worktree.file));
  if (worktree.file !== join(root, ".spider", "project.db")) throw new StoreProofError("Local placement has no canonical native project");
  const bound = readFolderAssociation(catalog, root);
  if (bound) {
    if (bound.worktreeKey !== worktreeKey || bound.repoKey !== repoKey) throw new StoreProofError("Local store placement conflicts with the native folder association");
    verifyAssociatedFolder(bound);
  }
  const realPath = containsPath(root, placementCwd) ? placementCwd : root;
  return linkedProject(root, realPath, cwd, discover(realPath).common, worktree, repo, dirname(worktree.file));
}

function cwdBeforeBinding(cwd: string): string {
  try { return realpathSync(cwd); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    // The old cwd may no longer exist. It is not the path we resolve or open.
    return resolve(cwd);
  }
}

function selectSessionProject(catalog: Db | undefined, cwd: string, sessionId: string | undefined,
  canonicalCwd: string | undefined, discover: DiscoverGit, writable: boolean, options: StoreOpenOptions = {}): ProjectInfo {
  const binding = sessionId && catalog && (writable || catalog.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_bindings'").get())
    ? getBinding(catalog, sessionId) : undefined;
  const placement = catalog && sessionId ? readLocalStorePlacement(catalog, sessionId) : undefined;
  let project: EffectiveProject;
  if (catalog && placement?.kind === "linked") {
    project = resolvePlacement(catalog, placement, cwdBeforeBinding(cwd), binding, discover, options);

  } else {
    const effectiveCwd = binding || cwd;
    const canonical = canonicalCwd ?? realpathSync(effectiveCwd);
    const actualCwd = binding ? cwdBeforeBinding(cwd) : canonical;
    project = requireProject(resolveFolder(catalog, effectiveCwd, discover, { canonical, actualCwd }, options), effectiveCwd);
  }
  if (!project.worktree) {
    const files = project.repo ? [project.info.dbPath] : [project.info.dbPath, project.info.repoDbPath];
    assertNativeStoresUnfenced(catalog, options, ...files);
  }
  if (catalog && writable) {
    // Unlinked native projects with unchanged locators need no write to
    // resolve. If contended, only their last-seen timestamp may be skipped.
    const autoBind = sessionId && placement?.kind !== "linked" && !binding && !project.worktree && !project.info.gitCommonDir;
    if (autoBind) bindSession(catalog, sessionId, project.info.worktreeRoot);
    try { saveProject(catalog, project.info); }
    catch (error) {
      if (autoBind || project.worktree || project.repo || !(error as { code?: string }).code?.startsWith("SQLITE_BUSY") ||
          !sameRegistration(catalog, project.info)) throw error;
    }
  }
  return project.info;
}

/** Inspect the same selection Pi makes, using this machine's explicit catalog. */
export function resolveProjectReadOnlyIn(catalog: Db, cwd: string, sessionId?: string, options?: StoreOpenOptions): ProjectInfo {
  return withGitDiscovery(discover => catalog.raw.transaction(() =>
    selectSessionProject(catalog, cwd, sessionId, undefined, discover, false, options)).deferred());
}

/** Read-only resolution can use native paths if the catalog cannot be opened
 * and the global root has no roam entry. Registration still requires the catalog. */
export function resolveProject(cwd: string, opts?: ResolveProjectOptions): ProjectInfo {
  const sessionId = opts?.explicitCwd === false ? opts.sessionId : undefined;
  const canonicalCwd = sessionId ? undefined : realpathSync(cwd);
  const writable = opts?.mode !== "read-only";
  return withGitDiscovery(discover => {
    const read = (catalog?: Db) => selectSessionProject(catalog, cwd, sessionId, canonicalCwd, discover, writable);
    if (!writable) {
      let unavailable = false;
      const project = readCatalog(read, { mode: "resolve-paths", onUnavailable: () => { unavailable = true; } });
      return unavailable ? { ...project, catalogUnavailable: true } : project;
    }
    const catalog = openGlobal();
    // The upsert upgrades this snapshot to a writer. If another publisher
    // changes it first, retry the selection as well as the upsert.
    return catalog.withRetry(() => catalog.raw.transaction(() => read(catalog)).deferred());
  }, ...(sessionId ? [] : [cwd, canonicalCwd!]));
}

function sameRegistration(catalog: Db, info: ProjectRegistration): boolean {
  return !!catalog.prepare(`SELECT 1 FROM projects WHERE project_key=? AND real_path=?
    AND git_common_dir IS ? AND repo_key IS ? AND db_path=?`).get(
    info.projectKey, info.realPath, info.gitCommonDir ?? null, info.repoKey ?? null, info.dbPath);
}

function saveProject(catalog: Db, info: ProjectRegistration): void {
  catalog.prepare(
    `INSERT INTO projects (project_key, real_path, git_common_dir, repo_key, db_path, name, created_at, last_seen_at)
     VALUES (@project_key, @real_path, @git_common_dir, @repo_key, @db_path, @name, @now, @now)
     ON CONFLICT(project_key) DO UPDATE SET
       real_path = excluded.real_path,
       git_common_dir = excluded.git_common_dir,
       repo_key = excluded.repo_key,
       db_path = excluded.db_path,
       last_seen_at = excluded.last_seen_at`
  ).run({
    project_key: info.projectKey,
    real_path: info.realPath,
    git_common_dir: info.gitCommonDir ?? null,
    repo_key: info.repoKey ?? null,
    db_path: info.dbPath,
    name: info.name ?? null,
    now: Date.now(),
  });
}

export function registerProject(info: ProjectRegistration): void {
  const catalog = openGlobal();
  catalog.withRetry(() => saveProject(catalog, info));
}

export function openProject(projectKey: string, options: StoreOpenOptions = {}): Db {
  // The shared global handle keeps its normal timeout. A bounded open uses a
  // separate connection so it cannot change the timeout of other callers.
  if (options.busyTimeoutMs === undefined) openGlobal();
  else {
    const global = migrateOpened(openUnmigratedDbAt(globalDbPath(), {
      busyTimeoutMs: options.busyTimeoutMs, checkpointOnClose: false,
    }), "global", options);
    global.close();
  }
  return withGitDiscovery(discover => openWithCatalogFence("worktree", catalog => {
    const row = catalog?.prepare("SELECT real_path,db_path FROM projects WHERE project_key=?").get(projectKey) as
      { real_path: string; db_path: string } | undefined;
    if (!catalog || !row) throw new Error(`openProject: unknown project_key ${projectKey}`);
    if (hasFolderAssociations(catalog)) {
      const cwd = isAbsolute(projectKey) ? projectKey : row.real_path;
      const resolved = requireProject(resolveFolder(catalog, cwd, discover, {}, options), cwd);
      if (resolved.worktree) return { file: resolved.info.dbPath, link: resolved.worktree };
      if (resolved.staleNativeAssociation) return { file: resolved.info.dbPath };
    }
    if (isPrivateStorePath(catalog, row.db_path)) throw new StoreProofError("Missing folder association for the registered private store link");
    return { file: row.db_path };
  }, options));
}

/** Resolve a registry row with the catalog that supplied it. Background
 * inventory has no launch cwd and must not run Git in every project. */
export function resolveRegisteredProject(catalog: Db, row: {
  projectKey: string; dbPath: string; gitCommonDir?: string; repoKey?: string;
}): ProjectInfo {
  // Older registries recorded the Git common directory only in repo_key.
  const common = row.gitCommonDir ?? (row.repoKey && isAbsolute(row.repoKey) ? row.repoKey : undefined);
  return catalog.raw.transaction(() => {
    const resolved = requireProject(resolveFolder(catalog, row.projectKey, () => ({ root: row.projectKey, common })), row.projectKey);
    if (resolved.worktree || resolved.staleNativeAssociation) return resolved.info;
    if (isPrivateStorePath(catalog, row.dbPath)) throw new StoreProofError("Missing folder association for the registered private store link");
    return { ...resolved.info, dbPath: row.dbPath };
  }).deferred();
}

/** Open an already selected store for work such as reaping runs or marking
 * usage. Neither registration nor file creation is part of this operation.
 * Check for absence first, then require the file at SQLite open as well. */
export function openExistingStore(project: ProjectInfo, scope: "worktree" | "repo"): Db | undefined {
  const file = scope === "worktree" ? project.dbPath : project.repoDbPath;
  return withGitDiscovery(discover => openWithCatalogFence(scope, catalog => {
    if (scope === "repo") {
      const target = repoLocator(catalog, project, discover);
      if (!target) throw new StoreProofError("Missing repo store");
      return target;
    }
    if (!project.storeKeys) {
      if (catalog && isPrivateStorePath(catalog, file)) throw new StoreProofError("Missing project store link");
      return { file };
    }
    const link = catalog && readStoreLink(catalog, project.storeKeys.worktree);
    if (!link || link.file !== file || link.storage !== project.storage) throw new StoreProofError("Project database changed since project resolution");
    return { file, link };
  }, {}, true));
}

/** Publish a native project only after both stores and its owner are ready.
 * Recheck bindings and store links under the short catalog publication lock. */
export function openForWrite(project: ProjectInfo, scope: "worktree" | "repo", sessionId?: string, existing?: Db, sessionName?: string | null): Db {
  if (existing && (existing.raw.readonly || existing.raw.name !== (scope === "worktree" ? project.dbPath : project.repoDbPath))) {
    throw new StoreProofError("Unexpected store for write");
  }
  const catalog = openGlobal();
  const prepared = withGitDiscovery(discover => catalog.withRetry(() => {
    let worktree: Db | undefined, repo: Db | undefined;
    const cwd = sessionId ? project.cwd : project.realPath;
    const native = project.storage === "native" && !project.storeKeys;
    const select = () => {
      const selected = selectSessionProject(catalog, cwd, sessionId, undefined, discover, false);
      if (selected.projectKey !== project.projectKey || selected.dbPath !== project.dbPath || selected.repoDbPath !== project.repoDbPath ||
          selected.storeKeys?.worktree !== project.storeKeys?.worktree || selected.storeKeys?.repo !== project.storeKeys?.repo) {
        throw new StoreProofError("Project changed since resolution");
      }
      const registration = catalog.prepare("SELECT db_path FROM projects WHERE project_key=?").get(project.projectKey) as { db_path: string } | undefined;
      if (native && registration && registration.db_path !== project.dbPath)
        throw new StoreProofError("Project registration does not match the native store");
      return registration !== undefined;
    };
    const nativeStats = () => [project.dbPath, project.repoDbPath].map(file => {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new StoreProofError("Native store is not a regular file");
      return stat;
    });
    try {
      const plan = catalog.raw.transaction(() => {
        const registered = select();
        const stats = native ? nativeStats() : [];
        const pair = native && (!registered || stats.some(stat => !stat));
        const repoTarget = pair ? repoLocator(catalog, project, discover) : undefined;
        if (pair && !repoTarget) throw new StoreProofError("Missing repo store");
        const machine = pair ? catalog.prepare("SELECT machine_id FROM roam_meta WHERE id=1").pluck().get() : undefined;
        return { registered, pair, repoTarget, machine, stats };
      }).deferred();

      if (plan.pair) {
        const openTarget = (target: StoreLocator, kind: "worktree" | "repo") => {
          const present = lstatSync(target.file, { throwIfNoEntry: false }) !== undefined;
          const raw = existing && scope === kind ? existing : target.link
            ? openLinkedStore(catalog, target.link, file => openUnmigratedDbAt(file, { fileMustExist: true }))
            : openUnmigratedDbAt(target.file);
          try {
            if (plan.registered && present && !target.link && raw.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='roam_meta'").get()) {
              const machine = raw.prepare("SELECT machine_id FROM roam_meta WHERE id=1").pluck().get();
              if (machine && plan.machine && machine !== plan.machine) throw new StoreProofError("Native store identity does not match the registration");
            }
            return raw === existing ? raw : migrateOpened(raw, kind);
          } catch (error) {
            if (raw !== existing && raw.raw.open) raw.close();
            throw error;
          }
        };
        // Validate existing files before creating a missing sibling.
        const targets: Array<["worktree" | "repo", StoreLocator]> = [["worktree", { file: project.dbPath }], ["repo", plan.repoTarget!]];
        nativeStats();
        targets.sort((a, b) => Number(existsSync(b[1].file)) - Number(existsSync(a[1].file)));
        for (const [kind, target] of targets) {
          const opened = openTarget(target, kind);
          if (kind === "worktree") worktree = opened; else repo = opened;
        }
      } else if (native && sessionId) {
        worktree = scope === "worktree" && existing ? existing : migrateOpened(openUnmigratedDbAt(project.dbPath, { fileMustExist: true }), "worktree");
      }
      if (worktree && sessionId) worktree.raw.transaction(() => {
        if (worktree!.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(FENCE_MACHINE, FENCE_STREAM))
          throw new NativeStoreFenceError(project.dbPath);
        worktree!.prepare("INSERT OR IGNORE INTO sessions(id,name,reason,started_at) VALUES (?,?,?,?)")
          .run(sessionId, sessionName?.trim() || null, "first-write", Date.now());
      }).immediate();
      const preparedStats = native ? nativeStats() : [];
      if (native && preparedStats.some(stat => !stat)) throw new StoreProofError("Native store disappeared during preparation");
      if (plan.stats.some((stat, index) => stat && (stat.dev !== preparedStats[index]?.dev || stat.ino !== preparedStats[index]?.ino)))
        throw new StoreProofError("Native store changed during preparation");

      catalog.raw.transaction(() => {
        select();
        if (plan.pair && (!isDeepStrictEqual(repoLocator(catalog, project, discover), plan.repoTarget) ||
            catalog.prepare("SELECT machine_id FROM roam_meta WHERE id=1").pluck().get() !== plan.machine)) {
          throw new StoreProofError("Project changed since resolution");
        }
        if (native && nativeStats().some((stat, index) => !stat || stat.dev !== preparedStats[index]?.dev || stat.ino !== preparedStats[index]?.ino))
          throw new StoreProofError("Native store changed during preparation");
        selectSessionProject(catalog, cwd, sessionId, undefined, discover, true);
      }).immediate();
      const result = scope === "worktree" ? worktree : repo;
      if (worktree && worktree !== result && worktree !== existing) worktree.close();
      if (repo && repo !== result && repo !== existing) repo.close();
      return result;
    } catch (error) {
      if (worktree && worktree !== existing) worktree.close();
      if (repo && repo !== existing) repo.close();
      throw error;
    }
  }));
  if (prepared) return prepared;
  if (existing) return existing;
  if (scope === "repo") return openRepo(project);
  const db = openProject(project.projectKey);
  if (db.raw.name === project.dbPath) return db;
  db.close();
  throw new StoreProofError("Project database changed since session resolution");
}

/** A private empty schema lets ordinary queries keep their exact result
 * shapes when the project has never been written. No file or registry row. */
export function openEmptyStore(scope: "worktree" | "repo"): Db {
  const db = openMemoryDb();
  try {
    db.exec(scope === "worktree" ? WORKTREE_SCHEMA_V15 : REPO_SCHEMA);
    db.pragma("query_only = ON");
    return db;
  } catch (error) { db.close(); throw error; }
}

/** An existing project snapshot. A linked file is re-proved at open. */
export function openProjectReadOnly(project: ProjectInfo, options: StoreOpenOptions = {}): Db | undefined {
  return readCatalog(catalog => {
    if (!project.storeKeys) {
      assertNativeStoresUnfenced(catalog, options, project.dbPath);
      return openDbReadOnly(project.dbPath, options);
    }
    if (!catalog) throw new StoreProofError("Missing catalog for project store link");
    const link = readStoreLink(catalog, project.storeKeys.worktree);
    if (!link || link.file !== project.dbPath || link.storage !== project.storage) throw new StoreProofError("Project store link changed since project resolution");
    return openLinkedStore(catalog, link, file => openDbReadOnly(file, options));
  }, options);
}

function repoLocator(catalog: Db | undefined, repo: ProjectInfo | string, discover: DiscoverGit,
  options: StoreOpenOptions = {}): StoreLocator | undefined {
  if (typeof repo === "string") {
    if (catalog) {
      const key = readStoreLink(catalog, `repo:${repo}`);
      const qualified = repo.startsWith("repo:") ? readStoreLink(catalog, repo as `repo:${string}`) : undefined;
      if (key && qualified) throw new Error("Ambiguous repo identity");
      const link = key ?? qualified;
      if (link) return { file: link.file, link };
    }
    // Legacy callers pass the native Git common directory, not an arbitrary
    // local folder, a checkout path, or a string to join as a filename.
    if (!isAbsolute(repo) || resolve(repo) !== repo || discover(repo).common !== repo) return undefined;
    const resolved = resolveFolder(catalog, repo, discover, {}, options);
    if (!resolved.info) return { file: resolved.repo.file, link: resolved.repo };
    return { file: resolved.info.repoDbPath, link: resolved.repo };
  }
  const resolved = requireProject(resolveFolder(catalog, repo.realPath, discover, { canonical: realpathSync(repo.realPath) }, options), repo.realPath);
  if (resolved.info.repoDbPath === repo.repoDbPath && resolved.info.repoKey === repo.repoKey && resolved.info.storage === repo.storage)
    return { file: resolved.info.repoDbPath, link: resolved.repo };
  // A proved native placement can use a bound project with no folder link.
  if (catalog && repo.storage === "native" && repo.storeKeys && !resolved.worktree && !resolved.repo) {
    const projectLink = verifyStoreLink(catalog, repo.storeKeys.worktree, options);
    const link = verifyStoreLink(catalog, repo.storeKeys.repo, options);
    if (projectLink.storage === "native" && projectLink.file === resolved.info.dbPath && projectLink.file === repo.dbPath &&
        link.storage === "native" && link.file === repo.repoDbPath && link.key === `repo:${repo.repoKey}`)
      return { file: link.file, link };
  }
  throw new StoreProofError("Repo store link changed since project resolution");
}

export function openRepo(repo: ProjectInfo | string, options: StoreOpenOptions = {}): Db {
  return withGitDiscovery(discover => openWithCatalogFence("repo", catalog => {
    const target = repoLocator(catalog, repo, discover, options);
    if (!target) throw new Error(`openRepo: invalid or unknown repo identity ${repo}`);
    return target;
  }, options));
}

/** Open and migrate an existing repo for a repo-only write, without creating it. */
export function openExistingRepo(repo: ProjectInfo | string, options: StoreOpenOptions = {}): Db | undefined {
  return withGitDiscovery(discover => openWithCatalogFence("repo", catalog => {
    const target = repoLocator(catalog, repo, discover, options);
    if (!target) throw new Error(`openExistingRepo: invalid or unknown repo identity ${repo}`);
    return target;
  }, options, true));
}

export function openRepoReadOnly(repo: ProjectInfo | string, options: StoreOpenOptions = {}): Db | undefined {
  return withGitDiscovery(discover => readCatalog(catalog => {
    const target = repoLocator(catalog, repo, discover, options);
    if (!target) return undefined;
    if (!target.link) assertNativeStoresUnfenced(catalog, options, target.file);
    return target.link ? openLinkedStore(catalog!, target.link, file => openDbReadOnly(file, options)) : openDbReadOnly(target.file, options);
  }, typeof repo !== "string" && repo.storage === "native" && !repo.storeKeys ? { ...options, mode: "resolve-paths" } : options));
}

type ExplicitDbOptions = { checkpointOnClose?: boolean; allowRoamStoreCreation?: boolean; busyTimeoutMs?: number };

/** Open and migrate a DB at an absolute path. Scope defaults to global for
 * spider.db and worktree otherwise. Creating a DB under roam/stores or
 * roam/state requires explicit opt-in. */
export function openDbAt(absPath: string, scope?: Scope, options: ExplicitDbOptions = {}): Db {
  const resolved: Scope = scope ?? (absPath === join(paths.globalRoot, "spider.db") ? "global" : "worktree");
  return migrateOpened(openUnmigratedDbAt(absPath, options), resolved, options);
}

function isRoamStateOrStorePath(file: string): boolean {
  const root = dirname(globalDbPath());
  const reserved = (dir: string) => containsPath(join(dir, "roam", "stores"), file) || containsPath(join(dir, "roam", "state"), file);
  if (reserved(root)) return true;
  // Private locators use the canonical global root, even if configured by alias.
  try { return reserved(realpathSync(root)); }
  catch { return false; }
}

function openUnmigratedDbAt(absPath: string, options: ExplicitDbOptions & { fileMustExist?: boolean } = {}): Db {
  if (!isAbsolute(absPath) || (process.platform === "win32" && /^[\\/](?![\\/])/.test(absPath)))
    throw new Error("openDbAt: expected an absolute path");
  assertTestDbPath(absPath);
  const { allowRoamStoreCreation, checkpointOnClose } = options;
  const reserved = !allowRoamStoreCreation && isRoamStateOrStorePath(absPath);
  if (reserved && !existsSync(absPath)) throw new Error("openDbAt: refusing to create a DB under roam/stores or roam/state");
  const fileMustExist = reserved || options.fileMustExist;
  if (!fileMustExist) mkdirSync(dirname(absPath), { recursive: true });
  return openDb(absPath, { checkpointOnClose, fileMustExist, busyTimeoutMs: options.busyTimeoutMs, maxCoreSchemaVersion: SCHEMA_VERSION });
}

function migrateOpened(db: Db, scope: Scope, options: StoreOpenOptions = {}): Db {
  try {
    // A bounded maintenance open must not add the normal retry backoff to
    // its short SQLite wait. Other callers retain the default retry policy.
    const migrationDb = options.busyTimeoutMs === undefined ? db : { ...db, withRetry: <T>(fn: () => T): T => fn() };
    migrate(migrationDb, scope === "project" ? "worktree" : scope, undefined, { abortOnIndexBusy: options.abortOnIndexBusy });
    return db;
  } catch (error) {
    db.raw.close();
    throw error;
  }
}

/** An explicit cwd open does not register or bind a project. */
export function openProjectByPath(cwd: string): Db {
  const canonical = realpathSync(cwd);
  return withGitDiscovery(discover => openWithCatalogFence("worktree", catalog => {
    const project = requireProject(resolveFolder(catalog, cwd, discover, { canonical }), cwd);
    return { file: project.info.dbPath, link: project.worktree };
  }), cwd, canonical);
}
