import type { Check, Job } from "./maintenance-jobs";
export type { Check, Job } from "./maintenance-jobs";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writePrivateJson, withProcessLock } from "@spider/herdr/sessions/registry";
import type { MaintenanceRecord, SavedPause } from "./maintenance-cli";
import { isMachineId } from "./machine-id";
export type ResumeRecord = MaintenanceRecord & { publication: "success" | "abort-before-publication" | "failed" | "unknown";
  claimSha256: string; readbackSha256: string; originalSha256: string; pauseSha256: string };
type IO = { out(text: string): void; err(text: string): void };
type Authority = { directory: string; recordSha256: string; pauseSha256: string };
export type ResumePorts = {
  readSavedPause(root: string, run: string): Promise<SavedPause>;
  savePause(root: string, state: SavedPause, prior: SavedPause["phase"] | null): Promise<void>;
  readPause(root: string): { version: 1; run: string } | { closed: true } | null;
  endPause(root: string, run: string): Promise<"released" | "released-unconfirmed">;
  observeJobs(root: string): Promise<Job[]>;
  restoreJobs(root: string, jobs: readonly Job[]): Promise<Check>;
  // Pins both hashes and holds external inhibition until this invocation returns.
  authorization(root: string, run: string, saved: SavedPause): Promise<Authority | null>;
  publication(release: ResumeRecord): Promise<Check>;
  readback(release: ResumeRecord): Promise<Check>;
  // Wait within a fixed budget and prove no previous start is still in flight.
  settle(root: string, jobs: readonly Job[], budgetMs: number): Promise<Check>;
  now(): number;
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
function privateDir(root: string, dir: string): void {
  if (!isAbsolute(root) || resolve(root) !== realpathSync(root) || !isAbsolute(dir) || resolve(dir) !== realpathSync(dir)) throw Error("unauthorized");
  const rel = relative(join(root, "roam"), dir);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw Error("unauthorized");
  const parts = [root, join(root, "roam")];
  let path = parts[1];
  for (const part of rel.split(sep).filter(Boolean)) { path = join(path, part); parts.push(path); }
  for (const [i, name] of parts.entries()) {
    const s = lstatSync(name);
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & (i ? 0o077 : 0o022))) throw Error("unauthorized");
  }
}
function privateBytes(file: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const a = fstatSync(fd);
    if (!a.isFile() || a.uid !== process.getuid?.() || a.nlink !== 1 || (a.mode & 0o7777) !== 0o600 || a.size > 65536) throw Error("unauthorized");
    const bytes = Buffer.alloc(a.size + 1); let n = 0, count: number;
    while (n < bytes.length && (count = readSync(fd, bytes, n, bytes.length - n, n)) !== 0) n += count;
    const b = fstatSync(fd);
    if (n !== a.size || b.size !== a.size || b.mtimeMs !== a.mtimeMs || b.ctimeMs !== a.ctimeMs) throw Error("unauthorized");
    return bytes.subarray(0, n);
  } finally { closeSync(fd); }
}
function recordFrom(file: string, authority: Authority, saved: SavedPause): ResumeRecord {
  if (dirname(file) !== authority.directory || resolve(file) !== file || !hex.test(authority.recordSha256) || !hex.test(authority.pauseSha256)) throw Error("unauthorized");
  const bytes = privateBytes(file);
  if (digest(bytes) !== authority.recordSha256) throw Error("unauthorized");
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as ResumeRecord;
  if (!value || typeof value !== "object" || Object.entries(saved.record).some(([k, v]) => value[k as keyof ResumeRecord] !== v) ||
    value.pauseSha256 !== authority.pauseSha256 || ![value.claimSha256, value.readbackSha256, value.originalSha256].every(x => typeof x === "string" && hex.test(x))) throw Error("unauthorized");
  return value;
}
type Intent = { version: 1; run: string; jobs: readonly Job[]; recordSha256: string; time: number; done: boolean };
export function sameJobs(expected: readonly Job[], observed: readonly Job[]): { pending: Job[]; drift: boolean } {
  const keys = ["mode", "label", "definitionSha256", "node"] as const, pending: Job[] = [];
  if (observed.length !== expected.length) return { pending, drift: true };
  const seen = new Set<string>();
  for (const job of expected) {
    const id = `${job.mode}\0${job.label}`, matches = observed.filter(row => row.mode === job.mode && row.label === job.label);
    if (seen.has(id) || matches.length !== 1 || keys.some(k => matches[0][k] !== job[k])) return { pending, drift: true };
    seen.add(id); const actual = matches[0];
    if (actual.active && (!actual.path || job.active && actual.path !== job.path)) return { pending, drift: true };
    if (actual.active ? !Number.isSafeInteger(actual.pid) || actual.pid <= 0 || !actual.birth : actual.pid !== null || actual.birth !== null) return { pending, drift: true };
    if (!job.active && actual.active || job.active && actual.active && (actual.pid === job.pid || actual.birth === job.birth)) return { pending, drift: true };
    if (job.active && !actual.active) pending.push(job);
  }
  return { pending, drift: false };
}
export function createResumeMaintenance(ports: ResumePorts) {
  return async (root: string, run: string, file: string, io: IO): Promise<number> => {
    let machine: string | undefined; const line = (outcome: string, reason: string) => `${JSON.stringify({ version: 1, run: uuid.test(run) ? run : null, ...(machine ? { machine } : {}), phase: "resume", outcome, reason, counts: {} })}\n`;
    const result = (reason: string, code = 1) => { io.err(line(code === 3 ? "pending" : "hold", reason)); return code; };
    try {
      if (!uuid.test(run)) return result("record-invalid");
      const saved = await ports.readSavedPause(root, run), authority = await ports.authorization(root, run, saved);
      if (!authority || saved.record.run !== run || !isMachineId(saved.record.machine)) return result("unauthorized"); machine = saved.record.machine;
      privateDir(root, authority.directory);
      return await withProcessLock(join(root, "roam"), "maintenance-operation", () => withProcessLock(authority.directory, `resume:${run}`, async () => {
        privateDir(root, authority.directory);
        const state = await ports.readSavedPause(root, run), current = await ports.authorization(root, run, state);
        if (!current || current.directory !== authority.directory || current.recordSha256 !== authority.recordSha256 ||
          current.pauseSha256 !== authority.pauseSha256 || JSON.stringify(state.record) !== JSON.stringify(saved.record) ||
          JSON.stringify(state.jobs) !== JSON.stringify(saved.jobs)) return result("unauthorized");
        let record: ResumeRecord;
        try { record = recordFrom(file, authority, state); } catch { return result("unauthorized"); }
        if (state.record.run !== run) return result("unauthorized");
        if (record.publication === "failed") return result("install-failed");
        if (record.publication === "unknown") return result("install-unknown");
        if (record.publication !== "success" && record.publication !== "abort-before-publication") return result("record-invalid");
        const publication = await ports.publication(record);
        if (!publication.ok) return result(publication.reason === "install-failed" || publication.reason === "install-unknown" ? publication.reason : record.publication === "success" ? "unauthorized" : "abort-unproved");
        if (!(await ports.readback(record)).ok) return result(record.publication === "success" ? "readback-mismatch" : "abort-unproved");
        if (!["drained", "resuming", "restored"].includes(state.phase)) return result("not-drained");
        const marker = ports.readPause(root);
        if (marker && ("closed" in marker || marker.run !== run)) return result("pause-closed");
        if (state.phase === "drained" && !marker || state.phase === "restored" && marker) return result("pause-closed");
        if (marker) {
          let before: ReturnType<typeof sameJobs>;
          try { before = sameJobs(state.jobs, await ports.observeJobs(root)); } catch { return result("job-unverified"); }
          if (before.drift || before.pending.length !== state.jobs.filter(job => job.active).length) return result("job-drift");
        }
        if (state.phase === "drained") await ports.savePause(root, { ...state, phase: "resuming" }, "drained");
        if (state.phase !== "restored" && await ports.endPause(root, run) !== "released") return result("release-unconfirmed", 3);
        const path = join(authority.directory, `restore-intent-${run}.json`);
        let intent: Intent | undefined;
        try { intent = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(privateBytes(path))) as Intent; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (intent && (intent.version !== 1 || intent.run !== run || intent.recordSha256 !== authority.recordSha256 ||
          JSON.stringify(intent.jobs) !== JSON.stringify(state.jobs) || !Number.isSafeInteger(intent.time) || typeof intent.done !== "boolean")) return result("phase-conflict");
        if (!intent && state.phase === "restored") return result("phase-conflict");
        let observation = sameJobs(state.jobs, await ports.observeJobs(root));
        if (observation.drift) return result("job-drift");
        if (intent?.done && observation.pending.length) return result("job-drift");
        if (intent && !intent.done && observation.pending.length) {
          let settled: Check;
          try { settled = await ports.settle(root, observation.pending, 2_000); } catch { return result("restore-unsettled", 3); }
          if (!settled.ok) return result("restore-unsettled", 3);
          observation = sameJobs(state.jobs, await ports.observeJobs(root));
          if (observation.drift) return result("job-drift");
        }
        if (!intent) {
          intent = { version: 1, run, jobs: state.jobs, recordSha256: authority.recordSha256, time: ports.now(), done: false };
          if (!Number.isSafeInteger(intent.time)) return result("unavailable");
          await writePrivateJson(path, intent);
        }
        if (observation.pending.length) {
          let restored: Check;
          try { restored = await ports.restoreJobs(root, state.jobs); }
          catch { return result("restore-unsettled", 3); }
          if (!restored.ok) return restored.reason === "observe" ? result("restore-unsettled", 3) : result("restore-failed");
        }
        observation = sameJobs(state.jobs, await ports.observeJobs(root));
        if (observation.drift) return result("job-drift");
        if (observation.pending.length) return result("restore-unsettled", 3);
        if (!intent.done) await writePrivateJson(path, { ...intent, done: true });
        if (state.phase !== "restored") await ports.savePause(root, { ...state, phase: "restored" }, "resuming");
        io.out(line("success", "restored")); return 0;
      }));
    } catch (error) { return result(error instanceof Error && error.message === "unauthorized" ? "unauthorized" : "unavailable"); }
  };
}
// The join supplies trusted authority, publication, readback and settlement ports.
export async function resumeMaintenance(root: string, run: string, file: string, io: IO, ports?: ResumePorts): Promise<number> {
  if (!ports) { io.err(`${JSON.stringify({ version: 1, run: uuid.test(run) ? run : null, phase: "resume", outcome: "hold", reason: "unavailable", counts: {} })}\n`); return 1; }
  return createResumeMaintenance(ports)(root, run, file, io);
}
