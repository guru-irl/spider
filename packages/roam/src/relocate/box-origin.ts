import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openDbReadOnly, resolveProjectReadOnlyIn } from "@spider/db-core";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { containsPath, openLinkedStore, readFolderAssociation, verifyAssociatedFolder, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { claimIdLock, inspectIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { createSessionLeases } from "@spider/herdr/sessions/lease";
import { loadHerdrConfig } from "../host-config";
import { inspectSession } from "../session-file";
import { contextStoreLinks } from "./context-placement";
import { parseMoveStores } from "./folder-registry";
import { readExactHome } from "./home";
import { MacSessionOccupied } from "./home-refusals";
import { object, parseFolderIdentity, parsePlacementV1 } from "./journal";
import { probeLocalProcess } from "./local";
import { locklessPiInCheckout } from "./local-process";
import { contextWriterBlockers } from "./local-writers";
import { nativeOriginRecord, readLocalRecord, readManagedPlacementValue, writeLocalRecord } from "./local-records";
import { MoveRefusal, nativeLogicalPath, type FolderIdentity } from "./logical-path";
import type { PlacementV1, RelocateAdapterOptions, RunningHome, SessionId } from "./types";

export type BoxOrigin = { placement: PlacementV1; folder: FolderIdentity; file: FolderIdentity; stopped: boolean;
  owner: { pid: number; startIdentity: string } };
const kind = "relocate-box-origin";
const conflict = (message: string) => new MoveRefusal("source-binding-unproved", message);

export function parseBoxOrigin(value: unknown, id: SessionId, machine: string): BoxOrigin {
  const row = object(value), placement = parsePlacementV1(row.placement), folder = parseFolderIdentity(row.folder), file = parseFolderIdentity(row.file);
  const owner = object(row.owner);
  if (Object.keys(row).length !== 5 || Object.keys(owner).length !== 2 || typeof row.stopped !== "boolean" ||
      !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 1 || typeof owner.startIdentity !== "string" || !owner.startIdentity ||
      placement.sessionId !== id || placement.machineId !== machine || placement.historyMachine !== machine ||
      placement.nativeOrigin !== null || !placement.logicalPath || placement.cwd !== folder.path || placement.file !== file.path)
    throw conflict("The box returned an invalid session origin.");
  return value as BoxOrigin;
}

/** A missing record is absence only if neither an owner nor a native location is present. */
export async function inspectBoxOrigin(id: SessionId, options: Pick<RelocateAdapterOptions, "root" | "config" | "globalDb" | "limits">): Promise<BoxOrigin | null> {
  const { globalDb, config } = options;
  const lockRoot = join(options.root, "herdr"), lock = await inspectIdLock(lockRoot, id);
  const saved = readLocalRecord(globalDb, "participant-origin", id);
  if (saved.ownCorrupt || saved.unattributable) throw conflict("The box's session origin record cannot be read safely.");
  if (!saved.own) {
    const location = globalDb.prepare("SELECT file,cwd FROM roam_locations WHERE session_id=?").get(id) as { file: string | null; cwd: string | null } | undefined;
    if (lock || location?.file || location?.cwd) throw conflict("The box has an unverified local session owner or transcript.");
    return null;
  }
  const origin = object(saved.value);
  if (origin.kind !== "box-local" || origin.machineId !== config.machineId || origin.epoch !== 1 ||
      typeof origin.file !== "string" || typeof origin.cwd !== "string" || typeof origin.stopped !== "boolean" ||
      !Number.isSafeInteger(origin.pid) || (origin.pid as number) <= 1 || typeof origin.startIdentity !== "string" || !origin.startIdentity)
    throw conflict("The box's session origin is incomplete.");
  if (readExactHome(globalDb, id).kind !== "absent") throw conflict("The box already has a home for this session.");
  const location = globalDb.prepare("SELECT file,cwd,home_json FROM roam_locations WHERE session_id=?").get(id) as
    { file: string | null; cwd: string | null; home_json: string | null } | undefined;
  if (!location || location.file !== origin.file || location.cwd !== origin.cwd || location.home_json !== null)
    throw conflict("The box's session location differs from its origin.");
  const agent = loadHerdrConfig(options.root).agentDirectory, sessions = join(agent, "sessions");
  const file = origin.file, cwd = origin.cwd;
  if (!isAbsolute(agent) || resolve(agent) !== agent || realpathSync(agent) !== agent ||
      process.env.PI_CODING_AGENT_DIR !== undefined && process.env.PI_CODING_AGENT_DIR !== agent ||
      !containsPath(sessions, file) || realpathSync(file) !== file || realpathSync(cwd) !== cwd)
    throw conflict("The box's transcript or working folder is not canonical.");
  const fileStat = lstatSync(file, { bigint: true }), dirStat = lstatSync(cwd, { bigint: true });
  if (!fileStat.isFile() || fileStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.isSymbolicLink() ||
      fileStat.ino === 0n || dirStat.ino === 0n || typeof process.getuid === "function" &&
      (fileStat.uid !== BigInt(process.getuid()) || dirStat.uid !== BigInt(process.getuid())))
    throw conflict("The box's transcript or working folder is not locally owned.");
  const transcript = await inspectSession(file, id, undefined, options.limits);
  if (transcript.cwd !== cwd) throw conflict("The transcript header names a different working folder.");
  const project = resolveProjectReadOnlyIn(globalDb, cwd, id), keys = project.storeKeys;
  if (!keys || project.storage !== "private") throw conflict("The box folder does not have a linked private store pair.");
  const stores = parseMoveStores([keys.worktree, keys.repo]);
  const association = readFolderAssociation(globalDb, cwd);
  if (!association || association.worktreeKey !== stores[0] || association.repoKey !== stores[1])
    throw conflict("The box folder does not have a matching linked store pair.");
  verifyAssociatedFolder(association);
  const placement: PlacementV1 = { version: 1, sessionId: id, machineId: config.machineId, historyMachine: config.machineId,
    logicalPath: nativeLogicalPath(cwd, homedir()), cwd, file, stores, nativeOrigin: null };
  const { links } = contextStoreLinks(placement, options);
  const db = openLinkedStore(globalDb, links[0], openDbReadOnly);
  try {
    const row = db.prepare("SELECT parent_session_id,origin_machine FROM sessions WHERE id=?").get(id) as
      { parent_session_id: string | null; origin_machine: string } | undefined;
    const member = db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id) as { epoch: number; state: string } | undefined;
    if (!row || row.parent_session_id !== null || row.origin_machine !== config.machineId || member?.epoch !== 1 || member.state !== "active")
      throw conflict("The linked project does not contain this unmoved box-local session.");
  } finally { db.close(); }
  const owner = { pid: origin.pid as number, startIdentity: origin.startIdentity as string };
  const lease = await createSessionLeases(lockRoot).get(file);
  if (!origin.stopped) {
    const boot = await localBootId(), process = lock && await probeLocalProcess(lock.identity.pid);
    if (!lock || !boot || lock.bootId !== boot || lock.pendingOperationId !== null ||
        !isDeepStrictEqual(lock.identity, owner) || process?.kind !== "live" || !process.pi || process.startIdentity !== owner.startIdentity ||
        lease && (lease.pid !== owner.pid || lease.startIdentity !== owner.startIdentity || lease.bootId && lease.bootId !== boot) ||
        !isDeepStrictEqual(await inspectIdLock(lockRoot, id), lock))
      throw conflict("The box's session ID lock and live process could not be verified.");
  } else {
    if (lock || lease) throw conflict("The stopped box session still has an ID lock or file lease.");
    const former = await probeLocalProcess(owner.pid);
    if (former.kind === "unknown" || former.kind === "live" && former.startIdentity === owner.startIdentity)
      throw conflict("The stopped box session's former process may still be running.");
    // The full writer check must also pass before a stopped source can be adopted.
    const writers = [...await locklessPiInCheckout(placement.cwd, { lockRoot, sessionId: id }), ...await contextWriterBlockers(placement, options)];
    if (writers.length) throw conflict("The stopped box session still has writers.");
    if (await inspectIdLock(lockRoot, id)) throw conflict("The box session became live during discovery.");
  }
  return { placement, folder: { path: cwd, dev: String(dirStat.dev), ino: String(dirStat.ino) },
    file: { path: file, dev: String(fileStat.dev), ino: String(fileStat.ino) }, stopped: origin.stopped, owner };
}

export function savedBoxOrigin(options: RelocateAdapterOptions, id: SessionId): BoxOrigin | undefined {
  const saved = readLocal<unknown>(options.globalDb, kind, id);
  return saved === undefined ? undefined : parseBoxOrigin(saved, id, options.config.machineId);
}
export function saveBoxOrigin(options: RelocateAdapterOptions, candidate: BoxOrigin): void {
  const id = candidate.placement.sessionId, saved = savedBoxOrigin(options, id);
  if (saved && !isDeepStrictEqual(saved, candidate)) throw conflict("The saved box origin changed.");
  writeLocal(options.globalDb, kind, id, candidate);
}

type LandingOptions = Pick<RelocateAdapterOptions, "root" | "config" | "globalDb">;

function inspectLandingBase(candidate: BoxOrigin, options: LandingOptions) {
  const source = candidate.placement, id = source.sessionId;
  const cwd = join(homedir(), ...source.logicalPath!);
  if (realpathSync(cwd) !== cwd) throw conflict("The home-relative hub folder is missing or changed.");
  const stat = lstatSync(cwd, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) throw conflict("The home-relative hub folder is not a verified directory.");
  const project = resolveProjectReadOnlyIn(options.globalDb, cwd, id);
  if (project.storage !== "native" || !project.storeKeys || project.storeKeys.worktree !== source.stores[0] ||
      project.storeKeys.repo !== source.stores[1]) throw conflict("The home-relative hub folder does not use the box's linked store pair.");
  for (const key of source.stores) if (verifyStoreLink(options.globalDb, key).storage !== "native")
    throw conflict("The hub does not have the linked native store pair.");
  const agent = loadHerdrConfig(options.root).agentDirectory, sessions = join(agent, "sessions"), directory = join(sessions, "roaming");
  if (!isAbsolute(agent) || realpathSync(agent) !== agent || realpathSync(sessions) !== sessions ||
      process.env.PI_CODING_AGENT_DIR !== undefined && process.env.PI_CODING_AGENT_DIR !== agent)
    throw conflict("The hub's Pi session directory cannot be verified.");
  for (const path of [agent, sessions]) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || typeof process.getuid === "function" && info.uid !== process.getuid() || (info.mode & 0o022) !== 0)
      throw conflict("The hub's Pi session directory is not safely owned.");
  }
  return { cwd, stat, directory };
}

/** Inspect a first landing without creating its transcript directory or saving an origin. */
export function previewBoxOriginLanding(candidate: BoxOrigin, options: LandingOptions): string {
  const { cwd, directory } = inspectLandingBase(candidate, options);
  const id = candidate.placement.sessionId;
  const old = readLocal<unknown>(options.globalDb, kind, id);
  if (old !== undefined) {
    const record = object(old), previous = parseBoxOrigin(record.candidate, id, candidate.placement.machineId);
    const parked = parsePlacementV1(record.parked);
    if (!isDeepStrictEqual(previous, candidate) || parked.cwd !== cwd || parked.machineId !== options.config.machineId ||
        dirname(parked.file) !== directory || !isDeepStrictEqual(parked.stores, candidate.placement.stores) ||
        lstatSync(parked.file, { throwIfNoEntry: false })) throw conflict("The saved first-home proof changed.");
  } else if (readManagedPlacementValue(options.globalDb, id) !== undefined || readLocal(options.globalDb, nativeOriginRecord, id) !== undefined)
    throw conflict("The hub already has a different saved session placement.");
  const dir = lstatSync(directory, { throwIfNoEntry: false });
  if (dir && (!dir.isDirectory() || dir.isSymbolicLink() || realpathSync(directory) !== directory ||
      typeof process.getuid === "function" && dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0))
    throw conflict("The hub's Pi session directory is not private.");
  const testPlacement = { ...candidate.placement, machineId: options.config.machineId, cwd,
    file: join(directory, "check.jsonl"), nativeOrigin: null };
  contextStoreLinks(testPlacement, options);
  return cwd;
}

/** Park only an absent transcript in the existing home-relative linked folder. */
export function parkBoxOrigin(candidate: BoxOrigin, options: RelocateAdapterOptions): PlacementV1 {
  const source = candidate.placement, id = source.sessionId;
  const { cwd, stat, directory } = inspectLandingBase(candidate, options);
  const old = readLocal<unknown>(options.globalDb, kind, id);
  if (old !== undefined) {
    const record = object(old), previous = parseBoxOrigin(record.candidate, id, source.machineId);
    const parked = parsePlacementV1(record.parked);
    if (!isDeepStrictEqual(previous, candidate) || parked.cwd !== cwd || parked.machineId !== options.config.machineId ||
        dirname(parked.file) !== directory || !isDeepStrictEqual(parked.stores, source.stores) ||
        lstatSync(parked.file, { throwIfNoEntry: false })) throw conflict("The saved first-home proof changed.");
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.isSymbolicLink() || realpathSync(directory) !== directory ||
        typeof process.getuid === "function" && dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)
      throw conflict("The hub's Pi session directory is not private.");
    return parked;
  }
  if (readManagedPlacementValue(options.globalDb, id) !== undefined || readLocal(options.globalDb, nativeOriginRecord, id) !== undefined)
    throw conflict("The hub already has a different saved session placement.");
  if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700, recursive: false });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink() || realpathSync(directory) !== directory ||
      typeof process.getuid === "function" && dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)
    throw conflict("The hub's Pi session directory is not private.");
  const stamp = new Date().toISOString().replaceAll(":", "-").replace(".", "-");
  const file = join(directory, `${stamp}_${id}.jsonl`);
  if (lstatSync(file, { throwIfNoEntry: false })) throw conflict("The hub's reserved transcript already exists.");
  const origin = { machineId: options.config.machineId, folder: { path: cwd, dev: String(stat.dev), ino: String(stat.ino) }, file };
  const parked = parsePlacementV1({ ...source, machineId: options.config.machineId, cwd, file, nativeOrigin: origin });
  contextStoreLinks(parked, options);
  options.globalDb.raw.transaction(() => {
    if (readExactHome(options.globalDb, id).kind !== "absent" || readLocal(options.globalDb, kind, id) !== undefined ||
        readManagedPlacementValue(options.globalDb, id) !== undefined || readLocal(options.globalDb, nativeOriginRecord, id) !== undefined)
      throw conflict("The hub session changed while its landing was prepared.");
    writeLocal(options.globalDb, kind, id, { candidate, parked });
    writeLocal(options.globalDb, nativeOriginRecord, id, origin);
    writeLocalRecord(options.globalDb, "relocate-managed", id, parked);
  }).immediate();
  return parked;
}

export async function assertHubOriginFree(options: RelocateAdapterOptions, id: SessionId): Promise<void> {
  if (await inspectIdLock(join(options.root, "herdr"), id)) throw new MacSessionOccupied(new Error("Hub ID lock occupied"));
}

/** Hold the hub's ID lock across the first-home write, including retries. */
export async function initializeBoxOriginHome(options: RelocateAdapterOptions, id: SessionId, source: string,
  initialize: () => Promise<RunningHome>): Promise<RunningHome> {
  const born = hubBoxOrigin(options, id);
  if (!born) return initialize();
  if (born.placement.machineId !== source) throw conflict("The saved first-home source changed.");
  let held: Awaited<ReturnType<typeof claimIdLock>>;
  try {
    const startIdentity = processStartIdentity(process.pid), boot = await localBootId();
    if (!startIdentity || !boot) throw new Error("Hub process identity unavailable");
    held = await claimIdLock(join(options.root, "herdr"), id, { pid: process.pid, startIdentity }, probeLocalProcess,
      { bootId: async () => boot, exclusive: true });
  } catch (error) { throw new MacSessionOccupied(error); }
  try { return await initialize(); } finally { await held.release(); }
}

export function hubBoxOrigin(options: RelocateAdapterOptions, id: SessionId): BoxOrigin | undefined {
  const saved = readLocal<unknown>(options.globalDb, kind, id);
  if (saved === undefined) return undefined;
  const row = object(saved), placement = parsePlacementV1(object(row.candidate).placement);
  return parseBoxOrigin(row.candidate, id, placement.machineId);
}
