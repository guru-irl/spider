import { execFileSync } from "node:child_process";
import { uptime } from "node:os";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { localRunPredicate } from "@spider/db-core/roam/run-origin";
import { openRoamPathReadOnly, roamStorePath } from "@spider/db-core/roam/reads";
import type { StoreKey } from "@spider/db-core/roam/types";
import { groupHasLiveMembers, readManifestSafe, readReceiptSafe } from "../../../context/src/background-job";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { ensurePrivateDirectory } from "@spider/herdr/jobs/store";
import { openDbReadOnly, paths, type Db } from "@spider/db-core";
import { openLinkedStore } from "@spider/db-core/roam/store-links";
import { contextStoreLinks } from "./context-placement";
import type { PlacementV1, RelocateAdapterOptions, SessionId } from "./types";

const startupMs = 30_000;
const clockSlackMs = 3_000;

function currentBootCutoff(now = Date.now()): number { return now - uptime() * 1000 - clockSlackMs; }

function runDefinitelyGone(value: number, birth: string | null, startedAt: number | null, bootCutoff: number): boolean {
  const child = pid(value);
  if (!child) return false;
  if (startedAt !== null && startedAt < bootCutoff) return true;
  // Legacy runs lack a birth fingerprint. Only a birth near the recorded
  // launch belongs to the run, but an absent leader may still have children.
  return !writerStillPresent(child, birth, true,
    startedAt === null ? undefined : [startedAt - clockSlackMs, startedAt + startupMs]);
}

export type RunWriterRow = { pid: number | null; birth: string | null; started: number | null; launching: number | null; status: string };

// The caller aliases runs as r. Older stores may lack the birth or start column.
export function runWriterFields(db: Db): string {
  const columns = new Set((db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map(column => column.name));
  const birth = columns.has("pid_start_time") ? "r.pid_start_time" : "NULL";
  const started = columns.has("started_at") ? "r.started_at" : "NULL";
  const hasEvents = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='run_events'").get();
  const queued = hasEvents ? `(SELECT MAX(e.ts) FROM run_events e WHERE e.run_id=r.id AND e.session_id=r.session_id)` : "NULL";
  return `r.pid,${birth} AS birth,${started} AS started,r.status,
    CASE WHEN r.pid IS NULL THEN COALESCE(${started},${queued}) END AS launching`;
}

export function runBlocksMove(row: RunWriterRow, now: number = Date.now(), bootCutoff: number = currentBootCutoff(now)): boolean {
  const child = pid(row.pid);
  // Waiting is an explicit request for a reply, not a launch in progress.
  // Age alone cannot settle it; Stop can reap the row after proving absence.
  if (!child) return row.status === "waiting" || row.launching !== null && now - row.launching < startupMs;
  return !runDefinitelyGone(child, row.birth, row.started, bootCutoff);
}

function runWriterBlockers(db: Db, id: SessionId): string[] {
  const rows = db.prepare(`SELECT r.id,${runWriterFields(db)}
    FROM runs r WHERE r.session_id=? AND r.status IN ('queued','running','paused','waiting')
    AND ${localRunPredicate(db)} ORDER BY r.id`).all(id) as (RunWriterRow & { id: string })[];
  const now = Date.now(), bootCutoff = currentBootCutoff(now);
  return rows.filter(row => runBlocksMove(row, now, bootCutoff)).map(row => row.status === "waiting"
    ? `subagent run ${safeName(row.id)} is waiting for a reply; answer or stop it first`
    : row.pid ? `PID ${row.pid} (pi; this session)` : `subagent run ${safeName(row.id)} (pi; no PID yet)`);
}

export async function localWriterBlockers(id: SessionId, checkout: string, stores: readonly StoreKey[], options: Pick<RelocateAdapterOptions, "globalDb">, purpose?: "start"): Promise<readonly string[]> {
  // An ordinary local project's run rows need not exist in its replica yet.
  const files = new Set([join(checkout, ".spider", "project.db"), ...stores.filter(key => key.startsWith("worktree:")).map(key => roamStorePath(options.globalDb, key))]);
  const blockers: string[] = [];
  for (const file of files) {
    const db = openRoamPathReadOnly(file);
    if (!db) continue;
    try {
      blockers.push(...runWriterBlockers(db, id));
    } finally { db.close(); }
  }
  if (purpose !== "start") blockers.push(...(await inspectLocalBackgroundJobs(id, checkout)).map(job => job.description));
  return [...new Set(blockers)];
}

export async function contextWriterBlockers(placement: PlacementV1, options: Pick<RelocateAdapterOptions, "root" | "config" | "globalDb">, purpose?: "start"): Promise<readonly string[]> {
  const { project, links } = contextStoreLinks(placement, options), id = placement.sessionId;
  const db = openLinkedStore(options.globalDb, links[0], openDbReadOnly);
  let runs: string[];
  try { runs = runWriterBlockers(db, id); }
  finally { db.close(); }
  if (purpose === "start") return runs;
  const jobs = await inspectBackgroundScratch(id, paths.scratch("project", project), true);
  return [...runs, ...jobs.map(job => job.description)];
}

function safeName(value: string): string { return value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 96); }
function pid(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 1 && value <= 0x7fffffff ? value : undefined;
}
function differentPids(manifest: unknown, receipt: unknown): boolean {
  return pid(manifest) !== undefined && pid(receipt) !== undefined && manifest !== receipt;
}
// Linux's precise birth fingerprint is boot-relative; convert it to a wall
// time only for records that predate persisted identities.
function identityStartedAt(value: number, identity: string): number {
  if (identity.startsWith("posix:")) {
    const text = identity.slice(6);
    return Date.parse(/(?:GMT|UTC)$/.test(text) ? text : `${text} UTC`);
  }
  if (identity.startsWith("linux:")) {
    const text = execFileSync("/bin/ps", ["-p", String(value), "-o", "lstart="],
      { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
    if (processStartIdentity(value) !== identity) return NaN;
    return Date.parse(`${text} UTC`);
  }
  return NaN;
}

function writerStillPresent(value: number, recorded: unknown, groupLeader: boolean, startWindow?: readonly [number, number]): boolean {
  try {
    const identity = processStartIdentity(value);
    // A detached group can outlive its leader. An inconclusive group probe
    // is not proof of absence, but a reused leader PID rules out the old group.
    if (!identity) return groupLeader && groupHasLiveMembers(value) !== false;
    if (typeof recorded === "string" && recorded) return identity === recorded;
    if (!startWindow) return true;
    const started = identityStartedAt(value, identity);
    return !Number.isFinite(started) || (started >= startWindow[0] && started <= startWindow[1]);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "EPERM";
  }
}

async function readJobRecord<T>(file: string, read: (file: string) => T | undefined): Promise<
  { value: T; writtenAt: number } | { value?: undefined; damaged: boolean }
> {
  let stat;
  try { stat = await lstat(file); }
  catch (error) { return { damaged: (error as NodeJS.ErrnoException).code !== "ENOENT" }; }
  if (!stat.isFile() || stat.size > 128 * 1024) return { damaged: true };
  const value = read(file);
  return value ? { value, writtenAt: stat.mtimeMs } : { damaged: true };
}
interface BackgroundJobBlocker {
  id: string;
  description: string;
  excludedRoots: readonly number[];
}
interface BackgroundScratchScan {
  blockers: readonly BackgroundJobBlocker[];
  excludedRoots: ReadonlySet<number>;
  complete: boolean;
}

export async function inspectLocalBackgroundJobs(id: SessionId, checkout: string, strict = false): Promise<readonly BackgroundJobBlocker[]> {
  return inspectBackgroundScratch(id, join(checkout, ".spider", "scratch"), strict);
}
export async function inspectBackgroundScratch(id: SessionId, scratch: string, strict: boolean): Promise<readonly BackgroundJobBlocker[]> {
  return (await scanBackgroundScratch(id, scratch, { strict })).blockers;
}

/** Exclusions only protect trees from signals. Liveness decides whether work is still present. */
export async function scanBackgroundScratch(id: SessionId, scratch: string, options: { strict: boolean; inventoryOnly?: true }): Promise<BackgroundScratchScan> {
  const directory = join(scratch, "bg");
  const blockers: BackgroundJobBlocker[] = [], excludedRoots = new Set<number>();
  let complete = true;
  if (options.strict) {
    try { await ensurePrivateDirectory(directory, true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { blockers, excludedRoots, complete };
      throw error;
    }
  }
  let entries;
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || await realpath(directory) !== directory) throw new Error("Invalid background job directory");
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (!options.strict && (error as NodeJS.ErrnoException).code === "ENOENT") return { blockers, excludedRoots, complete };
    throw error;
  }
  const now = Date.now(), bootCutoff = currentBootCutoff(now);
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      if (entry.isSymbolicLink()) complete = false;
      continue;
    }
    const dir = join(directory, entry.name);
    const manifestRecord = await readJobRecord(join(dir, "job.json"), readManifestSafe);
    const receiptRecord = await readJobRecord(join(dir, "exit.json"), readReceiptSafe);
    const manifest = manifestRecord.value, receipt = receiptRecord.value;
    const pids = [manifest?.supervisorPid, receipt?.supervisorPid, manifest?.childPid, receipt?.childPid];
    const roots = [...new Set(pids.flatMap(value => pid(value) ?? []))];
    for (const root of roots) excludedRoots.add(root);
    const valid = manifest?.schema === 1 && manifest.id === entry.name;
    if (!valid || (!receipt && (receiptRecord.damaged || roots.length === 0)) ||
        pids.some(value => value !== undefined && pid(value) === undefined) ||
        differentPids(manifest?.supervisorPid, receipt?.supervisorPid) || differentPids(manifest?.childPid, receipt?.childPid)) {
      complete = false;
    }

    if (options.inventoryOnly || !valid || manifest.ownerSessionId !== id || !manifestRecord.value) continue;
    const manifestTime = manifestRecord.writtenAt;
    if (manifestTime < bootCutoff) continue;
    const writerFor = (role: "supervisor" | "child"): number | undefined => {
      const pidKey = `${role}Pid` as const, birthKey = `${role}StartIdentity` as const;
      const stillWriting = (candidate: number, birth: unknown, writtenAt: number): boolean =>
        writtenAt >= bootCutoff && writerStillPresent(candidate, birth, role === "supervisor", [-Infinity, writtenAt + clockSlackMs]);
      const manifestPid = pid(manifest[pidKey]);
      if (manifestPid && stillWriting(manifestPid, manifest[birthKey], manifestTime)) return manifestPid;
      const receiptPid = pid(receipt?.[pidKey]);
      // Only a distinct PID supplies new evidence. A later receipt must not
      // make a reused manifest PID look live by giving it a newer timestamp.
      if (receiptPid && receiptPid !== manifestPid && receiptRecord.value &&
          stillWriting(receiptPid, receiptRecord.value[birthKey], receiptRecord.writtenAt)) return receiptPid;
    };
    const writer = writerFor("child") ?? writerFor("supervisor");
    if (!writer && (roots.length || receipt || now - manifestTime >= startupMs)) continue;
    const name = safeName(entry.name);
    const executable = Array.isArray(manifest.argv) && typeof manifest.argv[0] === "string" ? safeName(basename(manifest.argv[0])) : "shell";
    blockers.push({ id: name, excludedRoots: roots, description: writer
      ? `PID ${writer} (${executable}; background job ${name})`
      : `background job ${name} (${executable}; PID unavailable)` });
  }
  return { blockers, excludedRoots, complete };
}
