import { createHash } from "node:crypto";
import type { MachineId } from "@spider/db-core/roam/types";
import type { SettleContext } from "./deploy-action";
import type { RestarterCheck } from "./deploy-inhibit";
import type { CensusResult } from "./deploy-roster";
import type { DeployRoute } from "./deploy-route";
import { canonicalJson } from "./deploy-wire";
import type { Digest, FleetRun } from "./fleet-record";
import { migrationJournal, type ChildRequest, type ChildVerb, type MigrationEvent, type MigrationJournal, type MigrationState, type Pin, type MigrationSpec, type MigrationPorts } from "./fleet-migration";

type Site = {ctx:SettleContext;route:DeployRoute|null};
type Cold = {census:CensusResult;restarters:RestarterCheck};
type DriverChild = ChildRequest;
type Saved = MigrationState["children"][number];
type Proof = Extract<MigrationEvent,{kind:"proof"}>;
type Result = Extract<MigrationEvent,{kind:"result"}>;

// Physical operations are supplied by the authenticated site and transport bindings.
// Restore reconciles the saved roots, returning independent proofs only for missing sites.
export type DriverEffects = {
  check(run:FleetRun,parent:Digest):Promise<void>;
  read(pin:Pin):Promise<Buffer>;
  revoke(state:MigrationState):Promise<void>;
  restore(state:MigrationState,plan:Pin,parent:Digest):Promise<readonly Proof[]>;
  plan(state:MigrationState,plan:Pin):Promise<Proof>;
  copy(source:Pin,to:MachineId,parent:Digest):Promise<Pin>;
  inputs(parent:Digest,target:MachineId,verb:ChildVerb,bytes:Buffer):Promise<Pin>;
  cold(parent:Digest,site:Site,nonce:string):Promise<{cold:Cold;proof:Proof}>;
  observe(parent:Digest,source:Pin,nonce:string,site:Site):Promise<Pin>;
  dispatch(child:Saved,site:Site):Promise<void>;
  settle(child:Saved,route:DeployRoute|null,ctx:SettleContext):Promise<Result>;
};
export type DriverJournal = Pick<MigrationJournal,"retirement"|"fleet"|"progress"|"stopped"|"trial"|"begin"|"finish"|"close"|"firstApply"|"pending"|"producers"> &
  Pick<DriverEffects,"check"|"read"|"copy"|"inputs"|"observe"> & {
    stopProofs?(run:FleetRun):Promise<boolean>;
    cold(parent:Digest,site:Site,nonce:string):Promise<Cold & {writers:Pin["ref"]}>;
    restore(run:FleetRun,plan:Pin,parent:Digest):Promise<readonly Pin[]>;
    intent(child:DriverChild):Promise<{action:Digest;fresh:boolean;ordinal:number}>;
    dispatch(child:DriverChild,action:Digest,site:Site):Promise<void>;
    settle(child:DriverChild,action:Digest,route:DeployRoute|null,ctx:SettleContext):Promise<Pin>;
  };

export function bindMigrationJournal(directory:string,approved:MigrationSpec,ports:MigrationPorts,effects:DriverEffects):DriverJournal {
  return driverJournal(migrationJournal(directory,approved,ports),effects);
}

function check(ok:unknown):asserts ok { if (!ok) throw Error("evidence-conflict"); }
const same = (a:unknown,b:unknown) => canonicalJson(a)===canonicalJson(b);
const slot = (nonce:string) => `observe-${nonce.replaceAll("-","")}`;

export function driverJournal(record:MigrationJournal,effects:DriverEffects):DriverJournal {
  // A dispatch right exists only in the invocation that durably added the intent.
  const fresh = new Set<Digest>();
  // A hook can ask for the same document before it replays an already consumed grant.
  // Only expose an actual recorded binding; never publish another reservation on that path.
  const selected = new Map<string,{verb:ChildVerb;pin:Pin}>();
  const key = (parent:Digest,target:MachineId) => `${parent}:${target}`;
  const pending = (parent:Digest,target:MachineId) => record.pending(parent,target) ?? selected.get(key(parent,target)) ?? null;
  async function saved(child:DriverChild,action:Digest) {
    const expected = child, state = await record.read();
    const c = state.children.find(c=>c.action===action);
    check(c && c.parent===expected.parent && c.step===expected.step && c.verb===expected.verb && c.sample===expected.sample &&
      c.target===expected.target && c.inputsSha256===expected.inputsSha256 && same(c.input,expected.input));
    return {state,c};
  }
  return {
    retirement:record.retirement,fleet:record.fleet,progress:record.progress,stopped:record.stopped,trial:record.trial,close:record.close,firstApply:record.firstApply,
    pending,producers:record.producers,
    check:(run,parent)=>effects.check(run,parent),read:pin=>effects.read(pin),
    async begin(run,phase) {
      if (phase==="restore") {
        const state = await record.read();
        check(state.spec.cut.mode==="trial" && state.progress.plan && state.specSha256===run.specSha256);
        if (!state.events.some(e=>e.kind==="revoke-permits")) {
          await effects.revoke(state);
          await record.append(state.revision,{kind:"revoke-permits"});
        }
      }
      return record.begin(run,phase);
    },
    async finish(parent,phase,plan) {
      const state = await record.read();
      if (phase==="restore") {
        check(state.progress.restored && state.roots.some(r=>r.intent.step==="restore" && r.intent.action===parent && r.intent.target===state.spec.hub));
        return;
      }
      if (phase==="prepare" && plan && !state.proofs.some(p=>p.kind==="plan" && same(p.pin,plan))) {
        const proof = await effects.plan(state,plan);
        check(proof.role==="plan" && same(proof.pin,plan));
        await record.append(state.revision,proof);
      }
      await record.finish(parent,phase,plan);
    },
    async restore(run,plan,parent) {
      let state = await record.read();
      check(state.specSha256===run.specSha256 && same(plan,state.progress.plan) && state.spec.cut.mode==="trial" &&
        state.roots.some(r=>r.intent.action===parent && r.intent.step==="restore" && r.intent.target===state.spec.hub));
      for (const m of state.spec.machines) await record.begin(run,"restore",m);
      state=await record.read();
      const missing = state.roots.filter(r=>r.intent.step==="restore" && !r.result);
      const needsProof = missing.some(r=>!state.proofs.some(p=>p.kind==="restored" && p.pin.ref.from.action===r.intent.action));
      if (needsProof) {
        for (const proof of await effects.restore(state,plan,parent)) {
          check(proof.role==="restored");
          state=await record.append(state.revision,proof);
        }
      }
      for (const root of missing) {
        const proof = state.proofs.findLast(p=>p.kind==="restored" && p.pin.ref.from.action===root.intent.action);
        check(proof);
        await record.finish(root.intent.action,"restore",proof.pin);
      }
      state=await record.read();
      check(state.progress.restored);
      return state.events.flatMap(e=>e.kind==="restored"?[e.pin]:[]);
    },
    async inputs(parent,target,verb,bytes) {
      const state = await record.read(), digest = createHash("sha256").update(bytes).digest("hex");
      const prior = pending(parent,target);
      check(!prior || prior.verb===verb);
      const saved = state.children.find(c=>c.parent===parent && c.target===target && c.verb===verb && c.document && c.inputsSha256===digest);
      if (!prior && saved?.document) {
        check(saved.document.ref.artifact.bytes===bytes.length);
        selected.set(key(parent,target),{verb,pin:saved.document});
        return saved.document;
      }
      const pin = prior?.pin ?? await effects.inputs(parent,target,verb,bytes);
      check(pin.machine===target && pin.ref.artifact.sha256===digest && pin.ref.artifact.bytes===bytes.length);
      if (!prior) await record.append(state.revision,{kind:"inputs",parent,verb,pin});
      return pin;
    },
    async copy(source,to,parent) {
      const state = await record.read();
      const saved = state.transfers.find(t=>t.parent===parent && t.pin.machine===to && same(t.source,source));
      if (saved) return saved.pin;
      check(state.producers.some(p=>same(p,source)) && state.spec.machines.includes(to));
      const pin = await effects.copy(source,to,parent);
      check(pin.machine===to);
      await record.append(state.revision,{kind:"transfer",parent,source,pin});
      return pin;
    },
    async observe(parent,source,nonce,site) {
      const state = await record.read();
      const pin = await effects.observe(parent,source,nonce,site);
      check(pin.ref.from.slot===slot(nonce));
      await record.append(state.revision,{kind:"observation",parent,source,pin});
      return pin;
    },
    async cold(parent,site,nonce) {
      const state = await record.read();
      const {cold,proof} = await effects.cold(parent,site,nonce);
      check(proof.role==="cold" && proof.pin.machine===site.ctx.site.machine && proof.observation.from.slot===slot(nonce) &&
        same(proof.observation.artifact,cold.census.writers));
      await record.append(state.revision,proof);
      return {...cold,writers:proof.observation};
    },
    async intent(child) {
      const id = key(child.parent,child.target), prior = selected.get(id);
      if (prior) check(prior.verb===child.verb && prior.pin.ref.artifact.sha256===child.inputsSha256);
      const grant = await record.intent(child);
      selected.delete(id);
      if (grant.fresh) fresh.add(grant.action);
      return grant;
    },
    async dispatch(child,action,site) {
      check(fresh.delete(action));
      const {state,c} = await saved(child,action);
      check(state.outcome==="active" && !c.result && site.ctx.site.machine===c.target);
      await effects.dispatch(c,site);
    },
    async settle(child,action,route,ctx) {
      fresh.delete(action);
      const {state,c} = await saved(child,action);
      check(ctx.site.machine===c.target);
      const result = c.result ?? await effects.settle(c,route,ctx);
      check(result.action===action);
      if (!c.result) await record.append(state.revision,result);
      check(result.outcome==="success");
      return result.pin;
    },
  };
}
