import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION } from "../../../db-core/src/schema-version.js";
import type { EndpointPin } from "../roam-link.js";
import { ROAM_NODE_VERSIONS } from "../roam-node-versions.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalidSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const owned = (uid: number) => typeof process.getuid !== "function" || uid === process.getuid();
const isUuid = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export interface AwayHomeRecord { machineId: string; epoch: number; moveId: string }

/** The same record rules apply at startup and when resolving an intercom pin. */
export function parseAwayHomeRecord(raw: unknown): AwayHomeRecord {
  if (!record(raw) || raw.version !== 1 || !isUuid(raw.machineId) || !positive(raw.epoch) ||
      typeof raw.moveId !== "string" || !raw.moveId.startsWith("v0-") || !isUuid(raw.moveId.slice(3)))
    throw new Error("Invalid away-home fence");
  return { machineId: raw.machineId, epoch: raw.epoch, moveId: raw.moveId };
}

interface MarkerDb { prepare(sql: string): { get(...args: string[]): unknown } }

/** A damaged value still counts: presence of the exact key fences admission. */
export function hasManagedMarker(db: MarkerDb, sessionId: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_cursors'").get()) return false;
  const key = `spider-local:relocate-managed:[${JSON.stringify(sessionId)},`;
  return !!db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine='' AND instr(peer_stream, ?)=1 LIMIT 1").get(key);
}

/** Matches the global root used by the host, never a request or session cwd. */
export function intercomGlobalRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.SPIDER_GLOBAL_ROOT;
  if (configured && (!isAbsolute(configured) || process.platform === "win32" && /^[\\/](?![\\/])/.test(configured))) return null;
  return configured ? resolve(configured) : join(homedir(), ".pi", "agent", "spider");
}

function sqliteModule(): typeof import("node:sqlite") | null {
  // Readiness must reflect the running Node, not the version of the helper on disk.
  // Match the Node versions accepted by roaming's release inventory.
  if (!ROAM_NODE_VERSIONS.includes(process.versions.node)) return null;
  try {
    const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
    return typeof sqlite?.DatabaseSync === "function" ? sqlite : null;
  } catch { return null; }
}

export function supportsIntercomCatalog(): boolean { return sqliteModule() !== null; }

function privateJson(file: string, maximumBytes: number): unknown {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > maximumBytes || !owned(info.uid) ||
        process.platform !== "win32" && (info.mode & 0o7777) !== 0o600) throw new Error("Unsafe roaming identity");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function localIdentity(root: string): string {
  if (!isAbsolute(root) || resolve(root) !== realpathSync(root)) throw new Error("Unsafe roaming root");
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !owned(rootInfo.uid) ||
      process.platform !== "win32" && (rootInfo.mode & 0o022) !== 0) throw new Error("Unsafe roaming root");
  const directory = join(root, "roam"), info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(directory) !== directory || !owned(info.uid) ||
      process.platform !== "win32" && (info.mode & 0o7777) !== 0o700) throw new Error("Unsafe roaming directory");
  const config = privateJson(join(directory, "config.json"), 1024 * 1024);
  const machine = privateJson(join(directory, "machine.json"), 4096);
  if (!record(config) || !record(machine) || !isUuid(config.machineId) || !isUuid(config.hubMachineId) ||
      machine.machineId !== config.machineId || config.role !== "hub" && config.role !== "box" ||
      config.role === "hub" && config.machineId !== config.hubMachineId ||
      config.role === "box" && config.machineId === config.hubMachineId) throw new Error("Invalid roaming identity");
  return config.machineId;
}

function checkedStoreFile(file: string, optional = false): void {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || !owned(info.uid)) throw new Error("Unsafe roaming store");
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

interface Catalog { db: DatabaseSync; machineId: string }

function openCatalog(root: string): Catalog {
  const sqlite = sqliteModule();
  if (!sqlite) throw new Error("Unsupported Node SQLite");
  const machineId = localIdentity(root), file = join(root, "spider.db");
  checkedStoreFile(file); checkedStoreFile(`${file}-wal`, true); checkedStoreFile(`${file}-shm`, true);
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=100; PRAGMA query_only=ON; BEGIN");
    const version = db.prepare("PRAGMA user_version").get();
    const meta = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get();
    if (version?.user_version !== SCHEMA_VERSION || meta?.machine_id !== machineId || meta.store_key !== "global" && meta.store_key !== null ||
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_homes'").get() ||
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_cursors'").get())
      throw new Error("Unproven roaming catalog");
    return { db, machineId };
  } catch (error) { db.close(); throw error; }
}

/** Establish the local machine independently of any helper request. */
export function readIntercomMachineId(root: string): string | null {
  try { const catalog = openCatalog(root); catalog.db.close(); return catalog.machineId; }
  catch { return null; }
}

async function hasAwayFence(root: string, sessionId: string): Promise<boolean> {
  const directory = join(root, "roam", "away-homes");
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory || !owned(info.uid) ||
        process.platform !== "win32" && (info.mode & 0o7777) !== 0o700) throw new Error("Unsafe away-home fence directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const file = join(directory, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096 || process.platform !== "win32" && (info.mode & 0o7777) !== 0o600 || !owned(info.uid))
      throw new Error("Unsafe away-home fence file");
    parseAwayHomeRecord(JSON.parse(await handle.readFile("utf8")));
    return true;
  } catch {
    // Any damaged or unreadable per-session fence still fences that session.
    return true;
  } finally { await handle.close(); }
}

type LocalAdmission = { kind: "pinned"; pin: EndpointPin } | { kind: "excluded" } | { kind: "unavailable" };

/** Distinguishes a known refusal from an unreadable catalog for paged discovery. */
export async function inspectIntercomLocalPin(root: string, sessionId: string, machineId: string): Promise<LocalAdmission> {
  let catalog: Catalog | undefined;
  try {
    if (typeof sessionId !== "string" || !sessionId.trim() || invalidSurrogate.test(sessionId) || /[\u0000-\u001f\u007f]/.test(sessionId) || !isUuid(machineId))
      throw new Error("Invalid local admission identity");
    catalog = openCatalog(root);
    if (catalog.machineId !== machineId) throw new Error("Local machine does not match");
    if (await hasAwayFence(root, sessionId)) return { kind: "excluded" };
    const row = catalog.db.prepare("SELECT * FROM session_homes WHERE session_id=?").get(sessionId);
    if (!row) {
      if (hasManagedMarker(catalog.db, sessionId)) return { kind: "excluded" };
      if (await hasAwayFence(root, sessionId)) return { kind: "excluded" };
      return { kind: "pinned", pin: { kind: "resident" } };
    }
    // Legacy rows are present but never prove residency.
    if (row.state == null && row.destination == null) return { kind: "excluded" };
    if (row.session_id !== sessionId || !isUuid(row.machine_id) || !positive(row.epoch) ||
        typeof row.updated_at !== "number" || !Number.isSafeInteger(row.updated_at) || row.updated_at < 0 ||
        row.move_id !== null && (typeof row.move_id !== "string" || !row.move_id.startsWith("v0-") || !isUuid(row.move_id.slice(3))))
      throw new Error("Invalid managed home");
    if (row.state === "moving") {
      if (!isUuid(row.destination) || row.move_id === null) throw new Error("Invalid moving home");
      return { kind: "excluded" };
    }
    if ((row.state !== "running" && row.state !== "stopped") || row.destination !== null) throw new Error("Invalid home state");
    if (row.state !== "running" || row.machine_id !== machineId || await hasAwayFence(root, sessionId)) return { kind: "excluded" };
    return { kind: "pinned", pin: { kind: "homed", homeEpoch: row.epoch } };
  } catch { return { kind: "unavailable" }; }
  finally { catalog?.db.close(); }
}

/** Null means the local admission is fenced or cannot be proven. */
export async function readIntercomLocalPin(root: string, sessionId: string, machineId: string): Promise<EndpointPin | null> {
  const result = await inspectIntercomLocalPin(root, sessionId, machineId);
  return result.kind === "pinned" ? result.pin : null;
}
