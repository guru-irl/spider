import {siteWrites} from './deploy-ledger-write-worker';
import {repeatWorker} from './deploy-ledger-repeat-journal';
import {verifyAnswer} from './deploy-apply-decision';
import { requireDeliveryInputs } from './deploy-trial-authority';
import { cleanupStage, requireColdBeforeBackup } from './deploy-site';
import { childProvider, readInputs, type execute } from './deploy-action';
import { withMigrationRecord, pendingChild } from './deploy-ledger-grant';
import { ledgerSources, type LedgerSources } from './deploy-ledger-managers';
import { bindPreparationPorts, parsePreparationInputs, preparationProviders, type PreparationJoinPorts, type SettlementBinding } from './deploy-ledger-prepare';
import { productionWriterExclusion } from './deploy-ledger-production';
import { attestTrialRoot, executeTrialActor, type TrialActorIO, type TrialRestoreIO, type RestoreOperation } from './deploy-ledger-restore';
import { loaderProofFor } from './deploy-loader-capability';
import { captureApplyStage, captureTrialStage, journalWriterEnrollment, readApplyRoster, readTrialRoster, refreshSitePermit, revokeSitePermits, type SiteFenceIO, type WriterEnrollment } from './deploy-ledger-site-evidence';
import { createPreflightProvider, sessionDigest, type TrialInspection } from './deploy-preflight';
import { retirementProvider, type RetirementProviderPorts } from './deploy-retirement';
import { readSiteSnapshot } from './deploy-snapshot';
import { createHash } from 'node:crypto';
import { canonicalJson, type Provider, type Request, type Session, type Site, type Verb } from './deploy-wire';
import type { ScopeDocument } from './deploy-cut-approval';
import { applyRestoreSettled, requireApplyState, requireApplyFence, requireApplyUnlatched, trialView, type MigrationPorts, type MigrationSpec, type MigrationState, type Pin } from './fleet-migration';

export function bindRetirementWriterExclusion(site:Site,early:Pick<NonNullable<SettlementBinding['early']>,'exclusion'>|undefined):RetirementProviderPorts['exclusion'] {
  return async (target,q)=>{
    const seal=canonicalJson({site,target,q});
    if (!early || canonicalJson(site)!==canonicalJson(target) || q.target!==site.machine || q.verb!=='catalog:retire') throw Error('trial-writer-exclusion-missing');
    await early.exclusion(site,q,[]);
    if (canonicalJson({site,target,q})!==seal) throw Error('trial-writer-exclusion-drift');
  };
}

type Root=MigrationState['roots'][number];
type Ref=Pin['ref'];
export type TargetTrial = {
  refresh(pin:Pin):Promise<Pin>;
  revoke():Promise<void>;
  roster():readonly Session[] | Promise<readonly Session[]>;
  settle(root:Root):ReturnType<TrialRestoreIO['settle']>;
  dispatch(root:Root,operation:RestoreOperation):Promise<Pin>;
  attest(root:Root,receipt:Ref,data:Buffer):ReturnType<TrialRestoreIO['attest']>;
};

/** Installed locally by the enrolled route, never deserialized from a job request. */
export type TrialWorkerIO = {
  apply?:{phases:ReadonlyMap<Verb,Provider>;document<T>(name:string):T};
  sources:LedgerSources;
  scope:ScopeDocument;
  current(site:Site):Promise<MigrationState>;
  roots:readonly string[];
  authority:Parameters<typeof journalWriterEnrollment>[1];
  fence:Omit<SiteFenceIO,'enrollment'>;
  inspect:TrialInspection;
  completeStage(q:Request):Promise<Pin['ref']['artifact']>;
  enrolled:readonly Session[];
  preparation:Omit<PreparationJoinPorts,'settlement'> & {settlement:Pick<PreparationJoinPorts['settlement'],'deps'|'early'>};
  pins:Record<'pin:backup-a'|'pin:backup-b',Provider>;
  actor:TrialActorIO;
  settle:TrialRestoreIO['settle'];
  // The physical launcher must create the exclusive slot and started record before calling the actor.
  launch(root:Root,operation:Exclude<RestoreOperation,{step:'verify'}>,actor:(q:Request)=>ReturnType<typeof execute>):Promise<Pin>;
  observe(root:Root,launches:readonly Pin[]):Promise<Pin>;
  readFresh(pin:Pin):Promise<Buffer|null>;
};
export type WorkerTrial = TargetTrial & {providers():ReadonlyMap<Verb,Provider>};
export type TrialGrant = {raw:unknown;approved:MigrationSpec;ports:MigrationPorts;io:TrialWorkerIO};

function inspectionProviders(state:MigrationState,site:Site,route:TrialWorkerIO['sources']['route'],io:TrialWorkerIO,
    fence:SiteFenceIO,enrollment:WriterEnrollment,snapshot:ReturnType<typeof readSiteSnapshot>,current:()=>Promise<MigrationState>,mode:'trial'|'apply') {
  const {spec}=state,m=site.machine;
  const preflight=createPreflightProvider(async (_,q,inputs)=>{
    const entry=state.targets.find(t=>t.target===m)?.history.at(-1);
    if (!entry || entry.intent.action!==q.action || entry.intent.step!==q.step || q.parent!==q.run ||
        entry.ordinal!==q.ordinal || entry.revision!==q.revision || entry.intentAt!==q.intentAt ||
        entry.inputsSha256!==q.inputsSha256 || (q.role==='act'?entry.nonce!==q.nonce:entry.nonce===q.nonce) ||
        entry.result && entry.result.kind!=='observe') throw Error('trial-inspection-grant-missing');
    if (canonicalJson(route)!==canonicalJson(inputs.route) || inputs.roster[m]!==snapshot.rosterSha256 ||
        snapshot.settingsSha256!==spec.settings[m] || sessionDigest(io.enrolled)!==snapshot.rosterSha256) throw Error('trial-snapshot-drift');
    if(mode==='apply')await current();
    const artifacts=await io.inspect(site,q,inputs);
    if(mode==='apply')await current();
    if (q.step!=='stage' || q.role!=='act') return artifacts;
    const capture=mode==='trial'?captureTrialStage:captureApplyStage;
    const captured=await capture(state,site,route,{run:q.run,action:q.action,slot:'act'},io.enrolled,fence.basis,enrollment,await fence.readLegacyTree?.());
    if(mode==='apply')await current();
    return [...artifacts,captured.roster,captured.external,captured.writers];
  },snapshot.installed?.legacy?snapshot.installed.treeSha256:undefined);
  const stage:Provider={...preflight,async act(target,q){
    const result=await preflight.act(target,q);
    if(!io.completeStage)throw Error('trial-capability-unavailable');
    await current();
    const capability=await io.completeStage(q);
    await current();
    cleanupStage(site,q.run);
    return {...result,artifacts:[...result.artifacts??[],capability]};
  }};
  return {preflight,stage};
}

export function withTrialWorker<T>(local:Site,grant:TrialGrant,work:(worker:WorkerTrial)=>Promise<T>):Promise<T> {
  return withMigrationRecord(grant.raw,grant.approved,grant.ports,async state=>{
    if (state.spec.cut.mode==='trial') trialView(state);else requireApplyState(state);
    const {io}=grant, {spec}=state, site={...local,[ledgerSources]:io.sources}, route=io.sources.route;
    const m=site.machine;
    if (state.outcome!=='active' || spec.retirement!==1 || !spec.snapshots || spec.cut.mode==='apply' && !io.apply ||
        createHash('sha256').update(canonicalJson(io.scope)).digest('hex')!==spec.cut.scope ||
        !io.scope.cohort.some(row=>row.id===m && row.core===route.coreId) || (site.role==='hub')!==(spec.hub===m))
      throw Error('trial-worker-unavailable');
    const snapshot=readSiteSnapshot(site,spec.snapshots[m],spec.cutPin.sha256,spec.workers[m]);
    const enrollment=journalWriterEnrollment(io.roots,io.authority,spec.cut.mode), fence=Object.assign(Object.create(io.fence) as SiteFenceIO,{enrollment});
    async function current() {
      const head=await io.current(site);
      if (spec.cut.mode==='trial') trialView(head);else requireApplyState(head);
      if (head.specSha256!==state.specSha256 || head.revision!==state.revision || head.outcome!=='active') throw Error('trial-journal-stale');
      return head;
    }
    function rootFor(root:Root) {
      if (spec.cut.mode!=='trial') throw Error('apply-forward-only');
      const saved=state.roots.find(r=>r.intent.target===m && r.intent.step==='restore');
      if (!saved || canonicalJson(saved)!==canonicalJson(root)) throw Error('trial-root-mismatch');
      return saved;
    }
    await current();
    return work({
      async refresh(pin){return refreshSitePermit(await current(),site,route,fence,pin);},
      async revoke(){return revokeSitePermits(await current(),site);},
      async roster(){return readTrialRoster(await current(),site).roster.sessions;},
      settle:root=>io.settle(state,rootFor(root)),
      dispatch(root,op) {
        const saved=rootFor(root);
        if (op.step==='verify') return io.observe(saved,op.launches);
        return io.launch(saved,op,async q=>{
          await current();
          if (q.step!==op.step || q.session!==(op.step==='restart'?op.row.home.sessionId:undefined)) throw Error('trial-operation-mismatch');
          return executeTrialActor(state,site,route,q,io.actor);
        });
      },
      attest(root,receipt,data) {
        const saved=rootFor(root);
        return attestTrialRoot({site,action:saved.intent.action,receipt,data,run:spec.run,specSha256:state.specSha256,
          cut:spec.cut,generation:saved.generation,expiresAt:Date.now()+120000},pin=>io.readFresh(pin));
      },
      providers() {
        const {preflight,stage}=inspectionProviders(state,site,route,io,fence,enrollment,snapshot,current,'trial');
        const trialFenceProviders=loaderProofFor(site.machine)?.trial;
        if (!trialFenceProviders) throw Error('trial-loader-provider-missing');
        const fenced=(step:'pause'|'stop'):Provider=>({
          act:(_,q)=>trialFenceProviders(state,site,route,fence)[step].act(site,q),
          observe:(_,q,nonce)=>trialFenceProviders(state,site,route,fence)[step].observe(site,q,nonce),
        });
        function guarded(verb:Verb,provider:Provider):Provider {
          async function check(target:Site,q:Request){
            if (canonicalJson(target)!==canonicalJson(site) || q.target!==m || q.verb!==verb || q.step!=='prepare') throw Error('invalid-input');
            if(q.run!==spec.run || q.specSha256!==state.specSha256 || state.events.some(e=>e.kind==='revoke-permits'))throw Error('invalid-input');
            await current();
            const child=pendingChild(state,q);
            if (verb==='db:settle'||verb==='db:list'||verb==='db:inventory'||verb==='db:backup-b') {
              const input=readInputs(site,q,parsePreparationInputs);
              if (input.verb!==verb || input.verb==='db:settle' && (!('scope' in input) || input.scope!==(child.sample===0?'global':'stores')) ||
                  input.verb==='db:inventory' && input.pass!==(child.sample===0?'before':'after')) throw Error('invalid-input');
              if(input.verb==='db:backup-b')requireDeliveryInputs(state,site,q.parent,input.delivery,input.previous);
              if(input.verb==='db:inventory' && input.pass==='after')requireDeliveryInputs(state,site,q.parent,input.delivery);
            }
          }
          return {
            async act(target,q){await check(target,q);return provider.act(site,q);},
            async observe(target,q,nonce){await check(target,q);return provider.observe(site,q,nonce);},
          };
        }
        const providers=new Map<Verb,Provider>([['preflight',preflight],['stage',stage],['pause',fenced('pause')],['stop',fenced('stop')]]);
        const cold:TrialWorkerIO['preparation']['cold']=(target,at)=>requireColdBeforeBackup(state,target,route,fence,at,io.preparation.cold);
        const settlement={...io.preparation.settlement,exclusion:productionWriterExclusion(current,enrollment)};
        const preparation=bindPreparationPorts({...io.preparation,readInputs,cold,settlement});
        for (const [verb,provider] of preparationProviders(preparation))
          providers.set(verb,guarded(verb,childProvider(provider)));
        for (const verb of ['pin:backup-a','pin:backup-b'] as const) providers.set(verb,guarded(verb,childProvider(io.pins[verb])));
        providers.set('catalog:retire',guarded('catalog:retire',retirementProvider({scope:async()=>io.scope,now:Date.now,
          exclusion:bindRetirementWriterExclusion(site,settlement.early)})));
        if (spec.cut.mode==='apply') {
          const apply=io.apply,staged=preparation.planIO.staged;
          if (!apply || !staged) throw Error('apply-stage-missing');
          const repeat=repeatWorker(state,io.scope,preparation,current),inventory=providers.get('db:inventory')!;
          providers.set('db:inventory',{
            act:(target,q)=>(q.step==='prepare'?inventory:repeat).act(target,q),
            observe:(target,q,nonce)=>(q.step==='prepare'?inventory:repeat).observe(target,q,nonce),
          });
          for (const verb of ['db:distribute','db:repeat','db:preflight'] as const) providers.set(verb,repeat);
          for (const [verb,provider] of siteWrites(state,site,cold,staged,async q=>{
            const head=await current();
            const {request,answer,used}=apply.document<{request:string;answer:string;used:string}>('applyDecision');
            if (!head.applyIntent || Date.now()<spec.cut.window.start || Date.now()>=spec.cut.window.end) throw Error('apply-window-closed');
            verifyAnswer(head,head.applyIntent.plan,Buffer.from(request),Buffer.from(answer),Buffer.from(used));
            pendingChild(state,q);
          })) providers.set(verb,provider);
          for (const verb of ['install','verify','resume','health','restart','adoption','finish'] as const) {
            const provider=apply.phases.get(verb);
            if (!provider?.act || !provider.observe) throw Error(`apply-phase-missing:${verb}`);
            providers.set(verb,provider);
          }
        }
        return providers;
      },
    });
  });
}

export type ApplyRestoreWorker = Pick<TargetTrial,'settle'|'dispatch'|'attest'>;

/** No restore operation is admitted after the reservation of the first write. */
export function withApplyRestoreWorker<T>(local:Site,grant:TrialGrant,work:(worker:ApplyRestoreWorker)=>Promise<T>):Promise<T> {
  return withMigrationRecord(grant.raw,grant.approved,grant.ports,async state=>{
    const {io}=grant,{spec}=state,site={...local,[ledgerSources]:io.sources},route=io.sources.route,m=site.machine;
    function permitted(head:MigrationState){
      requireApplyUnlatched(head);
      if (head.outcome!=='active' || !applyRestoreSettled(head) || !head.events.some(e=>e.kind==='revoke-permits'))
        throw Error('apply-restore-not-authorized');
    }
    permitted(state);
    if (spec.retirement!==1 || !spec.snapshots || createHash('sha256').update(canonicalJson(io.scope)).digest('hex')!==spec.cut.scope ||
        !io.scope.cohort.some(row=>row.id===m && row.core===route.coreId) || (site.role==='hub')!==(spec.hub===m))
      throw Error('apply-worker-unavailable');
    readSiteSnapshot(site,spec.snapshots[m],spec.cutPin.sha256,spec.workers[m]);
    const seal=canonicalJson(state);
    async function current(){
      const head=await io.current(site);permitted(head);
      if(canonicalJson(head)!==seal)throw Error('apply-journal-stale');
      return head;
    }
    function rootFor(root:Root){
      const saved=state.roots.find(r=>r.intent.target===m && r.intent.step==='restore');
      if(!saved || saved.result || canonicalJson(saved)!==canonicalJson(root))throw Error('apply-root-mismatch');
      return saved;
    }
    await current();
    return work({
      settle:async root=>{await current();return io.settle(state,rootFor(root));},
      async dispatch(root,op){
        const saved=rootFor(root);await current();
        if(op.step==='verify')return io.observe(saved,op.launches);
        return io.launch(saved,op,async q=>{
          await current();
          if(q.step!==op.step || q.session!==(op.step==='restart'?op.row.home.sessionId:undefined))throw Error('apply-operation-mismatch');
          return executeTrialActor(state,site,route,q,io.actor);
        });
      },
      attest(root,receipt,data){
        const saved=rootFor(root);
        return attestTrialRoot({site,action:saved.intent.action,receipt,data,run:spec.run,specSha256:state.specSha256,
          cut:spec.cut,generation:saved.generation,expiresAt:Date.now()+120000},pin=>io.readFresh(pin));
      },
    });
  });
}

export type ApplyStopWorker = Pick<TargetTrial,'refresh'|'revoke'|'roster'> & {providers():ReadonlyMap<Verb,Provider>};

/** The apply worker exposes only pre-write inspection and per-session stopping. */
export function withApplyStopWorker<T>(local:Site,grant:TrialGrant,work:(worker:ApplyStopWorker)=>Promise<T>):Promise<T> {
  return withMigrationRecord(grant.raw,grant.approved,grant.ports,async state=>{
    requireApplyFence(state);
    const {io}=grant,{spec}=state,site={...local,[ledgerSources]:io.sources},route=io.sources.route,m=site.machine;
    if (spec.retirement!==1 || !spec.snapshots || createHash('sha256').update(canonicalJson(io.scope)).digest('hex')!==spec.cut.scope ||
        !io.scope.cohort.some(row=>row.id===m && row.core===route.coreId) || (site.role==='hub')!==(spec.hub===m))
      throw Error('apply-worker-unavailable');
    const snapshot=readSiteSnapshot(site,spec.snapshots[m],spec.cutPin.sha256,spec.workers[m]);
    const enrollment=journalWriterEnrollment(io.roots,io.authority,'apply'),fence=Object.assign(Object.create(io.fence) as SiteFenceIO,{enrollment});
    const seal=canonicalJson(state);
    async function current(){
      const head=await io.current(site);
      requireApplyFence(head);
      if(canonicalJson(head)!==seal)throw Error('apply-journal-stale');
      return head;
    }
    await current();
    return work({
      async refresh(pin){return refreshSitePermit(await current(),site,route,fence,pin,'apply');},
      async revoke(){return revokeSitePermits(await current(),site,'apply');},
      async roster(){return readApplyRoster(await current(),site).roster.sessions;},
      providers(){
        const {preflight,stage}=inspectionProviders(state,site,route,io,fence,enrollment,snapshot,current,'apply');
        const applyFenceProviders=loaderProofFor(site.machine)?.apply;
        if (!applyFenceProviders) throw Error('trial-loader-provider-missing');
        const fenced=(step:'pause'|'stop'):Provider=>({
          act:(target,q)=>applyFenceProviders(state,site,route,fence,current)[step].act(target,q),
          observe:(target,q,nonce)=>applyFenceProviders(state,site,route,fence,current)[step].observe(target,q,nonce),
        });
        return new Map<Verb,Provider>([['preflight',preflight],['stage',stage],['pause',fenced('pause')],['stop',fenced('stop')]]);
      },
    });
  });
}
