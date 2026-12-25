import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { homedir } from "node:os";
import { SCHEMA_VERSION, getBinding, openForWrite, readRoamMachineRole, resolveProjectReadOnlyIn, type ProjectInfo } from "@spider/db-core";
import { storeScope } from "@spider/db-core/roam/codec";
import { ensureNativeStoreLinks } from "@spider/db-core/roam/repo-map";
import { readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { matchesSavedInodeAtSamePath, readFolderAssociation, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { inspectSession } from "../session-file";
import { inspectLiveSession } from "./live-session";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { bootIdChanged, inspectIdLock, listIdLockOwners, localBootId } from "@spider/herdr/sessions/id-lock";
import { readSessionMetadata } from "@spider/herdr/spaces/discovery";
import { parseLegacyPlacement, parseNativeOrigin, parsePlacementV1 } from "./journal";
import { nativeOriginRecord } from "./local-records";
import { refusal } from "./remote";
import { readAvailableProjectDb, skippedProjectDbNotice } from "./session-catalog";
import type { LocalSource } from "./local";
import { isDeepStrictEqual } from "node:util";
import { MoveRefusal, nativeLogicalPath } from "./logical-path";
import { parseMoveStores, verifyNativeReturn, type NativeOrigin } from "./folder-registry";
import type { PlacementV1, RelocateAdapterOptions, SessionId, SettledHome, V0RefusalCode, V0Result } from "./types";

export function oversizedTranscript(size: number, limit: number): Extract<V0Result<never>, { ok: false }> {
  return refusal("source-binding-unproved", `The transcript is ${size} bytes; the limit is ${limit} bytes. This session can't move yet.`,
    "This session can't move yet.");
}

/** Ordinary Mac startup registers a project but does not enable box capture. */
export async function discoverOrdinarySource(id: SessionId, options: RelocateAdapterOptions): Promise<V0Result<LocalSource>> {
  if (options.config.role !== "hub" || options.config.machineId !== options.config.hubMachineId || !options.config.enabled) return refusal("session-not-found", "The session has no local location.");
  const home = await options.homes.read(id);
  if (home && (home.machineId !== options.config.machineId || !(home.epoch === 1 && home.moveId === null || home.state === "moving" && home.epoch === 2))) return refusal("home-conflict", "An existing home cannot be rediscovered as an ordinary source.");
  const projects: { root: string; workspaceId: string | null }[] = [];
  let skipped = 0;
  for (const row of options.globalDb.prepare("SELECT DISTINCT db_path FROM projects").all() as { db_path: string }[]) {
    const project = readAvailableProjectDb(row.db_path, db => {
      const session = db.prepare("SELECT origin_machine FROM sessions WHERE id=?").get(id) as { origin_machine: string | null } | undefined;
      if (!session) return null;
      const meta = db.prepare("SELECT machine_id FROM roam_meta WHERE id=1").get() as { machine_id: string } | undefined;
      if (session.origin_machine !== options.config.machineId || meta?.machine_id !== options.config.machineId) return refusal("home-conflict", "The ordinary session is not locally owned.");
      const member = db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id) as { epoch: number; state: string } | undefined;
      if (member && (member.epoch !== 1 || member.state !== "active")) return refusal("home-conflict", "The ordinary session already has conflicting capture state.");
      return { ok: true, value: readLocal<string>(db, "workspace", "id") ?? null } as const;
    });
    if (project === undefined) { skipped++; continue; }
    if (!project) continue;
    if (!project.ok) return project;
    projects.push({ root: await realpath(dirname(dirname(row.db_path))), workspaceId: project.value });
  }
  if (projects.length === 0 && skipped > 0) return refusal("session-not-found", `No registered local project contains the session. ${skippedProjectDbNotice(skipped)}`, "Restore the session's project database, then retry.");
  if (projects.length !== 1) return refusal(projects.length ? "ambiguous-session" : "session-not-found", "The session needs exactly one registered local project.");
  const files = await nativeTranscripts(id);
  if (files.length !== 1) return refusal(files.length ? "ambiguous-session" : "session-not-found", "The session needs exactly one native transcript.");
  const size = (await lstat(files[0])).size;
  if (size > options.limits.sessionBytes) return oversizedTranscript(size, options.limits.sessionBytes);
  const transcript = await inspectSession(files[0], id, undefined, options.limits), cwd = await realpath(transcript.cwd);
  const root = await realpath((await options.git.run(cwd, ["git", "rev-parse", "--show-toplevel"])).toString().trim());
  const relativeCwd = relative(root, cwd);
  if (root !== projects[0].root || isAbsolute(relativeCwd) || relativeCwd === ".." || relativeCwd.startsWith(`..${sep}`)) return refusal("unsupported-workspace", "The native transcript is outside its registered checkout.");
  const maps = options.globalDb.prepare("SELECT repo_key,path,worktree_command_json FROM roam_repo_maps WHERE path=?").all(root) as { repo_key: string; path: string; worktree_command_json: string | null }[];
  if (maps.length !== 1) return refusal("repo-unmapped", "The ordinary repository needs a local mapping.", "Run spider roam repo map for this repository, then retry.");
  if (maps[0].worktree_command_json !== null) return refusal("unsupported-workspace", "Configured worktree commands are not supported by v0.");
  const mapped = options.globalDb.prepare("SELECT workspace_id FROM roam_workspace_maps WHERE repo_key=? AND path=?").get(maps[0].repo_key, root) as { workspace_id: string } | undefined;
  const workspaceId = mapped?.workspace_id ?? projects[0].workspaceId ?? `v0-${createHash("sha256").update(root).digest("hex").slice(0, 32)}`;
  const placement = parseLegacyPlacement({ sessionId: id, machineId: options.config.machineId, repoKey: maps[0].repo_key, workspaceId, repository: maps[0].path, cwd, file: files[0], stores: ["global", `repo:${maps[0].repo_key}`, `worktree:${maps[0].repo_key}:${workspaceId}`], historyMachine: options.config.machineId });
  const head = (await options.git.run(root, ["git", "rev-parse", "--verify", "HEAD^{commit}"])).toString().trim();
  return { ok: true, value: { placement, epoch: 1, state: "active", root, relativeCwd, head } };
}

async function nativeTranscripts(id: SessionId): Promise<string[]> {
  const sessions = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "sessions");
  const files: string[] = []; let visited = 0;
  for (const directory of await readdir(sessions, { withFileTypes: true })) {
    if (++visited > 10000) throw new Error("Session discovery limit exceeded");
    if (!directory.isDirectory() || directory.isSymbolicLink()) continue;
    for (const file of await readdir(join(sessions, directory.name), { withFileTypes: true })) {
      if (++visited > 10000) throw new Error("Session discovery limit exceeded");
      if (file.isFile() && !file.isSymbolicLink() && file.name.endsWith(`_${id}.jsonl`)) files.push(join(sessions, directory.name, file.name));
    }
  }
  return files;
}

/** Read running IDs without registering projects or scanning full transcripts. */
export async function liveNativeSessions(root: string, sessionBytes: number, selector?: string): Promise<Array<{ id: string; name: string | null; broken?: true; nameIncomplete?: true; oversized?: number; transcriptProblem?: "ambiguous-session" | "session-not-found" }>> {
  const lockRoot = join(root, "herdr"), owners = await listIdLockOwners(lockRoot);
  if (!owners.length) return [];
  const boot = await localBootId();
  if (!boot) throw new Error("Session owner boot identity unavailable");
  const sessions: Array<{ id: string; name: string | null; broken?: true; nameIncomplete?: true; oversized?: number; transcriptProblem?: "ambiguous-session" | "session-not-found" }> = [];
  const exactId = selector && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selector);
  for (const owner of owners) {
    const entry: (typeof sessions)[number] = { id: owner.sessionId, name: null };
    try {
      const lock = await inspectIdLock(lockRoot, owner.sessionId);
      if (!lock || processStartIdentity(lock.identity.pid) !== lock.identity.startIdentity) continue;
      if (!lock.bootId || lock.bootId !== boot && !bootIdChanged(lock.bootId, boot)) throw new Error("Session owner boot identity unavailable");
      if (bootIdChanged(lock.bootId, boot)) continue;
      // An exact ID cannot collide with another session's name or prefix.
      if (exactId && owner.sessionId !== selector) { sessions.push(entry); continue; }
      const files = await nativeTranscripts(owner.sessionId as SessionId);
      if (files.length !== 1) { entry.transcriptProblem = files.length ? "ambiguous-session" : "session-not-found"; throw new Error("Invalid native session transcript count"); }
      const file = files[0], stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || await realpath(file) !== file) throw new Error("Invalid native session transcript");
      if (stat.size > sessionBytes) { entry.oversized = stat.size; throw new Error("Oversized native session transcript"); }
      // A suffix gives the latest name when it is present without reading long histories.
      const metadata = await readSessionMetadata(file, 4 * 1024 * 1024);
      entry.name = metadata.name;
      if (metadata.name === null && stat.size > 4 * 1024 * 1024) entry.nameIncomplete = true;
      if (metadata.sessionId !== owner.sessionId || await realpath(metadata.cwd) !== metadata.cwd) throw new Error("Invalid native session metadata");
      const current = await inspectIdLock(lockRoot, owner.sessionId);
      if (!current || !isDeepStrictEqual(current, lock) || processStartIdentity(lock.identity.pid) !== lock.identity.startIdentity)
        throw new Error("Session owner changed during discovery");
    } catch { entry.broken = true; }
    sessions.push(entry);
  }
  return sessions;
}

export async function hasNativeSessionTranscript(id: SessionId): Promise<boolean | "ambiguous"> {
  try { const count = (await nativeTranscripts(id)).length; return count > 1 ? "ambiguous" : count === 1; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export { nativeOriginRecord };

export function nativeReturnLogicalPath(id: SessionId, options: RelocateAdapterOptions): NativeMoveSource["logicalPath"] | undefined {
  const saved = readLocal(options.globalDb, nativeOriginRecord, id);
  if (saved === undefined) return undefined;
  const origin = parseNativeOrigin(saved);
  if (origin.machineId !== options.config.machineId) throw new MoveRefusal("home-conflict", "The original native folder belongs to a different machine.");
  return nativeLogicalPath(verifyNativeReturn(origin).path, homedir());
}
const bindingUnproved = () => refusal("source-binding-unproved", "The source transcript does not resolve to one verified project and repo store.",
  "Restore the session's project binding and its local databases, then retry.");

type NativeMoveSource = {
  project: ProjectInfo;
  origin: NativeOrigin;
  logicalPath: NonNullable<PlacementV1["logicalPath"]>;
  verifiedHubProject?: NonNullable<PlacementV1["logicalPath"]>;
  member: { epoch: number; state: string } | undefined;
};

export function verifiedHubProjectPath(project: ProjectInfo): NativeMoveSource["verifiedHubProject"] {
  try { return nativeLogicalPath(project.worktreeRoot, homedir()); }
  catch (error) { if (!(error instanceof MoveRefusal) || error.code !== "source-outside-home") throw error; }
}

type NativeCandidate = Pick<NativeMoveSource, "project" | "origin" | "logicalPath"> & { name: string | null };

/** Resolve a unique canonical transcript and its current effective project. */
type NativeInspectionOptions = Pick<RelocateAdapterOptions, "root" | "config" | "globalDb" | "limits">;

async function nativeCandidate(id: SessionId, options: NativeInspectionOptions): Promise<V0Result<NativeCandidate>> {
  const { globalDb, config } = options;
  if (config.machineId !== config.hubMachineId || readRoamMachineRole(globalDb, options.root) !== "hub")
    return refusal("session-not-found", "No native hub source is available.");
  try {
    const files = await nativeTranscripts(id).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    if (files.length !== 1) return refusal(files.length ? "ambiguous-session" : "session-not-found", "The session needs exactly one native transcript.");
    const file = files[0];
    if (await realpath(file) !== file) return bindingUnproved();
    const stat = await lstat(file);
    if (stat.isFile() && stat.size > options.limits.sessionBytes) return oversizedTranscript(stat.size, options.limits.sessionBytes);
    const { session, name } = inspectLiveSession(file, id, options.limits);
    const cwd = await realpath(session.cwd);
    const folder = await lstat(cwd, { bigint: true });
    if (session.cwd !== cwd || !folder.isDirectory() || folder.ino === 0n) return bindingUnproved();
    const logicalPath = nativeLogicalPath(cwd, homedir());
    const binding = getBinding(globalDb, id);
    const project = resolveProjectReadOnlyIn(globalDb, cwd, id);
    if (project.storage !== "native" || binding && await realpath(binding) !== binding) return bindingUnproved();
    const origin: NativeOrigin = { machineId: config.machineId, folder: { path: cwd, dev: String(folder.dev), ino: String(folder.ino) }, file };
    return { ok: true, value: { project, origin, logicalPath, name } };
  } catch (error) {
    return error instanceof MoveRefusal ? refusal(error.code as V0RefusalCode, error.message) : bindingUnproved();
  }
}

const otherHistory = () => refusal("source-binding-unproved", "Another project may hold this session's saved work.",
  "Restore the session's project binding and any unreadable project database, then retry.");

/** A database that exists but can't be read may hold the session. */
function savedElsewhere(id: SessionId, project: ProjectInfo, globalDb: NativeInspectionOptions["globalDb"]): boolean {
  const files = globalDb.prepare("SELECT DISTINCT db_path FROM projects WHERE db_path<>?").pluck().all(project.dbPath) as string[];
  return files.some(file => lstatSync(file, { throwIfNoEntry: false }) !== undefined &&
    readAvailableProjectDb(file, db => db.prepare("SELECT 1 FROM sessions WHERE id=?").get(id) === undefined) !== true);
}

/** What a move may create or complete in the session's own folder, checked without writing. */
async function preparableSource(id: SessionId, options: NativeInspectionOptions): Promise<V0Result<NativeCandidate>> {
  const candidate = await nativeCandidate(id, options);
  if (!candidate.ok) return candidate;
  const { project } = candidate.value, { globalDb, config } = options;
  try {
    if (!config.enabled) return bindingUnproved();
    if (project.storeKeys) {
      verifyStoreLink(globalDb, project.storeKeys.worktree);
      verifyStoreLink(globalDb, project.storeKeys.repo);
      return savedElsewhere(id, project, globalDb) ? otherHistory() : candidate;
    }
    const registered = globalDb.prepare("SELECT db_path FROM projects WHERE project_key=?").pluck().get(project.projectKey);
    const binding = getBinding(globalDb, id);
    if (registered !== undefined && registered !== project.dbPath || binding && registered !== project.dbPath) return bindingUnproved();
    let saved = false;
    for (const [file, scope] of [[project.dbPath, "worktree"], [project.repoDbPath, "repo"]] as const) {
      const present = await lstat(file).then(() => true, error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      });
      if (!present) continue;
      const valid = readAvailableProjectDb(file, db => {
        const meta = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as { machine_id: string; store_key: string | null } | undefined;
        const session = scope === "worktree" ? db.prepare("SELECT origin_machine FROM sessions WHERE id=?").get(id) as { origin_machine: string } | undefined : undefined;
        if (session) saved = true;
        return Number(db.pragma("user_version")) === SCHEMA_VERSION && meta?.machine_id === config.machineId &&
          (meta.store_key === null || storeScope(meta.store_key) === scope) && (!session || session.origin_machine === config.machineId) &&
          (registered !== undefined || scope !== "worktree" || meta.store_key === null);
      });
      if (!valid) return bindingUnproved();
      if (scope === "worktree" && registered === undefined) return refusal("source-binding-unproved",
        "The source project database is not registered.", "Make a durable write in this session, such as indexing content, then retry relocation.");
    }
    if (saved) return candidate;
    // New stores must not stand in for a linked pair that disappeared, or for work saved elsewhere.
    if (readFolderAssociation(globalDb, project.worktreeRoot)) return bindingUnproved();
    return savedElsewhere(id, project, globalDb) ? otherHistory() : candidate;
  } catch { return bindingUnproved(); }
}

/** A relocation is a durable write, but never initializes unproved sources. */
export async function prepareNativeMoveSource(id: SessionId, options: RelocateAdapterOptions): Promise<V0Result<void>> {
  const candidate = await preparableSource(id, options);
  if (!candidate.ok) return candidate;
  const { project, name } = candidate.value;
  try {
    const db = openForWrite(project, "worktree", id, undefined, name);
    try {
      db.prepare("INSERT OR IGNORE INTO sessions(id,name,reason,started_at) VALUES (?,?,?,?)").run(id, name, "first-write", Date.now());
    } finally { db.close(); }
    openForWrite(project, "repo", id).close();
    return { ok: true, value: undefined };
  } catch { return bindingUnproved(); }
}

/** A session that never saved anything has no stores yet; the move creates them first. */
export async function previewNativeMoveSource(id: SessionId, options: NativeInspectionOptions): Promise<V0Result<NativeMoveSource>> {
  const native = await inspectNativeMoveSource(id, options);
  if (native.ok || native.refusal.code !== "source-binding-unproved") return native;
  const candidate = await preparableSource(id, options);
  if (!candidate.ok) return candidate;
  const { project, origin, logicalPath } = candidate.value;
  return { ok: true, value: { project, origin, logicalPath, verifiedHubProject: verifiedHubProjectPath(project), member: undefined } };
}

/** First contact proves the current effective binding, not merely a row found by scanning DBs. */
export async function inspectNativeMoveSource(id: SessionId, options: NativeInspectionOptions): Promise<V0Result<NativeMoveSource>> {
  const candidate = await nativeCandidate(id, options);
  if (!candidate.ok) return candidate;
  const { project, origin, logicalPath } = candidate.value, { globalDb, config } = options;
  try {
    const registered = globalDb.prepare("SELECT db_path FROM projects WHERE project_key=?").pluck().get(project.projectKey);
    if (registered !== project.dbPath) return bindingUnproved();
    let present = 0, worktreePresent = false;
    for (const [file, scope] of [[project.dbPath, "worktree"], [project.repoDbPath, "repo"]] as const) {
      const stat = await lstat(file).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (!stat) {
        if (project.storeKeys) return bindingUnproved();
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) return bindingUnproved();
      const valid = readAvailableProjectDb(file, db => {
        const meta = db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id=1").get() as { machine_id: string; store_key: string | null } | undefined;
        return Number(db.pragma("user_version")) === SCHEMA_VERSION && meta?.machine_id === config.machineId &&
          (meta.store_key === null || storeScope(meta.store_key) === scope);
      });
      if (!valid) return bindingUnproved();
      present++;
      if (scope === "worktree") worktreePresent = true;
    }
    if (!present) return bindingUnproved();
    const match = worktreePresent ? readAvailableProjectDb(project.dbPath, db => ({
      session: db.prepare("SELECT origin_machine FROM sessions WHERE id=?").pluck().get(id),
      member: db.prepare("SELECT epoch,state FROM roam_sessions WHERE session_id=?").get(id) as NativeMoveSource["member"],
    })) : undefined;
    if (worktreePresent && (!match || match.session !== undefined && match.session !== config.machineId ||
        match.session === undefined && (present === 2 || project.storeKeys))) return bindingUnproved();
    return { ok: true, value: { project, origin, logicalPath, verifiedHubProject: verifiedHubProjectPath(project), member: match?.member } };
  } catch (error) {
    return error instanceof MoveRefusal ? refusal(error.code as V0RefusalCode, error.message) : bindingUnproved();
  }
}

/** Native files stay in place. The return proof stays in this catalog. */
export function bindNativeMoveSource(source: NativeMoveSource, home: SettledHome, options: RelocateAdapterOptions): PlacementV1 {
  const { globalDb } = options, { origin, project, logicalPath } = source;
  const { member } = source;
  if (member ? member.epoch !== home.epoch || member.state !== (home.state === "stopped" ? "frozen" : "active") : home.state === "stopped")
    throw new MoveRefusal("home-conflict", "The native session's capture membership does not match its home.");
  return globalDb.raw.transaction(() => {
    const saved = readLocal<unknown>(globalDb, nativeOriginRecord, home.sessionId);
    // Keep the saved proof: macOS can number the same volume differently after a restart.
    const proof = saved === undefined ? origin : parseNativeOrigin(saved);
    if (proof.machineId !== origin.machineId || proof.file !== origin.file || proof.folder.path !== origin.folder.path ||
        !matchesSavedInodeAtSamePath(proof.folder, origin.folder))
      throw new MoveRefusal("return-folder-missing", `The original folder ${origin.folder.path} on ${origin.machineId} no longer matches. No workspace files were changed.`);
    verifyNativeReturn(proof);
    const current = resolveProjectReadOnlyIn(globalDb, origin.folder.path, home.sessionId);
    if (current.dbPath !== project.dbPath || current.repoDbPath !== project.repoDbPath || current.storage !== "native")
      throw new MoveRefusal("source-binding-unproved", "The source's project binding changed before linking.");
    const keys = ensureNativeStoreLinks(globalDb, current, home.machineId);
    writeLocal(globalDb, nativeOriginRecord, home.sessionId, proof);
    return parsePlacementV1({ version: 1, sessionId: home.sessionId, machineId: home.machineId, historyMachine: home.machineId,
      logicalPath, cwd: origin.folder.path, file: origin.file, stores: parseMoveStores([keys.worktree, keys.repo]), nativeOrigin: proof });
  }).immediate();
}
