import { createHash } from 'node:crypto';
import { actionId, canonicalJson, type Phase } from '../deploy-wire';
import { migrationOrdinal, type MigrationEvent, type MigrationLog, type MigrationPorts, type MigrationSpec, type Pin, type ChildVerb } from '../fleet-migration';
const uuid = (n:number) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const sha = (x:unknown) => createHash('sha256').update(canonicalJson(x)).digest('hex');
export function trialJournal(header:MigrationSpec,ports:MigrationPorts):{
  log:MigrationLog; add(event:MigrationEvent):void; pause():void; stop():void;
  begin(step:'prepare'|'restore'|'convert'|'ready',target?:string):string;
  child(parent:string,target:string,verb:ChildVerb,sample?:number,step?:'prepare'|'convert'):string;
  proof(role:'permit'|'cold'|'plan'|'restored',target:string,action?:string):Pin;
} {
  const {run,machines,hub}=header, digest=header.releaseSha256;
  const map=<T>(f:()=>T):Record<string,T>=>Object.fromEntries(machines.map(m=>[m,f()]));
  const clock = (at:number) => ({at,mono:at,up:at,boot:uuid(100)});
  const pin = (machine:string,action:string,slot="act"):Pin => ({machine,ref:{from:{run,action,slot},artifact:{name:"proof.json",sha256:sha([action,slot]),bytes:1}}});
  const observation = (machine:string,action:string,id="1") => pin(machine,action,`observe-${id.repeat(32)}`).ref;

  const log:MigrationLog = {spec:header,specSha256:sha(header),revision:0,start:clock(1000),journal:[]};
  const ordinals = map(()=>0), last = map(()=>"");
  function add(event:MigrationEvent) {
    const revision = ++log.revision;
    log.journal.push({...clock(1000+revision),event,...(["intent","begin","child"].includes(event.kind)?{nonce:uuid(100+revision)}:{})});
  }
  function root(target:string,step:Phase,session?:string) {
    const action = actionId(run,target,step,log.specSha256,ordinals[target]++);
    const effect = {target,step,action,...(session?{session}:{})};
    add({kind:"intent",...effect,inputsSha256:digest});
    add({kind:"success",...effect,digest});
    last[target] = action;
  }
  function proof(role:"permit"|"cold"|"plan"|"restored",target:string,action=last[target]!) {
    const p = pin(target,action);
    if (role==="permit") p.ref.artifact.name="ledger-permit.json";
    add({kind:"proof",role,pin:p,observation:observation(target,action,role==="cold"?"2":"1"),expiresAt:Number.MAX_SAFE_INTEGER});
    return p;
  }
  function pause() {
    for (const step of ["preflight","stage","pause"] as const) for (const m of machines) root(m,step);
    for (const m of machines) add({kind:"permit",pin:proof("permit",m)});
  }
  function stop() {
    pause();
    const homes=[...header.homes];
    if(header.quiesceFirst)homes.sort((a,b)=>Number(a.role==='controller')-Number(b.role==='controller'));
    for (const h of homes) root(h.machine,"stop",h.sessionId);
    for (const m of machines) proof("cold",m);
  }
  function begin(step:"prepare"|"restore"|"convert"|"ready",target=hub) {
    const action = ports.actionId(run,target,step,log.specSha256,ordinals[target]++);
    add({kind:"begin",step,target,action});
    return action;
  }
  function child(parent:string,target:string,verb:ChildVerb,sample=0,step:"prepare"|"convert"="prepare") {
    const ordinal = migrationOrdinal(step,verb,sample), input = pin(target,last[target]!);
    const inputsSha256 = input.ref.artifact.sha256;
    const action = ports.actionId(parent,target,verb,log.specSha256,ordinal);
    add({kind:"reserve",parent,target,verb,step,input,inputsSha256,sample,ordinal,action});
    add({kind:"child",action});
    add({kind:"result",action,outcome:"success",pin:pin(target,action),observation:observation(target,action)});
    return action;
  }
  return {log,add,pause,stop,begin,child,proof};
}
