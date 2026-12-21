import type { Check, Job } from "./maintenance-jobs";
export type { Check, Job } from "./maintenance-jobs";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { HerdrError } from "@spider/herdr/client/parse";
import { beginPause, readPause } from "./maintenance";
import { isMachineId } from "./machine-id";
import { readPrivateProvisionJson } from "./provision-input";

export type MaintenanceRecord = { version: 1; run: string; machine: string; releaseSha256: string; rosterSha256: string; observedAt: number; expiresAt: number; action: string; preflight: string; authoritySha256: string; loadersSha256: string; inhibitionSha256: string };
export type SavedPause = { record: MaintenanceRecord; jobs: readonly Job[]; phase: "fenced" | "drained" | "resuming" | "restored" };
type IO = { out(text: string): void; err(text: string): void };
export type MaintenancePorts = {
  deployment?: {
    close: typeof beginPause;
    reconcile(): Promise<Check>;
  };
  authority(root: string, file: string): Promise<Check>;
  loaderCapability(jobs: readonly Job[]): Promise<Check>;
  externalInhibition(): Promise<Check>;
  observeJobs(root: string): Promise<Job[]>;
  drainJobs(root: string, jobs: readonly Job[]): Promise<Check>;
  verifyDrained(root: string, jobs: readonly Job[]): Promise<Check>;
  readPreflight(file: string, expected: MaintenanceRecord): Promise<{ jobs: readonly Job[]; result: "pass" }>;
};
type Stored = { state: SavedPause; file: string; sha256: string; attempted: boolean; failed: boolean };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;
const fail: Check = { ok: false, reason: "unavailable" };
const snapshot = (dir: string, run: string) => join(dir, `maintenance-snapshot-${run}.json`);

function directory(root: string): string {
  const dir = join(root, "roam"), r = lstatSync(root), d = lstatSync(dir);
  if (!isAbsolute(root) || resolve(root) !== realpathSync(root) || realpathSync(dir) !== dir || !r.isDirectory() || !d.isDirectory() ||
      r.isSymbolicLink() || d.isSymbolicLink() || r.uid !== process.getuid?.() || d.uid !== r.uid || (r.mode & 0o022) || (d.mode & 0o7777) !== 0o700) throw Error("record-invalid");
  return dir;
}
function privateBytes(dir: string, file: string): Buffer {
  if (dirname(file) !== dir || basename(file) === "." || resolve(file) !== file) throw Error("record-invalid");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.uid !== process.getuid?.() || s.nlink !== 1 || (s.mode & 0o7777) !== 0o600 || s.size > 65536) throw Error("record-invalid");
    const bytes = Buffer.alloc(s.size + 1); let n = 0, count: number;
    while (n < bytes.length && (count = readSync(fd, bytes, n, bytes.length - n, n)) > 0) n += count;
    const after = fstatSync(fd);
    if (n !== s.size || s.size !== after.size || s.mtimeMs !== after.mtimeMs || s.ctimeMs !== after.ctimeMs) throw Error("record-invalid");
    return bytes.subarray(0, n);
  } finally { closeSync(fd); }
}
function hash(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
function parseRecord(bytes: Buffer, run: string): MaintenanceRecord {
  const r = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as MaintenanceRecord;
  if (!r || typeof r !== "object" || Object.keys(r).sort().join(",") !== "action,authoritySha256,expiresAt,inhibitionSha256,loadersSha256,machine,observedAt,preflight,releaseSha256,rosterSha256,run,version" ||
      r.version !== 1 || r.run !== run || !uuid.test(r.action) || !isMachineId(r.machine) ||
      ![r.releaseSha256, r.rosterSha256, r.authoritySha256, r.loadersSha256, r.inhibitionSha256].every(v => typeof v === "string" && sha.test(v)) ||
      !Number.isSafeInteger(r.observedAt) || !Number.isSafeInteger(r.expiresAt) || r.observedAt > Date.now() || r.expiresAt <= r.observedAt || typeof r.preflight !== "string") throw Error("record-invalid");
  if (r.expiresAt <= Date.now()) throw Error("expired");
  return r;
}
function validJobs(jobs: readonly Job[]): Job[] {
  if (!Array.isArray(jobs) || jobs.length > 128) throw Error("job-unverified");
  const sorted = [...jobs].sort((a, b) => a.mode.localeCompare(b.mode) || a.label.localeCompare(b.label));
  for (const [i, j] of sorted.entries()) {
    if (!j || !["hub", "hub-v0", "supervisor", "supervisor-v0"].includes(j.mode) || typeof j.label !== "string" || !j.label || j.label.length > 256 ||
        typeof j.node !== "string" || !isAbsolute(j.node) || typeof j.path !== "string" || j.active && !j.path || !sha.test(j.definitionSha256) ||
        (j.active ? !Number.isSafeInteger(j.pid) || j.pid <= 0 || typeof j.birth !== "string" || !j.birth : j.active !== false || j.pid !== null || j.birth !== null) ||
        i > 0 && sorted[i - 1].mode === j.mode && sorted[i - 1].label === j.label) throw Error("job-unverified");
  }
  return sorted;
}
function sameJobs(a: readonly Job[], b: readonly Job[], inactiveAllowed: boolean): boolean {
  const x = validJobs(a), y = validJobs(b);
  return x.length === y.length && x.every((j, i) => {
    const k = y[i];
    return j.mode === k.mode && j.label === k.label && j.definitionSha256 === k.definitionSha256 && j.node === k.node && (!j.active || !k.active || j.path === k.path) &&
      (inactiveAllowed && !k.active || j.active === k.active && j.pid === k.pid && j.birth === k.birth);
  });
}
function load(dir: string, run: string): Stored | null {
  const value = readPrivateProvisionJson(snapshot(dir, run), 262144) as Stored | undefined;
  if (!value) return null;
  if (!value.state || value.state.record?.run !== run || !["fenced", "drained", "resuming", "restored"].includes(value.state.phase) ||
      typeof value.file !== "string" || typeof value.sha256 !== "string" || !(sha.test(value.sha256) || value.sha256 === "") || typeof value.attempted !== "boolean" || typeof value.failed !== "boolean") throw Error("record-invalid");
  validJobs(value.state.jobs);
  return value;
}
async function locked<T>(root: string, work: (dir: string) => Promise<T>): Promise<T> {
  const dir = directory(root), before = lstatSync(dir);
  return withProcessLock(dir, "maintenance-cli", async () => {
    const after = lstatSync(directory(root));
    if (before.dev !== after.dev || before.ino !== after.ino) throw Error("record-invalid");
    return work(dir);
  });
}
export async function readSavedPause(root: string, run: string): Promise<SavedPause> {
  if (!uuid.test(run)) throw Error("record-invalid");
  const value = load(directory(root), run);
  if (!value) throw Error("record-invalid");
  return value.state;
}
export async function savePause(root: string, state: SavedPause, prior: SavedPause["phase"] | null): Promise<void> {
  if (!uuid.test(state.record.run)) throw Error("record-invalid");
  await locked(root, async dir => {
    const existing = load(dir, state.record.run);
    if (!existing) {
      if (prior !== null || state.phase !== "fenced") throw Error("phase-conflict");
      validJobs(state.jobs);
      await writePrivateJson(snapshot(dir, state.record.run), { state, file: "", sha256: "", attempted: false, failed: false });
      return;
    }
    if (existing.state.phase !== prior || JSON.stringify(existing.state.record) !== JSON.stringify(state.record) ||
        !sameJobs(existing.state.jobs, state.jobs, false)) throw Error("phase-conflict");
    await writePrivateJson(snapshot(dir, state.record.run), { ...existing, state });
  });
}
const defaultPorts: MaintenancePorts = {
  authority: async () => fail, loaderCapability: async () => fail, externalInhibition: async () => fail,
  observeJobs: async root => (await import("./maintenance-jobs")).observeJobs(root),
  drainJobs: async (root, jobs) => (await import("./maintenance-jobs")).drainJobs(root, jobs),
  verifyDrained: async (root, jobs) => (await import("./maintenance-jobs")).verifyDrained(root, jobs),
  readPreflight: async (file, expected) => {
    const { version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt } = expected;
    if (!isMachineId(machine)) throw Error("binding-mismatch");
    return (await import("./preflight")).readPreflight(file, { version, run, machine, releaseSha256, rosterSha256, observedAt, expiresAt });
  },
};
function output(io: IO, run: string, machine: string | null, phase: string, outcome: string, reason: string, checks: Record<string, string>, count: number): void {
  io.out(JSON.stringify({ version: 1, run, machine, phase, outcome, reason, checks, count }) + "\n");
}
export async function runMaintenance(root: string, args: readonly string[], io: IO): Promise<number> {
  if (args[0] === "resume") {
    if (args.length !== 5 || args[1] !== "--run" || !uuid.test(args[2] ?? "") || args[3] !== "--record" || !args[4] || args[4].startsWith("--")) return 2;
    return (await import("./maintenance-resume")).resumeMaintenance(root, args[2], args[4], io);
  }
  return runMaintenanceWithPorts(root, args, io, defaultPorts);
}
export async function runMaintenanceWithPorts(root: string, args: readonly string[], io: IO, ports: MaintenancePorts): Promise<number> {
  const [op, option, run, recordOption, file] = args;
  if ((op !== "pause" && op !== "status") || option !== "--run" || !run || !uuid.test(run) ||
      (op === "pause" ? args.length !== 5 || recordOption !== "--record" || !file : args.length !== 3)) return 2;
  const checks: Record<string, string> = { authority: "unverified", loaderCapability: "unverified", externalInhibition: "unverified" };
  let phase = "unknown", machine: string | null = null, count = 0;
  try {
    const work = async (dir: string) => {
      const identity = lstatSync(dir);
      const pinned = () => {
        const current = lstatSync(directory(root));
        if (identity.dev !== current.dev || identity.ino !== current.ino) throw Error("record-invalid");
      };
      let stored = load(dir, run);
      if (op === "pause") {
        const bytes = privateBytes(dir, file!), record = parseRecord(bytes, run); machine = record.machine;
        if (record.preflight !== join(dir, "preflight", run, record.machine, "proof.json")) throw Error("record-invalid");
        if (stored?.file && (stored.file !== file || stored.sha256 !== hash(bytes))) throw Error("phase-conflict");
        if (!stored || !stored.file) {
          if (stored && (stored.attempted || stored.failed || stored.state.phase !== "fenced" ||
              JSON.stringify(stored.state.record) !== JSON.stringify(record))) throw Error("phase-conflict");
          const proof = await ports.readPreflight(record.preflight, record), jobs = validJobs(await ports.observeJobs(root));
          pinned();
          if (proof.result !== "pass" || !sameJobs(proof.jobs, jobs, false) || stored && !sameJobs(stored.state.jobs, jobs, false)) throw Error("job-drift");
          stored = { state: stored?.state ?? { record, jobs, phase: "fenced" }, file: file!, sha256: hash(bytes), attempted: false, failed: false };
          await writePrivateJson(snapshot(dir, run), stored);
        }
      }
      if (!stored) { output(io, run, null, phase, "hold", "record-invalid", checks, 0); return 1; }
      const state = stored.state; machine = state.record.machine; phase = state.phase; count = state.jobs.length;
      if (!stored.file) { output(io, run, machine, phase, "hold", "unverified", checks, count); return 1; }
      const bytes = privateBytes(dir, stored.file);
      const validFile = hash(bytes) === stored.sha256 && JSON.stringify(parseRecord(bytes, run)) === JSON.stringify(state.record);
      const current = validJobs(await ports.observeJobs(root));
      const results = await Promise.all([
        validFile ? ports.authority(root, stored.file) : Promise.resolve(fail),
        ports.loaderCapability(state.jobs), ports.externalInhibition(),
      ].map(p => p.catch(() => fail)));
      pinned();
      ["authority", "loaderCapability", "externalInhibition"].forEach((key, i) => { checks[key] = results[i]?.ok === true ? "verified" : "unverified"; });
      if (results.some(result => result?.ok !== true)) { output(io, run, machine, phase, "hold", "unverified", checks, count); return 1; }
      if (!sameJobs(state.jobs, current, stored.attempted)) throw Error("job-drift");
      const marker = readPause(root);
      if (marker && "closed" in marker) throw Error("pause-closed");
      if (marker && marker.run !== run) throw Error("pause-owner");
      if (op === "status") {
        const candidate = marker && stored.attempted && !stored.failed && state.phase === "drained" && current.every(j => !j.active);
        const drained = candidate ? await ports.verifyDrained(root, state.jobs).catch(() => ({ ok: false as const, reason: "observe" })) : null;
        pinned();
        if (drained && !drained.ok && (drained.reason === "job-drift" || drained.reason === "job-unverified")) throw Error(drained.reason);
        const ready = candidate && drained?.ok === true &&
          JSON.stringify(load(dir, run)) === JSON.stringify(stored) && JSON.stringify(readPause(root)) === JSON.stringify(marker);
        output(io, run, machine, phase, ready ? "stop-permitted" : "pending", ready ? "none" : "observe", checks, count);
        return ready ? 0 : 3;
      }
      if (stored.failed && !ports.deployment) throw Error("drain-failed");
      if (state.phase !== "fenced" && state.phase !== "drained") throw Error("phase-conflict");
      if (stored.attempted && !marker) throw Error("pause-closed");
      let paused: Awaited<ReturnType<typeof beginPause>>;
      try { paused = await (ports.deployment?.close ?? beginPause)(root, run); }
      catch (error) {
        if (error instanceof HerdrError && error.code === "lock-occupied") throw Error("pause-timeout");
        throw error;
      }
      pinned();
      if (paused.status !== "paused") throw Error("pause-unconfirmed");
      if (!stored.attempted || ports.deployment && state.phase === "fenced") {
        const recovery = stored.attempted && ports.deployment;
        // If the process dies or cannot save the result, the default is a hold.
        stored = { ...stored, attempted: true, failed: true }; await writePrivateJson(snapshot(dir, run), stored);
        let result: Check;
        try { result = recovery ? await recovery.reconcile() : await ports.drainJobs(root, state.jobs); }
        catch {
          pinned();
          stored = { ...stored, failed: false }; await writePrivateJson(snapshot(dir, run), stored);
          output(io, run, machine, phase, "pending", "observe", checks, count); return 3;
        }
        pinned();
        if (ports.deployment && !result.ok && result.reason === "busy") {
          if (readPause(root) || !sameJobs(state.jobs, await ports.observeJobs(root), false)) throw Error("job-drift");
          pinned();
          await writePrivateJson(snapshot(dir, run), { ...stored, state: { ...state, phase: "restored" } });
          output(io, run, machine, "restored", "cancelled", "busy", checks, count);
          return 1;
        }
        if (!result.ok && result.reason !== "observe") throw Error(["drain-failed", "job-drift", "job-unverified"].includes(result.reason) ? result.reason : "drain-failed");
        stored = { ...stored, failed: false }; await writePrivateJson(snapshot(dir, run), stored);
        if (!result.ok) { output(io, run, machine, phase, "pending", "observe", checks, count); return 3; }
      }
      const after = validJobs(await ports.observeJobs(root));
      if (!sameJobs(state.jobs, after, true)) throw Error("job-drift");
      if (after.some(j => j.active)) { output(io, run, machine, phase, "pending", "owner-survived", checks, count); return 3; }
      const drained = await ports.verifyDrained(root, state.jobs).catch(() => ({ ok: false as const, reason: "observe" }));
      pinned();
      if (!drained.ok) {
        if (drained.reason === "job-drift" || drained.reason === "job-unverified") throw Error(drained.reason);
        output(io, run, machine, phase, "pending", "observe", checks, count); return 3;
      }
      const finalChecks = await Promise.all([
        ports.authority(root, stored.file), ports.loaderCapability(state.jobs), ports.externalInhibition(),
      ].map(p => p.catch(() => fail)));
      pinned();
      ["authority", "loaderCapability", "externalInhibition"].forEach((key, i) => { checks[key] = finalChecks[i]?.ok === true ? "verified" : "unverified"; });
      if (hash(privateBytes(dir, stored.file)) !== stored.sha256 || finalChecks.some(result => result?.ok !== true)) {
        output(io, run, machine, phase, "hold", "unverified", checks, count); return 1;
      }
      parseRecord(privateBytes(dir, stored.file), run);
      const finalMarker = readPause(root);
      if (!finalMarker || !("run" in finalMarker) || finalMarker.run !== run) throw Error("pause-closed");
      if (state.phase !== "drained") { phase = "drained"; await writePrivateJson(snapshot(dir, run), { ...stored, state: { ...state, phase } }); }
      output(io, run, machine, phase, "stop-permitted", "none", checks, count); return 0;
    };
    return op === "status" ? await work(directory(root)) : await withProcessLock(directory(root), "maintenance-operation", () => locked(root, work));
  } catch (error) {
    const reason = error instanceof Error && ["record-invalid", "request-invalid", "expired", "binding-mismatch", "job-unverified", "job-drift", "peer-missing", "cleanup-unproved", "migration-unavailable", "service-path", "stage-digest", "deps-digest", "runtime", "cli", "native", "vector", "transfer-slot", "transfer-nonce", "transfer-route", "transfer-write", "transfer-read", "transfer-size", "transfer-mismatch", "unsupported-install", "loader-unknown", "external-unfenced", "owner-survived", "phase-conflict", "pause-closed", "pause-owner", "pause-timeout", "pause-unconfirmed", "drain-failed"].includes(error.message) ? error.message : "unavailable";
    output(io, run, machine, phase, "hold", reason, checks, count); return 1;
  }
}
