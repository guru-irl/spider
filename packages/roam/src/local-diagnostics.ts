import { inspectContextCutover, oldHoldsGuide, type CutoverCause } from "./relocate/context-cutover";
import { readMoveSetupDiagnostics } from "./setup-diagnostics";
import { addRowSkips, readPeerRowSkips, type RowSkipCounts } from "@spider/db-core/roam/apply";
import { localEntries } from "@spider/db-core/roam/local-state";
import type { V0Refusal } from "./relocate/types";
import { parsePrivateTransferDiagnostic, type PrivateTransferDiagnostic } from "./private-transfer-diagnostics";
import { corePinDiagnostics } from "./core-pin-diagnostics";
import { hubPlistDirectory, hubStartupDiagnostics, inspectHubService, observedHubServiceMode, type HubServiceObservation } from "./hub-service-diagnostics";
import { hubServiceExists, hubServiceFile, hubServiceSelectionMatches, type LaunchdPorts } from "./launchd";
import { inspectSupervisorCorePin } from "./enrollment";
import { hostingWarningDiagnostic, readHostingWarnings } from "./hosting-warning";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTestConfigPath, SCHEMA_VERSION, type Db } from "@spider/db-core";
import { openRoamStoreReadOnly, pendingSnapshotCommand, pendingSnapshotMessage, pendingSnapshots, roamStorePath, type RoamCatalog } from "@spider/db-core/roam/reads";
import { listStoreLinks } from "@spider/db-core/roam/store-links";
import { isRoamUuid, storeScope } from "@spider/db-core/roam/codec";
import { readLocal } from "@spider/db-core/roam/local-state";
import type { Scope, StoreKey } from "@spider/db-core/roam/types";
import { createProcessPresence, type PresenceBuild, type PresenceRecord } from "@spider/herdr/sessions/presence";
import { shellQuote } from "@spider/herdr/sessions/launch-environment";
import { inspectRoamPlacement } from "@spider/herdr/roam-placement";
import { bootIdChanged, inspectIdLock, listPendingIdLocks, localBootId } from "@spider/herdr/sessions/id-lock";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import { readManagedLinkObservation, readRelayObservation } from "@spider/intercom/broker/relay-observations";
import type { ProcessProbe } from "@spider/herdr/sessions/lease";
import { parseBuildId } from "../../../scripts/build-id.mjs";
import { loadConfig } from "./config";
import { DEFAULT_LIMITS, disabledIntercom, type Diagnostic, type RoamConfig } from "./contracts";
import { LEGACY_MOVE_UPGRADE_ADVICE, doctorLocal, inspectStore, localCaptureRequired, readStatus, syncedFolderDiagnostic, type DiagnosticMachine, type DiagnosticPorts, type DiagnosticStore, type LoadedConsumer, type PeerObservation, type RoamStatus, type UsageWorker } from "./diagnostics";
import { listStoreKeys, readStoreDiscoveryFacts, StoreInventoryError, storeInventoryDiagnostic } from "./store-inventory";
import { createDiagnosticSnapshotReader, openDiagnosticSnapshot } from "./diagnostic-snapshot";
import { readPendingMoves } from "./pending-moves";
import { isPeerFailureReason } from "./peer-errors";
import { RUNNING_INTENT_SOURCE_UNAVAILABLE } from "./supervisor";
import { createRunningIntentAuthority } from "./session-control";
import { inspectIntentReservations, inspectSuspendedIntents } from "./intent";
import { inspectAdoptedOwner } from "./launcher";
import { createIntercomRegistry, isIntercomRevocationComplete, type IntercomPairRecord } from "./intercom-registry";
import { inspectLocalIntercomDoctor } from "./intercom-doctor";
import { publicationDiagnostics } from "./intercom-publication";
import { formatRevocationGates } from "./cause-codes";
import { inspectIntercomReadiness, intercomReadinessDiagnostics, validIntercomReadiness, type IntercomReadiness } from "./intercom-readiness";
import { readPrivateBytes } from "./selected-files";
import { parseSyncedFolderSettings, syncedFolderSettingsLimit, syncedFolderSettingsName } from "./synced-folder/settings";
import { probeSyncedRoot, type SyncedFolderProvider } from "./synced-folder/roots";
import type { CheckedReader } from "./synced-folder/checked-reader";
import { PeerRouteJournalError, readWithheldManagedRouteAliases } from "./peer-publication";
import { linkManagerStartFailed } from "./relocate/relay-service";
import { readV0Routes, type V0Routes } from "./relocate/intercom-routes";
import { readManagedHome } from "./relocate/home";
import { invalidStopRecordRows } from "./relocate/local-records";
import { readCachedSessionStatus } from "./relocate/session-stop-store";
import { lookupExactRelocateSession } from "./relocate/session-catalog";
import type { SessionId } from "./relocate/types";

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
type SupervisorAutostart = "enabled" | "disabled" | "missing" | "unknown";
export async function inspectSupervisorAutostart(): Promise<SupervisorAutostart> {
  const v0 = "spider-roam-supervisor-v0.service", legacy = "spider-roam-supervisor.service";
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const present = (file: string): boolean => {
    try { lstatSync(file); return true; }
    catch (error) { if (missing(error)) return false; throw error; }
  };
  let unit: string | null;
  try {
    unit = present(join(configHome, "systemd", "user", v0)) ? v0
      : present(join(homedir(), ".config", "systemd", "user", legacy)) ? legacy : null;
  } catch { return "unknown"; }
  if (!unit) return "missing";
  return new Promise(resolve => {
    execFile("systemctl", ["--user", "is-enabled", unit], { timeout: 5000, maxBuffer: 4096 }, (error, stdout) => {
      const state = stdout.trim();
      if (!error && state === "enabled") resolve("enabled");
      else if (!error && state === "enabled-runtime" || error && error.code === 1 && state === "disabled") resolve("disabled");
      else resolve("unknown");
    });
  });
}
const legacyRepairGuide = "docs/guide/roaming-upgrade.md#settle-old-work-only-after-approval";
function snapshotProblem(error: unknown): string {
  if (error instanceof StoreInventoryError) return snapshotProblem(error.cause);
  if ((error as NodeJS.ErrnoException)?.code === "diagnostic-snapshot-wal-index-missing") return " The WAL index is missing; the store may be opening or closing. Retry inspection.";
  const message = error instanceof Error ? error.message : "";
  if (/WAL.*commit/i.test(message)) return " The WAL commit boundary is unverified; retry after normal SQLite recovery.";
  if (/store changed/i.test(message)) return " The store changed during inspection; retry.";
  return "";
}
function own(stat: { uid: number }): boolean { return typeof process.getuid !== "function" || stat.uid === process.getuid(); }

function readTargetBuild(url: URL): PresenceBuild | null {
  let fd: number | undefined;
  try {
    fd = openSync(fileURLToPath(url), constants.O_RDONLY | constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(16 * 1024);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    return parseBuildId(buffer.subarray(0, size).toString("utf8"));
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function assertUsageStable(directory: string): void {
  // The launcher publishes intent before its guard and removes startup state only after the lock is ready.
  for (const name of ["lock.json.guard", "startup.json", "replace-intent.json", "replace-intent.json.guard"]) {
    try { lstatSync(join(directory, name)); }
    catch (error) { if (missing(error)) continue; throw error; }
    throw new Error("usage worker startup or replacement is in progress");
  }
}

/** Read only the identity and build fields from the existing usage server lock. */
function readUsageWorker(root: string): UsageWorker | null {
  const directory = join(root, "usage-server"), file = join(directory, "lock.json");
  let fd: number | undefined, directoryPresent = false;
  try {
    const parent = lstatSync(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink() || !own(parent) || (process.platform !== "win32" && (parent.mode & 0o777) !== 0o700)) throw new Error("unsafe usage directory");
    directoryPresent = true; assertUsageStable(directory);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !own(stat) || stat.size > 16_384 ||
        (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600)) throw new Error("unsafe usage lock");
    const bytes = Buffer.alloc(16_385), length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length > 16_384) throw new Error("invalid usage lock");
    const value: unknown = JSON.parse(bytes.subarray(0, length).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid usage lock");
    const row = value as Record<string, unknown>;
    if (row.version !== 1 || !Number.isSafeInteger(row.pid) || (row.pid as number) <= 0 ||
        !(row.processIdentity === undefined || typeof row.processIdentity === "string") ||
        !(row.serverBuild === undefined || typeof row.serverBuild === "string")) throw new Error("invalid usage lock");
    assertUsageStable(directory);
    return { pid: row.pid as number, processIdentity: typeof row.processIdentity === "string" ? row.processIdentity : null,
      serverBuild: typeof row.serverBuild === "string" ? row.serverBuild : null };
  } catch (error) {
    if (missing(error)) { if (directoryPresent) assertUsageStable(directory); return null; }
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

// A process may exit after the first presence check. Only ESRCH proves it is absent.
function absentOrUnknown(pid: number): ProcessProbe {
  try { process.kill(pid, 0); return { kind: "unknown" }; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? { kind: "absent" } : { kind: "unknown" }; }
}

export async function probeLocal(pid: number, usage: boolean, options: {
  platform?: NodeJS.Platform; ps?: (pid: number, timeoutMs: number) => Promise<string>;
} = {}): Promise<ProcessProbe> {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? { kind: "absent" } : { kind: "unknown" }; }
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z") return { kind: "absent" };
      if (!fields[19]) return absentOrUnknown(pid);
      return { kind: "live", startIdentity: usage ? fields[19] : `linux:${fields[19]}` };
    } catch { return absentOrUnknown(pid); }
  }
  if (platform === "win32") return absentOrUnknown(pid);
  const ps = options.ps ?? ((id, timeoutMs) => new Promise<string>((done, reject) => {
    execFile("/bin/ps", ["-p", String(id), "-o", "lstart="],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 4096, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
      (error, stdout) => error ? reject(error) : done(stdout));
  }));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const start = (await ps(pid, 2000)).trim();
      if (start) return { kind: "live", startIdentity: `${usage ? "ps-utc" : "posix"}:${start}` };
    } catch { /* Retry once if the process still exists. */ }
    if (absentOrUnknown(pid).kind === "absent") return { kind: "absent" };
  }
  return absentOrUnknown(pid);
}

function serviceExecutables(root: string, directory: string | null | undefined = hubPlistDirectory()): { label: string; file: string }[] {
  if (!directory) return [];
  const mode = observedHubServiceMode(root, directory);
  const scoped = hubServiceFile(root, directory, mode);
  const file = mode || existsSync(scoped) || !hubServiceExists(root, directory) ? scoped : join(directory, "com.spider.roam.hub.plist");
  assertTestConfigPath(file);
  let text: string;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !own(stat) || stat.size > 128 * 1024) throw new Error("unsafe service definition");
    text = readFileSync(file, "utf8");
  } catch (error) { if (missing(error)) return []; throw error; }
  const array = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  if (!array) throw new Error("invalid service definition");
  const values = [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(match => match[1]
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&"));
  if (values.length < 2 || values.slice(0, 2).some(value => !isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value))) throw new Error("invalid service arguments");
  return [{ label: "Node", file: values[0] }, { label: "CLI", file: values[1] }];
}

function localOnly(machine: DiagnosticMachine): void {
  if (machine.peer) throw new Error("remote diagnostics require a transport");
}

/** The remote-machine ports are deliberately unavailable until the transport wiring supplies them. */
export function createLocalDiagnosticPorts(root: string, stores: readonly DiagnosticStore[], bundleUrl: URL = new URL("../extension.js", import.meta.url), hubPlistDir?: string | null): DiagnosticPorts {
  const presence = createProcessPresence(join(root, "herdr"));
  return {
    targetBuild: readTargetBuild(bundleUrl),
    async listPresence(machine) { localOnly(machine); return presence.list(); },
    async probeProcess(machine, pid) { localOnly(machine); return probeLocal(pid, false); },
    async usageWorker(machine) { localOnly(machine); return readUsageWorker(root); },
    async probeUsage(machine, pid) { localOnly(machine); return probeLocal(pid, true); },
    async bundledSqlite(machine) {
      localOnly(machine);
      const { default: Database } = await import("better-sqlite3");
      const db = new Database(":memory:");
      try { return (db.prepare("SELECT sqlite_version() AS version").get() as { version: string }).version; }
      finally { db.close(); }
    },
    async sqliteCli(machine) {
      localOnly(machine);
      try { return execFileSync("sqlite3", ["--version"], { encoding: "utf8", timeout: 2000, maxBuffer: 1024 }).trim(); }
      catch { return null; }
    },
    async listExecutables(machine) { localOnly(machine); return serviceExecutables(root, hubPlistDir); },
    async executable(machine, file) {
      localOnly(machine);
      try { const stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink()) return false; accessSync(file, constants.X_OK); return true; }
      catch { return false; }
    },
    async stores() { return stores; },
  };
}

export interface ConsumerSnapshot {
  presence: Array<{ record: PresenceRecord; probe: ProcessProbe }>;
  worker: { record: UsageWorker; probe: ProcessProbe } | null;
  bundled: string; cli: string | null;
  executables: Array<{ label: string; file: string; available: boolean }>;
}
export async function inspectLocalConsumers(root: string, machineId: string, bundleUrl?: URL, hubPlistDir?: string | null): Promise<ConsumerSnapshot> {
  const ports = createLocalDiagnosticPorts(root, [], bundleUrl, hubPlistDir);
  const machine = { machineId, label: "local machine", peer: null };
  const records = await ports.listPresence(machine);
  const presence = await Promise.all(records.map(async record => ({ record, probe: await ports.probeProcess(machine, record.pid) })));
  const record = await ports.usageWorker(machine);
  const worker = record === null ? null : { record, probe: await ports.probeUsage(machine, record.pid) };
  const bundled = await ports.bundledSqlite(machine), cli = await ports.sqliteCli(machine);
  const executables = await Promise.all((await ports.listExecutables(machine)).map(async item => ({
    ...item, available: await ports.executable(machine, item.file),
  })));
  return { presence, worker, bundled, cli, executables };
}

function disabledConfig(): RoamConfig {
  return { enabled: false, role: "hub", machineId: "", hubMachineId: "", peers: [], discoveryRoots: [], coreUnit: "",
    syncMs: 120_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom() };
}

function openOwned(file: string, snapshot: (file: string) => Db | undefined = openDiagnosticSnapshot): Db | undefined {
  try {
    const parent = lstatSync(dirname(file)), stat = lstatSync(file);
    if (!parent.isDirectory() || parent.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink() || !own(parent) || !own(stat) ||
        realpathSync(dirname(file)) !== dirname(file)) throw new Error("unsafe store path");
    return snapshot(file);
  } catch (error) { if (missing(error)) return undefined; throw error; }
}

/** Open stable copies of registered stores; missing sources are never created. */
function openLocalInventory(input: { root: string; projects?: boolean }) {
  if (!isAbsolute(input.root)) throw new Error("The roaming root must be absolute");
  let root = resolve(input.root);
  try { root = realpathSync(root); } catch (error) { if (!missing(error)) throw error; }
  const configFile = join(root, "roam", "config.json");
  const config = existsSync(configFile) ? loadConfig(configFile) : disabledConfig();
  const stores: DiagnosticStore[] = [], opened = new Map<string, Db>(), inventory: Diagnostic[] = [];
  const origins = new WeakMap<Db, string>(), snapshots = createDiagnosticSnapshotReader();
  const openSnapshot = (source: string): Db | undefined => {
    const existing = opened.get(source);
    // Status already owns these handles until the report is complete.
    if (existing && snapshots.unchanged(source, existing)) return { ...existing, close() {} };
    return snapshots.open(source);
  };
  let locations: CataloguedPaths | undefined;
  const open = (file: string): Db | undefined => {
    const source = resolve(file), db = openOwned(source, input.projects === false ? openDiagnosticSnapshot : openSnapshot);
    if (db) origins.set(db, source);
    return db;
  };
  const severity = localCaptureRequired(config) ? "block" : "warning", problems = new Set<string>();
  const verifiedDuplicate = snapshots.memo(() => true);
  const readOptions = { globalPath: join(root, "spider.db"), open, readDiscoveryFacts: snapshots.memo(readStoreDiscoveryFacts), onProblem(entry: string, error?: unknown) {
    if (problems.has(entry)) return;
    problems.add(entry);
    const diagnostic = storeInventoryDiagnostic(entry, error, "warning");
    inventory.push({ ...diagnostic, reason: diagnostic.reason + snapshotProblem(error) });
  } };
  const add = (file: string, scope: Scope, label: string): void => {
    let db: Db | undefined;
    try {
      const source = resolve(file);
      if (opened.has(source)) {
        // A writer may have moved on from the first observed snapshot. Check
        // the newer source without changing the report's already-open copy.
        verifiedDuplicate(source, open);
        return;
      }
      db = open(source);
      if (!db) return;
      let key = label;
      if (Number(db.pragma("user_version")) === SCHEMA_VERSION) {
        const meta = db.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: string | null } | undefined;
        if (meta?.store_key) key = meta.store_key;
      }
      opened.set(source, db);
      stores.push({ key, scope, db, registrationOnly: hasOnlyRegistration(locations, source) });
    } catch (error) { db?.close(); inventory.push({ severity: scope === "global" ? severity : "warning", reason: `${label}: cannot inspect the registered store ${file.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 512)}.${snapshotProblem(error)}`, repairCommand: null }); }
  };
  try {
    add(join(root, "spider.db"), "global", "global");
    const global = stores.find(store => store.scope === "global")?.db;
    if (input.projects !== false && global && Number(global.pragma("user_version")) <= SCHEMA_VERSION) {
      const projects = global.prepare("SELECT project_key,db_path,git_common_dir FROM projects ORDER BY project_key").all() as
        { project_key: string; db_path: string; git_common_dir: string | null }[];
      const catalog = Number(global.pragma("user_version")) === SCHEMA_VERSION ? readDoctorCatalog(global, projects, readOptions.globalPath) : undefined;
      if (catalog) locations = cataloguedPaths(catalog);
      addUnlinkedDoctorProjects(projects, catalog, add);
      if (catalog) {
        inventory.push(...pendingSnapshotDiagnostics(catalog, config.enabled));
        for (const key of listStoreKeys(catalog, readOptions)) {
          if (key === "global") continue;
          let db: Db | undefined;
          try {
            db = openRoamStoreReadOnly(catalog, key, readOptions);
            if (!db) continue;
            const source = origins.get(db)!;
            if (opened.has(source)) { db.close(); continue; }
            opened.set(source, db);
            stores.push({ key, scope: key.startsWith("repo:") ? "repo" : "worktree", db });
          } catch (error) { db?.close(); inventory.push({ severity: "warning", reason: `${key}: cannot inspect the mapped store.${snapshotProblem(error)}`, repairCommand: null }); }
        }
      }
    }
    return { root, config, stores, inventory, close() { for (const db of opened.values()) db.close(); } };
  } catch (error) {
    for (const db of opened.values()) db.close();
    throw error;
  }
}

interface DoctorProject { project_key: string; db_path: string; git_common_dir: string | null }
type DoctorCatalog = RoamCatalog;
interface CataloguedPaths { files: ReadonlyMap<string, StoreKey>; identities: ReadonlySet<string>; complete: boolean }

function storeFileIdentity(file: string): string | undefined {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat?.isFile() && stat.ino !== 0n) return `${stat.dev}:${stat.ino}`;
}

function hasOnlyRegistration(locations: CataloguedPaths | undefined, source: string): boolean {
  if (!locations?.complete) return false;
  try {
    const identity = storeFileIdentity(source);
    return identity !== undefined && !locations.identities.has(identity);
  } catch { return false; }
}

/** Resolve ownership from the catalog, even when an old store has no roaming tables. */
function cataloguedPaths(catalog: DoctorCatalog): CataloguedPaths {
  const links = listStoreLinks(catalog), files = new Map<string, StoreKey>(), identities = new Set<string>();
  let complete = true;
  for (const link of links) {
    if (typeof link.file === "string" && isAbsolute(link.file)) files.set(resolve(link.file), link.key);
    else complete = false;
    identities.add(`${link.dev}:${link.ino}`);
  }
  const linked = new Set(links.map(link => link.key));
  const pending = new Set(pendingSnapshots(catalog).map(snapshot => snapshot.key));
  const mapped: StoreKey[] = [
    ...catalog.repos.map(({ repo_key }): StoreKey => `repo:${repo_key}`),
    ...catalog.worktrees.map(({ repo_key, workspace_id }): StoreKey => `worktree:${repo_key}:${workspace_id}`),
  ];
  for (const key of mapped) {
    if (pending.has(key)) { complete = false; continue; }
    if (linked.has(key)) continue;
    try {
      // With linked keys excluded, this is a path lookup, not a SQLite open.
      const file = resolve(roamStorePath(catalog, key, { onMissingGitCommonDir() { complete = false; } }));
      if (!files.has(file)) files.set(file, key);
      const identity = storeFileIdentity(file);
      if (identity !== undefined) identities.add(identity);
    } catch { complete = false; }
  }
  return { files, identities, complete };
}

function readDoctorCatalog(db: Db, projects: DoctorProject[], globalPath: string): DoctorCatalog {
  const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: string } | undefined;
  if (!meta) throw new Error("Missing store inventory identity");
  const prefix = "spider-local:mapping-redirect:";
  return {
    globalPath, machine: meta.machine_id, projects, links: listStoreLinks(db), pendingSnapshots: pendingSnapshots(db),
    repos: db.prepare("SELECT repo_key,path FROM roam_repo_maps").all() as DoctorCatalog["repos"],
    worktrees: db.prepare("SELECT repo_key,workspace_id,path FROM roam_workspace_maps").all() as DoctorCatalog["worktrees"],
    redirects: db.prepare("SELECT peer_stream FROM roam_cursors WHERE peer_machine = '' AND substr(peer_stream,1,?) = ?")
      .all(prefix.length, prefix) as DoctorCatalog["redirects"],
  };
}

function pendingSnapshotDiagnostics(catalog: DoctorCatalog, enabled: boolean): Diagnostic[] {
  return pendingSnapshots(catalog).map(snapshot => ({ severity: "warning", repairCommand: pendingSnapshotCommand(snapshot, shellQuote),
    reason: `${pendingSnapshotMessage(snapshot, shellQuote)}.${enabled ? "" : " Enable roaming before retrying."}` }));
}

function addUnlinkedDoctorProjects(projects: DoctorProject[], catalog: DoctorCatalog | undefined,
  add: (file: string, scope: Scope, label: string) => void): void {
  const linked = new Set(catalog?.links?.map(link => link.file));
  for (const project of projects) {
    if (!linked.has(project.db_path)) add(project.db_path, "worktree", `project ${project.project_key}`);
    if (project.git_common_dir) {
      const repo = join(project.git_common_dir, "spider", "repo.db");
      if (!linked.has(repo)) add(repo, "repo", `repository ${project.project_key}`);
    }
  }
}

function hostingWarningDiagnostics(db: Db): Diagnostic[] {
  return readHostingWarnings(db).map(warning => hostingWarningDiagnostic(warning.sessionId, warning));
}

/** Read hosting warnings even when hub scheduling is disabled. */
export function localHostingWarningDiagnostics(root: string): Diagnostic[] {
  let db: Db | undefined;
  try { db = openOwned(join(root, "spider.db")); return db ? hostingWarningDiagnostics(db) : []; }
  catch { return [{ severity: "warning", reason: "Cannot inspect hosting warnings.", repairCommand: null }]; }
  finally { db?.close(); }
}

/** Read the latest setup failure without starting a participant. */
export function localMoveSetupDiagnostics(root: string): Diagnostic[] {
  let db: Db | undefined;
  try { db = openOwned(join(root, "spider.db")); return db && Number(db.pragma("user_version")) === SCHEMA_VERSION ? readMoveSetupDiagnostics(db) : []; }
  catch { return [{ severity: "warning", reason: "Move setup diagnostic unavailable. Run spider roam doctor and retry setup.", repairCommand: "spider roam doctor" }]; }
  finally { db?.close(); }
}

/** Explicit private observation only. Ordinary doctor must not publish these codes. */
export function localPrivateTransferDiagnostics(root: string, operationId: string): PrivateTransferDiagnostic[] {
  let db: Db | undefined;
  try {
    db = openOwned(join(root, "roam", "journal.db"));
    if (!db || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_operation_actions'").get()) return [];
    const rows = db.prepare("SELECT result_json FROM roam_operation_actions WHERE operation_id=? AND action='move-transfer-diagnostic' ORDER BY seq DESC LIMIT 32")
      .all(operationId) as { result_json: string }[];
    return rows.reverse().flatMap(row => {
      if (row.result_json.length > 1024) return [];
      try { const parsed = parsePrivateTransferDiagnostic(JSON.parse(row.result_json)); return parsed ? [parsed] : []; }
      catch { return []; }
    });
  } finally { db?.close(); }
}

function pendingPublicationDiagnostics(root: string, records: readonly IntercomPairRecord[]): Diagnostic[] {
  if (!records.some(record => record.state === "pending")) return [];
  let journal: Db | undefined;
  try {
    journal = openOwned(join(root, "roam", "journal.db"));
    return journal ? publicationDiagnostics(journal, records) : [];
  } catch { return [{ severity: "warning", reason: "intercom-publication-diagnostics-unavailable: Publication evidence could not be inspected.", repairCommand: null }]; }
  finally { journal?.close(); }
}
/** Read pending publication evidence without starting intercom. */
export async function localPublicationDiagnostics(root: string): Promise<Diagnostic[]> {
  try { return pendingPublicationDiagnostics(root, await createIntercomRegistry(root).list()); }
  catch { return [{ severity: "warning", reason: "intercom-registry-unavailable: Pair enrollment state could not be inspected.", repairCommand: null }]; }
}

function stopRecordDiagnostics(db: Db): Diagnostic[] {
  try {
    const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: string } | undefined;
    if (!isRoamUuid(meta?.machine_id)) return [];
    return invalidStopRecordRows(db, meta.machine_id).map(({ kind, key, stream }) => {
      const who = key === null ? "unattributable" : `session ${JSON.stringify(key.slice(0, 256))}`;
      const hash = createHash("sha256").update(stream).digest("hex");
      return { severity: "warning", repairCommand: null, reason: `store-stop-record-unreadable: ${kind}, ${who}, stream SHA-256 ${hash}.` };
    });
  } catch { return [{ severity: "warning", repairCommand: null, reason: "store-stop-record-inspection-failed: Cannot inspect local Stop records." }]; }
}

/** Only local status reads Stop diagnostics recorded before the local move began. */
function unbegunStopCheckDiagnostics(journal: Db): Diagnostic[] {
  try {
    if (!journal.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_relocate_stop_checks'").get()) return [];
    const rows = journal.prepare("SELECT move_id,result_json FROM roam_relocate_stop_checks ORDER BY seq DESC LIMIT 32")
      .all() as { move_id: string; result_json: string }[];
    const atom = (value: unknown) => typeof value === "string" && /^[a-z0-9_.-]{1,256}$/i.test(value);
    return rows.flatMap(row => {
      try {
        const check = JSON.parse(row.result_json) as Record<string, unknown>;
        if (!atom(row.move_id) || !atom(check.substep)) return [];
        const code = Number.isSafeInteger(check.code) || atom(check.code) ? ` (${check.code})` : "";
        const pid = Number.isSafeInteger(check.pid) && (check.pid as number) > 1 ? `, PID ${check.pid}` : "";
        return [{ severity: "warning", repairCommand: null, reason: `relocate-stop-check-failed: Move ${row.move_id}, ${check.substep}${code}${pid}.` }];
      } catch { return []; }
    });
  } catch { return [{ severity: "warning", repairCommand: null, reason: "Cannot inspect local moving Stop diagnostics." }]; }
}

/** Disabled doctor inspects store inventory without probing services or move bindings. */
export function localStoreInventoryDiagnostics(root: string): Diagnostic[] {
  let db: Db | undefined;
  const diagnostics: Diagnostic[] = [], seen = new Set<string>();
  try {
    const path = join(root, "spider.db"); db = openOwned(path);
    if (!db || Number(db.pragma("user_version")) !== 14) return diagnostics;
    diagnostics.push(...stopRecordDiagnostics(db));
    const projects = db.prepare("SELECT project_key,db_path,git_common_dir FROM projects ORDER BY project_key").all() as DoctorProject[];
    const catalog = readDoctorCatalog(db, projects, path); db.close(); db = undefined;
    diagnostics.push(...pendingSnapshotDiagnostics(catalog, false));
    listStoreKeys(catalog, { open: openOwned, onProblem(entry, error) {
      if (seen.has(entry)) return; seen.add(entry);
      const diagnostic = storeInventoryDiagnostic(entry, error, "warning");
      diagnostics.push({ ...diagnostic, reason: diagnostic.reason + snapshotProblem(error) });
    } });
  } catch { diagnostics.push({ severity: "warning", reason: "Cannot inspect the local store inventory.", repairCommand: "spider roam doctor" }); }
  finally { db?.close(); }
  return diagnostics;
}

export function isPendingLaunchDiagnostic(row: Diagnostic): boolean {
  return row.reason.startsWith("Session ") && row.reason.includes(": exact launch ") && row.reason.includes(" is pending;") ||
    row.reason === "Cannot inspect pending exact-launch handoffs." || row.reason === "Cannot inspect pending launch reservations.";
}

export async function localPendingLaunchDiagnostics(input: {
  root: string; machineId: string; currentCore?: () => Promise<string | null>;
  launchRecovery?: { bootId(): Promise<string>; probe(pid: number): Promise<ProcessProbe> };
}): Promise<Diagnostic[]> {
  const root = input.root, severity = "block";
  const inventory: Diagnostic[] = [];
  const reportedHandoffs = new Set<string>();
  let coreObservation: Promise<string | null> | undefined, pinStatus: ReturnType<typeof inspectSupervisorCorePin> | undefined;
  const currentCore = () => coreObservation ??= Promise.resolve().then(() => input.currentCore?.() ?? null).catch(() => null);
  try {
    const pending = await listPendingIdLocks(join(root, "herdr"));
    let core: string | null = null;
    if (pending.length && input.currentCore) core = await currentCore();
    for (const handoff of pending) {
      const safe = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256);
      const detail = !input.currentCore ? "core identity has not been checked"
        : !core || !handoff.coreId ? "core identity is unavailable"
        : core !== handoff.coreId ? "destination core changed"
        : "awaiting reconciliation";
      const local = { machineId: input.machineId, label: "local machine", peer: null };
      const recovery = input.launchRecovery ?? { bootId: localBootId, probe: (pid: number) => createLocalDiagnosticPorts(root, []).probeProcess(local, pid) };
      let launcher = "launcher exit evidence is unavailable";
      try {
        const lock = await inspectIdLock(join(root, "herdr"), handoff.sessionId), boot = await recovery.bootId();
        if (lock?.pendingOperationId === handoff.operationId && lock.bootId && boot) {
          const owner = bootIdChanged(lock.bootId, boot) ? { kind: "absent" as const } : await recovery.probe(lock.identity.pid);
          launcher = owner.kind === "absent" || owner.kind === "live" && owner.startIdentity !== lock.identity.startIdentity ? "launcher exited"
            : owner.kind === "live" ? "launcher is alive" : launcher;
        }
      } catch { /* Missing process evidence remains blocking. */ }
      reportedHandoffs.add(`${handoff.sessionId}\0${handoff.operationId}`);
      inventory.push({ severity: "block", reason: `Session ${safe(handoff.sessionId)}: exact launch ${safe(handoff.operationId)} is pending; ${detail}; ${launcher}. Inspect the launcher PID and boot ID and the operation-labelled terminal on the destination; stop retries only after exit is proved.`,
        repairCommand: "spider roam doctor" });
    }
  } catch { inventory.push({ severity, reason: "Cannot inspect pending exact-launch handoffs.", repairCommand: null }); }
  try {
    for (const reservation of await inspectIntentReservations(root)) {
      if (reportedHandoffs.has(`${reservation.sessionId}\0${reservation.operationId}`)) continue;
      const safe = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256);
      const local = { machineId: input.machineId, label: "local machine", peer: null };
      const recovery = input.launchRecovery ?? { bootId: localBootId, probe: (pid: number) => createLocalDiagnosticPorts(root, []).probeProcess(local, pid) };
      const owner = await inspectAdoptedOwner({ root: join(root, "herdr"), sessionId: reservation.sessionId, operationId: reservation.operationId,
        file: reservation.file, leases: createSessionLeases(join(root, "herdr")), ...recovery });
      const session = `Session ${safe(reservation.sessionId)}: exact launch ${safe(reservation.operationId)}`;
      switch (owner.kind) {
        case "exited":
          inventory.push({ severity: "warning", reason: `${session} exited before readiness was recorded.`,
            repairCommand: "spider roam doctor" });
          break;
        case "live":
          inventory.push({ severity, reason: `${session} is pending; the adopted owner is still running. Close that session through its supported shutdown path.`, repairCommand: null });
          break;
        case "lease-live":
          inventory.push({ severity, reason: `${session} is pending; the file lease is still held by a live process. Close its session through its supported shutdown path.`, repairCommand: null });
          break;
        case "unavailable":
          inventory.push({ severity, reason: `${session} is pending; the owner's status is unavailable. Restore local process and boot identity inspection.`, repairCommand: null });
          break;
        case "missing": {
          if (reservation.phase === "reserved") {
            inventory.push({ severity, reason: `${session} is pending; the launch has not been invoked.`, repairCommand: "spider roam doctor" });
            break;
          }
          pinStatus ??= inspectSupervisorCorePin(root, process.env);
          const pinRepair = corePinDiagnostics(pinStatus, input.machineId)[0];
          if (pinRepair && pinStatus !== "core-pin-unreachable") {
            inventory.push({ severity, reason: `${session} is pending; ${pinRepair.reason}`, repairCommand: pinRepair.repairCommand });
            break;
          }
          const core = await currentCore();
          const detail = !input.currentCore ? "core identity has not been checked. Start the pinned core through its supported startup path and inspect the operation-labelled terminal and ownership records before stopping again."
            : !core || pinStatus === "core-pin-unreachable" ? "core identity is unavailable. Start the pinned core through its supported startup path, then inspect the operation-labelled terminal and ownership records before stopping again."
            : "adopted-owner evidence is unavailable; the pinned core is available. Inspect the operation-labelled terminal, ID lock and file lease on the destination and restore ownership evidence before stopping again.";
          inventory.push({ severity, reason: `${session} is pending; ${detail}`, repairCommand: null });
          break;
        }
      }
    }
  } catch { inventory.push({ severity, reason: "Cannot inspect pending launch reservations.", repairCommand: null }); }
  return inventory.map(row => ({ ...row, reason: `${row.reason} For legacy work, see ${legacyRepairGuide}.` }));
}

export function localHubServiceDiagnostics(root: string, launchd?: Pick<LaunchdPorts, "plistDir" | "serviceHome">): Diagnostic[] {
  const directory = launchd?.plistDir ?? hubPlistDirectory();
  if (!directory) return [];
  try {
    const matches = hubServiceSelectionMatches(root, directory, process.env, launchd?.serviceHome, observedHubServiceMode(root, directory));
    return matches === false ? [{ severity: "warning", reason: "hub-core-selection-mismatch: The hub service selects a different core. Run spider roam enable again from the intended environment.", repairCommand: "spider roam enable" }] : [];
  } catch {
    return [{ severity: "warning", reason: "hub-core-selection-unavailable: Cannot inspect the hub service core selection.", repairCommand: null }];
  }
}

export function localPendingMoveDiagnostics(root: string): Diagnostic[] {
  const inventory: Diagnostic[] = [], moves = readPendingMoves(join(root, "roam", "journal.db"));
  if (moves === null) inventory.push({ severity: "warning", reason: `pending-moves-unavailable: Cannot inspect pending moves. ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: null });
  else for (const move of moves) inventory.push({ severity: "block", reason: `move-pending: Move ${move.operationId} is pending at ${move.step}.${move.detail ? ` ${move.detail}` : ''} ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: null });
  return inventory;
}

/** Relay diagnostics use only local, private observations. They never dial a peer. */
export function localRelayDiagnostics(root: string, config: RoamConfig, atMs?: number): Diagnostic[] {
  if (!config.enabled || config.intercom.enabled) return [];
  if (config.role === "hub" && linkManagerStartFailed(root, config.machineId, atMs ?? Date.now()))
    return [{ severity: "warning", repairCommand: null,
      reason: "intercom-links-unavailable: The hub could not start the intercom link manager. Check the hub's core selection and restart the roaming hub." }];
  let routes: V0Routes;
  const managed: Diagnostic[] = [], reported = new Set<string>();
  try {
    routes = readV0Routes(root, config);
    if (config.role === "hub") for (const peer of routes.sendTo) {
      const state = readManagedLinkObservation(root, peer, atMs ?? Date.now());
      if (!state) continue;
      reported.add(peer.machineId);
      managed.push({ severity: state.state === "down" ? "warning" : "info", repairCommand: null,
        reason: `intercom-link: ${peer.alias} ${state.failure ?? state.state}` });
      if (state.topologyRefusal) managed.push({ severity: "block", repairCommand: null,
        reason: `intercom-topology: ${peer.alias} ${state.topologyRefusal}` });
      for (const warning of state.warnings) managed.push({ severity: "warning", repairCommand: null,
        reason: `intercom-topology: ${peer.alias} ${warning.code} (${warning.coreId})` });
    }
    if (routes.version === 1 && config.role === "hub") {
      return [...managed, ...readWithheldManagedRouteAliases(root).map(alias => ({ severity: "warning" as const, repairCommand: null,
        reason: `managed-route-withheld:${alias}` }))];
    }
  } catch (error) {
    if (error instanceof PeerRouteJournalError) return [{ severity: "warning", repairCommand: null,
      reason: "intercom-journal-unavailable: Cannot verify peer revocations. Inspect roam/journal.db." }];
    const absent = missing(error) && !existsSync(join(root, "roam", "intercom-v0.json"));
    return [{ severity: absent ? "info" : "warning", repairCommand: null, reason: absent
      ? "intercom-relay-config-missing: No local roam/intercom-v0.json."
      : "intercom-relay-config-invalid: Inspect roam/intercom-v0.json, its configured sendTo routes, and the local agent directory." }];
  }
  if (routes.version !== 2) return managed;
  const known = [...routes.sendTo, ...routes.acceptFrom, ...config.peers];
  function link(direction: "in" | "out", id: string): Diagnostic {
    const observed = readRelayObservation(root, direction, id);
    // A snapshot published during the read is not a clock rollback.
    const nowMs = atMs ?? Date.now();
    const age = (time: number) => `${Math.max(0, nowMs - time)}ms`;
    const alias = known.find(peer => peer.machineId === id)?.alias ?? observed?.alias ?? id;
    const stale = observed?.expiresAtMs != null && (nowMs >= observed.expiresAtMs || nowMs < observed.observedAtMs);
    const state = stale ? "down" : observed?.state ?? "down";
    const since = stale ? observed.expiresAtMs! : observed?.sinceMs ?? nowMs;
    const lastCall = observed?.lastCallMs == null ? "never" : age(observed.lastCallMs);
    const error = stale ? "poll-expired" : observed ? observed.lastError ?? "none"
      : direction === "out" ? "service-missing" : "no-poll";
    return { severity: state === "down" && (direction === "out" || observed !== null) ? "warning" : "info", repairCommand: null,
      reason: `intercom-link: ${alias} ${state}; state age ${age(since)}; last call age ${lastCall}; last error ${error}; messages carried ${observed?.messagesCarried ?? 0}` };
  }
  return [...managed, ...routes.relays.filter(id => id !== config.machineId).map(id => link("in", id)),
    ...routes.linkTo.filter(id => !reported.has(id)).map(id => link("out", id))];
}

const cutoverAdvice: Record<CutoverCause, string> = {
  "move-unsettled": "Verify the saved move on the hub and box. Finish or undo it with the previous release if it is still open.",
  "arrival-unproved": "Restore the committed arrival's install evidence before trying Start again.",
  "config-hold": `See Resolve old holds in ${oldHoldsGuide}.`,
  "placement-unproved": "Verify the local placement against the saved upgrade backup. Do not remove its records to force conversion.",
  "home-unproved": "Verify the authoritative home and move history. Do not force a new home to convert these records.",
  "writers-unproved": "Close Pi sessions and stop other writers for these stores. Wait for their locks to clear. Do not delete the locks.",
  "transcript-unproved": "Restore the exact local transcript and working folder from the upgrade backup.",
  "store-unproved": "Verify the original project and repo database files and their mappings. Restore the original stores if they are missing.",
  "inventory-unproved": "Verify the local enrollment and resolve the other inventory blockers before retrying.",
};

interface SyncedFolderDoctorPorts { provider: SyncedFolderProvider; reader: CheckedReader }

async function inspectSyncedFolder(root: string, role: RoamConfig["role"], ports?: SyncedFolderDoctorPorts): Promise<Diagnostic | null> {
  const directory = join(root, "roam");
  try {
    assertTestConfigPath(join(directory, syncedFolderSettingsName));
    const bytes = readPrivateBytes(directory, syncedFolderSettingsName, syncedFolderSettingsLimit);
    if (!bytes) return null;
    const settings = parseSyncedFolderSettings(JSON.parse(bytes.toString("utf8")));
    if (!settings.enabled) return null;
    if (settings.role !== role) return syncedFolderDiagnostic({ reason: "settings-invalid" });
    // Without an independently qualified platform observer, settings alone prove nothing.
    if (!ports) return syncedFolderDiagnostic({ reason: "work-unverified" });
    return syncedFolderDiagnostic(await probeSyncedRoot(settings, ports.provider, ports.reader));
  } catch (error) {
    return missing(error) ? null : syncedFolderDiagnostic({ reason: "settings-invalid" });
  }
}

/** Inspect registered local stores without modifying them. */
export async function runLocalDoctor(input: { root: string; bundleUrl?: URL; currentCore?: () => Promise<string | null>; inspectIntercomDoctor?: boolean;
  inspectCutover?: boolean;
  publicV0?: true;
  hubService?: () => Promise<HubServiceObservation>;
  hubLaunchd?: Pick<LaunchdPorts, "plistDir" | "serviceHome">;
  launchRecovery?: { bootId(): Promise<string>; probe(pid: number): Promise<ProcessProbe> };
  intercomReadiness?: () => Promise<IntercomReadiness>;
  ensureIntercomBroker?: () => Promise<void>;
  supervisorAutostart?: () => Promise<SupervisorAutostart>;
  syncedFolder?: SyncedFolderDoctorPorts;
  intercomDoctor?: (input: { root: string; config: RoamConfig; agentDir: string }) => Promise<Diagnostic[]> }): Promise<{ enabled: boolean; diagnostics: readonly Diagnostic[]; consumers: LoadedConsumer[] }> {
  if (!isAbsolute(input.root)) throw new Error("The roaming root must be absolute");
  let root = resolve(input.root);
  try { root = realpathSync(root); } catch (error) { if (!missing(error)) throw error; }
  const configFile = join(root, "roam", "config.json");
  const config = existsSync(configFile) ? loadConfig(configFile) : disabledConfig();
  const required = localCaptureRequired(config), severity = required ? "block" : "warning";
  const inventory: Diagnostic[] = [], storeDiagnostics: Diagnostic[] = [], peerFailures: Diagnostic[] = [], consumers: LoadedConsumer[] = [];
  const syncedFolder = await inspectSyncedFolder(root, config.role, input.syncedFolder);
  if (syncedFolder) inventory.push(syncedFolder);
  if (input.inspectCutover && existsSync(configFile)) {
    const cutover = await inspectContextCutover(root);
    const safe = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 512);
    for (const reason of cutover.globalBlockers) inventory.push({ severity: "block", reason, repairCommand: null });
    for (const [id, code] of Object.entries(cutover.sessionBlockers)) {
      const cause = cutover.sessionCauses[id];
      inventory.push({ severity: "block", reason: `${code}: session ${safe(id)} (${cause}). ${cutoverAdvice[cause]}`, repairCommand: null });
    }
    for (const id of cutover.workspaceArtifacts) inventory.push({ severity: "warning",
      reason: `Retired workspace artifact ${safe(id)}. Keep it until the old move is settled and its references are verified.`, repairCommand: null });
    for (const id of cutover.archivalCandidates) inventory.push({ severity: "info",
      reason: `Terminal workspace record ${safe(id)} can be checked for private archival.`, repairCommand: null });
    for (const id of cutover.pendingArrivals) inventory.push({ severity: "warning", reason: `Arrival pending: session ${safe(id)}.`, repairCommand: null });
    for (const key of cutover.blockedStores) inventory.push({ severity: "warning", reason: `Unconverted checkout map: ${safe(key)}.`, repairCommand: null });
    for (const key of cutover.staleNativeLinks) inventory.push({ severity: "warning", reason: `Stale native store link: ${safe(key)}.`, repairCommand: null });
    if (cutover.policy) inventory.push({ severity: "info", reason: `Approved move policy ${cutover.policy.sha256}. Permitted parents: ${cutover.policy.permittedPaths.map(safe).join(", ")}.`, repairCommand: null });
  }
  if (config.enabled && config.role === "hub") {
    const directory = input.hubLaunchd?.plistDir;
    const service = await (input.hubService ? input.hubService() : inspectHubService(root, undefined, directory));
    inventory.push(...hubStartupDiagnostics(root, service, directory));
  }
  if (config.role === "hub") inventory.push(...localHubServiceDiagnostics(root, input.hubLaunchd), ...localPendingMoveDiagnostics(root));
  if (config.role === "box") {
    if (config.enabled && (input.supervisorAutostart || process.platform === "linux")) {
      let autostart: SupervisorAutostart = "unknown";
      try { autostart = await (input.supervisorAutostart ?? inspectSupervisorAutostart)(); } catch { /* An unavailable observation is not proof. */ }
      if (autostart === "disabled") inventory.push({ severity: "warning", reason: "supervisor-autostart-disabled: Supervisor autostart is disabled. Run spider roam enable locally on this box.", repairCommand: "spider roam enable" });
      else if (autostart === "missing") inventory.push({ severity: "warning", reason: "supervisor-not-installed: No roaming supervisor is installed. Run spider roam enable locally on this box.", repairCommand: "spider roam enable" });
      else if (autostart === "unknown") inventory.push({ severity: "warning", reason: "supervisor-autostart-unavailable: Supervisor autostart cannot be verified. Check the supervisor unit and systemd user service.", repairCommand: null });
    }
    inventory.push(...corePinDiagnostics(inspectSupervisorCorePin(root, process.env), config.machineId));
    inventory.push({ severity: "info", reason: `Recorded core unit ${config.coreUnit ?? "unavailable"} (diagnostic only).`, repairCommand: null });
    try {
      const source = openOwned(join(root, "spider.db"));
      if (!source) throw new Error("Participant authority unavailable");
      try { await createRunningIntentAuthority(source).list(); } finally { source.close(); }
    } catch { inventory.push({ severity, reason: `${RUNNING_INTENT_SOURCE_UNAVAILABLE}: Participant intent cannot be read.`, repairCommand: null }); }
  }
  const origins = new WeakMap<Db, string>(), seen = new Set<string>(), problems = new Set<string>();
  const snapshots = createDiagnosticSnapshotReader();
  let locations: CataloguedPaths | undefined;
  const open = (file: string, snapshot = openDiagnosticSnapshot): Db | undefined => {
    const source = resolve(file), db = openOwned(source, snapshot);
    if (db) origins.set(db, source);
    return db;
  };
  const peerSkips = new Map<string, RowSkipCounts>();
  const inspect = (store: DiagnosticStore): void => {
    if (config.role === "hub" && config.peers.length) try {
      for (const [peer, counts] of readPeerRowSkips(store.db)) {
        const previous = peerSkips.get(peer);
        peerSkips.set(peer, previous ? addRowSkips(previous, counts) : counts);
      }
    } catch { /* Older and unreadable stores have no counters to report. */ }
    try { storeDiagnostics.push(...inspectStore(store, required)); }
    catch {
      const label = store.key.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 512);
      storeDiagnostics.push({ severity, reason: `${label}: cannot inspect the store layout.`, repairCommand: null });
    }
  };
  const add = (file: string, scope: Scope, label: string): void => {
    const source = resolve(file);
    if (seen.has(source)) return;
    let db: Db | undefined;
    try {
      db = open(source);
      if (!db) return;
      let key = label;
      if (Number(db.pragma("user_version")) === SCHEMA_VERSION) {
        const meta = db.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: string | null } | undefined;
        if (meta?.store_key) key = meta.store_key;
      }
      seen.add(source);
      inspect({ key, scope, db, registrationOnly: hasOnlyRegistration(locations, source) });
    } catch (error) { inventory.push({ severity: scope === "global" ? severity : "warning", reason: `${label}: cannot inspect the registered store ${file.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 512)}.${snapshotProblem(error)}`, repairCommand: null }); }
    finally { db?.close(); }
  };

  const globalPath = join(root, "spider.db");
  let global: Db | undefined, projects: DoctorProject[] = [], catalogData: DoctorCatalog | undefined;
  try { global = open(globalPath); }
  catch (error) { inventory.push({ severity, reason: `global: cannot inspect the registered store.${snapshotProblem(error)}`, repairCommand: null }); }
  if (global) try {
    try {
      inventory.push(...hostingWarningDiagnostics(global), ...readMoveSetupDiagnostics(global));
    } catch { inventory.push({ severity: "warning", reason: "Cannot inspect hosting warnings.", repairCommand: null }); }
    let version: number | undefined, key = "global";
    try {
      version = Number(global.pragma("user_version"));
      if (version === SCHEMA_VERSION) {
        const meta = global.prepare("SELECT store_key FROM roam_meta WHERE id=1").get() as { store_key: string | null } | undefined;
        if (meta?.store_key) key = meta.store_key;
      }
      seen.add(resolve(globalPath));
      inspect({ key, scope: "global", db: global });
    } catch (error) { inventory.push({ severity, reason: `global: cannot inspect the registered store.${snapshotProblem(error)}`, repairCommand: null }); }
    if (version !== undefined && version <= SCHEMA_VERSION) {
      projects = global.prepare("SELECT project_key,db_path,git_common_dir FROM projects ORDER BY project_key").all() as DoctorProject[];
      if (version === SCHEMA_VERSION) {
        inventory.push(...stopRecordDiagnostics(global));
        catalogData = readDoctorCatalog(global, projects, globalPath);
        locations = cataloguedPaths(catalogData);
        inventory.push(...pendingSnapshotDiagnostics(catalogData, config.enabled));
      }
    }
    for (const peer of config.peers) try {
      const failure = cachedObservation(global, peer.machineId, Date.now())?.failure;
      if (failure) peerFailures.push({ severity,
        reason: `${peer.alias.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 160)}: ${failure}`, repairCommand: null });
    } catch { /* Invalid cached observations are reported by status. */ }
  } finally { global.close(); }

  addUnlinkedDoctorProjects(projects, catalogData, add);
  if (catalogData) {
    const readOptions = { globalPath, open, onProblem(entry: string, error?: unknown) {
      if (problems.has(entry)) return;
      problems.add(entry);
      const diagnostic = storeInventoryDiagnostic(entry, error, "warning");
      inventory.push({ ...diagnostic, reason: diagnostic.reason + snapshotProblem(error) });
    } };
    const keys = listStoreKeys(catalogData, { ...readOptions, readDiscoveryFacts: snapshots.memo(readStoreDiscoveryFacts), open(file) {
      const db = open(file, snapshots.open), source = resolve(file), key = locations?.files.get(source);
      // Inventory verifies roaming identity with current-schema queries. Report
      // the old schema before those queries can reject a linked or mapped DB.
      if (db && key && !seen.has(source)) try {
        if (Number(db.pragma("user_version")) < SCHEMA_VERSION) {
          inspect({ key, scope: storeScope(key), db });
          seen.add(source);
        }
      } catch { /* Let inventory report stores it cannot read. */ }
      return db;
    } });
    for (const key of keys) {
      if (key === "global") continue;
      let db: Db | undefined;
      try {
        db = openRoamStoreReadOnly(catalogData, key, { ...readOptions, open(file) {
          return seen.has(resolve(file)) ? undefined : open(file);
        } });
        if (!db) continue;
        seen.add(origins.get(db)!);
        inspect({ key, scope: key.startsWith("repo:") ? "repo" : "worktree", db });
      } catch (error) { inventory.push({ severity: "warning", reason: `${key}: cannot inspect the mapped store.${snapshotProblem(error)}`, repairCommand: null }); }
      finally { db?.close(); }
    }
  }
  for (const peer of config.peers) {
    const counts = peerSkips.get(peer.machineId);
    if (!counts || !(counts.relayed || counts.home || counts.unauthorized)) continue;
    const alias = peer.alias.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 160);
    inventory.push({ severity: counts.unauthorized ? "warning" : "info", repairCommand: null,
      reason: `sync-skipped-rows: ${alias}: relayed=${counts.relayed}, home=${counts.home}, unauthorized=${counts.unauthorized} (readable stores)` });
  }
  try {
    for (const failure of await inspectRoamPlacement(join(root, "roam", "placement"))) {
      const safe = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256);
      const detail = failure.status === "uncertain" ? "has an uncertain launch outcome; inspect the local terminals before taking action"
        : failure.status === "retryable" ? "could not start; it will retry on the next reconciliation"
        : "could not start; automatic retries stopped";
      inventory.push({ severity: "warning", reason: `Session ${safe(failure.session)}: proxy ${safe(failure.remote)} ${detail}.`, repairCommand: null });
    }
  } catch { inventory.push({ severity: "warning", reason: "Cannot inspect proxy placement state.", repairCommand: null }); }
  inventory.push(...await localPendingLaunchDiagnostics({ ...input, root, machineId: config.machineId }));
  try {
    for (const suspended of await inspectSuspendedIntents(root)) {
      const safe = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256);
      const id = suspended.sessionId;
      inventory.push({ severity: "warning", reason: `Session ${safe(id)} is suspended: ${safe(suspended.reason)}. For legacy work, see ${legacyRepairGuide}.`, repairCommand: "spider roam doctor" });
    }
  } catch { inventory.push({ severity, reason: "Cannot inspect suspended hosting intents.", repairCommand: null }); }
  try {
    const records = await createIntercomRegistry(root).list();
    inventory.push(...pendingPublicationDiagnostics(root, records));
    let snapshot: Db | undefined;
    const localPairs = records.filter(record => [record.pair.source.machineId, record.pair.target.machineId].includes(config.machineId));
    const fences = new Map<string, { edgeEpoch: string; fenceId: string }>();
    try {
      snapshot = openDiagnosticSnapshot(join(root, "roam", "intercom", "queue.db"));
      if (snapshot) for (const row of snapshot.prepare("SELECT peer,edge_epoch,fence_id FROM intercom_pair_fences").all() as Array<{ peer: string; edge_epoch: string; fence_id: string }>) fences.set(row.peer, { edgeEpoch: row.edge_epoch, fenceId: row.fence_id });
    } catch { inventory.push({ severity: "block", reason: "intercom-fence-unavailable: Durable pair fences could not be inspected.", repairCommand: null }); }
    finally { snapshot?.close(); }
    for (const record of records) {
      if (record.fenceId && record.revocationEpoch && isIntercomRevocationComplete(record, {
        fenceId: record.fenceId, edgeEpoch: record.revocationEpoch,
      })) continue;
      const pair = record.pair, peer = pair.source.machineId === config.machineId ? pair.target.machineId : pair.target.machineId === config.machineId ? pair.source.machineId : null;
      const fence = peer === null ? undefined : fences.get(peer);
      const completed = !record.cleanupReason && record.fenceId === fence?.fenceId && (record.state === "revoked" && (record.revocationEpoch ?? pair.edgeEpoch) === fence?.edgeEpoch || (record.state === "pending" || record.state === "cancelled") && pair.edgeEpoch !== fence?.edgeEpoch);
      if (fence && !completed && fence.edgeEpoch !== (record.revocationEpoch ?? pair.edgeEpoch)) {
        const repairCommand = `spider roam intercom revoke ${pair.pairId} --fence-epoch ${fence.edgeEpoch}`;
        inventory.push({ severity: "block", reason: `intercom-fence-mismatch: Pair ${pair.pairId} does not match the current fence. On the hub, run ${repairCommand} with both boxes reachable to stop the pair units and confirm closure of the historical fence.`, repairCommand });
      }
      const gap = fence !== undefined && !completed && record.state !== "revoking";
      const reason = gap || record.state === "revoking" && !record.cleanupReason ? "intercom-revocation-unconfirmed" : record.cleanupReason;
      if (!reason || !gap && !["revoking", "revoked"].includes(record.state)) continue;
      const unconfirmed = reason === "intercom-revocation-unconfirmed";
      inventory.push({ severity: unconfirmed ? "block" : "warning", reason: unconfirmed
        ? `${reason}: Pair ${pair.pairId}: Box A may still reach box B until its pair host is proved stopped.${record.revocationGates?.length ? ` Gates: ${formatRevocationGates(record.revocationGates)}.` : ""} Keep both boxes reachable and run the repair command on the hub to confirm closure.`
        : reason === "intercom-revocation-shared-jobs"
          ? `${reason}: Any live terminal on ${pair.target.alias} blocks route cleanup for ${pair.pairId}, because terminal rows do not identify their owner. Let all live terminals on that core finish, then run the repair command on the hub. Finished terminal history does not block cleanup.`
          : `${reason}: Resource cleanup is pending for ${pair.pairId}. Keep both boxes reachable and run the repair command on the hub; inspect live terminals and the pair-owned resources if it remains pending.`,
        repairCommand: `spider roam intercom revoke ${pair.pairId}` });
    }
    for (const peer of fences.keys()) if (!localPairs.some(record => [record.pair.source.machineId, record.pair.target.machineId].includes(peer))) inventory.push({ severity: "block", reason: `revocation-pending: An unmatched durable fence remains for ${peer}. Keep both boxes reachable. No repair command is available without the pair record; restore it before cleanup.`, repairCommand: null });
  } catch { inventory.push({ severity: "warning", reason: "intercom-registry-unavailable: Pair enrollment state could not be inspected.", repairCommand: null }); }
  const ports = createLocalDiagnosticPorts(root, [], input.bundleUrl, config.role === "hub" ? input.hubLaunchd?.plistDir : null);
  const localDiagnostics = await doctorLocal(config, ports, consumers);
  inventory.push(...localRelayDiagnostics(root, config));
  if (input.inspectIntercomDoctor && config.intercom.enabled) try {
    const inspect = input.intercomDoctor ?? inspectLocalIntercomDoctor;
    inventory.push(...await inspect({ root, config, agentDir: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent") }));
  } catch { inventory.push({ severity: "warning", reason: "intercom-diagnostics-unavailable: Intercom readiness could not be inspected.", repairCommand: null }); }
  if (input.inspectIntercomDoctor && config.role === "box") {
    try {
      let readiness: IntercomReadiness;
      if (input.intercomReadiness) readiness = await input.intercomReadiness();
      else {
        const bytes = readPrivateBytes(join(root, "roam"), "active-release.json", 4096);
        if (!bytes) throw new Error("active-release-unavailable");
        const release: unknown = JSON.parse(bytes.toString("utf8")); bytes.fill(0);
        if (typeof release !== "string" || !isAbsolute(release) || resolve(release) !== release) throw new Error("active-release-unavailable");
        const layout = release.match(/^(\/.+)\/spider-releases\/[a-f0-9]{64}\/node_modules\/@guru-irl\/spider$/);
        if (!layout) throw new Error("active-release-layout-invalid");
        const home = homedir(), agentDir = process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
        const sdk = join(layout[1], "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
        readiness = await inspectIntercomReadiness({ agentDir, release, sdk, cwd: home, ensureBroker: input.ensureIntercomBroker });
      }
      if (!validIntercomReadiness(readiness)) throw new Error("invalid-intercom-readiness");
      let allowDrainedOffline: true | undefined;
      if (input.publicV0 && !input.ensureIntercomBroker && !config.intercom.enabled) {
        try {
          // Validate the route even for a prepared box. This does not enable it.
          readV0Routes(root, { ...config, enabled: true });
          allowDrainedOffline = true;
        } catch { /* Missing or invalid v0 routes cannot relax the legacy check. */ }
      }
      inventory.push(...intercomReadinessDiagnostics(readiness, { allowDrainedOffline }));
    } catch (error) {
      if (input.ensureIntercomBroker) throw error;
      inventory.push({ severity: "block", reason: "intercom-readiness-unavailable: Global settings and broker evidence could not be inspected.", repairCommand: null });
    }
  }
  return { enabled: config.enabled, diagnostics: [...localDiagnostics, ...storeDiagnostics, ...inventory, ...peerFailures], consumers };
}

function cachedObservation(db: Db, machineId: string, now: number): PeerObservation | undefined {
  const state = readLocal<unknown>(db, "sync-peer", machineId);
  if (state === undefined) return undefined;
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("Invalid cached peer state");
  const value = (state as { observation?: unknown }).observation;
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid cached observation");
  const row = value as Record<string, unknown>;
  if (row.machineId !== machineId || !Number.isSafeInteger(row.observedAt) || (row.observedAt as number) < 0 || (row.observedAt as number) > now ||
      !(row.connected === null || typeof row.connected === "boolean") ||
      !(row.lastSyncAt === null || Number.isSafeInteger(row.lastSyncAt) && (row.lastSyncAt as number) >= 0 && (row.lastSyncAt as number) <= now) ||
      !(row.failure === undefined || row.failure === null || isPeerFailureReason(row.failure)) ||
      !Array.isArray(row.cursors)) throw new Error("Invalid cached observation");
  const seen = new Set<string>();
  const cursors = row.cursors.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid cached cursor");
    const cursor = item as Record<string, unknown>;
    if (typeof cursor.storeKey !== "string" || typeof cursor.stream !== "string" || !isRoamUuid(cursor.stream) ||
        !Number.isSafeInteger(cursor.through) || (cursor.through as number) < 0) throw new Error("Invalid cached cursor");
    storeScope(cursor.storeKey);
    const identity = `${cursor.storeKey}\u0000${cursor.stream}`;
    if (seen.has(identity)) throw new Error("Duplicate cached cursor");
    seen.add(identity);
    return { storeKey: cursor.storeKey, stream: cursor.stream, through: cursor.through as number };
  });
  return { machineId, observedAt: row.observedAt as number, connected: row.connected as boolean | null,
    lastSyncAt: row.lastSyncAt as number | null, cursors, failure: typeof row.failure === "string" ? row.failure : null };
}

/** Read only local, previously observed state; never contact or start a peer. */
export function runLocalStatus(input: { root: string; now?: number; sessionId?: string }): RoamStatus {
  // A scoped status skips the project inventory, but may read the session's bound project.
  const scoped = input.sessionId !== undefined;
  const local = openLocalInventory({ root: input.root, projects: !scoped }), now = input.now ?? Date.now();
  let journal: Db | undefined;
  try {
    const severity = localCaptureRequired(local.config) ? "block" : "warning";
    const global = local.stores.find(store => store.scope === "global")?.db;
    const usable = local.stores.filter(store => {
      const version = Number(store.db.pragma("user_version"));
      if (version === SCHEMA_VERSION) return true;
      local.inventory.push({ severity: version < SCHEMA_VERSION && store.registrationOnly ? "warning" : severity,
        reason: `${store.key}: cannot report cached status for this store schema.`, repairCommand: null });
      return false;
    });
    const globalDb = global && usable.some(store => store.db === global) ? global : null;
    const observations: PeerObservation[] = [];
    if (globalDb) for (const peer of local.config.peers) try {
      const observation = cachedObservation(globalDb, peer.machineId, now);
      if (observation) observations.push(observation);
    } catch { local.inventory.push({ severity: "warning", reason: `${peer.alias}: cached observation is invalid.`, repairCommand: null }); }
    let journalAvailable = true;
    try { journal = openOwned(join(local.root, "roam", "journal.db")); }
    catch { journalAvailable = false; local.inventory.push({ severity, reason: "Cannot inspect the local operation journal.", repairCommand: null }); }
    const status = readStatus(local.config, { globalDb, stores: usable, journalDb: journal ?? null, now, observations,
      inventoryComplete: local.inventory.length === 0, journalAvailable });
    status.diagnostics.push(...local.inventory);
    if (journal) status.diagnostics.push(...unbegunStopCheckDiagnostics(journal));
    if (globalDb) {
      const sessions: import("./relocate/session-stop-types").SessionStatus[] = [];
      try {
        const rows = (scoped ? globalDb.prepare("SELECT session_id FROM session_homes WHERE session_id=?").all(input.sessionId)
          : globalDb.prepare("SELECT session_id FROM session_homes ORDER BY session_id").all()) as { session_id: SessionId }[];
        for (const row of rows) try {
          if (readManagedHome(globalDb, row.session_id)) sessions.push(readCachedSessionStatus(globalDb, row.session_id, now));
        } catch {
          status.complete = false;
          const id = typeof row.session_id === "string" ? row.session_id.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256) : "unknown";
          status.diagnostics.push({ severity: "warning", repairCommand: "spider roam doctor", reason: `Cannot read cached status for session ${id}.` });
        }
        if (scoped && rows.length === 0 && local.config.role === "hub" && local.config.machineId === local.config.hubMachineId) {
          const id = input.sessionId as SessionId;
          const cached = readCachedSessionStatus(globalDb, id, now);
          if (cached.reason === "unmanaged-session" && lookupExactRelocateSession(globalDb, id)) {
            sessions.push({ ...cached, machineId: local.config.hubMachineId, homeEpoch: 1, homeState: "running", reason: null });
          }
        }
      } catch {
        status.complete = false;
        status.diagnostics.push({ severity: "warning", repairCommand: "spider roam doctor", reason: "Cannot read all managed session statuses." });
      }
      status.sessions = sessions;
    }
    if (globalDb) try {
      const safe = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256);
      for (const {key,value} of localEntries<Partial<V0Refusal> | null>(globalDb, "relocate-supervisor-refusal")) {
        if (typeof value?.code !== "string" || typeof value.message !== "string" || typeof value.nextStep !== "string") continue;
        status.diagnostics.push({ severity: "warning", repairCommand: null,
          reason: `Last supervisor refusal for ${safe(key)} (${safe(value.code)}): ${safe(value.message)} ${safe(value.nextStep)}` });
      }
    } catch {
      status.diagnostics.push({ severity: "warning", repairCommand: "spider roam doctor", reason: "Cannot read the last supervisor refusals." });
    }
    return status;
  } finally { journal?.close(); local.close(); }
}
