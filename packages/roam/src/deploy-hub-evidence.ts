import {requireMigrationQuiet,type CensusResult} from './deploy-census-check';
import {requireMigrationRestarters,type RestarterCheck} from './deploy-restarter-check';
import {unchangedPause} from './fleet-migration';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ComposedSite } from './deploy-composed-site';
import { artifactPath, canonicalJson, encodeRequest, parseReceipt, parseRequest, strictFleetJson, type Artifact, type Request, type Site } from './deploy-wire';
import { capturedObservation, privateBytes, privateDirectory, publishEvidence } from './fleet-observe';
import { expectedEffect, verifyReceipt, effectDigest } from './fleet-evidence';
import type { MigrationPorts, MigrationSpec, MigrationState, Pin, RevocationRequest } from './fleet-migration';

type Machine=Site['machine'];
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
const same=(a:unknown,b:unknown)=>encode(a).equals(encode(b));
function check(ok:unknown,reason='trial-evidence-conflict'):asserts ok { if (!ok) throw Error(reason); }
function bound(file:string,artifact:Artifact) {
  const data=privateBytes(file,artifact.bytes);
  check(data.length===artifact.bytes && hash(data)===artifact.sha256);
  return data;
}
function immutable(file:string,data:Buffer) {
  if (!lstatSync(file,{throwIfNoEntry:false})) publishEvidence(file,data);
  check(privateBytes(file,data.length).equals(data));
}

export function revocations(spec:MigrationSpec,members:ReadonlyMap<Machine,ComposedSite>):{readMarker(state:MigrationState,m:Machine):Promise<void>;confirmedRevocations:NonNullable<MigrationPorts['confirmedRevocations']>} {
  const hub=members.get(spec.hub)?.ctx.site;
  check(hub && spec.machines.length===8 && members.size===8 && spec.machines.every(m=>members.get(m)?.ctx.site.machine===m),'revocation-cohort');
  const run=spec.run,specSha256=hash(encode(spec)),dir=join(hub.runDir,run,'revocations');
  const marker=markerReader(spec,hub);
  return {
    async readMarker(state:MigrationState,machine:Machine) {
      const pause=state.targets.find(t=>t.target===machine)?.history.findLast(e=>e.intent.step==='pause');
      check(pause && state.specSha256===specSha256 && same(state.spec,spec),'revocation-origin');
      const action=pause.intent.action,{file,data}=marker(machine,action,spec.generations[machine],!!unchangedPause(state,machine));
      const {route}=members.get(machine)!;
      if (machine!==spec.hub) {
        check(route,'revocation-route');
        privateDirectory(dir);
        const download=join(dir,`${randomUUID()}.read`);
        const ref={name:unchangedPause(state,machine)?'no-change.json':'stop-revoked.json',bytes:data.length,sha256:hash(data)};
        await route.transfer('get',run,action,'act',ref,download,4096);
        check(privateBytes(download,4096).equals(data),'revocation-conflict');
        immutable(file,data);
      }
      check(privateBytes(file,4096).equals(data),'revocation-conflict');
    },
    confirmedRevocations:confirmedMarkers(spec,hub),
  };
}
function markerReader(spec:MigrationSpec,hub:Site) {
  const run=spec.run,specSha256=hash(encode(spec)),dir=join(hub.runDir,run,'revocations');
  function marker(machine:Machine,pause:string,generation:number,unchanged=false) {
    check(spec.machines.includes(machine) && generation===spec.generations[machine] && /^[a-f0-9]{64}$/.test(pause),'revocation-origin');
    const data=encode(unchanged?{run,machine,action:pause,generation:generation-2,specSha256}:{run,machine,generation,specSha256});
    const file=machine===spec.hub?artifactPath(hub!,run,pause,'act',unchanged?'no-change.json':'stop-revoked.json'):join(dir,`${machine}-${pause}.json`);
    return {file,data};
  }
  return marker;
}
export function confirmedMarkers(spec:MigrationSpec,hub:Site):NonNullable<MigrationPorts['confirmedRevocations']> {
  const marker=markerReader(spec,hub);
  return function confirmedRevocations(saved:MigrationSpec,{sites}:RevocationRequest) {
      if (!same(saved,spec) || !sites.length || new Set(sites.map(s=>s.machine)).size!==sites.length) return [];
      return sites.flatMap(({machine,pause,generation,unchanged})=>{
        try {
          const {file,data}=marker(machine,pause,generation,unchanged);
          return privateBytes(file,4096).equals(data)?[machine]:[];
        } catch {return [];}
      });
  };
}

export function retainedEvidence(spec:MigrationSpec,hub:Site):{
  read(pin:Pin):Buffer;fresh(pin:Pin,member:ComposedSite):Promise<Buffer>;
  receipt(q:Request):{r:import('./deploy-wire').WireReceipt;files:Map<string,Buffer>};
  request(action:string):Request;verify:MigrationPorts['verify'];
} {
  const directory=join(hub.runDir,spec.run),specSha256=hash(encode(spec));
  function path(pin:Pin) {
    check(pin.ref.from.run===spec.run && spec.machines.includes(pin.machine));
    const base=pin.machine===spec.hub?hub:{...hub,runDir:join(directory,'replicas',pin.machine)};
    const {from,artifact}=pin.ref;
    return artifactPath(base,spec.run,from.action,from.slot,artifact.name);
  }
  function read(pin:Pin) {return bound(path(pin),pin.ref.artifact);}
  async function fresh(pin:Pin,member:ComposedSite) {
    check(pin.machine===member.ctx.site.machine && !!member.route===(pin.machine!==spec.hub));
    const file=path(pin),{artifact,from}=pin.ref;
    if (member.route) {
      const parts=dirname(file).slice(directory.length+1).split('/');
      let parent=directory;
      for (const part of parts) {parent=join(parent,part);privateDirectory(parent);}
      const download=join(parent,`${randomUUID()}.read`);
      await member.route.transfer('get',spec.run,from.action,from.slot,artifact,download,artifact.bytes);
      immutable(file,bound(download,artifact));
    }
    return read(pin);
  }
  function receipt(q:Request) {
    const slot=q.role==='act'?'act':`observe-${q.nonce.replaceAll('-','')}`;
    const dir=join(directory,'evidence',q.action,slot);
    const r=parseReceipt(privateBytes(join(dir,'_receipt'),65536));
    check(r.run===spec.run && r.action===q.action && r.role===q.role && r.machine===q.target && r.nonce===q.nonce &&
      r.workerSha256===spec.workers[q.target] && r.outcome==='success' && r.effectSha256 && q.specSha256===specSha256);
    const files=new Map<string,Buffer>();
    for(const ref of r.artifacts) {check(!files.has(ref.name));files.set(ref.name,bound(join(dir,ref.name),ref));}
    return {r,files};
  }
  const request=(action:string)=>parseRequest(privateBytes(join(directory,'outbox',`${action}.json`),65536));
  function pair(q:Request,nonce:string) {
    const act=receipt(q),read={...q,role:'observe' as const,nonce},observation=receipt(read);
    check(act.r.effectSha256===observation.r.effectSha256 && act.r.boot===observation.r.boot &&
      hash(act.files.get('claim.json')!)===act.r.effectSha256);
    const capture=strictFleetJson(observation.files.get('observation.json')!) as {request:Request;boot:string;facts:Record<string,unknown>};
    const {censusAgeMs,...stable}=capture.facts;
    check(encodeRequest(capture.request).equals(encodeRequest(read)) && capture.boot===act.r.boot &&
      effectDigest({...stable,specSha256})===act.r.effectSha256);
    return {act,observation,facts:capture.facts};
  }
  const verify:MigrationPorts['verify']=(saved,row,source,boundary,history)=>{
    try {
      check(same(saved,spec));
      const e=row.event;
      switch(e.kind) {
        case 'reserve':read(e.input);return true;
        case 'inputs':read(e.pin);return true;
        case 'transfer':return read(e.pin).equals(read(e.source));
        case 'observation':read(e.source);read(e.pin);return true;
        case 'finish': {
          if (!e.pin) return spec.retirement!==1 && spec.cut.mode==='apply' && !!source && 'intent' in source &&
            source.intent.action===e.action && (source.intent.step==='convert' || source.intent.step==='ready');
          const bytes=read(e.pin);
          if (spec.cut.mode!=='apply') return true;
          check(source && 'intent' in source && source.intent.action===e.action);
          const {step}=source.intent;
          if (step==='prepare') return true;
          check(boundary?.applyIntent && (step==='convert' || step==='ready'));
          const {evidence}=strictFleetJson(bytes) as {evidence:unknown[]};
          check(Array.isArray(evidence) && bytes.equals(encode({run:spec.run,specSha256,action:e.action,step,
            sites:spec.machines,plan:boundary.applyIntent.plan,evidence})));
          if (step==='convert') {
            const committed=boundary.children.filter(c=>c.parent===e.action && c.verb==='db:committed');
            return spec.machines.every(m=>committed.some(c=>c.target===m && c.result?.outcome==='success')) &&
              same(evidence,committed.map(c=>c.result));
          }
          const sites=evidence as import('./deploy-ledger').SiteReadback[];
          return sites.length===spec.machines.length && spec.machines.every(machine=>sites.some(site=>site.machine===machine &&
            site.localUpgradeHolds===0 && site.doctor.every(d=>d.severity!=='block') &&
            site.reader.minSchema<=15 && site.reader.maxSchema>=15 && /^[0-9a-f]{64}$/.test(site.generation) &&
            site.generation===sites[0].generation && site.files.length>0 &&
            site.files.every(f=>f.schema===15 && f.generation===site.generation && /^[0-9a-f]{64}$/.test(f.id))));
        }
        case 'close':return source===null && (spec.cut.mode==='apply' ? e.outcome==='completed' || e.outcome==='apply-restored' && e.effects.every(effect=>!!read(effect.pin)) :
          e.outcome==='trial-complete' || e.outcome==='trial-restored' && e.effects.every(effect=>!!read(effect.pin)));
        case 'result': {
          if (e.outcome!=='success') return e.pin===null;
          check(source && 'verb' in source && 'nonce' in source);
          const q=request(e.action),id=e.observation.from.slot.slice(8);
          const nonce=[id.slice(0,8),id.slice(8,12),id.slice(12,16),id.slice(16,20),id.slice(20)].join('-');
          check(q.action===source.action && q.nonce===source.nonce && q.target===source.target && q.parent===source.parent &&
            q.verb===source.verb && q.ordinal===source.ordinal && q.revision===source.revision && q.inputsSha256===source.inputsSha256);
          const {act,observation,facts}=pair(q,nonce);
          return act.r.artifacts.some(a=>same(a,e.pin.ref.artifact)) && facts.outputSha256===e.pin.ref.artifact.sha256 &&
            facts.verb===q.verb && facts.parent===q.parent && facts.ordinal===q.ordinal && facts.inputsSha256===q.inputsSha256 &&
            observation.r.artifacts.some(a=>same(a,e.observation.artifact)) && read(e.pin).equals(act.files.get(e.pin.ref.artifact.name)!) &&
            read({machine:q.target,ref:e.observation}).equals(observation.files.get('observation.json')!);
        }
        case 'proof': {
          const machine=e.pin.machine,bytes=read(e.pin),observation=read({machine,ref:e.observation});
          if (e.role==='plan') return !!source && 'verb' in source && source.verb==='db:plan' && machine===spec.hub;
          if (e.role==='restored') {
            const result=strictFleetJson(bytes) as {run:string;action:string;specSha256:string;generation:number;machine:Machine;final:Pin};
            return result.machine===machine && result.run===spec.run && result.action===e.pin.ref.from.action && result.specSha256===specSha256 &&
              result.generation===spec.generations[machine] && result.final.machine===machine &&
              observation.equals(encode({ref:e.pin.ref,final:result.final,sha256:result.final.ref.artifact.sha256}));
          }
          const value=strictFleetJson(bytes) as {kind:string;strictness?:string;binding:string;fence?:{generation:number}};
          const proof=strictFleetJson(observation) as {pin:Pin;machine:Machine;specSha256:string;generation:number;role:string;at:number;expiresAt:number;slot:string};
          if(e.role==='cold') {
            const {census,restarters}=proof as typeof proof & {census:CensusResult;restarters:RestarterCheck};
            requireMigrationQuiet(census);requireMigrationRestarters(restarters);
            check(e.writers && same(e.writers.from,e.observation.from) && same(census.writers,e.writers.artifact));
            read({machine,ref:e.writers});
          }
          return value.kind===e.role && (e.role!=='permit' || value.strictness==='migration' && value.fence?.generation===spec.generations[machine]) &&
            e.pin.ref.artifact.name===`ledger-${e.role}.json` && same(proof.pin,e.pin) && proof.specSha256===specSha256 &&
            proof.machine===machine && proof.generation===spec.generations[machine] && proof.role===e.role && proof.slot===e.observation.from.slot &&
            proof.at<=row.at && proof.expiresAt===e.expiresAt && e.expiresAt<=proof.at+120000;
        }
        case 'success': {
          check(source && 'intent' in source && 'inputsSha256' in source);
          const q=request(e.action),observed=capturedObservation(directory,q,row.at);
          check(q.action===e.action && q.target===e.target && q.nonce===source.nonce && q.revision===source.revision && q.intentAt===source.intentAt &&
            q.inputsSha256===(source.inputsSha256??null) && q.step===e.step && q.session===e.session);
          const {act}=pair(q,observed.job);
          check(act.r.effectSha256===e.digest);
          const replay=verifyReceipt({directory,spec,specSha256,targets:[{target:e.target,history:history??[source],next:'observe'}]},
            {target:e.target,action:e.action,reference:`${e.target}.${e.action}.json`},observed,q.step==='pause'?expectedEffect(directory,q).jobs:undefined,row.at);
          return same(replay,e);
        }
        case 'unpublished':return privateBytes(join(directory,`${e.action}.revoked`),65536).equals(encodeRequest(request(e.action)));
        case 'observe':case 'failed':case 'hold':return true;
        default:return false;
      }
    } catch {return false;}
  };
  return {read,fresh,receipt,request,verify};
}
