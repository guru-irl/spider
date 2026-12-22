import { beforeLoaderFence } from "./deploy-legacy-shim";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Check } from "./maintenance-jobs";
export type { Check } from "./maintenance-jobs";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { isMachineId } from "./machine-id";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { canonicalJson, encodeRequest, isPhase, type Request } from "./deploy-wire";
import { workerFor, openRun, transition, reasons, type FleetRun, type FleetEvent, type Reason, type Home } from "./fleet-record";
import { nextActions, type Action } from "./fleet-order";
import { observeAction, managedReadback, type Observation, type ManagedReadback } from "./fleet-observe";
import { verifyReceipt } from "./fleet-evidence";
export type SitePreconditions = { at:number; expiresAt?:number } &
  ({loaderCapability:string} | {inhibition:Check; routerHandoff:Check; reloadDrain:Check});
export type Preconditions = {
  expiresAt?:number;
  census: { homes: readonly Home[] };
  reservation: Check; authority: Check; compatibility: Check;
  sites: ReadonlyMap<MachineId, SitePreconditions>;
};
export type PreconditionSource = (run: FleetRun, now: number) => Promise<Preconditions>;
type Selection = { target: string; action: string; reference: string };
export type AdvanceResult = FleetRun & { refusal?: Reason };
export type AdvancePorts = {
  inputsSha256?(run:FleetRun, action:Action):Promise<string|null>;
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
const closed: PreconditionSource = async () => ({ census: { homes: [] }, reservation: denied, authority: denied, compatibility: denied, sites: new Map() });
const digest = /^[0-9a-f]{64}$/;
function selection(input: unknown): Selection {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("receipt-invalid");
  const s = input as Selection;
  if (Object.keys(s).sort().join(",") !== "action,reference,target" || !isMachineId(s.target) || typeof s.action !== "string" || !digest.test(s.action) || s.reference !== `${s.target}.${s.action}.json`) throw new Error("receipt-invalid");
  return s;
}
function refusal(run: FleetRun, now: number, p: Preconditions): Reason | undefined {
  if (!Number.isSafeInteger(now) || now < run.lastAt) return "clock-uncertain";
  if (run.deadline !== run.spec.readyAt + 600000) return "clock-uncertain";
  const checks: [Check | undefined, Reason][] = [
    [p?.reservation, "reservation-lost"], [p?.authority, "not-authorized"], [p?.compatibility, "incompatible"],
  ];
  for (const [check, fallback] of checks) {
    if (check?.ok !== true) return check && check.ok === false && reasons.includes(check.reason as Reason) ? check.reason as Reason : fallback;
  }
  if (p.expiresAt !== undefined && (!Number.isSafeInteger(p.expiresAt) || now >= p.expiresAt)) return "stale";
  if (!p.census || !Array.isArray(p.census.homes)) return "observation-missing";
  return undefined;
}
export function siteRefusal(run:FleetRun, now:number, p:Preconditions, target:MachineId):Reason|undefined {
  const site = p.sites?.get(target);
  if (!site) return "observation-missing";
  if (site.expiresAt !== undefined && (!Number.isSafeInteger(site.expiresAt) || now >= site.expiresAt)) return "stale";
  const state=run.targets.find(t=>t.target===target);
  if ("loaderCapability" in site) {
    if (!state || !beforeLoaderFence(run.spec,state,site.loaderCapability)) return "observation-missing";
  } else for (const check of [site.inhibition,site.routerHandoff,site.reloadDrain]) {
    if (check?.ok !== true) return check?.ok === false && reasons.includes(check.reason as Reason) ? check.reason as Reason : "observation-missing";
  }
  const entry = state?.history.at(-1);
  const latest = entry?.resultAt ?? entry?.intentAt ?? run.spec.readyAt;
  if (!Number.isSafeInteger(site.at) || site.at < latest || site.at > now || now-site.at > 120000) return "stale";
  return undefined;
}
const folds = new Map<string,Promise<FleetRun>>();
async function serialized(directory:string, fold:()=>Promise<FleetRun>):Promise<FleetRun> {
  const previous = folds.get(directory);
  const pending = previous ? previous.then(fold,fold) : fold();
  folds.set(directory,pending);
  try {return await pending;} finally {if (folds.get(directory) === pending) folds.delete(directory);}
}

// A sibling may have finished since this observation started. Rebase only a
// receipt for the very same durable intent, never a new grant or an abort.
export async function foldReceipt(run:FleetRun,event:FleetEvent):Promise<FleetRun> {
  if (event.kind === "intent" || event.kind === "restore-intent" || event.kind === "unpublished" || event.kind === "abort") throw Error("receipt-invalid");
  const original = run.targets.find(t => t.target === event.target)?.history.find(e => e.intent.action === event.action);
  if (!original) throw Error("receipt-invalid");
  const directory = run.directory;
  return serialized(directory, async () => {
    const current = await openRun(directory);
    const entry = current.targets.find(t => t.target === event.target)?.history.find(e => e.intent.action === event.action);
    if (current.specSha256 !== run.specSha256 || !entry || entry.revision !== original.revision || entry.nonce !== original.nonce) throw Error("revision-conflict");
    return transition(directory,current.revision,event);
  });
}

// A restoration may already have an abort. Never accept a new one.
function checkIntent(run:FleetRun,current:FleetRun,action:Action):void {
  const original = run.targets.find(t => t.target === action.target);
  const site = current.targets.find(t => t.target === action.target);
  const expected = original?.history.at(-1), entry = site?.history.at(-1);
  if (current.specSha256 !== run.specSha256 || original?.abort?.action !== site?.abort?.action ||
      !expected || !entry || entry.intent.action !== action.operationId || entry.result !== null ||
      expected.revision !== entry.revision || expected.nonce !== entry.nonce) throw Error("revision-conflict");
}

export function pinnedRequest(run:FleetRun,action:Action):Request {
  const entry = run.targets.find(t => t.target === action.target)?.history.at(-1);
  if (!entry || entry.result !== null || entry.intent.action !== action.operationId || entry.intent.step !== action.step ||
    entry.intent.session !== action.session) throw Error("transition-invalid");
  return {version:1,run:run.spec.run,parent:run.spec.run,...entry.intent,verb:action.step,role:"act",nonce:entry.nonce,
    ordinal:entry.ordinal,revision:entry.revision,intentAt:entry.intentAt,specSha256:run.specSha256,workerSha256:workerFor(run,action.target),inputsSha256:entry.inputsSha256 ?? null,
    input:{name:"spec.json",sha256:run.specSha256,bytes:Buffer.byteLength(canonicalJson(run.spec))}};
}
async function checkDir(path:string) {
  const s = await lstat(path);
  if (!s.isDirectory() || s.isSymbolicLink() || (process.getuid && s.uid !== process.getuid()) ||
      (process.platform !== "win32" && (s.mode & 0o7777) !== 0o700) || await realpath(path) !== path) throw Error("unavailable");
  return s;
}
async function recoverInstructions(run:FleetRun):Promise<FleetRun> {
  const pending = run.targets.flatMap(t => {
    const last = t.history.at(-1);
    return last && (!last.result || last.result.kind === "observe") ? [last.intent.action] : [];
  });
  if (!pending.length) return run;
  const dir = join(run.directory,"outbox"), prefix = ".instruction-";
  await checkDir(run.directory);
  const before = await checkDir(dir).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!before) return run;
  const names = (await readdir(dir)).filter(n => n.startsWith(prefix) && isMachineId(n.slice(prefix.length)));
  if (!names.length) return run;
  return withProcessLock(run.directory,"fleet-record",async () => {
    const after = await checkDir(dir);
    if (before.dev !== after.dev || before.ino !== after.ino) throw Error("unavailable");
    for (const name of names) {
      const temp = join(dir,name);
      const st = await lstat(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (!st || !st.isFile() || st.nlink !== 2 || (st.mode & 0o7777) !== 0o600 || (process.getuid && st.uid !== process.getuid())) continue;
      for (const action of pending) {
        const file = join(dir,`${action}.json`);
        const published = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
        if (!published || published.dev !== st.dev || published.ino !== st.ino) continue;
        await unlink(temp);
        const final = await lstat(file);
        if (final.nlink !== 1 || final.dev !== st.dev || final.ino !== st.ino) throw Error("unavailable");
        const parent = await open(dir,constants.O_RDONLY | constants.O_NOFOLLOW);
        try { await parent.sync(); } finally { await parent.close(); }
        break;
      }
    }
    return run;
  });
}
// The exclusive hard link publishes a fully written file, not a partial instruction.
async function publish(run: FleetRun, action: Action, ports:AdvancePorts, proofs:Preconditions): Promise<FleetRun> {
  let linkAttempted = false;
  try {
    const root = resolve(run.directory), dir = join(root, "outbox");
    await checkDir(root);
    try {
      await mkdir(dir, { mode: 0o700 });
      const parent = await open(root, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const before = await checkDir(dir);
    const temp = join(dir, `.instruction-${randomUUID()}`), file = join(dir, `${action.operationId}.json`);
    let handle, created = false;
    try {
      handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true;
      const bytes = encodeRequest(pinnedRequest(run,action));
      await handle.writeFile(bytes); await handle.sync();
      const written = await handle.stat();
      await handle.close(); handle = undefined;
      return await withProcessLock(root,"fleet-record",async () => {
        const current = await ports.openRun(root);
        checkIntent(run,current,action);
        if (!bytes.equals(encodeRequest(pinnedRequest(current,action)))) throw Error("revision-conflict");
        await checkDir(root);
        const after = await checkDir(dir), st = await lstat(temp);
        if (before.dev !== after.dev || before.ino !== after.ino || st.dev !== written.dev || st.ino !== written.ino || st.nlink !== 1 || st.ctimeMs !== written.ctimeMs) throw Error("unavailable");
        const now = ports.now();
        if (refusal(current,now,proofs) || siteRefusal(current,now,proofs,action.target)) throw Error("unpublished");
        linkAttempted = true;
        await link(temp,file);
        await unlink(temp); created = false;
        const published = await lstat(file);
        if (published.nlink !== 1 || published.dev !== written.dev || published.ino !== written.ino || await realpath(file) !== file) throw Error("unavailable");
        const directory = await open(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { await directory.sync(); } finally { await directory.close(); }
        return current;
      });
    } finally { await handle?.close(); if (created) await unlink(temp).catch(() => {}); }
  } catch (error) { if (!linkAttempted) throw new Error("unpublished"); throw error; }
}
/** Publish a durable restore intent without admitting a second writer or bypassing fleet checks. */
export async function publishRestoreIntent(run:FleetRun,action:Action,preconditions:PreconditionSource):Promise<FleetRun> {
  const entry=run.targets.find(t=>t.target===action.target)?.history.at(-1);
  if (!entry?.restoreOf || entry.result || entry.intent.action!==action.operationId || action.step!=="resume") throw Error("transition-invalid");
  const ports:AdvancePorts={openRun,transition,nextActions,observeAction,readback:managedReadback,verifyReceipt,now:Date.now,preconditions};
  const proofs=await preconditions(run,ports.now());
  if (refusal(run,ports.now(),proofs) || siteRefusal(run,ports.now(),proofs,action.target)) throw Error("not-authorized");
  return publish(run,action,ports,proofs);
}
/** Without a wired proof source this deliberately cannot schedule effects. */
export async function advance(input: FleetRun, receipt?: unknown, deps?: AdvanceDeps): Promise<AdvanceResult> {
  try {
    const ports:AdvancePorts = { openRun, transition, nextActions, observeAction, readback:managedReadback, verifyReceipt,
      now:Date.now, ...deps, preconditions:deps?.preconditions ?? closed };
    let run = await ports.openRun(input.directory);
    if (run.revision !== input.revision || run.specSha256 !== input.specSha256) throw new Error("revision-conflict");
    if (run.outcome !== "active" && run.outcome !== "blocked") return run;
    await serialized(run.directory, () => recoverInstructions(run));
    let localRefusal:Reason|undefined;
    if (receipt !== undefined) {
      const s = selection(receipt);
      const entries = run.targets.flatMap(t => t.history).filter(e => e.intent.target === s.target && e.intent.action === s.action && (e.result === null || e.result.kind === "observe"));
      if (entries.length !== 1) throw new Error("receipt-invalid");
      const entry = entries[0];
      let event:FleetEvent|undefined;
      let observation:Observation|null = null;
      try { observation = await ports.observeAction(entry.intent.target, s.action, entry.intentAt, ports.readback(run.directory)); }
      catch (error) {
        const code = error instanceof Error ? error.message : "unavailable";
        if (code === "stale" || code === "evidence-conflict") {
          localRefusal = code;
          event = {...entry.intent,kind:"hold",reason:code};
        } else if (code !== "observation-missing") {
          localRefusal = "unavailable";
          event = {...entry.intent,kind:"observe",reason:"unavailable"};
        }
      }
      event ??= ports.verifyReceipt(run,s,observation);
      if (event.kind === "intent" || event.kind === "restore-intent" || event.kind === "unpublished" || event.kind === "abort" || event.target !== s.target || event.action !== s.action || event.step !== entry.intent.step || event.session !== entry.intent.session) throw new Error("receipt-invalid");
      run = await ports.transition(run.directory, run.revision, event);
    }
    const attempted = new Set<string>();
    while (true) {
      const now = ports.now();
      let p: Preconditions;
      try { p = await ports.preconditions(run, now); } catch { return { ...run, refusal:"observation-missing" }; }
      const checkedAt = ports.now(), why = refusal(run, checkedAt, p);
      if (why) return { ...run, refusal:why };
      const action = ports.nextActions(run, p.census.homes, checkedAt).find(a => {
        if (attempted.has(a.target)) return false;
        const reason = siteRefusal(run,checkedAt,p,a.target);
        if (!reason) return true;
        localRefusal ??= reason;
        attempted.add(a.target);
        return false;
      });
      if (!action) return localRefusal ? {...run,refusal:localRefusal} : run;
      attempted.add(action.target);
      const target = run.targets.find(t => t.target === action.target), last = target?.history.at(-1);
      if (!target || !isMachineId(action.target) || !digest.test(action.operationId) || !isPhase(action.step) || (last && (last.result === null || (last.result.kind !== "success" && last.result.kind !== "unpublished" && target.abort?.action !== last.intent.action))) || run.targets.some(t => t.history.some(e => e.intent.action === action.operationId))) throw new Error("transition-invalid");
      const current = await ports.openRun(run.directory);
      if (current.revision !== run.revision || current.specSha256 !== run.specSha256) throw new Error("revision-conflict");
      const selectedRun = run;
      const intent = { target:action.target, action:action.operationId, step:action.step, ...(action.session === undefined ? {} : {session:action.session}) };
      const inputsSha256 = await ports.inputsSha256?.(run,action) ?? null;
      run = await serialized(run.directory, () => ports.transition(run.directory,run.revision,{...intent,kind:"intent",...(inputsSha256 === null ? {} : {inputsSha256})}));
      const granted = run;
      const settle = (unknown = false) => serialized(granted.directory, async () => {
        // The record lock checks the revision at append. A different writer
        // may have folded a sibling since our read; retry only on progress.
        let previous = granted.revision-1;
        while (true) {
          const current = await ports.openRun(granted.directory);
          checkIntent(granted,current,action);
          if (current.revision <= previous) throw Error("revision-conflict");
          previous = current.revision;
          try {
            return await ports.transition(current.directory,current.revision,unknown
              ? { ...intent, kind:"observe", reason:"unknown-effect" }
              : { ...intent, kind:"unpublished" });
          } catch (error) {
            if (!(error instanceof Error && error.message === "revision-conflict")) throw error;
          }
        }
      });
      let reason:Reason|undefined, global = true;
      try {
        const after = await ports.openRun(run.directory);
        checkIntent(granted,after,action);
        p = await ports.preconditions(after, ports.now());
        const refreshedAt = ports.now();
        reason = refusal(after, refreshedAt, p);
        global = !!reason;
        reason ??= siteRefusal(after,refreshedAt,p,action.target) ??
          (ports.nextActions(selectedRun, p.census.homes, refreshedAt).some(candidate =>
            candidate.target === action.target && candidate.step === action.step && candidate.session === action.session && candidate.operationId === action.operationId)
            ? undefined : "owner-drift");
      } catch { reason = "observation-missing"; }
      if (reason) {
        run = await settle();
        if (global) return {...run,refusal:reason};
        localRefusal = reason;
        continue;
      }
      try { run = await serialized(run.directory, () => publish(granted, action, ports, p)); }
      catch (error) { run = await settle(!(error instanceof Error && error.message === "unpublished")); }
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    const safe = ["record-invalid","spec-changed","revision-conflict","receipt-conflict","writer-busy","transition-invalid",...reasons];
    throw new Error(safe.includes(code) ? code : "unavailable");
  }
}
