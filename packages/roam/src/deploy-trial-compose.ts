import {blockTrial,blockedTrial} from './deploy-owner';
import {persistRecoveryHold} from './deploy-recovery-hold';
import {bindConversion,type ConversionIO} from './deploy-ledger-conversion';
import {verifyDecision} from './deploy-apply-decision';
import {requireApplyState} from './fleet-migration';
import { drive } from './deploy-driver';
import { bindSitePorts, deploySite, type SiteAdapters, type SitePins } from './deploy-site';
import { preparationPlugin, type JournalTrialPorts } from './deploy-ledger-journal-bindings';
import { stageSite, checkedSiteStage } from './deploy-hub-stage';
import { enrollmentPolicy, quiesceOrder } from './deploy-hub-enrollment';
import type { StageMap } from './deploy-snapshot-map';
import { privateDirectory, publishEvidence } from './fleet-observe';
import { retainedRunCut } from './deploy-approve';
import type { RetireStepInputs, RetirementAuthority } from './deploy-retirement';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { localChildProbe, recoverOutcome, settleMigrationChild } from './deploy-action';
import { composeDriver, composeJournal, openDeployment, type ComposedSite, type JournalBindings, type OwnerDeployment } from './deploy-compose';
import { withMigrationRecord } from './deploy-ledger-grant';
import type {TrialPolicyIO} from './deploy-ledger-policy';
import type {TrialRestoreIO} from './deploy-ledger-restore';
import { productionApplyStopBindings, productionJournalBindings } from './deploy-ledger-production';
import { sessionDigest } from './deploy-preflight';
import { childProbe, snapshotInputs, snapshotSite } from './deploy-route';
import { withSnapshots } from './deploy-snapshot';
import type { TargetTrial } from './deploy-trial-worker';
import { artifactPath, canonicalJson, strictFleetJson, type Site } from './deploy-wire';
import { ChildPending,observeChild,type DriverJournal } from './fleet-driver-journal';
import { changedTrialSites, trialRestoreTargets, currentHead, revokeJournal, validMigrationSpec, type MigrationEvent, type MigrationJournal, type MigrationPorts, type MigrationSpec, type MigrationState, type Pin } from './fleet-migration';
import { privateBytes } from './fleet-observe';
import { buildLines, recordIO } from './fleet-record';

type Machine=Site['machine'];
const digest=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
function requireTrial(ok:unknown):asserts ok {if (!ok) throw Error('trial-composition-unavailable');}
export type TrialHeader={facts?:Record<Machine,import('./deploy-snapshot').SnapshotFacts>;spec:MigrationSpec;roster:Record<Machine,string>};

/** Inactive extraction precedes observation. Both settle without resending. */
export async function snapshotTrial(root:string,owner:OwnerDeployment,priorGenerations?:MigrationSpec['generations']):Promise<TrialHeader> {
  const {approval,release,retained,pins}=owner,run=approval.attempt,hub=approval.hub;
  requireTrial(retained && (retained.cut.mode==='trial' || owner.apply?.migration.mode==='apply') && retained.cut.attempt===run && retained.cut.approval===digest(approval));
  const {cut}=retained, machines=retained.scope.cohort.map(row=>row.id), directory=join(root,'roam/deploy/runs',run);
  const {pin:cutPin}=strictFleetJson(privateBytes(join(directory,'cut-pin.json'),1048576)) as {pin:MigrationSpec['cutPin']};
  const stages:StageMap={},generations:Record<Machine,number>={};
  for (const machine of machines) {
    const intent=join(directory,`stage-${machine}.json`);
    const staged=await stageSite(root,owner,machine,lstatSync(intent,{throwIfNoEntry:false})?'settle':'start');
    stages[machine]=staged.ref;
  }
  for (const machine of machines) {
    const intent=join(directory,`snapshot-${machine}.json`);
    if (!lstatSync(intent,{throwIfNoEntry:false})) await snapshotSite(root,run,machine,'start');
  }
  const {facts,snapshots}=await snapshotInputs(root,run);
  const roster:Record<Machine,string>={},settings:Record<Machine,string>={};
  for (const m of machines) {
    if(!facts[m] || !snapshots[m]) throw Error('snapshot-missing');
    const checked=await checkedSiteStage(root,owner,m,facts[m]);
    if(digest(stages[m])!==digest(checked.ref)) throw Error('snapshot-readiness');
    if(priorGenerations && priorGenerations[m]!==checked.generation) throw Error('snapshot-priorGeneration');
    generations[m]=checked.generation;
    if(!Array.isArray(facts[m].homes) || !facts[m].homes.every(h=>h.machine===m)) throw Error('snapshot-sessions');
    roster[m]=facts[m].rosterSha256;
    settings[m]=facts[m].settingsSha256;
  }
  const homes=machines.flatMap(m=>facts[m].homes);
  if(!homes.some(h=>h.machine===hub && h.role==='controller' && h.sessionId===approval.controller)) throw Error('snapshot-owner');
  const {schema,archiveSha256,releaseSha256,readyAt}=release;
  const base=withSnapshots({version:3,retirement:1,run,hub,cut,cutPin,generations,stages,homes,machines,settings,...pins,
    build:buildLines(release.build),schema,archiveSha256,releaseSha256,readyAt,runtime:'node',drainBudgetMs:120000,
    scopeSha256:cut.scope,authoritySha256:cut.approval,rosterSha256:digest(roster)},snapshots);
  // Replaying an older seal must not change any action IDs or prior stop order.
  const file=join(directory,'spec.json');
  const prior=lstatSync(file,{throwIfNoEntry:false}) && (await recordIO.readBounded(file)).equals(Buffer.from(canonicalJson(base)));
  const spec=prior?base:{...base,quiesceFirst:quiesceOrder(enrollmentPolicy(root,hub,retained),machines)};
  requireTrial(validMigrationSpec(spec));
  return {spec,roster,facts};
}

export type ApplyAdmission=NonNullable<MigrationPorts['beforeIntent']>;
export type TrialCompositionIO=Pick<JournalBindings,'verify'|'check'|'cold'|'observe'|'plan'> & {
  applyAdmission?:ApplyAdmission;
  retirement:NonNullable<MigrationPorts['retirement']>;
  wrap?(member:ComposedSite):ComposedSite;
  localChildProbe?:import('./deploy-route').LocalChildProbe;
  original?(machine:Machine):ComposedSite;
  stopProof(state:MigrationState,machine:Machine,role:'permit'|'cold'):Promise<Extract<MigrationEvent,{kind:'proof'}>>;
  confirmedRevocations:NonNullable<MigrationPorts['confirmedRevocations']>;
  target(state:MigrationState,member:ComposedSite):Promise<TargetTrial>;
};
export async function recoverIncompleteManagers(state:MigrationState,target:(machine:Machine)=>Promise<Pick<TargetTrial,'recoverManager'>>,settled:boolean):Promise<void>{
  for(const row of state.targets){
    const pause=row.history.findLast(entry=>entry.intent.step==='pause');
    if(!pause || pause.result?.kind==='success')continue;
    const site=await target(row.target);
    if(!site.recoverManager)throw Error('manager-recovery-unavailable');
    const result=await site.recoverManager();
    if(result==='recovered')throw Error('pause-recovery-incomplete');
    if(settled && result==='pending')throw Error('manager-recovery-pending');
  }
}
export type ComposedTrial={record:MigrationJournal;journal:DriverJournal;ports:MigrationPorts;recoverManagers(state:MigrationState,settled?:boolean):Promise<void>};
export function composeTrial(header:TrialHeader,members:ReadonlyMap<Machine,ComposedSite>,io:TrialCompositionIO):ComposedTrial {
  const {spec,roster}=structuredClone(header),hub=members.get(spec.hub);
  requireTrial(hub && (spec.cut.mode==='trial' || typeof io.applyAdmission==='function') && spec.snapshots && spec.retirement===1 && io.retirement && digest(roster)===spec.rosterSha256);
  if ([io.verify,io.confirmedRevocations,io.stopProof,io.target,io.check,io.cold,io.observe,io.plan,
       io.retirement.scope,io.retirement.read].some(port=>typeof port!=='function')) throw Error('trial-evidence-unavailable');
  const directory=join(hub.ctx.site.runDir,spec.run);
  let record!:MigrationJournal,ports!:MigrationPorts,read!:(pin:Pin)=>Promise<Buffer>;
  const target=(state:MigrationState,m:Machine)=>{
    const member=members.get(m);
    requireTrial(member && member.ctx.site.machine===m && state.specSha256===digest(spec));
    return io.target(state,member);
  };
  const recoverManagers=(state:MigrationState,settled=false)=>recoverIncompleteManagers(state,m=>target(state,m),settled);
  const revoke=async(m:Machine,state:MigrationState)=>(await target(state,m)).revoke();
  const denied=async():Promise<never>=>{throw Error('trial-restore-read-only');};
  const base:Omit<MigrationPorts,'beforeIntent'>={verify:io.verify,retirement:io.retirement,confirmedRevocations:io.confirmedRevocations,
    actionId:(parent,machine,verb,inputSha256,ordinal)=>digest({parent,machine,verb,inputSha256,ordinal})};
  const policy:TrialPolicyIO={
    current:()=>currentHead(record),now:async()=>Date.now(),revoke,revokeJournal:state=>revokeJournal(record,state),
    refresh:async(state,pin)=>(await target(state,pin.machine)).refresh(pin),
  };
  const restore:TrialRestoreIO={
    async driver(state,parent) {
      requireTrial(state.outcome==='active');
      const run={...state,outcome:'active' as const};
      return {run,cut:spec.cut,sites:changedTrialSites(state),check:()=>io.check(run,parent),read:(machine,ref)=>read({machine,ref}),
        effect:denied,transfer:denied,inputs:denied,cold:denied,hubAct:denied,observe:denied};
    },
    async roster(state) {
      await recoverManagers(state,true);
      const affected=changedTrialSites(state);
      const rows=await Promise.all(affected.map(async m=>{
        const sessions=await (await target(state,m)).roster();
        requireTrial(sessions.every(row=>row.home.machine===m) && sessionDigest(sessions)===roster[m]);
        return sessions;
      }));
      const sessions=rows.flat();
      return spec.homes.filter(home=>affected.includes(home.machine)).map(home=>{
        const row=sessions.find(s=>s.home.sessionId===home.sessionId);
        requireTrial(row && canonicalJson(row.home)===canonicalJson(home));
        return row;
      });
    },
    read:(machine,ref)=>read({machine,ref}),
    settle:async(state,root)=>(await target(state,root.intent.target)).settle(root),
    dispatch:async(state,root,op)=>(await target(state,root.intent.target)).dispatch(root,op),
    attest:async(state,root,receipt)=>(await target(state,root.intent.target)).attest(root,receipt,await read({machine:spec.hub,ref:receipt})),
  };
  const beforeIntent:ApplyAdmission=async(state,event,at)=>{
    requireApplyState(state);
    const admission=io.applyAdmission;
    if (!admission || state.outcome!=='active' || state.events.some(e=>e.kind==='revoke-permits') ||
        event.kind==='begin' && event.step==='restore') return false;
    const check=async()=>{
      const head=await currentHead(record),now=Date.now();
      requireTrial(!head.revoked && head.specSha256===state.specSha256 && head.revision===state.revision &&
        now>=at && now<spec.cut.window.end && await admission(state,event,at)===true);
    };
    const intent=event.kind==='child' && event.first || state.applyIntent;
    if (intent) verifyDecision(state,intent.plan,intent.answer);
    await check();return true;
  };
  const bindings=spec.cut.mode==='trial'?productionJournalBindings(base,policy,restore):
    productionApplyStopBindings({...base,beforeIntent},policy,restore);
  const journal=composeJournal(spec,members,{...io,...bindings.ports,restore:bindings.restore,
    async revoke(state) {
      const attempts=await Promise.allSettled(trialRestoreTargets(state).map(m=>revoke(m,state)));
      requireTrial(attempts.every(a=>a.status==='fulfilled'));
    },
    async settleChild(approved,child,q,route,ctx) {
      const raw=strictFleetJson(await recordIO.readBounded(join(directory,'fleet.json'),8*1024*1024));
      return withMigrationRecord(raw,approved,ports,async state=>{
        requireTrial(state.outcome==='active' && state.children.some(c=>canonicalJson(c)===canonicalJson(child)));
        if (!(route??ctx.local)?.readReceipt) throw Error('child-port-unavailable');
        const run={...state,directory,outcome:'active' as const};
        const probe=childProbe(io.original?.(q.target).route??route,hub.ctx.site.root,io.localChildProbe??localChildProbe);
        let sample=await settleMigrationChild(run,q,route,ctx,io.retirement,probe);
        if (sample.kind==='orphan') {
          sample=await recoverOutcome(run,q,ctx,{route,probe,retirement:io.retirement});
        }
        requireTrial((await currentHead(record)).revision===state.revision);
        const deadline=Math.min(child.intentAt+120000,approved.cut.window.end);
        const result=await observeChild(q.action,async()=>sample,Date.now(),deadline);
        if (!result) throw new ChildPending(q.action,deadline);
        return result;
      });
    },
  },(locked,policy,transport)=>{record=locked;ports=policy;read=transport.read;});
  journal.stopProofs=async run=>{
    let state=await record.read();
    requireTrial(state.revision===run.revision && state.specSha256===run.specSha256);
    if (state.roots.length || state.events.some(e=>e.kind==='revoke-permits')) return false;
    const stopped=spec.homes.every(h=>state.targets.some(t=>t.target===h.machine && t.history.some(e=>
      e.intent.step==='stop' && e.intent.session===h.sessionId && e.result?.kind==='success')));
    for (const role of ['permit','cold'] as const) {
      if (role==='cold' && !stopped) break;
      for (const m of spec.machines) {
        const issued=role==='permit' && state.events.some(e=>e.kind==='permit' && e.pin.machine===m);
        const now=Date.now(),threshold=issued?Math.min(now+15000,spec.cut.window.end):now;
        let pin=state.proofs.findLast(p=>p.kind===role && p.pin.machine===m && p.expiresAt>=threshold)?.pin;
        if (!pin) {
          const proof=await io.stopProof(state,m,role);
          requireTrial(proof.kind==='proof' && proof.role===role && proof.pin.machine===m && proof.expiresAt>=Date.now());
          state=await record.append(state.revision,proof);
          pin=proof.pin;
        }
        if (role==='permit' && !issued) state=await record.append(state.revision,{kind:'permit',pin});
      }
    }
    return state.revision>run.revision;
  };
  return {record,journal,ports,recoverManagers};
}

type ApprovedFiles=(machine:Machine,approved:import('./deploy-cut-approval').RetireScope)=>Promise<{expect:Buffer;protect:Buffer}>;

/** Files have distinct producer slots because a remote put reserves the whole slot. */
export function bindRetirement(owner:OwnerDeployment,files:ApprovedFiles):{authority:RetirementAuthority;inputs:(machine:Machine)=>Promise<RetireStepInputs>} {
  const {approval,sites}=owner,hub=sites.get(approval.hub)!.ctx.site,run=approval.attempt;
  const scope=()=>retainedRunCut(hub.root,approval).scope;
  function local(machine:Machine) {
    requireTrial(sites.has(machine));
    return machine===hub.machine ? hub : {...hub,runDir:join(hub.runDir,run,'replicas',machine)};
  }
  const authority:RetirementAuthority={scope,read(spec,machine,{from,artifact}) {
    requireTrial(from.run===run && spec.run===run && artifact.bytes<=4*1024*1024);
    const data=privateBytes(artifactPath(local(machine),run,from.action,from.slot,artifact.name),artifact.bytes);
    requireTrial(data.length===artifact.bytes && createHash('sha256').update(data).digest('hex')===artifact.sha256);
    return data;
  }};
  return {authority,async inputs(machine) {
    const member=sites.get(machine),approved=scope().retire?.[machine];
    requireTrial(member);
    if (!approved) return null;
    const upload=(name:string,sha256:string,data:Buffer)=>uploadRetirement(hub,machine,member.route,run,name,sha256,data);
    const data=await files(machine,approved);
    return {expect:await upload('expect.json',approved.expectSha256,data.expect),
      protect:await upload('protect.txt',approved.protectSha256,data.protect)};
  }};
}

export async function uploadRetirement(hub:Site,machine:Machine,route:Pick<import('./deploy-route').DeployRoute,'transfer'>|null,
  run:string,name:string,sha256:string,data:Buffer):Promise<Pin['ref']> {
  const limit=4*1024*1024;
  requireTrial(data.length<=limit && createHash('sha256').update(data).digest('hex')===sha256 && !!route===(machine!==hub.machine));
  const artifact={name,sha256,bytes:data.length},first=digest({run,machine,artifact});
  const site=machine===hub.machine?hub:{...hub,runDir:join(hub.runDir,run,'replicas',machine)};
  let sent=0;
  for (let attempt=0;sent<2;attempt++) {
    const action=attempt===0?first:digest({first,attempt});
    const path=artifactPath(site,run,action,'in',name);
    let dir=hub.runDir;
    for (const part of path.slice(dir.length+1).split('/').slice(0,-1)) {dir=join(dir,part);privateDirectory(dir);}
    const prior=lstatSync(path,{throwIfNoEntry:false});
    if (!prior) publishEvidence(path,data);
    requireTrial(privateBytes(path,data.length).equals(data));
    if (route) {
      if (!prior) {
        sent++;
        try {await route.transfer('put',run,action,'in',artifact,path,limit);} catch { /* Settle the exact remote bytes below. */ }
      }
      const copy=join(dir,`read-${randomUUID()}`);
      try {
        await route.transfer('get',run,action,'in',artifact,copy,limit);
        if (!privateBytes(copy,data.length).equals(data)) continue;
      } catch {continue;}
    }
    return {artifact,from:{run,action,slot:'in'}};
  }
  throw Error('retirement-upload-unverified');
}

export async function holdRecoveryFailure<T>(record:Pick<MigrationJournal,'read'>,work:()=>Promise<T>):Promise<T>{
  try {return await work();}
  catch(error){persistRecoveryHold(await record.read(),error);throw error;}
}

export type TrialOwnerIO={
  apply?:boolean;
  retirementFiles:ApprovedFiles;
  bindings(owner:OwnerDeployment,header:TrialHeader):Promise<Omit<TrialCompositionIO,'retirement'>>;
  pipeline(owner:OwnerDeployment,trial:ComposedTrial & TrialHeader):Promise<{
    services:Parameters<typeof composeDriver>[2];plugin:JournalTrialPorts;conversion?:ConversionIO;
    site(member:ComposedSite):{pins:SitePins;adapters:SiteAdapters};
  }>;
};
/** Called only from the bound owner. Physical adapters are not CLI arguments. */
export async function driveTrial(root:string,run:string,directory:string,io:TrialOwnerIO,mode:'trial'|'apply'='trial'):Promise<void> {
  requireTrial(directory===join(root,'roam/deploy/runs',run) && io?.bindings);
  const owner=await openDeployment(root,run);
  requireTrial(owner.retained?.cut.mode===mode && (mode==='trial' || owner.apply && io.apply));
  if(mode==='trial' && await blockedTrial(root,run,owner.approval)) return;
  const retirement=bindRetirement(owner,io.retirementFiles);
  let header:TrialHeader,bindings:Awaited<ReturnType<TrialOwnerIO['bindings']>>;
  try {
    header=await snapshotTrial(root,owner);
    bindings=await io.bindings(owner,header);
  } catch(error) {
    return blockTrial(root,owner.approval,error);
  }
  const members=new Map([...owner.sites].map(([machine,site])=>[machine,bindings.wrap?.(site)??site]));
  const trial=composeTrial(header,members,{...bindings,retirement:retirement.authority});
  await trial.record.open();
  return holdRecoveryFailure(trial.record,async()=>{
    const {journal}=trial,initial=await journal.fleet.openRun(directory);
    await trial.recoverManagers(await trial.record.read());
    const {services,plugin,site,conversion}=await io.pipeline(owner,{...trial,...header});
    const cut=header.spec.cut;
    const preparation={...plugin.preparation,retirement:retirement.inputs};
    const base=preparationPlugin({...plugin,preparation},mode);
    if(mode==='apply' && !conversion)throw Error('apply-bindings-missing');
    const migration=mode==='apply'?bindConversion(root,owner,members,trial.record,journal,base,conversion!):base;
    const ports=composeDriver(initial,members,services,member=>{
      const {pins,adapters}=site(member);
      requireTrial(pins.priorGeneration+2===header.spec.generations[member.ctx.site.machine]);
      return deploySite(initial,member,{...pins,preflight:{...pins.preflight,roster:header.roster}},bindSitePorts({...adapters,cut}));
    },{journal,cut,migration});
    const result=await drive(directory,ports);
    if (mode==='apply'?result.outcome!=='completed' && result.outcome!=='apply-restored':result.outcome!=='trial-complete' && result.outcome!=='trial-restored') throw Error('trial-incomplete');
  });
}
