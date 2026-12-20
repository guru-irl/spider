import type { Check } from "./maintenance-jobs";
export type { Check } from "./maintenance-jobs";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { isMachineId } from "./machine-id";
import type { FleetRun, FleetEvent, Reason, Home } from "./fleet-record";
import type { Action } from "./fleet-order";
import type { Observation, ManagedReadback } from "./fleet-observe";
export type Preconditions = {
  census: { at: number; homes: readonly Home[] };
  reservation: Check; authority: Check; compatibility: Check;
  inhibition: Check; routerHandoff: Check; reloadDrain: Check;
};
export type PreconditionSource = (run: FleetRun, now: number) => Promise<Preconditions>;
type Selection = { target: string; action: string; reference: string };
type AdvanceResult = FleetRun & { refusal?: Reason };
export type AdvancePorts = {
  openRun: typeof import("./fleet-record").openRun;
  transition: typeof import("./fleet-record").transition;
  nextActions: typeof import("./fleet-order").nextActions;
  observeAction: typeof import("./fleet-observe").observeAction;
  verifyReceipt: typeof import("./fleet-evidence").verifyReceipt;
  readback: (directory: string) => ManagedReadback;
  preconditions: PreconditionSource;
  now: () => number;
};
export type AdvanceDeps = { preconditions: PreconditionSource } & Partial<Omit<AdvancePorts, "preconditions">>;
const denied = { ok: false, reason: "unavailable" } as const;
const closed: PreconditionSource = async (_run, now) => ({ census: { at: now, homes: [] }, reservation: denied, authority: denied, compatibility: denied, inhibition: denied, routerHandoff: denied, reloadDrain: denied });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const steps = new Set(["preflight", "backup", "delivery", "pause", "stop", "install", "verify", "resume", "adoption"]);
function selection(input: unknown): Selection {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("receipt-invalid");
  const s = input as Selection;
  if (Object.keys(s).sort().join(",") !== "action,reference,target" || !isMachineId(s.target) || !uuid.test(s.action) || s.reference !== `${s.target}.${s.action}.json`) throw new Error("receipt-invalid");
  return s;
}
function refusal(run: FleetRun, now: number, p: Preconditions): Reason | undefined {
  if (!Number.isSafeInteger(now) || now < run.lastAt) return "clock-uncertain";
  if (run.deadline !== run.spec.readyAt + 600000 || now >= run.deadline) return "deadline";
  const checks: [Check | undefined, Reason][] = [
    [p?.reservation, "reservation-lost"], [p?.authority, "not-authorized"], [p?.compatibility, "incompatible"],
    [p?.inhibition, "observation-missing"], [p?.routerHandoff, "observation-missing"], [p?.reloadDrain, "observation-missing"],
  ];
  const allowed = new Set<Reason>(["missing-reply", "unknown-effect", "explicit-failure", "receipt-invalid", "evidence-conflict", "observation-missing", "stale", "owner-drift", "build-mismatch", "settings-mismatch", "health-failed", "deadline", "clock-uncertain", "reservation-lost", "incompatible", "not-authorized", "unavailable"]);
  for (const [check, fallback] of checks) {
    if (check?.ok !== true) return check && check.ok === false && allowed.has(check.reason as Reason) ? check.reason as Reason : fallback;
  }
  if (!p.census || !Array.isArray(p.census.homes)) return "observation-missing";
  const latest = Math.max(0, ...run.targets.flatMap(t => t.history.map(e => e.intentAt)));
  if (!Number.isSafeInteger(p.census.at) || p.census.at < latest || p.census.at > now || now - p.census.at > 120000) return "stale";
  return undefined;
}
async function recordRefusal(run: FleetRun, reason: Reason, ports: AdvancePorts): Promise<AdvanceResult> {
  for (const target of run.targets) {
    const entry = target.history.at(-1);
    if (entry && entry.result === null) run = await ports.transition(run.directory, run.revision, { ...entry.intent, kind: "observe", reason });
  }
  return { ...run, refusal: reason };
}
// The exclusive hard link publishes a fully written file, not a partial instruction.
async function publish(run: FleetRun, action: Action, now: () => number): Promise<void> {
  let linkAttempted = false;
  try {
    const root = resolve(run.directory), dir = join(root, "outbox");
    const checkDir = async (path: string) => {
      const s = await lstat(path);
      if (!s.isDirectory() || s.isSymbolicLink() || (process.getuid && s.uid !== process.getuid()) || (process.platform !== "win32" && (s.mode & 0o777) !== 0o700) || await realpath(path) !== path) throw new Error("unavailable");
    };
    await checkDir(root);
    try {
      await mkdir(dir, { mode: 0o700 });
      const parent = await open(root, constants.O_RDONLY);
      try { await parent.sync(); } finally { await parent.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await checkDir(dir);
    const temp = join(dir, `.instruction-${randomUUID()}`), file = join(dir, `${action.operationId}.json`);
    let handle, created = false;
    try {
      handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true;
      const instruction = { version: 1, run: run.spec.run, revision: run.revision, target: action.target, action: action.operationId, step: action.step, ...(action.session === undefined ? {} : { session: action.session }) };
      await handle.writeFile(`${JSON.stringify(instruction)}\n`); await handle.sync(); await handle.close(); handle = undefined;
      await checkDir(root); await checkDir(dir);
      const at = now(); if (!Number.isSafeInteger(at) || at < run.lastAt || at >= run.deadline) throw new Error("deadline");
      linkAttempted = true;
      await link(temp, file);
      const directory = await open(dir, constants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await handle?.close(); if (created) await unlink(temp).catch(() => {}); }
  } catch (error) { if (!linkAttempted) throw new Error("unpublished"); throw error; }
}
/** Without a wired proof source this deliberately cannot schedule effects. */
export async function advance(input: FleetRun, receipt?: unknown, deps?: AdvanceDeps): Promise<AdvanceResult> {
  try {
    let ports: AdvancePorts;
    if (deps?.openRun && deps.transition && deps.nextActions && deps.observeAction && deps.verifyReceipt && deps.readback && deps.now) {
      ports = { ...deps, preconditions: deps.preconditions ?? closed } as AdvancePorts;
    } else {
      const [f, s, o, e] = await Promise.all([import("./fleet-record"), import("./fleet-order"), import("./fleet-observe"), import("./fleet-evidence")]);
      ports = { openRun: f.openRun, transition: f.transition, nextActions: s.nextActions, observeAction: o.observeAction, readback: o.managedReadback, verifyReceipt: e.verifyReceipt, now: Date.now, ...deps, preconditions: deps?.preconditions ?? closed };
    }
    let run = await ports.openRun(input.directory);
    if (run.revision !== input.revision || run.specSha256 !== input.specSha256) throw new Error("revision-conflict");
    if (receipt !== undefined) {
      const s = selection(receipt);
      const entries = run.targets.flatMap(t => t.history).filter(e => e.intent.target === s.target && e.intent.action === s.action && (e.result === null || e.result.kind === "observe"));
      if (entries.length !== 1) throw new Error("receipt-invalid");
      const entry = entries[0];
      let observation: Observation | null = null, event: FleetEvent;
      try { observation = await ports.observeAction(entry.intent.target, s.action, entry.intentAt, ports.readback(run.directory)); }
      catch (error) {
        const code = error instanceof Error ? error.message : "unavailable";
        if (code === "stale" || code === "evidence-conflict") {
          run = await ports.transition(run.directory, run.revision, { ...entry.intent, kind: "hold", reason: code });
          return { ...run, refusal: code };
        }
        if (code !== "observation-missing") return recordRefusal(run, "unavailable", ports);
      }
      event = ports.verifyReceipt(run, s, observation);
      if (event.kind === "intent" || event.kind === "unpublished" || event.target !== s.target || event.action !== s.action || event.step !== entry.intent.step || event.session !== entry.intent.session) throw new Error("receipt-invalid");
      run = await ports.transition(run.directory, run.revision, event);
    }
    const attempted = new Set<string>();
    while (true) {
      const now = ports.now();
      let p: Preconditions;
      try { p = await ports.preconditions(run, now); } catch { return recordRefusal(run, "observation-missing", ports); }
      const checkedAt = ports.now(), why = refusal(run, checkedAt, p);
      if (why) return recordRefusal(run, why, ports);
      const action = ports.nextActions(run, p.census.homes, checkedAt).find(a => !attempted.has(a.target));
      if (!action) return run;
      attempted.add(action.target);
      const target = run.targets.find(t => t.target === action.target), last = target?.history.at(-1);
      if (!target || !isMachineId(action.target) || !uuid.test(action.operationId) || !steps.has(action.step) || (last && (last.result === null || (last.result.kind !== "success" && last.result.kind !== "unpublished"))) || run.targets.some(t => t.history.some(e => e.intent.action === action.operationId))) throw new Error("transition-invalid");
      const current = await ports.openRun(run.directory);
      if (current.revision !== run.revision || current.specSha256 !== run.specSha256) throw new Error("revision-conflict");
      const selectedRun = run;
      run = await ports.transition(run.directory, run.revision, { kind: "intent", target: action.target, action: action.operationId, step: action.step, ...(action.session === undefined ? {} : { session: action.session }) });
      const after = await ports.openRun(run.directory), later = ports.now();
      if (after.revision !== run.revision || after.specSha256 !== run.specSha256) throw new Error("revision-conflict");
      const intent = { target: action.target, action: action.operationId, step: action.step, ...(action.session === undefined ? {} : { session: action.session }) };
      try { p = await ports.preconditions(after, later); }
      catch {
        run = await ports.transition(after.directory, after.revision, { ...intent, kind: "unpublished" });
        return recordRefusal(run, "observation-missing", ports);
      }
      const refreshedAt = ports.now();
      const reason = refusal(after, refreshedAt, p) ??
        (ports.nextActions(selectedRun, p.census.homes, refreshedAt).some(candidate =>
          candidate.target === action.target && candidate.step === action.step && candidate.session === action.session && candidate.operationId === action.operationId)
          ? undefined : "owner-drift");
      if (reason) {
        run = await ports.transition(after.directory, after.revision, { ...intent, kind: "unpublished" });
        return recordRefusal(run, reason, ports);
      }
      try { await publish(after, action, ports.now); run = after; }
      catch (error) {
        run = await ports.transition(after.directory, after.revision, error instanceof Error && error.message === "unpublished"
          ? { ...intent, kind: "unpublished" }
          : { ...intent, kind: "observe", reason: "unknown-effect" });
      }
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    throw new Error(/^(record-invalid|spec-changed|revision-conflict|receipt-conflict|writer-busy|transition-invalid|receipt-invalid|missing-reply|unknown-effect|explicit-failure|evidence-conflict|observation-missing|stale|owner-drift|build-mismatch|settings-mismatch|health-failed|deadline|clock-uncertain|reservation-lost|incompatible|not-authorized|unavailable)$/.test(code) ? code : "unavailable");
  }
}
