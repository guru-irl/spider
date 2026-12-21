import {PlanDecisionPending} from './deploy-ledger-intent';
import {validHelpers} from './deploy-sync-helpers';
import type { MachineId } from "@spider/db-core/roam/types";
import { createHash, randomUUID } from "node:crypto";
import { requireMigrationQuiet, type CensusResult } from "./deploy-roster";
import { requireMigrationRestarters, type RestarterCheck } from "./deploy-inhibit";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { privateBytes } from "./fleet-observe";
import { settle, recoverOutcome, type SettleContext } from "./deploy-action";
import type { Cut, DbVerb, Driver as MigrationDriver, Extra, Migration as MigrationPlugin, Pin as MigrationPin } from "./deploy-migration";
export type { Cut, DbVerb } from "./deploy-migration";
export type { Pin as MigrationPin } from "./deploy-migration";
import { ChildPending, type DriverJournal } from "./fleet-driver-journal";
import { migrationPin, readMigrationPin, type Ref } from "./deploy-site";
import type { DeployRoute } from "./deploy-route";
import { canonicalJson, type Artifact, type Site, deployPhases, parseRequest, encodeRequest, type Phase, type Provider, type Request } from "./deploy-wire";
import { nextActions, type Action } from "./fleet-order";
import { advance, foldReceipt, pinnedRequest, siteRefusal, type AdvancePorts, type Preconditions, type PreconditionSource } from "./fleet-step";
import { openRun, transition, closeRun, type Digest, type Entry, type FleetRun, type FleetEvent } from "./fleet-record";
import { createRestoreBeforePublication, type AbortAnswer } from "./deploy-abort-driver";
import { verifyRetirementDocument, verifyRetirementInputs } from "./deploy-retirement";

// Structural ports for the joined migration wire and journal. A v2 run has
// neither child grants nor an all-site stop itinerary.
const trialVerbs = ["catalog:retire", "db:settle", "db:list", "db:inventory", "db:backup-a", "db:sync", "db:streams", "db:backup-b", "db:collect", "db:plan"] as const;
export type Driver = MigrationDriver & {
  inputs(target: MachineId, verb: DbVerb | "pin:backup-a" | "pin:backup-b", doc: unknown): Promise<Ref>;
  cold(target: MachineId): Promise<{ census: CensusResult; restarters: RestarterCheck }>;
  hubAct(verb: "pin:backup-a" | "pin:backup-b", input: Ref): Promise<Ref>;
  observe(target: MachineId, ref: Ref, delivery?:import('./deploy-ledger-delivery').DeliveryProof): Promise<Ref>;
};
export type Cold = (site: Site, at: Ref["from"]) => ReturnType<Driver["cold"]>;
export type Migration = MigrationPlugin<Driver> & {
  completion?(phase:'convert'|'ready',parent:Digest):Promise<MigrationPin>;
};
export type MigrationProgress = {
  cut: Cut; plan: MigrationPin | null; converted: boolean; ready: boolean; restored: boolean; complete: boolean;
};
type Boundary = Exclude<Extra, "seal"> | "restore";
type ChildIntent = import("./fleet-migration").ChildRequest;
type Child = ChildIntent & { ordinal: number };
export type MigrationJournal = DriverJournal;
export type DriveResult = FleetRun | (Omit<FleetRun, "outcome"> & { outcome: "trial-complete" | "trial-restored" | "apply-restored" });

export type SitePipeline = {
  cut?: Cut;
  ctx: SettleContext;
  route: DeployRoute | null;
  inputsSha256(run: FleetRun, action: Action): Promise<string | null>;
  upload(run: FleetRun, q: Request): Promise<void>;
  capture(run: FleetRun, q: Request, event: FleetEvent): Promise<void | "hold">;
  cancelled?(run: FleetRun, q: Request): Promise<boolean>;
  authorizeAbort?(run: FleetRun, failed: Entry, request: Request | null): Promise<import("./deploy-abort-driver").AbortGuard | null>;
  restoreInputs?(run: FleetRun, failed: Entry, action: Action): Promise<string>;
};
// Physical legacy hooks belong to the authenticated site worker, not to
// the owner that schedules child requests across machines.
export type OwnerMigration = Omit<Migration,'preflight'|'fence'|'restoreShim'>;
type MigrationBinding = { migration: OwnerMigration; cut: Cut; journal: MigrationJournal };
export type DriverPorts = (MigrationBinding | { migration?: never; cut?: never; journal?: never }) & {
  providers: ReadonlyMap<Phase, Provider>;
  sites: ReadonlyMap<MachineId, SitePipeline>;
  preconditions: PreconditionSource;
  settlePause?(run:FleetRun,q:Request):Promise<void>;
  checkIn(run: FleetRun, q: Request): Promise<"changed" | "pending" | "unprovable">;
  report(run: DriveResult, unavailable?: readonly MachineId[]): Promise<void>;
  // Additional durable barriers can narrow the schedule, never authorize a skipped step.
  phases?: { before(run: FleetRun): Promise<ReadonlySet<MachineId>> };
  restoreBeforePublication?(run: FleetRun, entry: Entry): Promise<AbortAnswer>;
};

function request(run: FleetRun, entry: Entry, fresh: boolean): Request {
  const { target, action, step, session } = entry.intent;
  const file = join(run.directory, "outbox", `${action}.json`);
  if (entry.result) {
    const q = parseRequest(privateBytes(file, 65536));
    if (q.action !== action || q.run !== run.spec.run || q.target !== target || q.step !== step || q.session !== session || q.role !== "act" ||
      q.nonce !== entry.nonce || q.revision !== entry.revision || q.intentAt !== entry.intentAt || q.specSha256 !== run.specSha256) throw Error("receipt-invalid");
    return q;
  }
  const q = pinnedRequest(run, { target, step, session, operationId: action });
  if ((fresh || lstatSync(file, { throwIfNoEntry: false })) && !privateBytes(file, 65536).equals(encodeRequest(q))) throw Error("receipt-invalid");
  return q;
}

// Upload can outlive the proof that authorized the outbox entry.
function current(run:FleetRun,proof: Preconditions, target: MachineId, at: number): boolean {
  return (proof.expiresAt===undefined || proof.expiresAt>at) && !siteRefusal(run,at,proof,target) &&
    [proof.reservation,proof.authority,proof.compatibility].every(c=>c.ok===true);
}

async function reconcile(run: FleetRun, entry: Entry, fresh: boolean, ports: DriverPorts): Promise<FleetEvent> {
  const site = ports.sites.get(entry.intent.target)!;
  const { ctx, route } = site;
  const hold = { ...entry.intent, kind: "hold", reason: "evidence-conflict" } as const;
  let q: Request;
  try { q = request(run, entry, fresh); } catch { return hold; }
  const revoked = () => lstatSync(join(run.directory, `${entry.intent.action}.revoked`), { throwIfNoEntry: false });
  if (fresh && !revoked()) {
    try {
      await site.upload(run, q);
      const proof = await ports.preconditions(run, Date.now());
      if (current(run, proof, q.target, Date.now()) && !revoked()) await (route ?? ctx.local!).startJob(ctx.site, q, ctx.stage, ctx.verify);
    } catch { /* Only the target can prove non-publication. */ }
  }
  for (; ;) {
    const orphan = !fresh && !route && (await ctx.local!.readReceipt(ctx.site, q, "act")).state === "unknown";
    let event = orphan ? await recoverOutcome(run, q, ctx) : await settle(run, q, route, ctx);
    if (event.kind === "observe") {
      const state = await ports.checkIn(run, q).catch(() => "pending");
      if (state === "changed") continue;
      if (state === "unprovable") event = route ? { ...entry.intent, kind: "hold", reason: "unknown-effect" } : await recoverOutcome(run, q, ctx);
    }
    if (q.step==='pause' && ports.cut && ports.settlePause && event.kind==='hold' &&
        (event.reason==='unknown-effect' || event.reason==='receipt-invalid') && !revoked() &&
        (await (route??ctx.local!).readReceipt(ctx.site,q,'act')).state==='unknown') {
      // Only the target can prove that the actor died after closing admission
      // and before granting a stop. Do not convert a missing reply into busy.
      try {
        verified(privateBytes(join(run.directory,'outbox',`${q.action}.json`),65536).equals(encodeRequest(q)));
        await ports.settlePause(run,q);
        event={...entry.intent,kind:'failed',reason:'explicit-failure'};
      } catch {return {...entry.intent,kind:'observe',reason:'unknown-effect'};}
    } else if (event.kind === "failed" && q.step === "pause" && await site.cancelled?.(run, q)) event = { ...event, reason: "busy" };
    if (event.kind !== "unpublished" && await site.capture(run, q, event) === "hold") return hold;
    return event;
  }
}

const beforeMigration = ["preflight", "stage", "pause", "stop"] as const;
function checkRegistry(run: FleetRun, ports: DriverPorts) {
  for (const phase of ports.cut?.mode === "trial" ? beforeMigration : deployPhases) {
    const provider = ports.providers.get(phase);
    if (typeof provider?.act !== "function" || typeof provider.observe !== "function") throw Error("unavailable");
  }
  for (const machine of run.spec.machines) {
    const site = ports.sites.get(machine), hub = machine === run.spec.hub;
    if (!site || canonicalJson(site.cut ?? null) !== canonicalJson(ports.cut ?? null) || site.ctx.site.machine !== machine || (site.ctx.site.role === "hub") !== hub ||
      (site.route === null) !== hub || !!site.ctx.local !== hub || site.ctx.stage.archiveSha256 !== run.spec.archiveSha256 ||
      site.ctx.stage.manifest.from.run !== run.spec.run) throw Error("unavailable");
  }
}

function authorized(ok: unknown): asserts ok { if (!ok) throw Error("not-authorized"); }
function verified(ok: unknown): asserts ok { if (!ok) throw Error("evidence-conflict"); }

export async function settleDispatchedChild<T>(action:Digest,dispatch:(()=>Promise<void>)|null,observe:()=>Promise<T>):Promise<T>{
  if(dispatch){
    try {await dispatch();}
    catch { /* A lost launch reply still requires settlement of this intent. */ }
  }
  let deadline=Infinity;
  for(let delay=100;;delay=Math.min(delay*2,2000)){
    try {return await observe();}
    catch(error){
      if(!(error instanceof ChildPending) || error.action!==action)throw error;
      deadline=Math.min(deadline,error.deadline);
      const left=deadline-Date.now();
      if(!Number.isFinite(left) || left<=0)throw Error('child-pending-timeout');
      await new Promise<void>(resolve=>setTimeout(resolve,Math.min(left,delay)));
    }
  }
}

function pluginDriver(run: FleetRun, ports: DriverPorts & MigrationBinding, phase: Boundary, parent: Digest) {
  const { journal, cut, migration } = ports;
  const sites = run.spec.machines, hub = run.spec.hub;
  let active = true;
  const check = async () => {
    authorized(active);
    await journal.check(run, parent);
    authorized(active);
  };
  const site = (target: MachineId) => {
    authorized(sites.includes(target));
    return ports.sites.get(target)!;
  };
  const locate = (target: MachineId, ref: Ref) => migrationPin(run, journal, target, ref);
  function output(pin: MigrationPin, target: MachineId, slot: string, action?: Digest) {
    const bound = locate(target, pin.ref);
    verified(canonicalJson(bound) === canonicalJson(pin) && bound.ref.from.slot === slot &&
      (action === undefined || bound.ref.from.action === action));
    return bound.ref;
  }
  function verifyReferences(target:MachineId,value:unknown):void {
    if (!value || typeof value!=="object") return;
    if (Object.hasOwn(value,"artifact")) {
      verified(!Array.isArray(value) && Object.keys(value).sort().join() === "artifact,from");
      locate(target,value as Ref);
      return;
    }
    for (const child of Object.values(value)) verifyReferences(target,child);
  }
  const retirementSpec = () => ({run:run.spec.run,machines:run.spec.machines,cut});
  function permit(verb: DbVerb) {
    if (verb === "catalog:retire") authorized(journal.retirement);
    const allowed = phase === "prepare" ? trialVerbs.some(v => v === verb) || cut.mode === "apply" && verb === "db:distribute" :
      phase === "convert" && cut.mode === "apply" && ["db:inventory", "db:repeat", "db:preflight", "db:apply", "db:export", "db:proof", "db:committed"].includes(verb);
    authorized(allowed);
    const provider = migration.providers.get(verb);
    authorized(typeof provider?.act === "function" && typeof provider.observe === "function");
  }
  async function effect(target: MachineId, verb: DbVerb | "pin:backup-a" | "pin:backup-b", ref: Ref, sample = 0) {
    authorized((phase === "prepare" || phase === "convert") && Number.isSafeInteger(sample) && sample >= 0);
    if (verb === "db:distribute") sample = 0;
    if (verb === "pin:backup-a" || verb === "pin:backup-b") authorized(target === hub && phase === "prepare");
    else permit(verb);
    const pipeline = site(target);
    await check();
    const input = locate(target, ref), pending = journal.pending(parent, target);
    if (pending) {
      verified(pending.verb === verb);
      output(pending.pin, target, "inputs");
    }
    if (input.ref.from.slot === "inputs") verified(pending && canonicalJson(input) === canonicalJson(pending.pin));
    if (verb === "catalog:retire") {
      authorized(journal.retirement && pending && input.ref.from.slot === "inputs");
      verifyRetirementInputs(retirementSpec(),target,input.ref,journal.retirement);
    }
    if (["db:export", "db:proof", "db:committed"].includes(verb)) authorized(await journal.firstApply(run));
    const intent: ChildIntent = { parent, step: phase, target, verb, input, inputsSha256: pending?.pin.ref.artifact.sha256 ?? null, sample };
    const { action, fresh, ordinal } = await journal.intent(intent);
    verified(/^[a-f0-9]{64}$/.test(action) && Number.isSafeInteger(ordinal) && ordinal >= 0 && (!pending || journal.pending(parent, target) === null));
    const child: Child = { ...intent, ordinal };
    if (fresh) {
      await check();
      if (verb === "db:apply") authorized(await journal.firstApply(run));
    }
    const dispatch=fresh && !lstatSync(join(run.directory, `${action}.revoked`), { throwIfNoEntry: false })
      ? ()=>journal.dispatch(child,action,pipeline) : null;
    const pin=await settleDispatchedChild(action,dispatch,()=>journal.settle(child,action,pipeline.route,pipeline.ctx));
    return output(pin,target,'act',action);
  }
  const driver: Driver = {
    run, cut: structuredClone(cut), sites: [...sites], check, effect,
    async inputs(target, verb, doc) {
      if (verb==="pin:backup-a" || verb==="pin:backup-b") authorized(target===hub && phase==="prepare");
      else permit(verb);
      site(target);
      const bytes = Buffer.from(canonicalJson(doc));
      verified(bytes.length <= 1048576);
      await check();
      if (verb === "catalog:retire") {
        authorized(journal.retirement);
        verifyRetirementDocument(retirementSpec(),target,doc,journal.retirement);
      } else verifyReferences(target,doc);
      const expected = createHash("sha256").update(bytes).digest("hex");
      const prior = journal.pending(parent, target);
      verified(!prior || prior.verb === verb && prior.pin.ref.artifact.sha256 === expected);
      const pin = prior?.pin ?? await journal.inputs(parent, target, verb, bytes);
      const ref = output(pin, target, "inputs"), pending = journal.pending(parent, target);
      verified(ref.artifact.name === "inputs.json" && ref.artifact.bytes === bytes.length && ref.artifact.sha256 === expected &&
        pending?.verb === verb && canonicalJson(pending.pin) === canonicalJson(pin));
      if (verb === "catalog:retire") {
        authorized(journal.retirement);
        verifyRetirementInputs(retirementSpec(),target,ref,journal.retirement);
      }
      return ref;
    },
    async cold(target) {
      await check();
      const nonce = randomUUID();
      const evidence = await journal.cold(parent, site(target), nonce);
      requireMigrationQuiet(evidence.census);
      requireMigrationRestarters(evidence.restarters);
      const homes = run.spec.homes.filter(h => h.machine === target);
      verified(evidence.census.homes.length === homes.length && homes.every(h =>
        evidence.census.homes.some(row => canonicalJson(row) === canonicalJson({ ...h, owner: null }))));
      const writers = locate(target, evidence.writers);
      verified(canonicalJson(writers.ref.artifact) === canonicalJson(evidence.census.writers) &&
        writers.ref.from.slot === `observe-${nonce.replaceAll("-", "")}`);
      return evidence;
    },
    hubAct(verb, input) {
      authorized(verb === "pin:backup-a" || verb === "pin:backup-b");
      return effect(hub, verb, input);
    },
    async observe(target, ref, delivery) {
      await check();
      const source = locate(target, ref), nonce = randomUUID();
      const pin = await journal.observe(parent, source, nonce, site(target), delivery);
      return output(pin, target, `observe-${nonce.replaceAll("-", "")}`, source.ref.from.action);
    },
    async read(target, ref) {
      await check();
      return readMigrationPin(run, journal, target, ref);
    },
    async transfer(from, to, ref) {
      site(to);
      await check();
      const source = locate(from, ref);
      const pin = await journal.copy(source, to, parent);
      verified(pin.ref.from.action !== source.ref.from.action && canonicalJson(pin.ref.artifact) === canonicalJson(source.ref.artifact));
      return output(pin, to, "in");
    }
  };
  return { driver, end() { active = false; } };
}

// The joined journal replays hooks by parent intent. A hook may be re-entered
// before finish, but a settled child or transfer must never run twice.
async function boundary(run: FleetRun, ports: DriverPorts & MigrationBinding, phase: Boundary, plan: MigrationPin | null) {
  const { journal, migration: plugin } = ports;
  const parent = await journal.begin(run, phase);
  verified(/^[a-f0-9]{64}$/.test(parent));
  const { driver, end } = pluginDriver(run, ports, phase, parent);
  try {
    await driver.check();
    if (phase === "prepare") {
      const artifact = await plugin.prepare(driver);
      const saved = migrationPin(run, journal, run.spec.hub, artifact);
      verified(saved.ref.from.slot === "act");
      await journal.finish(parent, phase, saved);
      return;
    }
    verified(plan && plan.ref.from.slot === "act" && canonicalJson(migrationPin(run, journal, run.spec.hub, plan.ref)) === canonicalJson(plan));
    if (phase === "restore") {
      authorized(ports.cut.mode === "trial" && await journal.firstApply(run) === null);
      const restored = await journal.restore(run, plan, parent);
      verified(restored.length === run.spec.machines.length && run.spec.machines.every(machine => {
        const pin = restored.find(p => p.machine === machine);
        return pin && pin.ref.from.slot === "act" && canonicalJson(pin) === canonicalJson(migrationPin(run, journal, machine, pin.ref));
      }));
    } else if (phase === "convert") {
      await plugin.convert(driver, plan.ref);
      authorized(await journal.firstApply(run));
    } else await plugin.ready(driver);
    await journal.finish(parent, phase,phase==='restore'?undefined:await plugin.completion?.(phase,parent));
  } finally { end(); }
}

// Select only the next cohort-wide grant class. In particular, no compatible
// abort, service resume or install is a substitute for an authorized restore.
async function migrationGate(run: FleetRun, ports: DriverPorts & MigrationBinding): Promise<Phase | "again" | "trial-complete" | null> {
  const { cut, migration, journal } = ports;
  if (run.spec.version === 3) authorized(run.spec.retirement === 1 && journal.retirement);
  authorized(cut.id === "ledger-v15" && cut.id === migration.id && (cut.mode === "trial" || cut.mode === "apply"));
  verified(validHelpers(cut.helper,run.spec.machines) && [cut.approval, cut.scope, cut.release, cut.policy, cut.helperManifestSha256].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) &&
    cut.release === run.spec.releaseSha256 && (cut.environment === "isolated" || cut.environment === "live") &&
    !!cut.window && Number.isSafeInteger(cut.window.start) && Number.isSafeInteger(cut.window.end) && cut.window.start >= 0 && cut.window.start < cut.window.end);
  const state = journal.progress(run), machines = new Set(run.spec.machines);
  verified(canonicalJson(state.cut) === canonicalJson(cut) && run.spec.machines.length === 8 && machines.size === 8 && run.targets.length === 8 &&
    new Set(run.targets.map(t => t.target)).size === 8 && run.targets.every(t => machines.has(t.target) && !t.abort) &&
    Object.keys(cut.old).length === 8 && run.spec.machines.every(m => Object.hasOwn(cut.old, m)));
  verified((!state.ready || state.converted) && (!state.converted && !state.restored || state.plan) &&
    (!state.complete || (cut.mode === "trial" ? state.restored : state.ready)));
  const trial = cut.mode === "trial", latch = await journal.firstApply(run);
  verified(!latch || state.plan);
  if (trial) authorized(!state.converted && !state.ready && latch === null);
  else authorized(!state.restored);
  const passed = (step: Phase) => run.targets.every(t => t.next !== step && t.history.some(e => e.intent.step === step &&
    e.result?.kind === "success" && e.result.target === t.target && e.result.action === e.intent.action && e.result.step === step));
  const started = (step: Phase) => run.targets.some(t => t.history.some(e => e.intent.step === step));
  if (!state.converted) authorized(!deployPhases.slice(deployPhases.indexOf("install")).some(started));
  if (!state.ready) authorized(!deployPhases.slice(deployPhases.indexOf("resume")).some(started));
  if (run.outcome !== "active" || run.next.includes("hold") || run.next.includes("observe")) return null;
  if (!state.plan && passed("pause") && await journal.stopProofs?.(run)) return "again";
  for (const step of beforeMigration) if (!(step === "stop" ? journal.stopped(run, Date.now()) : passed(step))) return step;
  if (!state.plan) {
    await boundary(run, ports, "prepare", null);
  } else if (trial) {
    if (!state.restored) await boundary(run, ports, "restore", state.plan);
    else if (!state.complete) await journal.close(run, "trial-complete");
    else return "trial-complete";
  } else if (!state.converted) {
    await boundary(run, ports, "convert", state.plan);
  } else {
    authorized(latch);
    if (!passed("install") || !passed("verify")) return "install";
    if (!state.ready) await boundary(run, ports, "ready", state.plan);
    else if (!passed("resume")) return "resume";
    else if (!passed("health")) return "health";
    else return "restart";
  }
  return "again";
}

function allowedStep(run: FleetRun, action: Action, gate?: Phase) {
  if (!gate) return true;
  if (gate === "health" && action.target === run.spec.hub) {
    return action.step === "health" && run.targets.every(t => t.target === run.spec.hub ||
      t.history.some(e => e.intent.step === "health" && e.result?.kind === "success"));
  }
  if (gate === "install") {
    // The hub publishes against verified peers, not restarted peers.
    if (action.step === "verify") return true;
    return action.step === "install" && (action.target !== run.spec.hub || run.targets.every(t =>
      t.target === run.spec.hub || t.history.some(e => e.intent.step === "verify" && e.result?.kind === "success")));
  }
  return action.step === gate || gate === "restart" && (action.step === "adoption" || action.step === "finish");
}

type Completion = { target: MachineId; event: FleetEvent } | { target: MachineId; error: unknown };

/** One writer, independent bounded jobs. Only a new outbox entry may launch an act. */
export async function drive(directory: string, ports: DriverPorts): Promise<DriveResult> {
  const { journal } = ports;
  authorized(!!journal === !!ports.migration && !!journal === !!ports.cut);
  const fleet = journal?.fleet ?? { openRun, transition, nextActions };
  const initial = await fleet.openRun(directory);
  if (initial.outcome !== "active" && initial.outcome !== "blocked") return initial;
  return withProcessLock(initial.directory, "deploy-driver", async () => {
    let run = await fleet.openRun(initial.directory);
    if (run.specSha256 !== initial.specSha256) throw Error("spec-changed");
    if (run.outcome !== "active" && run.outcome !== "blocked") return run;
    checkRegistry(run, ports);
    if (!journal?.progress(run).complete) await ports.report(run);
    // Repair a half-published outbox link before reading any old instructions.
    if (run.next.includes("observe")) await advance(run, undefined, journal && {
      ...fleet, preconditions: async () => { throw Error("unavailable"); }
    });
    const active = new Map<MachineId, Promise<Completion>>(), checked = new Set<string>();
    function dispatch(since?: number) {
      for (const { target, history } of run.targets) {
        const entry = history.at(-1);
        if (!entry || entry.restoreOf || entry.result && entry.result.kind !== "observe" || checked.has(entry.intent.action)) continue;
        checked.add(entry.intent.action);
        const fresh = since !== undefined && entry.revision > since && !entry.result;
        active.set(target, reconcile(run, entry, fresh, ports).then(event => ({ target, event }), error => ({ target, error })));
      }
    }
    const affected=()=>run.targets.some(t=>t.history.some(e=>e.intent.step==='pause'));
    const canRecover=async()=>{
      if (!journal || !ports.cut || !affected()) return false;
      if (ports.cut.mode==='trial') return !!journal.recoverTrial && !journal.progress(run).plan;
      return !!journal.recoverApply && !!journal.canRecoverApply && await journal.canRecoverApply(run);
    };
    const recover=async ():Promise<DriveResult>=>{
      if (!journal || !ports.cut || !await canRecover()) throw Error('recovery-unavailable');
      if (active.size) throw Error('recovery-writer-unsettled');
      const outcome=ports.cut.mode==='trial' ? await journal.recoverTrial!(run,ports.sites) : await journal.recoverApply!(run,ports.sites);
      const done={...await fleet.openRun(directory),outcome};
      await ports.report(done);
      return done;
    };
    let recovering=false;
    const abortChecked = new Set<string>(), unavailable = new Set<MachineId>();
    const restoreBeforePublication=ports.restoreBeforePublication ?? createRestoreBeforePublication({sites:ports.sites,preconditions:ports.preconditions});
    try {
      dispatch();
      for (; ;) {
        if (!journal) for (const site of run.targets) {
          const last = site.history.at(-1), failed = last?.restoreOf ? site.history.find(entry=>entry.intent.action===last.restoreOf) : last;
          if (site.abort || failed?.result?.kind !== "failed" || !["pause", "stop"].includes(failed.intent.step) || abortChecked.has(failed.intent.action)) continue;
          abortChecked.add(failed.intent.action);
          const event = await restoreBeforePublication(run, failed);
          const current=await openRun(directory);
          verified(current.specSha256===run.specSha256 && current.revision>=run.revision);
          run=current;
          if (event?.kind==="abort") run = await transition(directory, run.revision, event);
        }
        if (!journal || !active.size) {
          if (await canRecover() && ports.cut &&
              (run.outcome==='blocked' || run.next.includes('hold') || Date.now()>ports.cut.window.end ||
               ports.cut.mode==='trial' && journal!.trial(run).trial.events.some(e=>e.kind==='revoke-permits') ||
               ports.cut.mode==='apply' && journal!.progress(run).complete)) {
            recovering=true;return await recover();
          }
          const gate = ports.journal ? await migrationGate(run, ports) : undefined;
          if (gate === "trial-complete") {
            const targets = run.targets.map(t => ({ ...t, next: "restored" as const }));
            const done = { ...run, outcome: gate, targets, next: targets.map(t => t.next) } as const;
            await ports.report(done);
            return done;
          }
          if (gate === "again") {
            const next = await fleet.openRun(directory);
            verified(next.specSha256 === run.specSha256 && next.revision > run.revision);
            run = next;
            continue;
          }
          if (gate === null) break;
          const allowed = await ports.phases?.before(run);
          const eligible: typeof nextActions = (state, homes, now) => fleet.nextActions(state, homes, now).filter(a => allowedStep(state, a, gate));
          const before = run.revision;
          // Prepare independently before the intent. Never substitute null for a failed plan.
          const plans = new Map<string, string | null>();
          const deps = {
            ...fleet,
            async preconditions(state: FleetRun, now: number) {
              const proof = await ports.preconditions(state, now);
              if (state.revision === before) {
                const at = Date.now(), actions = eligible(state, proof.census.homes, at);
                await Promise.all(actions.map(async action => {
                  const { target, operationId } = action;
                  if (unavailable.has(target) || allowed && !allowed.has(target) || !current(state, proof, target, at)) return;
                  try { plans.set(operationId, await ports.sites.get(target)!.inputsSha256(state, action)); }
                  catch { unavailable.add(target); }
                }));
              }
              return proof;
            },
            nextActions: (state: FleetRun, homes: FleetRun["spec"]["homes"], now: number) =>
              ports.cut?.mode === "trial" && state.revision !== before ? [] :
                eligible(state, homes, now).filter(a => plans.has(a.operationId)),
            async inputsSha256(_state: FleetRun, action: Action) {
              if (!plans.has(action.operationId)) throw Error("unavailable");
              return plans.get(action.operationId)!;
            },
          };
          run = await advance(run, undefined, deps);
          dispatch(before);
        }
        if (!active.size) break;
        const result = await Promise.race(active.values());
        active.delete(result.target);
        if ("error" in result) throw result.error;
        const { event } = result;
        const entry = run.targets.find(s => s.target === result.target)!.history.at(-1)!;
        if (event.kind === "observe" && entry.result?.kind === "observe") continue;
        run = journal || event.kind === "unpublished" ? await fleet.transition(directory, run.revision, event) : await foldReceipt(run, event);
      }
      if (await canRecover()) {
        recovering=true;return await recover();
      }
      if (run.targets.every(t => ["done", "cancelled", "restored"].includes(t.next))) {
        if (journal) {
          authorized(ports.cut?.mode === "apply" && journal.progress(run).ready && run.targets.every(t => t.next === "done"));
          await journal.close(run, "completed");
          run = await fleet.openRun(directory);
        } else run = await closeRun(run, run.next.includes("cancelled") ? "cancelled" : run.next.includes("restored") ? "restored" : "completed");
      }
      await ports.report(run, [...unavailable]);
      return run;
    } catch (error) {
      if (error instanceof PlanDecisionPending || recovering || !journal || !ports.cut || active.size) throw error;
      run=await fleet.openRun(directory);
      if (!await canRecover()) throw error;
      return await recover();
    } finally {
      // Do not release the driver lock while another publication is still possible.
      await Promise.allSettled(active.values());
    }
  }, { timeoutMs: 0, reclaimReusedOwner: true });
}
