import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { link, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { SCHEMA_VERSION, assertTestConfigPath, migrate, openDb, validateRoamLayout, type Db } from "@spider/db-core";
// @ts-expect-error The shim is an executable JavaScript build helper.
import { extensionShim } from "../../../scripts/extension-shim.mjs";
import { loadMachineIdentity } from "@spider/db-core/roam/machine";
import type { MachineId } from "@spider/db-core/roam/types";
import { observeCoreIdentity } from "@spider/herdr/client/hc";
import { parseHerdrConfig } from "@spider/herdr/config";
import { syncStateDirectory, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { parseConfig } from "./config";
import type { Outcome, RoamConfig } from "./contracts";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import { readSupervisorCorePin, supervisorCoreEnvironment } from "./enrollment";
import { isMachineId } from "./machine-id";
import { parseV0RouteFile, V0_ROUTE_MAX_BYTES } from "./relocate/intercom-routes";
import { openLocalCore } from "./runtime";

export type BoxSetupRequest = { version: 1; machineId: MachineId; hubMachineId: MachineId; coreId: string; agentDir: string };
export type BoxSetupReceipt = { version: 1; kind: "v0-setup"; machineId: MachineId; hubMachineId: MachineId; coreId: string };
export type BoxSetupResult = { ok: true; receipt: BoxSetupReceipt } | { ok: false; code: 1 | 2 | 3; reason: string };

type Env = Readonly<NodeJS.ProcessEnv>;
type Prepared = { root: string; identity: MachineId | null; config: RoamConfig | null };
type HerdrSelection = { binary?: string; configHome: string; agentDirectory: string; shellRc: string };
const MAX_JSON = 1024 * 1024;
const uuidKeys = ["machineId"];
const boxKeys = ["version", "machineId", "hubMachineId", "coreId", "agentDir"];
const pendingCodes = new Set(["lock-occupied", "lock-owner-uncertain", "process-identity-unavailable", "core-pin-busy", "SQLITE_BUSY", "SQLITE_LOCKED", "EEXIST",
  "diagnostic-snapshot-changing", "diagnostic-snapshot-wal-unpublished", "diagnostic-snapshot-wal-index-missing"]);
const setupNextSteps = {
  "setup-hc-required": "Pass --hc with the absolute path to the Herdr CLI.",
  "setup-file-unsafe": "Check file ownership, permissions, and links before retrying.",
  "setup-db-incompatible": `Use a database compatible with Spider roaming schema ${SCHEMA_VERSION}.`,
  "setup-herdr-config-mismatch": "Select the Herdr config for this Spider root and Pi agent.",
  "setup-published-state-missing": "Restore the missing setup files before retrying.",
  "setup-state-conflict": "Check the local roaming state and retry setup.",
  "setup-environment-invalid": "Check the home, Pi agent, and XDG config settings before retrying.",
  "setup-invalid-arguments": "Send a valid private box setup request.",
  "setup-core-unverified": "Check that the enrolled Herdr core is running before retrying.",
  "setup-pending": "Wait for the local state to settle, then retry setup.",
};
type SetupFailureReason = keyof typeof setupNextSteps;
class SetupRefusal extends Error {
  constructor(readonly reason: SetupFailureReason) { super(reason); }
}
const refusal = (reason: SetupFailureReason = "setup-state-conflict") => new SetupRefusal(reason);
export function setupFailureText(reason: string): string {
  const known = Object.hasOwn(setupNextSteps, reason) ? reason as SetupFailureReason : "setup-state-conflict";
  return `${known}. ${setupNextSteps[known]}\n`;
}
function unsafePathError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code && ["ELOOP", "ENOTDIR", "EACCES", "EPERM", "diagnostic-snapshot-unsafe"].includes(code)) throw refusal("setup-file-unsafe");
  throw error;
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const owned = (stat: { uid: number }) => typeof process.getuid !== "function" || stat.uid === process.getuid();
const absolute = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && isAbsolute(value) &&
  resolve(value) === value && !/[\u0000-\u001f\u007f]/.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => record(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function parseBox(input: unknown): BoxSetupRequest | null {
  if (!exact(input, boxKeys) || input.version !== 1 || !isMachineId(input.machineId) || !isMachineId(input.hubMachineId) ||
      input.machineId === input.hubMachineId || typeof input.coreId !== "string" || !input.coreId || input.coreId.length > 4096 || /[\u0000-\u001f\u007f]/.test(input.coreId) || !absolute(input.agentDir)) return null;
  return { version: 1, machineId: input.machineId, hubMachineId: input.hubMachineId, coreId: input.coreId, agentDir: input.agentDir };
}
function directory(path: string, privateMode: boolean): boolean {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || !owned(stat) || realpathSync(path) !== path ||
        (privateMode ? (stat.mode & 0o7777) !== 0o700 : (stat.mode & 0o022) !== 0)) throw refusal("setup-file-unsafe");
    return true;
  } catch (error) { if (missing(error)) return false; return unsafePathError(error); }
}
async function createDirectory(path: string): Promise<void> {
  if (directory(path, false)) return;
  const parent = dirname(path);
  await createDirectory(parent);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!directory(path, true)) throw refusal("setup-file-unsafe");
  await syncStateDirectory(parent);
}
type FileMode = "private" | "existing";
function checkedFile(file: string, mode: FileMode, read?: { maximum: number; consume(bytes: Buffer): void }): boolean {
  const parent = dirname(file);
  try { if (realpathSync(parent) !== parent) throw refusal("setup-file-unsafe"); }
  catch (error) { if (missing(error)) return false; return unsafePathError(error); }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return false; return unsafePathError(error); }
  try {
    const stat = fstatSync(fd);
    const safeMode = mode === "private" ? (stat.mode & 0o7777) === 0o600 : (stat.mode & 0o022) === 0;
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || !safeMode || realpathSync(file) !== file) throw refusal("setup-file-unsafe");
    if (read) {
      if (stat.size > read.maximum) throw refusal("setup-file-unsafe");
      const bytes = Buffer.alloc(stat.size + 1);
      let total = 0;
      while (total < bytes.length) {
        const got = readSync(fd, bytes, total, bytes.length - total, total);
        if (got === 0) break;
        total += got;
      }
      const after = fstatSync(fd), named = lstatSync(file);
      if (total !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs ||
          named.ino !== stat.ino || named.dev !== stat.dev) throw refusal("setup-file-unsafe");
      read.consume(bytes.subarray(0, total));
    }
    return true;
  } finally { closeSync(fd); }
}
function text(file: string, maximum: number, mode: FileMode = "private"): string | undefined {
  assertTestConfigPath(file);
  let value: string | undefined;
  checkedFile(file, mode, { maximum, consume(bytes) { value = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } });
  return value;
}
function json(file: string, maximum = MAX_JSON, mode: FileMode = "private"): unknown {
  const value = text(file, maximum, mode);
  return value === undefined ? undefined : JSON.parse(value) as unknown;
}
function publish(file: string, value: unknown, maximum?: number): Promise<void> {
  return writePrivateJson(file, value, async (source, target) => { await link(source, target); await unlink(source); }, maximum);
}
function localState(root: string): Prepared {
  if (!directory(root, false) || !directory(join(root, "roam"), true)) throw refusal();
  const saved = json(join(root, "roam", "machine.json"), 4096);
  if (saved !== undefined && (!exact(saved, uuidKeys) || !isMachineId(saved.machineId))) throw refusal();
  const identity = saved === undefined ? null : (saved as { machineId: MachineId }).machineId;
  const raw = json(join(root, "roam", "config.json"));
  const config = raw === undefined ? null : parseConfig(raw);
  if (config && identity === null) throw refusal("setup-published-state-missing");
  if (config && config.machineId !== identity) throw refusal();
  return { root, identity, config };
}
function dbLayout(db: Db, identity: MachineId | null): "fresh" | "prepared" {
  const version = Number(db.pragma("user_version"));
  if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return "fresh";
  if (version !== SCHEMA_VERSION) throw refusal("setup-db-incompatible");
  if (identity === null) throw refusal();
  const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id?: unknown } | undefined;
  if (meta?.machine_id !== identity) throw refusal();
  db.prepare("SELECT state, destination FROM session_homes LIMIT 0");
  validateRoamLayout(db, "global", "inspect");
  if (db.pragma("quick_check(1)") !== "ok") throw refusal("setup-db-incompatible");
  return "prepared";
}
function inspectDatabase(file: string, identity: MachineId | null): "absent" | "fresh" | "prepared" {
  const exists = checkedFile(file, "existing");
  const wal = checkedFile(`${file}-wal`, "existing"), shm = checkedFile(`${file}-shm`, "existing");
  if (checkedFile(`${file}-journal`, "existing") || (!exists && (wal || shm))) throw refusal();
  if (!exists) return "absent";
  try {
    const db = openDiagnosticSnapshot(file);
    if (!db) throw refusal();
    try { return db.raw.transaction(() => dbLayout(db, identity)).deferred(); }
    finally { db.close(); }
  } catch (error) { return unsafePathError(error); }
}
async function initDatabase(file: string, root: string, machineId: MachineId, absent: boolean): Promise<void> {
  if (absent) {
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    await syncStateDirectory(root);
  }
  const db = openDb(file, { fileMustExist: true, maxCoreSchemaVersion: SCHEMA_VERSION });
  try {
    db.raw.transaction(() => {
      if (dbLayout(db, machineId) === "fresh") migrate(db, "global", { globalRoot: root, machineId });
    }).immediate();
  } finally { db.close(); }
}
function herdrState(root: string, desired: HerdrSelection, box: boolean, mustExist = false) {
  const global = json(join(root, "config.json"), MAX_JSON, "existing");
  if (global !== undefined && !record(global)) throw refusal();
  const configured = global?.["herdr.config"];
  if (configured !== undefined && (typeof configured !== "string" || !configured || /[\u0000-\u001f\u007f]/.test(configured))) throw refusal();
  const file = configured === undefined ? join(root, "herdr", "config.json") : resolve(root, configured);
  if (configured === undefined) directory(dirname(file), true);
  const raw = json(file);
  const coreConfig = join(desired.configHome, "herdr-core/config.toml");
  if (raw !== undefined) {
    const config = parseHerdrConfig(raw);
    if (config.globalRoot !== root || config.agentDirectory !== desired.agentDirectory || config.enabled === false ||
        (desired.binary !== undefined && config.core.binary !== desired.binary) || (box && config.core.config !== coreConfig)) throw refusal("setup-herdr-config-mismatch");
    return { file, create: null };
  }
  if (mustExist || configured !== undefined) throw refusal("setup-published-state-missing");
  if (!desired.binary) throw refusal("setup-hc-required");
  return { file, create: { mode: "core-only", enabled: true, globalRoot: root, agentDirectory: desired.agentDirectory, shellRc: desired.shellRc,
    core: { binary: desired.binary, config: coreConfig }, machines: [] } };
}
function checkRoutes(value: unknown, config: RoamConfig | null) {
  if (!config) {
    // A setup interrupted before publishing the hub config can only have empty routes.
    if (!isDeepStrictEqual(value, { version: 1, sendTo: [], acceptFrom: [] })) throw refusal();
    return;
  }
  const routes = parseV0RouteFile(value, config);
  if (routes.version !== 1) throw refusal();
  if (config.role === "box") {
    if (routes.sendTo.length !== 0 || !isDeepStrictEqual(routes.acceptFrom, [{ machineId: config.hubMachineId, alias: "mac" }])) throw refusal();
  } else {
    const peers = new Map(config.peers.map(peer => [peer.machineId, peer]));
    if (routes.sendTo.some(peer => !isDeepStrictEqual(peers.get(peer.machineId), peer))) throw refusal();
  }
}
async function prepare(state: Prepared, desired: HerdrSelection, box: boolean): Promise<MachineId> {
  const { root, config, identity } = state;
  const database = join(root, "spider.db"), routesFile = join(root, "roam", "intercom-v0.json");
  const verifyOnly = box ? config?.enabled === true : config !== null;
  const db = inspectDatabase(database, identity), routes = json(routesFile, V0_ROUTE_MAX_BYTES);
  if (verifyOnly && (db !== "prepared" || routes === undefined)) throw refusal("setup-published-state-missing");
  const herdr = herdrState(root, desired, box, verifyOnly);
  if (routes !== undefined) checkRoutes(routes, config);
  const machineId = identity ?? loadMachineIdentity(root);
  if (db !== "prepared") await initDatabase(database, root, machineId, db === "absent");
  if (herdr.create !== null) {
    await createDirectory(dirname(herdr.file));
    await publish(herdr.file, herdr.create);
  }
  if (routes === undefined) await publish(routesFile, { version: 1, sendTo: [],
    acceptFrom: box ? [{ machineId: config!.hubMachineId, alias: "mac" }] : [] }, V0_ROUTE_MAX_BYTES);
  if (inspectDatabase(database, machineId) !== "prepared") throw refusal("setup-published-state-missing");
  herdrState(root, desired, box, true);
  const publishedRoutes = json(routesFile, V0_ROUTE_MAX_BYTES);
  if (publishedRoutes === undefined) throw refusal("setup-published-state-missing");
  checkRoutes(publishedRoutes, config);
  return machineId;
}
function hubOutcome(code: Outcome<unknown>["code"], reason: string, machineId?: MachineId): Outcome<{ machineId: MachineId }> {
  return { code, reason, operationId: "", home: null, epoch: null, repairCommand: null, value: machineId === undefined ? null : { machineId } };
}
function setupFailure(error: unknown): { code: 1 | 3; reason: SetupFailureReason } {
  if (pendingCodes.has((error as NodeJS.ErrnoException).code ?? "")) return { code: 3, reason: "setup-pending" };
  return { code: 1, reason: error instanceof SetupRefusal ? error.reason : "setup-state-conflict" };
}
export async function setupHub(root: string, input: { hc?: string }, env: Env = process.env): Promise<Outcome<{ machineId: MachineId }>> {
  if (!absolute(root) || (input.hc !== undefined && !absolute(input.hc))) return hubOutcome(2, "setup-invalid-arguments");
  const home = env.HOME ?? homedir();
  const agentDirectory = env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent"), configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  if (![home, agentDirectory, configHome].every(absolute)) return hubOutcome(1, "setup-environment-invalid");
  try {
    assertTestConfigPath(join(root, "roam", "config.json"));
    await createDirectory(root);
    const roam = join(root, "roam");
    await createDirectory(roam);
    if (!directory(roam, true)) throw refusal("setup-file-unsafe");
    return await withProcessLock(roam, "roam-configuration", async () => {
      const state = localState(root);
      if (state.config && state.config.role !== "hub") throw refusal();
      const machineId = await prepare(state, { binary: input.hc, configHome, agentDirectory, shellRc: join(home, ".zshrc") }, false);
      if (!state.config) await publish(join(roam, "config.json"), { role: "hub", enabled: false, peers: [], coreUnit: "launchd", machineId, hubMachineId: machineId });
      const verified = localState(root);
      if (!verified.config || !verified.identity) throw refusal("setup-published-state-missing");
      if (verified.identity !== machineId || verified.config.role !== "hub") throw refusal();
      openLocalCore(root).close();
      return hubOutcome(0, "setup-complete", machineId);
    }, { reclaimReusedOwner: true });
  } catch (error) { const { code, reason } = setupFailure(error); return hubOutcome(code, reason); }
}
function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !!path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}
function checkInstalledAgent(root: string, agent: string, home: string, bundleUrl: URL) {
  const bundle = fileURLToPath(bundleUrl);
  const release = resolve(dirname(bundle), "../..");
  if (!inside(home, agent) || !inside(home, release) ||
      ![join(release, "dist/roam/cli-main.mjs"), join(release, "dist/roam/cli.mjs")].includes(bundle) || realpathSync(bundle) !== bundle ||
      json(join(root, "roam", "active-release.json"), 16_384) !== release) throw refusal();
  // Switchover publishes this agent-local shim before setting active-release.json.
  const shim = text(join(agent, "extensions", "spider.ts"), MAX_JSON);
  if (shim !== extensionShim(join(release, "dist/extension.js"))) throw refusal();
}
export async function setupBox(root: string, input: unknown, options: { env?: Env; bundleUrl?: URL } = {}): Promise<BoxSetupResult> {
  const request = parseBox(input);
  if (!request || !absolute(root)) return { ok: false, code: 2, reason: "setup-invalid-arguments" };
  const env = options.env ?? process.env, home = env.HOME ?? homedir(), roam = join(root, "roam");
  const { machineId, hubMachineId, coreId, agentDir } = request;
  try {
    if (!absolute(home) || !inside(home, root) || (env.PI_CODING_AGENT_DIR !== undefined && env.PI_CODING_AGENT_DIR !== agentDir) ||
        !directory(root, false) || !directory(roam, true)) throw refusal();
    assertTestConfigPath(join(roam, "config.json"));
    return await withProcessLock(roam, "roam-configuration", async () => {
      const state = localState(root);
      if (state.identity !== machineId || state.config?.role !== "box" || state.config.hubMachineId !== hubMachineId) throw refusal();
      const bundleUrl = options.bundleUrl ?? new URL(import.meta.url);
      checkInstalledAgent(root, agentDir, home, bundleUrl);
      const pin = readSupervisorCorePin(root);
      if (pin.coreId !== coreId) throw refusal();
      let selected;
      try { selected = await observeCoreIdentity(pin.binary, supervisorCoreEnvironment(pin, env), { timeoutMs: 5000 }); }
      catch { return { ok: false, code: 3, reason: "setup-core-unverified" } as const; }
      if (selected.coreId !== pin.coreId || selected.socket !== pin.socket || selected.sessionNamespace !== pin.sessionNamespace) throw refusal();
      await prepare(state, { binary: pin.binary, configHome: pin.configHome, agentDirectory: agentDir, shellRc: join(home, ".bashrc") }, true);
      if (!isDeepStrictEqual(readSupervisorCorePin(root), pin) || !isDeepStrictEqual(localState(root), state)) throw refusal();
      checkInstalledAgent(root, agentDir, home, bundleUrl);
      // Enrollment may have published the config before the global store existed.
      openLocalCore(root).close();
      return { ok: true, receipt: { version: 1, kind: "v0-setup", machineId, hubMachineId, coreId } };
    }, { reclaimReusedOwner: true });
  } catch (error) { return { ok: false, ...setupFailure(error) }; }
}
