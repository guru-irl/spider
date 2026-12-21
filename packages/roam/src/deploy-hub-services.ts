import {finishGrant,type ServiceReceipt} from './deploy-published-action';
import {strictFleetJson} from './deploy-wire';
import {lstatSync} from 'node:fs';
import {dirname} from 'node:path';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';
import {artifactPath,canonicalJson,type Site} from './deploy-wire';
import type {MigrationJournal,MigrationState,Pin} from './fleet-migration';
import type {ReadyPorts} from './deploy-ledger';
import type {SitePorts} from './deploy-site';
import type {HubChannel} from './deploy-hub-channel';
import type {RestrictedStart} from './deploy-manager-transition';

const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
function check(ok:unknown):asserts ok {if(!ok)throw Error('restricted-service-conflict');}
export type ServiceBarrier=Pick<ReadyPorts,'activated'|'activateLoaders'|'resumeServices'|'verifyRestrictedServices'>;

/** Publish the cohort barrier before asking the first site to release its
 * service. A replay reopens those exact install receipts, not a new census
 * that could mistake a live restricted service for a cold machine. */
export function hubServices(hub:Site,journal:Pick<MigrationJournal,'read'>,
    channel:Pick<HubChannel,'activateLoaders'|'services'>):{ready:ServiceBarrier;inputs:SitePorts['serviceInputs']}{
  async function authority(finished=false){
    const state=await journal.read(),{spec}=state;
    const roots=state.roots.filter(r=>r.intent.step==='ready'),root=roots[0];
    check(hub.machine===spec.hub && state.outcome==='active' && spec.cut.mode==='apply' && state.firstApply && state.applyIntent &&
      state.progress.converted && !!state.progress.ready===finished && !state.events.some(e=>e.kind==='revoke-permits') &&
      roots.length===1 && root.intent.target===spec.hub && !!root.result===finished);
    const action=root.intent.action;
    const file=(name:string)=>artifactPath(hub,spec.run,action,'act',name);
    const grant={version:1,run:spec.run,root:action,specSha256:state.specSha256,revision:root.revision,plan:state.applyIntent.plan};
    return {state,file,grant};
  }
  function barrier(a:Awaited<ReturnType<typeof authority>>,installed:readonly Pin[]){
    return encode({...a.grant,installed:a.state.spec.machines.map(machine=>installed.find(p=>p.machine===machine))});
  }
  async function ask(state:MigrationState,root:string,machine:string,operation:'start'|'verify'){
    const start=await channel.services(machine,root,operation,state.revision);
    const current=await journal.read();
    check(current.specSha256===state.specSha256 && current.revision===state.revision);
    return {version:1,run:state.spec.run,machine,root,generation:state.spec.generations[machine],start};
  }
  function receipt(state:MigrationState,machine:string){return `service-${state.spec.machines.indexOf(machine)}.json`;}
  function match(path:string,value:{start:RestrictedStart}){
    if(!privateBytes(path,4096).equals(encode(value)))throw Error('restricted-service-replaced');
  }
  let activated:Buffer|undefined;
  async function cohort(start:boolean){
    const {grant,file,state}=await authority();
    check(activated && privateBytes(file('services-grant.json'),1048576).equals(activated));
    for(const machine of state.spec.machines){
      const path=file(receipt(state,machine)),issue=start && !lstatSync(path,{throwIfNoEntry:false});
      const value=await ask(state,grant.root,machine,issue?'start':'verify');
      if(issue)publishEvidence(path,encode(value));
      match(path,value);
    }
  }
  return {ready:{
    async activated(_,installed){
      const a=await authority(),path=a.file('services-grant.json');
      if(!lstatSync(path,{throwIfNoEntry:false}))return false;
      const data=barrier(a,installed);
      check(privateBytes(path,1048576).equals(data));activated=data;return true;
    },
    async activateLoaders(_,installed){
      const a=await authority();
      await channel.activateLoaders(a.state);
      const now=await authority(),data=barrier(a,installed);
      check(now.state.revision===a.state.revision && data.equals(barrier(now,installed)));
      const path=a.file('services-grant.json');
      privateDirectory(dirname(dirname(path)));privateDirectory(dirname(path));
      publishEvidence(path,data);activated=data;
    },
    resumeServices:()=>cohort(true),verifyRestrictedServices:()=>cohort(false),
  },async inputs(run,action){
    const {state,grant,file}=await authority(true);
    check(run.specSha256===state.specSha256 && state.spec.machines.includes(action.target));
    if(action.step==='finish'){
      const data=privateBytes(file(receipt(state,action.target)),4096),saved=strictFleetJson(data) as ServiceReceipt;
      check(data.equals(encode(saved)) && saved.root===grant.root);
      return finishGrant(state,action.target,saved);
    }
    check(action.step==='resume');
    const value=await ask(state,grant.root,action.target,'verify');
    match(file(receipt(state,action.target)),value);
    return value;
  }};
}
