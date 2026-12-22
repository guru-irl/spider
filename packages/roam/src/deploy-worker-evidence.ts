import {requireSyncRevoked} from './deploy-hub-delivery';
import type {RetainedSite} from './deploy-site-record';
import {lstatSync} from 'node:fs';
import {parseScopeDocument} from './deploy-cut-approval';
import {hubPorts} from './deploy-hub-reader';
import {siteAuthority} from './deploy-site-record';
import {sha} from './deploy-site-physical';
import {artifactPath,canonicalJson,parseReceipt,type Site} from './deploy-wire';
import {replayMigration,validMigrationSpec,type MigrationLog,type MigrationPorts,type Pin} from './fleet-migration';
import {privateBytes} from './fleet-observe';
const digest=(value:unknown)=>sha(canonicalJson(value));
const actionId:MigrationPorts['actionId']=(parent,machine,verb,inputSha256,ordinal)=>digest({parent,machine,verb,inputSha256,ordinal});

type JournalEvidence={sync?:ReturnType<typeof requireSyncRevoked>;machine:string;logSha256:string;checks:string[];revocations:string[];inputs:Record<string,string>};
type Verification=Parameters<MigrationPorts['verify']>;
function observation([,row,source,boundary,history]:Verification){
  return digest({row,source,boundary:boundary?{applyIntent:boundary.applyIntent??null,children:boundary.children}:null,history:history??null});
}
/** The authenticated delivery head binds these checks to the exact log. No
 * worker needs a route to the hub, or a copy of another site's launch records. */
export function workerEvidence(hub:Site,target:Site,log:MigrationLog):JournalEvidence {
  const {spec}=log;
  if(hub.machine!==spec.hub || hub.role!=='hub' || !spec.machines.includes(target.machine))throw Error('trial-evidence-origin');
  const ports=hubPorts(hub,spec),retirement=ports.retirement!;
  const result:JournalEvidence={machine:target.machine,logSha256:digest(log),checks:[],revocations:[],inputs:{}};
  const state=replayMigration(log,spec,{...ports,
    verify(...args){
      if(!ports.verify(...args))return false;
      result.checks.push(observation(args));return true;
    },
    confirmedRevocations(saved,request){
      const confirmed=ports.confirmedRevocations!(saved,request);
      if(confirmed.length===request.sites.length)result.revocations.push(digest(request));
      return confirmed;
    },
    retirement:{scope:retirement.scope,read(saved,machine,ref){
      const bytes=retirement.read(saved,machine,ref);
      if(machine!==target.machine)result.inputs[digest({machine,ref})]=bytes.toString('base64');
      return bytes;
    }},
  });
  if(state.roots.some(root=>root.intent.step==='restore'))result.sync=requireSyncRevoked(hub,state);
  return result;
}

export function restoreSyncRevoked(record:RetainedSite):boolean {
  const {site,state,raw}=record,proof=record.document<JournalEvidence>('journal-evidence');
  if(proof.machine!==site.machine || proof.logSha256!==digest(raw) || proof.sync===undefined ||
      !state.events.some(e=>e.kind==='revoke-permits') || state.firstApply || state.applyIntent)return false;
  if(site.role==='hub' && digest(proof.sync)!==digest(requireSyncRevoked(site,state)))return false;
  const sync=state.children.find(c=>c.verb==='db:sync');
  return sync?.result?.outcome==='success'?proof.sync?.action===sync.action && /^[a-f0-9]{64}$/.test(proof.sync.closure):
    proof.sync===null && (!sync || sync.result?.outcome==='failed');
}

function localPin(site:Site,run:string,{machine,ref:{from,artifact}}:Pin):Buffer {
  if(machine!==site.machine || from.run!==run || artifact.bytes>64*1048576)throw Error('trial-evidence-origin');
  const data=privateBytes(artifactPath(site,run,from.action,from.slot,artifact.name),artifact.bytes);
  if(data.length!==artifact.bytes || sha(data)!==artifact.sha256)throw Error('trial-evidence-drift');
  return data;
}
function localEvidence(site:Site,run:string,[spec,{event:e},source]:Verification){
  const read=(pin:Pin)=>{if(pin.machine===site.machine)localPin(site,run,pin);};
  switch(e.kind){
    case 'transfer':case 'observation':read(e.source);read(e.pin);break;
    case 'reserve':read(e.input);break;
    case 'inputs':read(e.pin);break;
    case 'proof':read(e.pin);read({machine:e.pin.machine,ref:e.observation});if(e.writers)read({machine:e.pin.machine,ref:e.writers});break;
    case 'result':if(e.outcome==='success'){read(e.pin);read({machine:e.pin.machine,ref:e.observation});}break;
    case 'finish':if(e.pin)read(e.pin);break;
    case 'close':if('effects' in e)for(const effect of e.effects)read(effect.pin);break;
    case 'unpublished':case 'success':{
      if(e.target!==site.machine)break;
      const file=(name:string)=>artifactPath(site,run,e.action,'act',name);
      if(e.kind==='unpublished')return !['started.json','receipt.json','claim.json'].some(name=>lstatSync(file(name),{throwIfNoEntry:false}));
      const receipt=parseReceipt(privateBytes(file('receipt.json'),65536));
      if(!source || !('nonce' in source) || receipt.nonce!==source.nonce || receipt.run!==run || receipt.action!==e.action ||
        receipt.role!=='act' || receipt.workerSha256!==spec.workers[site.machine] || receipt.machine!==site.machine ||
        receipt.outcome!=='success' || receipt.effectSha256!==e.digest || !receipt.artifacts.some(a=>a.name==='claim.json' && a.sha256===e.digest))return false;
      for(const artifact of receipt.artifacts)read({machine:site.machine,ref:{from:{run,action:e.action,slot:'act'},artifact}});
      break;
    }
    case 'observe':case 'failed':case 'hold':break;
    default:return false;
  }
  return true;
}

/** Read-only replay. Only the hub journal can authorize or append intents. */
export function workerPorts(site:Site,run:string,expectedHead:string):MigrationPorts {
  const head=siteAuthority(site,run,expectedHead),spec=head.approved;
  const receipt=head.document<JournalEvidence>('journal-evidence');
  if(!validMigrationSpec(spec) || spec.run!==run || receipt.machine!==site.machine || receipt.logSha256!==digest(head.log) ||
    !Array.isArray(receipt.checks) || !Array.isArray(receipt.revocations))throw Error('trial-evidence-origin');
  const checks=new Set(receipt.checks),specSha=digest(spec);
  return {actionId,beforeIntent:async()=>false,
    verify(...args){
      try{return digest(args[0])===specSha && checks.has(observation(args)) && localEvidence(site,run,args);}catch{return false;}
    },
    confirmedRevocations(saved,request){
      if(digest(saved)!==specSha || !receipt.revocations.includes(digest(request)))return [];
      const own=request.sites.find(s=>s.machine===site.machine);
      if(own){
        const {machine,pause,generation,unchanged}=own;
        const bytes=privateBytes(artifactPath(site,run,pause,'act',unchanged?'no-change.json':'stop-revoked.json'),4096);
        const value=unchanged?{run,machine,action:pause,generation:generation-2,specSha256:specSha}:{run,machine,generation,specSha256:specSha};
        if(!bytes.equals(Buffer.from(canonicalJson(value))))return [];
      }
      return request.sites.map(s=>s.machine);
    },
    retirement:{scope:()=>parseScopeDocument(head.document('scope')),read(saved,machine,ref){
      if(saved.run!==run || ref.from.run!==run || saved.cut.scope!==spec.cut.scope)throw Error('trial-evidence-origin');
      if(machine===site.machine)return localPin(site,run,{machine,ref});
      const value=receipt.inputs[digest({machine,ref})];
      if(typeof value!=='string')throw Error('trial-evidence-missing');
      const bytes=Buffer.from(value,'base64');
      if(bytes.toString('base64')!==value || bytes.length!==ref.artifact.bytes || sha(bytes)!==ref.artifact.sha256)throw Error('trial-evidence-drift');
      return bytes;
    }},
  };
}
