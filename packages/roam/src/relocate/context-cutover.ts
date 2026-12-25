import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SCHEMA_VERSION, assertTestConfigPath, getBinding, openDb, openDbReadOnly, readLocalRoamMachineRole, resolveProjectReadOnlyIn, type Db } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { readMachineIdentity } from "@spider/db-core/roam/machine";
import { roamMachineRoleMatches, writeRoamMachineRole } from "@spider/db-core/roam/machine-role";
import { openRoamPathReadOnly, type RoamCatalogSource } from "@spider/db-core/roam/reads";
import { legacyCutoverLocator, linkLegacyCutoverStore } from "@spider/db-core/roam/repo-map";
import { associateFolder, containsPath, listStoreLinks, matchesSavedInodeAtSamePath, openLinkedStore, readStoreLink } from "@spider/db-core/roam/store-links";
import { storeScope } from "@spider/db-core/roam/codec";
import type { StoreKey } from "@spider/db-core/roam/types";
import type { RoamConfig } from "../contracts";
import { readLocalRoamIdentity } from "../local-identity";
import { inspectOldWorkspaceArtifacts } from "../staging";
import { inspectSessionSync } from "../session-file";
import { parseConfig, withoutWorkspaceLimit } from "../config";
import { openDiagnosticSnapshot } from "../diagnostic-snapshot";
import { parseMoveStores } from "./folder-registry";
import { readManagedHome, sameManagedHome } from "./home";
import { object, parseLegacyPlacement, parseNativeOrigin, parsePlacementV1, readCutoverJournal, type JournalCutoverCause } from "./journal";
import { nativeLogicalPath, type LogicalPath } from "./logical-path";
import { hasLocalRecord, localRecordRows, nativeOriginRecord, readLocalRecord, writeLocalRecord } from "./local-records";
import { readMovePolicy } from "./move-policy";
import type { LegacySessionPlacement, PlacementV1, SessionId, SettledHome } from "./types";

const unconverted = "legacy-record-unconverted" as const;
const managed = "relocate-managed", legacyReceipt = "context-cutover-placement";
export type CutoverCause = JournalCutoverCause | "config-hold" | "placement-unproved" | "home-unproved" |
  "writers-unproved" | "transcript-unproved" | "store-unproved" | "inventory-unproved";
export const oldHoldsGuide = "docs/guide/roaming-upgrade.md#resolve-old-holds";

class CutoverFailure extends Error {
  constructor(readonly code: CutoverCause, message: string, cause?: unknown) { super(message, { cause }); }
}
function proof<T>(code: CutoverCause, read: () => T): T {
  try { return read(); }
  catch (cause) { throw new CutoverFailure(code, cause instanceof Error ? cause.message : "Proof unavailable", cause); }
}
const refusalCause = (cause: unknown, fallback: CutoverCause) => cause instanceof CutoverFailure ? cause.code : fallback;

export interface CutoverInventory {
  globalBlockers: string[];
  sessionBlockers: Record<string, typeof unconverted>;
  sessionCauses: Record<string, CutoverCause>;
  converted: string[];
  archivalCandidates: string[];
  workspaceArtifacts: string[];
  pendingArrivals: string[];
  blockedStores: StoreKey[];
  staleNativeLinks: StoreKey[];
  policy: { sha256: string; permittedPaths: readonly string[] } | null;
}
export interface CutoverOptions {
  afterPrivateCopy?(key: StoreKey): void;
  onConversionRefused?(sessionId: string, cause: unknown): void;
}

const empty = (): CutoverInventory => ({ globalBlockers: [], sessionBlockers: Object.create(null), sessionCauses: Object.create(null), converted: [], archivalCandidates: [],
  workspaceArtifacts: [], pendingArrivals: [], blockedStores: [], staleNativeLinks: [], policy: null });
const hasTable = (db: Db, name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const filePresent = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

function localIdentity(root: string, db: Db, config: RoamConfig): void {
  if (readMachineIdentity(root) !== config.machineId) throw new Error("Machine identity does not match configuration");
  if (!db.prepare("SELECT 1 FROM roam_meta WHERE id=1 AND machine_id=? AND (store_key IS NULL OR store_key='global')").get(config.machineId))
    throw new Error("Global store identity does not match configuration");
}

/** A role record is adopted only from the locally verified enrollment. */
export function ensureCutoverMachineRole(root: string, db: Db, config: RoamConfig): void {
  localIdentity(root, db, config);
  const record = { version: 1 as const, role: config.role, machineId: config.machineId, hubMachineId: config.hubMachineId };
  function needsRole() {
    return !(config.role === "box" && readLocal(db, "supervisor-revoked", config.machineId)) && !roamMachineRoleMatches(db, record);
  }
  if (db.raw.transaction(needsRole).deferred()) db.raw.transaction(() => {
    if (needsRole()) writeRoamMachineRole(db, record);
  }).immediate();
}

function cleanConfig(root: string): void {
  const file = join(root, "roam", "config.json"), before = readFileSync(file, "utf8");
  const input: unknown = JSON.parse(before), cleaned = withoutWorkspaceLimit(input);
  if (cleaned === input) return;
  parseConfig(cleaned);
  const temp = join(dirname(file), `.cutover-${randomUUID()}.json`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(cleaned, null, 2) + "\n"); fsyncSync(fd); }
    finally { closeSync(fd); }
    if (readFileSync(file, "utf8") !== before) throw new Error("Roaming config changed during cutover");
    renameSync(temp, file);
    const directory = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally { if (filePresent(temp)) unlinkSync(temp); }
}

function folderIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n || realpathSync(path) !== path || stat.uid !== BigInt(process.getuid?.() ?? stat.uid))
    throw new Error("Unverified legacy working folder");
  return { path, dev: String(stat.dev), ino: String(stat.ino) };
}

function ownerNotQuiescent(root: string, id: string): boolean {
  // Admission has not obtained a lease yet. A retained or unreadable lock is
  // not permission to move the DB out from under an old process.
  const key = createHash("sha256").update(id).digest("hex");
  return filePresent(join(root, "herdr", "id-locks", `${key}.json`));
}

function leaseNotQuiescent(root: string, file: string): boolean {
  const key = createHash("sha256").update(file).digest("hex");
  return filePresent(join(root, "herdr", "leases", `${key}.json`));
}

/** On the enrolled Linux host, refuse retained DB handles and lockless Pi in
 * the checkout. The rollout stops writers before this check; SQLite's writer
 * lock below prevents a concurrent transaction from entering the snapshot. */
export function assertBoxWritersQuiescent(files: readonly string[], folders: readonly string[],
  processRoot: string | null = process.platform === "linux" ? "/proc" : null,
  readDirectory: (file: string) => string[] = readdirSync): void {
  if (!processRoot) return;
  const watched = new Set(files.flatMap(file => [file, `${file}-wal`, `${file}-shm`]));
  const uid = process.getuid?.();
  for (const pid of readDirectory(processRoot).filter(name => /^\d+$/.test(name) && Number(name) !== process.pid)) {
    const proc = join(processRoot, pid);
    try {
      if (lstatSync(proc).uid !== uid) continue;
      const pi = readFileSync(join(proc, "comm"), "utf8").trim() === "pi";
      if (pi) {
        const cwd = readlinkSync(join(proc, "cwd")).replace(/ \(deleted\)$/, "");
        if (folders.some(folder => containsPath(folder, cwd))) throw new Error("A local Pi process is still in a mapped checkout");
      }
      const directory = join(proc, "fd");
      const denied = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
      let descriptors: string[];
      try { descriptors = readDirectory(directory); }
      catch (error) {
        // Procfs can deny the directory itself even when comm is readable.
        // Keep unknown Pi owners blocking; the store transaction fences writes.
        if (!pi && denied(error)) continue;
        throw error;
      }
      for (const fd of descriptors) {
        let file: string;
        try { file = readlinkSync(join(directory, fd)); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") continue;
          // Some kernels restrict /proc for other processes of this uid.
          if (!pi && denied(error)) break;
          throw error;
        }
        if (watched.has(file) || watched.has(file.replace(/ \(deleted\)$/, ""))) throw new Error("A local process still has a mapped store open");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        if (/\) Z /.test(readFileSync(join(proc, "stat"), "utf8"))) continue;
      } catch (probeError) {
        if ((probeError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw probeError;
      }
      throw error;
    }
  }
}

function provedNativeOrigin(db: Db, config: RoamConfig, old: LegacySessionPlacement, native: LegacySessionPlacement | null | undefined) {
  if (config.role !== "hub" || config.machineId !== old.historyMachine || old.machineId !== old.historyMachine) return null;
  try {
    const saved = readLocal(db, nativeOriginRecord, old.sessionId);
    const folder = folderIdentity(old.cwd);
    if (native !== undefined && (!native || native.cwd !== old.cwd || native.file !== old.file ||
        !isDeepStrictEqual(legacyPlacementStores(native), legacyPlacementStores(old)))) return null;
    if (saved === undefined && !native) return null;
    const proof = saved === undefined ? { machineId: old.machineId, folder, file: old.file } : parseNativeOrigin(saved);
    if (proof.machineId !== old.machineId || proof.file !== old.file || folder.path !== proof.folder.path ||
        !matchesSavedInodeAtSamePath(proof.folder, folder)) return null;
    return { nativeOrigin: proof, logicalPath: nativeLogicalPath(old.cwd, homedir()) };
  } catch { return null; }
}

const legacyPlacementReceipt = (db: Db, placement: PlacementV1) =>
  readLocal<{ home: SettledHome; placement: PlacementV1; old: LegacySessionPlacement }>(db, legacyReceipt, placement.sessionId);

export function isConvertedLegacyPlacement(db: Db, placement: PlacementV1): boolean {
  return isDeepStrictEqual(legacyPlacementReceipt(db, placement)?.placement, placement);
}

export function convertedLegacyArrival(db: Db, home: SettledHome, placement: PlacementV1): boolean {
  const saved = legacyPlacementReceipt(db, placement);
  return !!saved && saved.home.moveId === home.moveId && saved.home.machineId === home.machineId && saved.home.epoch <= home.epoch &&
    isDeepStrictEqual(saved.placement, placement);
}

/** An enrolled hub can supply the missing relative path, never a new local file or store. */
export function recoverBoxLegacyLogicalPath(db: Db, home: SettledHome, placement: PlacementV1, logicalPath: LogicalPath): PlacementV1 {
  return db.raw.transaction(() => {
    const saved = legacyPlacementReceipt(db, placement);
    if (placement.logicalPath !== null || !saved || !convertedLegacyArrival(db, home, placement) ||
        !sameManagedHome(readManagedHome(db, home.sessionId), home) ||
        !isDeepStrictEqual(readLocalRecord(db, managed, home.sessionId).value, placement))
      throw new Error("The legacy box placement changed before its logical path could be recovered");
    const recovered = { ...placement, logicalPath };
    writeLocal(db, legacyReceipt, home.sessionId, { ...saved, placement: recovered });
    writeLocalRecord(db, managed, home.sessionId, recovered);
    return recovered;
  }).immediate();
}

function legacyPlacementStores(old: LegacySessionPlacement) {
  const stores = parseMoveStores([`worktree:${old.repoKey}:${old.workspaceId}`, `repo:${old.repoKey}`]);
  if (!old.stores.includes(stores[0]) || old.stores.some(key => key !== "global" && !stores.some(store => store === key)))
    throw new Error("Conflicting old store roster");
  return stores;
}

type PendingMaps = ReadonlyMap<StoreKey, NonNullable<Parameters<typeof legacyCutoverLocator>[2]>>;

type BoxStoreCopy = { key: StoreKey; file: string; cwd: string };

function assertBoxCopiesQuiescent(root: string, db: Db, copies: readonly BoxStoreCopy[], pending: PendingMaps, blocked: Readonly<Record<string, string>>,
  open: typeof openRoamPathReadOnly = openRoamPathReadOnly): void {
  const folders = new Set<string>(), projects = new Map<string, boolean>();
  const addWorkspace = (key: StoreKey, cwd: string) => {
    folders.add(cwd);
    const project = readStoreLink(db, key)?.file ?? legacyCutoverLocator(db, key, pending.get(key));
    if (!projects.has(project)) projects.set(project, false); // Unused maps may have no DB.
  };
  for (const { key, file, cwd } of copies) {
    if (!filePresent(cwd)) throw new Error("The mapped working folder is unavailable");
    folders.add(cwd);
    if (key.startsWith("worktree:")) {
      projects.set(file, true);
      const at = key.lastIndexOf(":"), mapped = db.prepare("SELECT path FROM roam_workspace_maps WHERE repo_key=? AND workspace_id=?")
        .pluck().get(key.slice("worktree:".length, at), key.slice(at + 1)) as string | undefined;
      if (mapped) folders.add(mapped);
    } else if (key.startsWith("repo:")) {
      const repo = key.slice("repo:".length);
      const maps = db.prepare("SELECT workspace_id,path FROM roam_workspace_maps WHERE repo_key=?").all(repo) as { workspace_id: string; path: string }[];
      for (const { workspace_id, path } of maps) addWorkspace(`worktree:${repo}:${workspace_id}`, path);
      for (const [worktree, intent] of pending) {
        if (intent.kind === "workspace" && worktree.slice("worktree:".length, worktree.lastIndexOf(":")) === repo)
          addWorkspace(worktree, intent.target_path);
      }
    }
  }
  for (const [file, required] of projects) {
    const project = open(file);
    if (!project) {
      if (required) throw new Error("The mapped worktree store is unavailable");
      continue;
    }
    try {
      const ids = project.prepare("SELECT id FROM sessions").pluck().iterate() as Iterable<string>;
      for (const id of ids) if (ownerNotQuiescent(root, id) || Object.hasOwn(blocked, id))
        throw new Error("A mapped worktree session is not quiescent");
    } finally { project.close(); }
  }
  assertBoxWritersQuiescent(copies.map(copy => copy.file), [...folders]);
}

function proveLegacyPlacement(root: string, db: Db, config: RoamConfig, home: SettledHome | null, old: LegacySessionPlacement, pending: PendingMaps,
  source: RoamCatalogSource = db, open: typeof openRoamPathReadOnly = openRoamPathReadOnly) {
  const stores = proof("store-unproved", () => legacyPlacementStores(old));
  proof("writers-unproved", () => {
    if (ownerNotQuiescent(root, old.sessionId) || leaseNotQuiescent(root, old.file)) throw new Error("The exact old transcript is still locked");
  });
  const folder = proof("transcript-unproved", () => {
    if (resolve(old.file) !== old.file || realpathSync(old.file) !== old.file || inspectSessionSync(old.file, old.sessionId, config.limits).cwd !== old.cwd)
      throw new Error("The exact old transcript cannot be proved");
    if (home) {
      const location = db.prepare("SELECT file,cwd FROM roam_locations WHERE session_id=?").get(old.sessionId) as { file: string | null; cwd: string | null } | undefined;
      if (location && (location.file !== null && location.file !== old.file || location.cwd !== null && location.cwd !== old.cwd)) throw new Error("The old local location differs");
    }
    return folderIdentity(old.cwd);
  });
  return proof("store-unproved", () => {
    const locator = (key: StoreKey) => {
      const link = readStoreLink(source, key);
      if (!link) return legacyCutoverLocator(db, key, pending.get(key), source);
      openLinkedStore(source, link, open).close();
      return link.file;
    };
    const projectPath = locator(stores[0]), repoPath = locator(stores[1]);
    const binding = getBinding(db, old.sessionId);
    // The actual binding must agree before publication. Doctor never opens it live.
    if (binding && source === db) {
      const effective = resolveProjectReadOnlyIn(db, binding);
      if (effective.dbPath !== projectPath || effective.repoDbPath !== repoPath) throw new Error("The old binding selects different stores");
    }
    const repo = open(repoPath);
    if (!repo) throw new Error("Old repo store is missing");
    repo.close();
    const project = open(projectPath);
    if (!project) throw new Error("Old project store is missing");
    try {
      const row = project.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(old.sessionId);
      const member = project.prepare("SELECT state,epoch FROM roam_sessions WHERE session_id=?").get(old.sessionId) as { state: string; epoch: number } | undefined;
      if (row !== old.historyMachine || home && (member?.epoch !== home.epoch || member.state !== (home.state === "running" ? "active" : "frozen")))
        throw new Error("Old store does not prove this session generation and origin");
    } finally { project.close(); }
    return { stores, folder, projectPath, repoPath };
  });
}

function proveBoxCopies(root: string, db: Db, old: LegacySessionPlacement, paths: ReturnType<typeof proveLegacyPlacement>, pending: PendingMaps,
  blocked: Readonly<Record<string, string>>, open?: typeof openRoamPathReadOnly): void {
  const copies = [paths.projectPath, paths.repoPath].flatMap((file, i) => readStoreLink(db, paths.stores[i]) ? [] : [{ key: paths.stores[i], file, cwd: old.cwd }]);
  if (copies.length) proof("writers-unproved", () => assertBoxCopiesQuiescent(root, db, copies, pending, blocked, open));
}

function convertPlacement(root: string, db: Db, config: RoamConfig, home: SettledHome, old: LegacySessionPlacement,
  role: "hub" | "box", pending: PendingMaps, blocked: Readonly<Record<string, string>>, native: LegacySessionPlacement | null | undefined, options?: CutoverOptions): void {
  const paths = proveLegacyPlacement(root, db, config, home, old, pending), { stores, folder } = paths;
  if (role === "box") proveBoxCopies(root, db, old, paths, pending, blocked);
  const repo = linkLegacyCutoverStore(db, stores[1], role, pending.get(stores[1]), options?.afterPrivateCopy);
  const worktree = linkLegacyCutoverStore(db, stores[0], role, pending.get(stores[0]), options?.afterPrivateCopy);
  if (!repo || !worktree || repo.storage !== (role === "hub" ? "native" : "private") || worktree.storage !== repo.storage) throw new Error("Required mapped stores are unavailable");
  const origin = provedNativeOrigin(db, config, old, native);
  const placement = parsePlacementV1({ version: 1, sessionId: old.sessionId, machineId: old.machineId, historyMachine: old.historyMachine,
    cwd: old.cwd, file: old.file, stores, logicalPath: origin?.logicalPath ?? null, nativeOrigin: origin?.nativeOrigin ?? null });
  associateFolder(db, { ...folder, worktreeKey: stores[0], repoKey: stores[1] });
  if (origin) writeLocal(db, nativeOriginRecord, old.sessionId, origin.nativeOrigin);
  writeLocal(db, legacyReceipt, old.sessionId, { home, placement, old });
  writeLocalRecord(db, managed, old.sessionId, placement);
}

/** Park the native proof while the authoritative home stays on its box. */
function parkLegacyNativeReturn(db: Db, root: string, config: RoamConfig, home: SettledHome, native: LegacySessionPlacement, pending: PendingMaps) {
  return db.raw.transaction(() => {
    const saved = readLocalRecord(db, managed, home.sessionId);
    if ((saved.own && (saved.ownCorrupt || !isDeepStrictEqual(saved.value, native))) ||
        !sameManagedHome(readManagedHome(db, home.sessionId), home)) return;
    const origin = provedNativeOrigin(db, config, native, native);
    if (!origin) return;
    // The local session row and both native files must still match. The local
    // membership epoch, unlike the parked transcript, belongs to the old home.
    const { stores, folder } = proveLegacyPlacement(root, db, config, null, native, pending);
    if (folder.path !== origin.nativeOrigin.folder.path || !matchesSavedInodeAtSamePath(origin.nativeOrigin.folder, folder)) return;
    for (const key of stores) if (linkLegacyCutoverStore(db, key, "hub", pending.get(key))?.storage !== "native")
      throw new Error("Missing native return store");
    const placement = parsePlacementV1({ version: 1, sessionId: native.sessionId, machineId: native.machineId, historyMachine: native.historyMachine,
      logicalPath: origin.logicalPath, cwd: native.cwd, file: native.file, stores, nativeOrigin: origin.nativeOrigin });
    associateFolder(db, { ...folder, worktreeKey: stores[0], repoKey: stores[1] });
    writeLocal(db, nativeOriginRecord, native.sessionId, origin.nativeOrigin);
    writeLocalRecord(db, managed, native.sessionId, placement);
    return true;
  }).immediate();
}

/** Run the local cutover with writers quiescent, before opening project stores. */
export function runContextCutover(root: string, db: Db, config: RoamConfig, write: boolean, options?: CutoverOptions): CutoverInventory {
  const result = empty();
  const block = (id: string, cause: CutoverCause) => {
    result.sessionBlockers[id] = unconverted;
    result.sessionCauses[id] ??= cause;
  };
  try {
    localIdentity(root, db, config);
    let role: "hub" | "box" = "box";
    if (write) try { if (readLocalRoamMachineRole(root) === "hub") role = "hub"; } catch { /* An unknown role has no native authority. */ }
    const open = write ? openRoamPathReadOnly : (file: string) => openRoamPathReadOnly(file, openDiagnosticSnapshot);
    const source: RoamCatalogSource = write ? db : { globalPath: join(root, "spider.db"), machine: config.machineId,
      links: listStoreLinks(db), projects: [], repos: [], worktrees: [], redirects: [] };
    const journal = open(join(root, "roam", "journal.db"));
    try {
      const evidence = readCutoverJournal(db, journal, config.machineId);
      result.globalBlockers.push(...evidence.globalBlockers);
      for (const [id, cause] of evidence.blocked) block(id, cause);
      result.pendingArrivals.push(...evidence.pendingArrivals);
      result.archivalCandidates.push(...evidence.archivalCandidates);
      if (!write) result.workspaceArtifacts.push(...inspectOldWorkspaceArtifacts(join(root, "roam", "staging"), open));
      const holds = new Set<string>();
      for (const row of localRecordRows(db, "relocate-workspace-config-hold")) {
        try {
          const pair: unknown = JSON.parse(row.key ?? "null");
          if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== config.machineId || typeof pair[1] !== "string" || storeScope(pair[1]) !== "worktree")
            throw new Error("Unattributed old config hold");
          holds.add(pair[1]);
        } catch { result.globalBlockers.push("unattributed-config-hold"); }
      }
      const pending = new Map<StoreKey, NonNullable<Parameters<typeof legacyCutoverLocator>[2]>>();
      for (const row of localRecordRows(db, "mapping-intent")) {
        try {
          const value = object(row.value);
          if (value.kind === "repo-file") continue;
          if (!row.valid || row.key !== JSON.stringify([value.kind, value.identity]) || typeof value.store_key !== "string" ||
              typeof value.identity !== "string" || typeof value.target_path !== "string" ||
              value.command_json !== null && typeof value.command_json !== "string" ||
              !(value.kind === "repo" || value.kind === "workspace") || storeScope(value.store_key) === "global" || pending.has(value.store_key as StoreKey))
            throw new Error("Invalid old mapping intent");
          const store_key = value.store_key as StoreKey;
          pending.set(store_key, { kind: value.kind, identity: value.identity, target_path: value.target_path, store_key, command_json: value.command_json });
        } catch { result.globalBlockers.push("unattributed-checkout-map"); }
      }
      const isSettledAway = (home: SettledHome) => home.machineId !== config.machineId && !!home.moveId &&
        evidence.settledLegacy.get(home.moveId)?.machineId === home.machineId &&
        evidence.settledLegacy.get(home.moveId)?.sessionId === home.sessionId;
      const rows = localRecordRows(db, managed);
      const counts = new Map<string, number>();
      for (const { key } of rows) if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
      const blockedKeys = new Set<StoreKey>();
      const eligible: { id: SessionId; home: SettledHome; old: LegacySessionPlacement; keys: readonly StoreKey[] }[] = [];
      for (const { key, valid, value } of rows) {
        if (key === null) { result.globalBlockers.push("unattributed-old-placement"); continue; }
        let keys: readonly StoreKey[] = [];
        try {
          if (!valid || counts.get(key) !== 1) throw new Error("Unreadable old placement");
          const row = object(value), id = key as SessionId;
          if (row.version === 1) {
            const placement = parsePlacementV1(row);
            if (placement.sessionId !== id || placement.machineId !== config.machineId) throw new Error("Unverified placement");
            if (holds.has(placement.stores[0])) block(id, "config-hold");
            continue;
          }
          const old = parseLegacyPlacement(row);
          keys = [`worktree:${old.repoKey}:${old.workspaceId}`, `repo:${old.repoKey}`];
          const home = proof("home-unproved", () => readManagedHome(db, id));
          if (home && home.machineId !== config.machineId && old.sessionId === key && old.machineId === config.machineId && (
              config.role === "hub" && home.state !== "moving" && isSettledAway(home) ||
              config.role === "box" && evidence.supersededLegacy.get(id)?.some(placement => isDeepStrictEqual(placement, old))))
            continue; // A parked local copy does not control the authoritative home.
          if (holds.has(keys[0])) throw new CutoverFailure("config-hold", "Unresolved old config hold");
          if (result.sessionBlockers[key] || old.sessionId !== key || old.machineId !== config.machineId ||
              !home || home.state === "moving" || home.machineId !== old.machineId ||
              home.moveId && !isDeepStrictEqual(evidence.settledLegacy.get(home.moveId), old))
            throw new CutoverFailure("home-unproved", "Unsettled or ambiguous legacy home");
          if (!write) {
            const paths = proveLegacyPlacement(root, db, config, home, old, pending, source, open);
            if (config.role === "box") proveBoxCopies(root, db, old, paths, pending, result.sessionBlockers, open);
            continue;
          }
          if (result.globalBlockers.length || role !== config.role) throw new CutoverFailure("inventory-unproved", "Local authority or inventory is incomplete");
          eligible.push({ id, home, old, keys });
        } catch (cause) { block(key, refusalCause(cause, "placement-unproved")); for (const store of keys) blockedKeys.add(store); }
      }
      for (const { id, home, old, keys } of eligible) try {
        db.raw.transaction(() => {
          if (!isDeepStrictEqual(readManagedHome(db, id), home) || !isDeepStrictEqual(readLocalRecord(db, managed, id).value, old))
            throw new CutoverFailure("home-unproved", "Old home or placement changed during cutover");
          convertPlacement(root, db, config, home, old, role, pending, result.sessionBlockers, evidence.nativeSources.get(id)?.placement, options);
        }).immediate();
        result.converted.push(id);
      } catch (cause) {
        block(id, refusalCause(cause, "store-unproved"));
        for (const store of keys) blockedKeys.add(store);
        options?.onConversionRefused?.(id, cause);
      }
      if (write && role === "hub" && config.role === role && !result.globalBlockers.length) {
        for (const [id, { placement }] of evidence.nativeSources) {
          if (!placement || Object.hasOwn(result.sessionBlockers, id)) continue;
          try {
            const home = readManagedHome(db, id);
            if (home && home.state !== "moving" && isSettledAway(home) && parkLegacyNativeReturn(db, root, config, home, placement, pending))
              result.converted.push(id);
          } catch { /* No proved return path. The current box home can still Start or Stop. */ }
        }
      }
      const mapped = new Map<StoreKey, string>();
      for (const { repo_key, path } of db.prepare("SELECT repo_key,path FROM roam_repo_maps ORDER BY repo_key").all() as { repo_key: string; path: string }[])
        mapped.set(`repo:${repo_key}`, path);
      for (const { repo_key, workspace_id, path } of db.prepare("SELECT repo_key,workspace_id,path FROM roam_workspace_maps ORDER BY repo_key,workspace_id").all() as { repo_key: string; workspace_id: string; path: string }[])
        mapped.set(`worktree:${repo_key}:${workspace_id}`, path);
      for (const [key, intent] of pending) mapped.set(key, intent.target_path);
      for (const [key, cwd] of mapped) {
        if (blockedKeys.has(key)) continue;
        try {
          const intent = pending.get(key);
          const prior = readStoreLink(db, key);
          if (prior) continue;
          const file = legacyCutoverLocator(db, key, intent, source);
          // An unused map reserves a key but does not permit creating a DB.
          if (!filePresent(file) && !intent) { blockedKeys.add(key); continue; }
          if (write && !result.globalBlockers.length && role === config.role) {
            if (role === "box") assertBoxCopiesQuiescent(root, db, [{ key, file, cwd }], pending, result.sessionBlockers);
            linkLegacyCutoverStore(db, key, role, intent, options?.afterPrivateCopy);
          } else if (intent || write) blockedKeys.add(key);
        } catch { blockedKeys.add(key); }
      }
      result.blockedStores.push(...blockedKeys);
      if (write && !result.globalBlockers.length) cleanConfig(root);
      if (!write) {
        for (const link of listStoreLinks(db)) if (link.storage === "native") {
          try { openLinkedStore(source, link, open).close(); } catch { result.staleNativeLinks.push(link.key); }
        }
        try {
          const { policy, sha256 } = readMovePolicy(root, homedir());
          result.policy = { sha256, permittedPaths: policy.approvedParents.map(parent => parent.path) };
        } catch { /* A missing or unapproved policy is not proof of permitted paths. */ }
      }
    } finally { journal?.close(); }
  } catch { result.globalBlockers.push("cutover-inventory-unavailable"); }
  return result;
}

function useRoot(root: string, write: boolean, options?: CutoverOptions): CutoverInventory {
  const result = empty();
  const configFile = join(root, "roam", "config.json");
  try {
    if (!filePresent(configFile)) return result;
    assertTestConfigPath(configFile);
    const config = readLocalRoamIdentity(root, assertTestConfigPath), file = join(root, "spider.db");
    if (resolve(root) !== realpathSync(root)) throw new Error("Unsafe roaming root");
    const read = openRoamPathReadOnly(file, write ? undefined : openDiagnosticSnapshot);
    if (!read) throw new Error("Missing roaming catalog");
    try {
      if (!hasTable(read, "roam_cursors")) throw new Error("Missing roaming catalog tables");
      if (!write) return runContextCutover(root, read, config, false);
    } finally { read.close(); }
    const db = openDb(file, { fileMustExist: true, checkpointOnClose: false, maxCoreSchemaVersion: SCHEMA_VERSION, busyTimeoutMs: 0 });
    try {
      ensureCutoverMachineRole(root, db, config);
      return runContextCutover(root, db, config, true, options);
    } finally { db.close(); }
  } catch { result.globalBlockers.push("cutover-inventory-unavailable"); return result; }
}

export async function inspectContextCutover(root: string): Promise<CutoverInventory> { return useRoot(root, false); }
export async function cutoverContextRecords(root: string, options?: CutoverOptions): Promise<CutoverInventory> { return useRoot(root, true, options); }

type PiPlacementCheck = { ready: boolean; enrollment?: string };
let piCatalogCache: { file: string; version: string; sessions: Map<string, PiPlacementCheck> } | undefined;

function fileVersions(...files: string[]): string {
  return files.map(file => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino, stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "missing";
  }).join("|");
}

/** Pi may already own the ID lock and file lease. Leave conversion to the CLI. */
export function cutoverBeforePiResolution(root: string, sessionId: string, busyTimeoutMs?: number): boolean {
  if (!sessionId) return true;
  let own = false;
  try {
    const file = join(root, "spider.db"), version = fileVersions(file, `${file}-wal`, `${file}-journal`);
    if (piCatalogCache?.file !== file || piCatalogCache.version !== version) piCatalogCache = { file, version, sessions: new Map() };
    const { sessions } = piCatalogCache;
    const directory = join(root, "roam");
    const enrollmentVersion = () => fileVersions(root, directory, join(directory, "config.json"), join(directory, "machine.json"));
    const saved = sessions.get(sessionId);
    if (saved) {
      if (saved.enrollment === undefined) return saved.ready;
      own = true;
      if (saved.enrollment === enrollmentVersion()) return saved.ready;
    }
    const db = openRoamPathReadOnly(file, path => openDbReadOnly(path, { busyTimeoutMs }));
    if (!db) return !own;
    try {
      own = hasTable(db, "roam_cursors") && hasLocalRecord(db, managed, sessionId);
      if (!own) { sessions.set(sessionId, { ready: true }); return true; }
      const enrollment = enrollmentVersion();
      const config = readLocalRoamIdentity(root, assertTestConfigPath);
      const row = readLocalRecord(db, managed, sessionId);
      const value = row.value as { version?: unknown } | undefined;
      const placement = value?.version === 1 ? parsePlacementV1(value) : undefined;
      const ready = !!placement && placement.sessionId === sessionId && placement.machineId === config.machineId &&
        !hasLocalRecord(db, "relocate-workspace-config-hold", JSON.stringify([config.machineId, placement.stores[0]]));
      sessions.set(sessionId, { ready, enrollment });
      return ready;
    } finally { db.close(); }
  } catch {
    // Admission and store resolution still enforce their own catalog and home checks.
    return !own;
  }
}
