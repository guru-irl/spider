import { execFileSync } from "node:child_process";
import { uptime } from "node:os";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { localRunPredicate } from "@spider/db-core/roam/run-origin";
import { openRoamPathReadOnly, roamStorePath } from "@spider/db-core/roam/reads";
import type { StoreKey } from "@spider/db-core/roam/types";
import { readManifestSafe, readReceiptSafe } from "../../../context/src/background-job";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { ensurePrivateDirectory } from "@spider/herdr/jobs/store";
import { openDbReadOnly, paths, type Db } from "@spider/db-core";
import { openLinkedStore } from "@spider/db-core/roam/store-links";
import { contextStoreLinks } from "./context-placement";
import type { PlacementV1, RelocateAdapterOptions, SessionId } from "./types";

export function runDefinitelyGone(pid: number | null, birth: string | null): boolean {
  if (!pid) return false;
  try {
    const current = processStartIdentity(pid);
    return current === null || Boolean(birth && current !== birth);
  } catch { return false; }
}

function runWriterBlockers(db: Db, id: SessionId): string[] {
  const birth = (db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).some(column => column.name === "pid_start_time") ? "r.pid_start_time" : "NULL AS pid_start_time";
  const rows = db.prepare(`SELECT r.id,r.pid,${birth},r.status FROM runs r WHERE r.session_id=? AND r.status IN ('queued','running','paused','waiting')
    AND ${localRunPredicate(db)} ORDER BY r.id`).all(id) as { id: string; pid: number | null; pid_start_time: string | null; status: string }[];
  return rows.filter(row => !runDefinitelyGone(row.pid, row.pid_start_time)).map(row => row.status === "waiting"
    ? `subagent run ${safeName(row.id)} is waiting for a reply. Answer or stop it before moving.`
    : row.pid ? `PID ${row.pid} (pi)` : `subagent run ${safeName(row.id)} (pi; no PID yet)`);
}

export async function localWriterBlockers(id: SessionId, checkout: string, stores: readonly StoreKey[], options: RelocateAdapterOptions): Promise<readonly string[]> {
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
  blockers.push(...(await inspectLocalBackgroundJobs(id, checkout)).map(job => job.description));
  return [...new Set(blockers)];
}

export async function contextWriterBlockers(placement: PlacementV1, options: RelocateAdapterOptions): Promise<readonly string[]> {
  const { project, links } = contextStoreLinks(placement, options), id = placement.sessionId;
  const db = openLinkedStore(options.globalDb, links[0], openDbReadOnly);
  let runs: string[];
  try { runs = runWriterBlockers(db, id); }
  finally { db.close(); }
  const jobs = await inspectBackgroundScratch(id, paths.scratch("project", project), true);
  return [...runs, ...jobs.map(job => job.description)];
}

function safeName(value: string): string { return value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 96); }
function pid(value: unknown): number | undefined { return typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : undefined; }
// Legacy manifests have no birth identity. A PID born after the last job
// record, or before the current boot, cannot be the recorded process.
function liveJobPid(value: number, recorded: unknown, writtenAt: number): boolean {
  try {
    const slack = 3_000;
    if (writtenAt < Date.now() - uptime() * 1000 - slack) return false;
    const identity = processStartIdentity(value);
    if (!identity) return false;
    if (typeof recorded === "string" && recorded) return identity === recorded;
    let started: number;
    if (identity.startsWith("posix:")) {
      const text = identity.slice(6);
      started = Date.parse(/(?:GMT|UTC)$/.test(text) ? text : `${text} UTC`);
    } else if (identity.startsWith("linux:")) {
      const text = execFileSync("/bin/ps", ["-p", String(value), "-o", "lstart="],
        { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
      started = Date.parse(`${text} UTC`);
      if (processStartIdentity(value) !== identity) return false;
    } else return false;
    return Number.isFinite(started) && started <= writtenAt + slack;
  } catch { return false; }
}
async function boundedRecord(file: string): Promise<boolean> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 128 * 1024) throw new Error("Invalid background job record");
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
interface BackgroundJobEvidence {
  id: string;
  description: string;
  excludedRoots: readonly number[];
  complete: boolean;
}

/** Only live or unverified jobs. Their PIDs can exclude trees, never identify a signal target. */
export async function inspectLocalBackgroundJobs(id: SessionId, checkout: string, strict = false): Promise<readonly BackgroundJobEvidence[]> {
  return inspectBackgroundScratch(id, join(checkout, ".spider", "scratch"), strict);
}
export async function inspectBackgroundScratch(id: SessionId, scratch: string, strict: boolean): Promise<readonly BackgroundJobEvidence[]> {
  const directory = join(scratch, "bg");
  if (strict) {
    try { await ensurePrivateDirectory(directory, true); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }
  let entries;
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || await realpath(directory) !== directory) throw new Error("Invalid background job directory");
    entries = await readdir(directory, {withFileTypes: true});
  } catch (error) { if (!strict && (error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const blockers: BackgroundJobEvidence[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = safeName(entry.name);
    try {
      const manifestFile = join(directory, entry.name, "job.json"), receiptFile = join(directory, entry.name, "exit.json");
      const manifest = await boundedRecord(manifestFile) ? readManifestSafe(manifestFile) : undefined;
      if (!manifest || manifest.schema !== 1 || manifest.id !== entry.name || manifest.ownerSessionId !== id) continue;
      const receipt = await boundedRecord(receiptFile) ? readReceiptSafe(receiptFile) : undefined;
      const manifestTime = (await lstat(manifestFile)).mtimeMs;
      const receiptTime = receipt ? (await lstat(receiptFile)).mtimeMs : manifestTime;
      const supervisor = pid(manifest.supervisorPid) ?? pid(receipt?.supervisorPid);
      const child = pid(manifest.childPid) ?? pid(receipt?.childPid);
      const live = [
        supervisor && liveJobPid(supervisor, manifest.supervisorStartIdentity ?? receipt?.supervisorStartIdentity, pid(manifest.supervisorPid) ? manifestTime : receiptTime) ? supervisor : undefined,
        child && liveJobPid(child, manifest.childStartIdentity ?? receipt?.childStartIdentity, pid(manifest.childPid) ? manifestTime : receiptTime) ? child : undefined,
      ].filter((value): value is number => value !== undefined);
      if (!live.length) continue;
      const executable = Array.isArray(manifest.argv) && typeof manifest.argv[0] === "string" ? safeName(basename(manifest.argv[0])) : "shell";
      blockers.push({ id: name, description: `PID ${live.at(-1)} (${executable}; background job ${name})`,
        excludedRoots: [...new Set(live)], complete: true });
    } catch {
      // A damaged record cannot establish an owner or a live writer.
    }
  }
  return blockers;
}
