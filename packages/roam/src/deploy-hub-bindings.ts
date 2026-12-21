import {coldOrigin,containmentRoot} from './deploy-migration-install';
import {checkDeliveryVerdicts} from './deploy-ledger-delivery';
import {canonicalScopedJson} from '@spider/db-core/roam/scoped-prefix';
import {parseRoamJson} from '@spider/db-core/roam/codec';
import {randomUUID} from 'node:crypto';
import {dirname,join} from 'node:path';
import type {ApplyAdmission,TrialCompositionIO} from './deploy-trial-compose';
import type {MigrationSpec,MigrationState,Pin} from './fleet-migration';
import type {LedgerPlan} from './deploy-ledger-plan';
import type {JournalTrialPorts} from './deploy-ledger-journal-bindings';
import {requireMigrationQuiet,type CensusResult} from './deploy-roster';
import {requireMigrationRestarters,type RestarterCheck} from './deploy-inhibit';
import {privateDirectory,publishEvidence} from './fleet-observe';
import {strictFleetJson,artifactPath,type Site} from './deploy-wire';
import {requireHub,slot,same,digest,encode,type Machine,type HubChannel} from './deploy-hub-channel';

export function publish(hub:Site,spec:MigrationSpec,machine:Machine,action:string,nonce:string,name:string,value:unknown):Pin {
  const location=machine===hub.machine?hub:{...hub,runDir:join(hub.runDir,spec.run,'replicas',machine)};
  const from={run:spec.run,action,slot:slot(nonce)},file=artifactPath(location,from.run,action,from.slot,name),data=encode(value);
  let parent=hub.runDir;
  for(const part of dirname(file).slice(parent.length+1).split('/')) {parent=join(parent,part);privateDirectory(parent);}
  publishEvidence(file,data);
  return {machine,ref:{from,artifact:{name,sha256:digest(data),bytes:data.length}}};
}
export async function readCold(channel:HubChannel,state:MigrationState,machine:Machine,nonce:string):Promise<{
  proof:Extract<import('./fleet-migration').MigrationEvent,{kind:'proof'}>;cold:{census:CensusResult;restarters:RestarterCheck};
}>{
    const {spec}=state,{fresh}=channel;
    const action=coldOrigin(state,machine).intent.action;
    const response=await channel.refresh(machine,{kind:'cold',nonce,action},state.revision);
    requireHub(response.kind==='cold' && response.pin.ref.from.action===action && response.pin.ref.from.slot==='act' &&
      response.observation.from.action===action && response.observation.from.slot===slot(nonce) && response.observation.artifact.name==='cold-read.json','cold-origin');
    const {pin,observation,expiresAt}=response;
    const original=strictFleetJson(await fresh(pin)) as {kind:string;binding:string;census:CensusResult;restarters:RestarterCheck};
    const sample=strictFleetJson(await fresh({machine,ref:observation})) as {at:number;pin:Pin;expiresAt:number;slot:string;role:string;machine:Machine;
      specSha256:string;generation:number;census:CensusResult;restarters:RestarterCheck};
    requireHub(original.kind==='cold' && same(sample.pin,pin) && sample.machine===machine && sample.slot===slot(nonce) && sample.role==='cold' &&
      sample.specSha256===state.specSha256 && sample.generation===spec.generations[machine] && sample.at<=Date.now() && sample.expiresAt===expiresAt &&
      expiresAt>=Date.now() && expiresAt<=sample.at+120000,'cold-stale');
    requireMigrationQuiet(original.census);requireMigrationRestarters(original.restarters);
    const {census,restarters}=sample;
    requireHub(census && restarters,'cold-read-missing');requireMigrationQuiet(census);requireMigrationRestarters(restarters);
    const homes=spec.homes.filter(h=>h.machine===machine);
    requireHub(census.homes.length===homes.length && homes.every(home=>census.homes.some(h=>same(h,{...home,owner:null}))),'cold-roster');
    const writers={artifact:census.writers,from:observation.from};
    await fresh({machine,ref:writers});
    return {proof:{kind:'proof' as const,role:'cold' as const,pin,observation,expiresAt,writers},cold:{census,restarters}};
  }
/** Called under the journal intent lock. Earlier conversion checks can go
 * stale while the operator reviews the plan. No write reservation exists yet. */
export function applyCensus(channel:HubChannel,admit:ApplyAdmission):ApplyAdmission {
  return async(state,event,at)=>{
    if(await admit(state,event,at)!==true)return false;
    if(event.kind!=='child' || !event.first)return true;
    const {spec}=state;
    requireHub(spec.cut.mode==='apply' && !state.firstApply && !state.applyIntent && event.first.child.verb==='db:apply' &&
      spec.machines.length===8 && new Set(spec.machines).size===8,'apply-census-origin');
    const readings=await Promise.allSettled(spec.machines.map(m=>readCold(channel,state,m,randomUUID())));
    if(await admit(state,event,at)!==true)return false;
    const now=Date.now();
    for(const row of readings){
      if(row.status==='rejected')throw row.reason;
      requireHub(row.value.proof.expiresAt>now,'apply-census-expired');
    }
    return now>=at && now>=spec.cut.window.start && now<spec.cut.window.end;
  };
}
/** Never terminate a database actor. Reclose the same run on every site,
 * including when a peer is unreachable. A changed generation stays held. */
export function containConversion(head:()=>Promise<MigrationState>,channel:HubChannel):import('./deploy-ledger-apply').ApplyPorts['contain'] {
  return async d=>{
    const state=await head(),{spec,revision}=state,root=containmentRoot(state);
    requireHub(state.specSha256===d.run.specSha256 && same(spec.cut,d.cut) && spec.machines.length===8 &&
      new Set(spec.machines).size===8,'containment-head');
    const held=await Promise.allSettled(spec.machines.map(async machine=>{
      const generation=await channel.contain(machine,root,revision);
      return generation===spec.generations[machine];
    }));
    const current=await head();
    if(held.some(row=>row.status!=='fulfilled' || !row.value) || current.revision!==revision || current.specSha256!==state.specSha256)
      throw Error('ledger-containment-unverified');
  };
}
export function physicalBindings(channel:HubChannel,spec:MigrationSpec,hub:Site,head:()=>Promise<MigrationState>):Omit<TrialCompositionIO,'retirement'> {
  const {evidence,fresh}=channel;
  const cold=(state:MigrationState,machine:Machine,nonce:string)=>readCold(channel,state,machine,nonce);
  return {
    verify:evidence.verify,confirmedRevocations:channel.revoked.confirmedRevocations,target:channel.target,
    async stopProof(state,machine,role) {
      const nonce=randomUUID();
      if (role==='cold') return (await cold(state,machine,nonce)).proof;
      const pause=state.targets.find(t=>t.target===machine)?.history.findLast(entry=>entry.intent.step==='pause' && entry.result?.kind==='success');
      requireHub(pause && !state.roots.length && !state.events.some(e=>e.kind==='revoke-permits'),'permit-origin');
      const action=pause.intent.action,q=evidence.request(action),receipt=evidence.receipt(q).r;
      const artifact=receipt.artifacts.find(a=>a.name==='ledger-permit.json');
      requireHub(artifact && receipt.machine===machine && q.action===action && q.nonce===pause.nonce && q.step==='pause','permit-missing');
      const pin={machine,ref:{from:{run:spec.run,action,slot:'act'},artifact}};
      const bytes=await fresh(pin),value=strictFleetJson(bytes) as {kind:string;strictness:string;fence:{generation:number;boot:string}};
      requireHub(value.kind==='permit' && value.strictness==='migration' && value.fence.generation===spec.generations[machine] &&
        value.fence.boot===receipt.boot && bytes.equals(encode(value)),'permit-conflict');
      const refreshed=await channel.refresh(machine,{kind:'permit',pin},state.revision);
      requireHub(refreshed.kind==='permit' && same(refreshed.pin,pin) && bytes.equals(await fresh(pin)),'permit-drift');
      const at=Date.now(),expiresAt=Math.min(at+120000,spec.cut.window.end);
      requireHub(at>=spec.cut.window.start && at<expiresAt,'permit-expired');
      const observation=publish(hub,spec,machine,action,nonce,'permit-read.json',{role,pin,machine,at,expiresAt,slot:slot(nonce),
        generation:spec.generations[machine],specSha256:state.specSha256}).ref;
      return {kind:'proof',role,pin,observation,expiresAt};
    },
    async check(run,parent) {
      const current=await head(),root=current.roots.find(r=>r.intent.action===parent);
      requireHub(current.specSha256===run.specSha256 && current.revision>=run.revision && current.outcome==='active' && root && !root.result && (!current.firstApply || spec.cut.mode==='apply' && current.applyIntent),'journal-stale');
      const revoked=current.events.some(e=>e.kind==='revoke-permits');
      requireHub(root.intent.step==='restore'?revoked:(root.intent.step==='prepare' || spec.cut.mode==='apply' && (root.intent.step==='convert' || root.intent.step==='ready')) && !revoked && Date.now()<=spec.cut.window.end,'window-closed');
    },
    async cold(parent,site,nonce) {
      const state=await head();
      requireHub(state.roots.some(r=>r.intent.action===parent && (r.intent.step==='prepare' || spec.cut.mode==='apply' && r.intent.step==='convert') && !r.result),'cold-parent');
      return cold(state,site.ctx.site.machine,nonce);
    },
    async observe(parent,source,nonce,_site,delivery) {
      const state=await head(),child=state.children.find(c=>c.parent===parent && c.action===source.ref.from.action);
      if(delivery){
        const proof=structuredClone(delivery),{context,sync,windows,samples}=proof;
        requireHub(state.roots.some(r=>r.intent.step==='prepare' && r.intent.action===parent && !r.result) &&
          child?.step==='prepare' && child.verb==='db:sync' && child.target===spec.hub && child.result?.outcome==='success' &&
          same(source,child.result.pin) && same(sync,source) && same(child.input,{machine:spec.hub,ref:context.backupA}) &&
          context.hub===spec.hub && context.scope===spec.cut.scope && !state.producers.some(p=>p.ref.artifact.name==='delivery.json') &&
          (await fresh(sync)).equals(encode(windows)),'delivery-sync');
        requireHub(samples.length===2 && context.sites.length===spec.machines.length,'delivery-sites');
        for(const [sample,group] of samples.entries()){
          const bytes:Buffer[]=[];
          requireHub(group.length===spec.machines.length,'delivery-samples');
          for(const machine of spec.machines){
            const pin=group.find(p=>p.machine===machine),site=context.sites.find(s=>s.machine===machine);
            const stream=state.children.find(c=>c.parent===parent && c.target===machine && c.step==='prepare' &&
              c.verb==='db:streams' && c.sample===sample);
            requireHub(pin && site && stream?.result?.outcome==='success' && stream.action===pin.ref.from.action &&
              same(stream.result.pin,pin) && same(stream.input,site.inventory),'delivery-origin');
            bytes.push(await fresh(pin));
          }
          checkDeliveryVerdicts(spec.cut,proof,bytes);
        }
        requireHub(same(proof,delivery),'delivery-drift');
        return publish(hub,spec,spec.hub,child.action,nonce,'delivery.json',proof);
      }
      requireHub(source.machine===spec.hub && child?.result?.outcome==='success' && same(source,child.result.pin) &&
        (child.verb==='pin:backup-a'||child.verb==='pin:backup-b'),'backup-publication');
      const generation=child.verb==='pin:backup-a'?'A':'B',verb=generation==='A'?'db:backup-a':'db:backup-b';
      const before=await fresh(source);
      const readings=await Promise.all(spec.machines.map(async machine=>{
        const backup=state.children.find(c=>c.parent===parent && c.target===machine && c.verb===verb)?.result;
        requireHub(backup?.outcome==='success','backup-missing');
        const sample=await channel.refresh(machine,{kind:'backup',source:backup.pin,nonce},state.revision);
        requireHub(sample.kind==='backup' && sample.pin.ref.artifact.name==='backup-read.json','backup-observation');
        const value=strictFleetJson(await fresh(sample.pin)) as {machine:Machine;run:string;source:Pin;nonce:string;at:number};
        requireHub(value.machine===machine && value.run===spec.run && same(value.source,backup.pin) && value.nonce===nonce &&
          value.at>=child.result!.at && value.at<=Date.now(),'backup-observation');
        return sample.pin;
      }));
      requireHub(before.equals(await fresh(source)),'backup-drift');
      const verified=spec.machines.map(machine=>{
        const result=state.children.find(c=>c.parent===parent && c.verb===verb && c.target===machine)?.result;
        requireHub(result?.outcome==='success','backup-missing');
        return publish(hub,spec,spec.hub,result.pin.ref.from.action,nonce,'backup-verified.json',
          {version:1,machine,backup:result.pin.ref,verified:true});
      });
      return publish(hub,spec,spec.hub,child.action,nonce,'backup-reads.json',{generation,source,readings,verified});
    },
    async plan(state,pin) {
      const child=state.children.find(c=>c.verb==='db:plan' && c.target===spec.hub && c.result?.outcome==='success' && same(c.result.pin,pin));
      requireHub(child?.result?.outcome==='success','plan-origin');
      const {observation}=child.result;
      const summary=strictFleetJson(await fresh(pin)) as LedgerPlan;
      requireHub(summary.cohort===`ledger-${spec.run}` && summary.release===spec.releaseSha256 && summary.parts.length===spec.machines.length,'plan-mismatch');
      await fresh({machine:spec.hub,ref:observation});
      requireHub(summary.manifest.name==='manifest.json' && summary.plan.name==='plan.json' && summary.plan.bytes<=summary.limit,'plan-files');
      const physical=(artifact:LedgerPlan['plan'])=>fresh({machine:spec.hub,ref:{artifact,from:pin.ref.from}});
      const manifest=await physical(summary.manifest),bytes=await physical(summary.plan);
      const plan=parseRoamJson(bytes.toString('utf8')) as {hub:string;releaseDigest:string;limit:number;resolutions:unknown[]};
      const canonical=canonicalScopedJson(plan);
      requireHub(bytes.equals(Buffer.from(`${canonical}\n`)) && digest(Buffer.from(canonical))===summary.confirm && plan.hub===spec.hub &&
        plan.releaseDigest===summary.release && plan.limit===summary.limit && Array.isArray(plan.resolutions) && !plan.resolutions.length &&
        manifest.equals(await physical(summary.manifest)),'plan-conflict');
      return {kind:'proof',role:'plan',pin,observation,expiresAt:Math.min(spec.cut.window.end,child.result.at+120000)};
    },
  };
}

export function physicalPinVerifier(channel:HubChannel):JournalTrialPorts['preparation']['verifyPins'] {
  return async (d,generation,candidates,publication,observation)=>{
    const data=strictFleetJson(await channel.fresh(observation)) as {generation:string;source:Pin;readings:Pin[]};
    requireHub(data.generation===generation && same(data.source,publication) && data.readings.length===d.sites.length,'backup-set');
    for(const machine of d.sites) {
      const candidate=candidates.find(p=>p.machine===machine),read=data.readings.find(p=>p.machine===machine);
      requireHub(candidate && read,'backup-member');
      const sample=strictFleetJson(await channel.fresh(read)) as {source:Pin};
      requireHub(same(sample.source,candidate),'backup-origin');
      const manifest=strictFleetJson(await channel.fresh(candidate)) as {machine:string;generation:string;from:Pin['ref']['from']};
      requireHub(manifest.machine===machine && manifest.generation===generation && same(manifest.from,candidate.ref.from),'backup-manifest');
    }
  };
}
