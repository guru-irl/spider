import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { link, unlink } from "node:fs/promises";
import { isAbsolute, join, posix, resolve } from "node:path";
import { assertTestConfigPath } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { syncStateDirectory, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { openJournal } from "./journal";
import { isMachineId } from "./machine-id";
import type { CoreFence } from "./provision-contracts";
import { readLocalIdentity } from "./runtime";

export interface FirstBoxPaths {
  node: string;
  core: string;
  globalRoot: string;
  npmPrefix: string;
  agentDir: string;
  coreUnit?: string;
}
export interface FirstBoxReservation {
  version: 1;
  hubMachineId: MachineId;
  machineId: MachineId;
  alias: string;
  core: CoreFence;
  paths: FirstBoxPaths;
  operationId: string;
}

export const MAX_FIRST_BOX_RESERVATION_BYTES: number = 64 * 1024;
const FILE = "setup-peer.json";
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const pathKeys = ["node", "core", "globalRoot", "npmPrefix", "agentDir"] as const;
const exact = (value: object, keys: string) => Object.keys(value).sort().join(",") === keys;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export const validFirstBoxOperationId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && value.trim() === value && !unsafeText.test(value);
export const validFirstBoxAlias = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/.test(value);
export const validFirstBoxPath = (value: unknown): value is string => text(value) && value !== "/" && posix.isAbsolute(value) && posix.resolve(value) === value;
export const validFirstBoxCoreUnit = (value: unknown): value is string => typeof value === "string" && value.length <= 255 &&
  /^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/.test(value) && !value.endsWith("@.service");

export function parseFirstBoxPaths(value: unknown): FirstBoxPaths | null {
  if (!record(value) || Object.keys(value).some(key => key !== "coreUnit" && !pathKeys.some(name => name === key))) return null;
  const { node, core, globalRoot, npmPrefix, agentDir, coreUnit } = value;
  if (!validFirstBoxPath(node) || !validFirstBoxPath(core) || !validFirstBoxPath(globalRoot) ||
      !validFirstBoxPath(npmPrefix) || !validFirstBoxPath(agentDir) || coreUnit !== undefined && !validFirstBoxCoreUnit(coreUnit)) return null;
  return { node, core, globalRoot, npmPrefix, agentDir, ...(coreUnit === undefined ? {} : { coreUnit }) };
}
export function parseFirstBoxCore(value: unknown): CoreFence | null {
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
function readFirstBoxBytes(file: string, maximumBytes: number): Buffer | undefined {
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

export function readFirstBoxFile(file: string, maximumBytes: number): unknown | undefined {
  const bytes = readFirstBoxBytes(file, maximumBytes);
  return bytes === undefined ? undefined : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

export function readFirstBoxReservationBytes(root: string): Buffer | undefined {
  return readFirstBoxBytes(join(reservationDirectory(root), FILE), MAX_FIRST_BOX_RESERVATION_BYTES);
}

export function parseFirstBoxReservation(value: unknown): FirstBoxReservation {
  if (!record(value) || !exact(value, "alias,core,hubMachineId,machineId,operationId,paths,version") || value.version !== 1 ||
      !isMachineId(value.hubMachineId) || !isMachineId(value.machineId) || value.hubMachineId === value.machineId ||
      !validFirstBoxAlias(value.alias) || !validFirstBoxOperationId(value.operationId)) throw new Error("provision-reservation-invalid");
  const core = parseFirstBoxCore(value.core), destination = parseFirstBoxPaths(value.paths);
  if (!core || !destination) throw new Error("provision-reservation-invalid");
  return { version: 1, hubMachineId: value.hubMachineId, machineId: value.machineId, alias: value.alias, core, paths: destination, operationId: value.operationId };
}

export async function readFirstBoxReservation(root: string): Promise<FirstBoxReservation | null> {
  const bytes = readFirstBoxReservationBytes(root);
  return bytes === undefined ? null : parseFirstBoxReservation(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

export function firstBoxClaimState(root: string, saved: FirstBoxReservation): "confirmed" | "unconfirmed" | "not started" {
  const file = join(reservationDirectory(root), "journal.db");
  try { lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "not started"; throw error; }
  const journal = openJournal(file), installId = `${saved.operationId}-install`, install = journal.read(installId);
  if (install.some(row => row.action === "provision-identity-claimed" && row.result.machineId === saved.machineId) ||
      install.some(row => row.action === "done" && row.result.code === 0) &&
      journal.lookupOperation(installId)?.machineId === saved.machineId) return "confirmed";
  if (install.some(row => row.action === "provision-consent") ||
      journal.read(saved.operationId).some(row => row.action === "human-consent")) return "unconfirmed";
  return "not started";
}

// Keep the interactive prompt outside the configuration lock. Only commit
// consent if the reservation that the user approved still exists.
export async function recordFirstBoxConsent(root: string, saved: FirstBoxReservation, recordConsent: () => void): Promise<void> {
  await withProcessLock(reservationDirectory(root), "roam-configuration", async () => {
    const current = await readFirstBoxReservation(root);
    if (current?.machineId !== saved.machineId) throw Object.assign(new Error("provision-first-box-conflict"), { code: "provision-first-box-conflict" });
    recordConsent();
  });
}

export async function abandonFirstBox(root: string, alias: string): Promise<string> {
  const directory = reservationDirectory(root);
  return withProcessLock(directory, "roam-configuration", async () => {
    const saved = await readFirstBoxReservation(root);
    if (!saved) throw new Error("provision-reservation-missing");
    const hub = readLocalIdentity(root);
    if (saved.alias !== alias || hub.role !== "hub" || hub.machineId !== saved.hubMachineId) throw new Error("provision-first-box-conflict");
    if (hub.peers.length || firstBoxClaimState(root, saved) !== "not started") throw new Error("provision-abandon-refused");
    await unlink(join(directory, FILE));
    await syncStateDirectory(directory);
    return saved.operationId;
  });
}

export async function reserveFirstBox(root: string, request: { alias: string; paths: FirstBoxPaths; core: CoreFence; operationId?: string }): Promise<FirstBoxReservation> {
  const { alias, operationId } = request, destination = parseFirstBoxPaths(request.paths), core = parseFirstBoxCore(request.core);
  if (!validFirstBoxAlias(alias) || !destination || !core || operationId !== undefined && !validFirstBoxOperationId(operationId)) throw new Error("invalid-provision-arguments");
  const directory = reservationDirectory(root), file = join(directory, FILE);
  return withProcessLock(directory, "roam-configuration", async () => {
    const hub = readLocalIdentity(root);
    if (hub.role !== "hub" || !hub.enabled) throw new Error("provision-enroll-requires-enabled-hub");
    const existing = await readFirstBoxReservation(root);
    if (hub.peers.some(peer => !existing || peer.machineId !== existing.machineId || peer.alias !== existing.alias)) {
      throw new Error("provision-first-box-conflict");
    }
    if (existing) {
      if (existing.hubMachineId !== hub.machineId || existing.alias !== alias || JSON.stringify(existing.paths) !== JSON.stringify(destination) ||
          operationId !== undefined && operationId !== existing.operationId) throw new Error("provision-first-box-conflict");
      if (core.local !== existing.core.local || core.remote !== existing.core.remote) throw new Error("provision-core-changed");
      return existing;
    }
    const saved: FirstBoxReservation = { version: 1, hubMachineId: hub.machineId, machineId: randomUUID(), alias, core, paths: destination,
      operationId: operationId ?? randomUUID() };
    await writePrivateJson(file, saved, async (source, target) => { await link(source, target); await unlink(source); }, MAX_FIRST_BOX_RESERVATION_BYTES);
    return saved;
  });
}
