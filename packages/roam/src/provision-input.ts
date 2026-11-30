import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";
import { assertTestConfigPath } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "./machine-id";
import type { CoreFence } from "./provision-contracts";

export interface EnrollmentPaths {
  node: string;
  core: string;
  globalRoot: string;
  npmPrefix: string;
  agentDir: string;
  coreUnit?: string;
}
export interface EnrollmentReservation {
  version: 1;
  hubMachineId: MachineId;
  machineId: MachineId;
  alias: string;
  core: CoreFence;
  paths: EnrollmentPaths;
  operationId: string;
}

export const MAX_RESERVATION_BYTES: number = 64 * 1024;
const FILE = "setup-peer.json";
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const pathKeys = ["node", "core", "globalRoot", "npmPrefix", "agentDir"] as const;
const exact = (value: object, keys: string) => Object.keys(value).sort().join(",") === keys;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export const validProvisionOperationId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && value.trim() === value && !unsafeText.test(value);
export const validEnrollmentAlias = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/.test(value);
export const validProvisionPath = (value: unknown): value is string => text(value) && value !== "/" && posix.isAbsolute(value) && posix.resolve(value) === value;
export const validProvisionCoreUnit = (value: unknown): value is string => typeof value === "string" && value.length <= 255 &&
  /^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/.test(value) && !value.endsWith("@.service");

export function parseEnrollmentPaths(value: unknown): EnrollmentPaths | null {
  if (!record(value) || Object.keys(value).some(key => key !== "coreUnit" && !pathKeys.some(name => name === key))) return null;
  const { node, core, globalRoot, npmPrefix, agentDir, coreUnit } = value;
  if (!validProvisionPath(node) || !validProvisionPath(core) || !validProvisionPath(globalRoot) ||
      !validProvisionPath(npmPrefix) || !validProvisionPath(agentDir) || coreUnit !== undefined && !validProvisionCoreUnit(coreUnit)) return null;
  return { node, core, globalRoot, npmPrefix, agentDir, ...(coreUnit === undefined ? {} : { coreUnit }) };
}
export function parseProvisionCore(value: unknown): CoreFence | null {
  if (!record(value) || !exact(value, "local,remote") || !text(value.local) || !text(value.remote) || value.local === value.remote) return null;
  return { local: value.local, remote: value.remote };
}
function reservationDirectory(root: string): string {
  const directory = join(root, "roam");
  assertTestConfigPath(join(directory, FILE));
  if (!isAbsolute(root) || resolve(root) !== root || realpathSync(directory) !== directory) throw new Error("provision-reservation-invalid");
  const rootStat = lstatSync(root), stat = lstatSync(directory);
  if (!rootStat.isDirectory() || !stat.isDirectory() || stat.uid !== process.getuid?.() || rootStat.uid !== stat.uid ||
      (rootStat.mode & 0o022) !== 0 || (stat.mode & 0o7777) !== 0o700) throw new Error("provision-reservation-invalid");
  return directory;
}

/** Read bounded private state in an already verified roaming directory without following links. */
function readPrivateProvisionBytes(file: string, maximumBytes: number): Buffer | undefined {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600 || info.size > maximumBytes) {
      throw new Error("provision-private-file-invalid");
    }
    const bytes = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, count);
      if (!n) break;
      count += n;
    }
    const after = fstatSync(fd);
    if (count !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error("provision-private-file-changed");
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}

export function readPrivateProvisionJson(file: string, maximumBytes: number): unknown | undefined {
  const bytes = readPrivateProvisionBytes(file, maximumBytes);
  return bytes === undefined ? undefined : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

export function readLegacyReservationBytes(root: string): Buffer | undefined {
  return readPrivateProvisionBytes(join(reservationDirectory(root), FILE), MAX_RESERVATION_BYTES);
}

export function parseEnrollmentReservation(value: unknown): EnrollmentReservation {
  if (!record(value) || !exact(value, "alias,core,hubMachineId,machineId,operationId,paths,version") || value.version !== 1 ||
      !isMachineId(value.hubMachineId) || !isMachineId(value.machineId) || value.hubMachineId === value.machineId ||
      !validEnrollmentAlias(value.alias) || !validProvisionOperationId(value.operationId)) throw new Error("provision-reservation-invalid");
  const core = parseProvisionCore(value.core), destination = parseEnrollmentPaths(value.paths);
  if (!core || !destination) throw new Error("provision-reservation-invalid");
  return { version: 1, hubMachineId: value.hubMachineId, machineId: value.machineId, alias: value.alias, core, paths: destination, operationId: value.operationId };
}
