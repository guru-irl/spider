import type {V14Readiness} from './deploy-v14-streams';
import type {SyncRow,SyncStatus} from './deploy-ledger-delivery';
import type {MigrationState,Pin} from './fleet-migration';
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import {artifactPath,type Site} from './deploy-wire';
import { privateBytes,publishEvidence } from './fleet-observe';
import { canonicalJson, strictFleetJson } from "./deploy-wire";
import { installedBytes, sha } from "./deploy-site-physical";
import type { SyncGrant } from "./deploy-sync-provision";

// Keep native selection in a clean process. Supply the exact hashed source to
// Node's loader, retaining the module URL for relative native resolution.
const reader = `
  import { createHash } from 'node:crypto';
  import { readFileSync } from 'node:fs';
  import { registerHooks } from 'node:module';
  import { pathToFileURL } from 'node:url';
  const { grant, task } = JSON.parse(readFileSync(0, 'utf8'));
  const url = pathToFileURL(grant.file).href;
  const source = readFileSync(grant.file);
  if (createHash('sha256').update(source).digest('hex') !== grant.sha256) throw Error('sync-helper-changed');
  const hook = registerHooks({load(id, ctx, next) {
    return id === url ? {format:'module', source, shortCircuit:true} : next(id, ctx);
  }});
  const { loadV14Helper } = await import(url);
  hook.deregister();
  const helper = loadV14Helper(grant.options);
  let result;
  if (task.kind==='health') result=helper.readV14Health(task.root,task.hub);
  else if (task.kind==='streams') result=helper.readV14Streams(task.copies);
  else if (task.kind==='changes') result=task.pairs.map(({before,after})=>helper.classifyV14Changes(before,after));
  else if (task.kind==='readiness') result=helper.readV14Readiness(task.copies,task.journal);
  else if (task.kind==='statuses') result=helper.readV14Statuses(task.copies,task.windows);
  else if (task.kind==='handler') result=helper.checkV14Handler(task.journal);
  else {
    const {root,catalog,journal,configSha256}=task.evidence;
    const approved=grant.options.installedBuilds.map(({machine:id,core})=>({id,core}));
    const check=helper.checkV14Cohort(root,catalog,journal,approved);
    if (!check.ok || check.configSha256!==configSha256) throw Error('sync-cohort-changed');
    if (task.kind==='cohort') result=check;
    else if (task.kind==='sync') {
      const peers=approved.map(p=>p.id).filter(id=>id!==grant.options.machine);
      result=await helper.runV14Sync(root,peers,task.output);
    } else throw Error('sync-task-invalid');
  }
  process.stdout.write(JSON.stringify(result));
`;

export type CohortEvidence={root:string;catalog:string;journal:string;configSha256:string};
type Pair={before:string;after:string};
type Task={kind:'health';root:string;hub:string}|{kind:'changes';pairs:readonly Pair[]}|{kind:'readiness';copies:readonly string[];journal:string}|{kind:'statuses';copies:readonly string[];windows:readonly SyncRow[]}|{kind:'streams';copies:readonly string[]}|{kind:'handler';journal:string}|
  {kind:'cohort';evidence:CohortEvidence}|{kind:'sync';evidence:CohortEvidence;output:string};
function invoke(grant:SyncGrant,task:Task):unknown {
  const {nodePath,nodeSha256}=grant.options;
  if (nodePath!==realpathSync(process.execPath) || sha(installedBytes(nodePath,512*1024*1024))!==nodeSha256 ||
      sha(installedBytes(grant.file))!==grant.sha256) throw Error("sync-helper-changed");
  const result=spawnSync(nodePath,["--input-type=module","-e",reader],{
    input:JSON.stringify({grant,task}),env:{},maxBuffer:64*1024*1024,timeout:120000,killSignal:"SIGKILL",
  });
  if (result.error || result.signal || result.status!==0) throw Error("delivery-reader-failed");
  return strictFleetJson(result.stdout);
}

export function checkPinnedChanges(grant:SyncGrant,pairs:readonly Pair[]):string{
  const rows=invoke(grant,{kind:'changes',pairs});
  if(!Array.isArray(rows) || rows.length!==pairs.length || rows.some(row=>row?.ok!==true || row.reason!==null ||
    typeof row.schema?.before!=='string' || row.schema.before!==row.schema.after || !Array.isArray(row.tables) ||
    row.tables.some((table:{changed:boolean;allowed:boolean})=>table.changed!==false && table.allowed!==true)))
    throw Error('sync-changes-unverified');
  return sha(Buffer.from(canonicalJson(rows)));
}
type Health={machine:string;connected:string[];backlog:number};
export function readPinnedHealth(grant:SyncGrant,root:string,hub:string):Health {
  const value=invoke(grant,{kind:'health',root,hub}) as Health;
  const {machine,installedBuilds}=grant.options;
  const peers=machine===hub?installedBuilds.map(row=>row.machine).filter(id=>id!==hub):[];
  if(!installedBuilds.some(row=>row.machine===hub) || value?.machine!==machine || value.backlog!==0 ||
    !Array.isArray(value.connected) || value.connected.length!==peers.length || !peers.every(id=>value.connected.includes(id)))
    throw Error('trial-health-mismatch');
  return value;
}
export function readPinnedReadiness(grant:SyncGrant,copies:readonly string[],journal:string):V14Readiness{
  const row=invoke(grant,{kind:'readiness',copies,journal}) as V14Readiness;
  if(!Array.isArray(row?.keys) || !row.keys.includes('global') || !row.keys.every(k=>typeof k==='string') ||
    new Set(row.keys).size!==row.keys.length || !row.pending ||
    [row.pending.map,row.pending.operation,row.pending.move].some(n=>!Number.isSafeInteger(n) || n<0))throw Error('sync-readiness-invalid');
  return row;
}
export function readPinnedStatuses(grant:SyncGrant,copies:readonly string[],windows:readonly SyncRow[]):SyncStatus[]{
  const rows=invoke(grant,{kind:'statuses',copies,windows});
  if(!Array.isArray(rows) || rows.length!==windows.length || rows.some((row,i)=>row?.machine!==windows[i].machine ||
      row.connected!==true || !Number.isSafeInteger(row.observedAt) || !Number.isSafeInteger(row.lastSyncAt) ||
      !Number.isSafeInteger(row.backlog) || row.backlog<0))throw Error('delivery-status-invalid');
  return rows;
}
export function readPinnedStreams(grant:SyncGrant,copies:readonly string[]):unknown {
  return invoke(grant,{kind:'streams',copies});
}
export function checkPinnedHandler(grant:SyncGrant,journal:string):void {
  const result=invoke(grant,{kind:'handler',journal}) as {ok:boolean};
  if(result?.ok!==true)throw Error('sync-handler-unqualified');
}
export function checkPinnedCohort(grant:SyncGrant,evidence:CohortEvidence):string {
  const result=invoke(grant,{kind:'cohort',evidence}) as {ok:boolean;configSha256:string};
  if(result?.ok!==true || result.configSha256!==evidence.configSha256)throw Error('sync-cohort-changed');
  return result.configSha256;
}
/** The helper creates the output exclusively before opening the old runtime. Never retry a lost result. */
export function runPinnedSync(grant:SyncGrant,evidence:CohortEvidence,output:string):unknown {
  const rows=invoke(grant,{kind:'sync',evidence,output});
  const peers=grant.options.installedBuilds.filter(p=>p.machine!==grant.options.machine);
  if(!Array.isArray(rows) || rows.length!==peers.length || !peers.length || rows.some((row,i)=>
    row?.machine!==peers[i].machine || row.code!==0 || !Number.isSafeInteger(row.startedAt) ||
    !Number.isSafeInteger(row.finishedAt) || row.finishedAt<row.startedAt || !row.reason) ||
    canonicalJson(strictFleetJson(privateBytes(output,1048576)))!==canonicalJson(rows))throw Error('sync-result-unverified');
  return rows;
}


/** The hub's backup observation is separate from both the pin act and its A08 receipt. */
export function syncBackup(state:MigrationState,parent:string,index:Pin['ref'],read:(ref:Pin['ref'])=>Buffer):Pin['ref'] {
  const {machines,hub,run}=state.spec;
  const result=(target:string,verb:'db:backup-a'|'pin:backup-a')=>{
    const matches=state.children.filter(c=>c.parent===parent && c.target===target && c.verb===verb);
    const child=matches[0]?.result;
    if(matches.length!==1 || child?.outcome!=='success' || child.pin.machine!==target || child.pin.ref.from.run!==run ||
      child.pin.ref.from.slot!=='act')throw Error('sync-backup-origin');
    return child.pin;
  };
  const source=result(hub,'pin:backup-a');
  if(canonicalJson(source.ref)!==canonicalJson(index))throw Error('sync-backup-origin');
  const matches=state.producers.filter(p=>p.machine===hub && p.ref.from.run===run && p.ref.from.action===index.from.action &&
    /^observe-[a-f0-9]{32}$/.test(p.ref.from.slot) && p.ref.artifact.name==='backup-reads.json');
  if(matches.length!==1)throw Error('sync-backup-readback');
  const proof=strictFleetJson(read(matches[0].ref)) as {generation:string;source:Pin;readings:Pin[]};
  if(proof.generation!=='A' || canonicalJson(proof.source)!==canonicalJson(source) || !Array.isArray(proof.readings) ||
    proof.readings.length!==machines.length)throw Error('sync-backup-readback');
  for(const m of machines){
    const reading=proof.readings.find(p=>p.machine===m);
    if(!reading || reading.ref.from.run!==run || reading.ref.from.slot!==matches[0].ref.from.slot ||
      reading.ref.artifact.name!=='backup-read.json' || result(m,'db:backup-a').ref.artifact.name!=='backup.json')throw Error('sync-backup-readback');
  }
  return result(hub,'db:backup-a').ref;
}


/** Consume the single launch right for this A set before entering the v14
 * runtime. A later child cannot reopen that right with a different action. */
export function syncClaim(site:Site,state:MigrationState,parent:string,action:string,index:Pin['ref']):{file:string;bytes:Buffer}{
  const {run,hub,cut}=state.spec;
  const children=state.children.filter(c=>c.parent===parent && c.verb==='db:sync');
  const child=children[0];
  if(site.role!=='hub' || site.machine!==hub || index.from.run!==run || index.from.slot!=='act' || index.artifact.name!=='backup-index.json' ||
    children.length!==1 || child.target!==hub || child.action!==action || child.step!=='prepare' || child.sample!==0 ||
    canonicalJson(child.input)!==canonicalJson({machine:hub,ref:index}) || !state.children.some(c=>c.parent===parent && c.verb==='pin:backup-a' &&
      c.target===hub && c.result?.outcome==='success' && canonicalJson(c.result.pin)===canonicalJson(child.input)))throw Error('sync-claim-invalid');
  const file=artifactPath(site,run,index.from.action,'act','sync-claimed.json');
  return {file,bytes:Buffer.from(canonicalJson({run,parent,action,index,spec:state.specSha256,helper:cut.helper[hub].sha256}))};
}
export function claimSync(site:Site,state:MigrationState,parent:string,action:string,index:Pin['ref']):void {
  const {file,bytes}=syncClaim(site,state,parent,action,index);
  if(state.outcome!=='active' || !state.roots.some(r=>r.intent.action===parent && r.intent.step==='prepare' && !r.result) ||
    state.events.some(e=>e.kind==='revoke-permits') || !state.children.some(c=>c.action===action && !c.result))throw Error('sync-claim-invalid');
  publishEvidence(file,bytes);
  if(!privateBytes(file,8192).equals(bytes))throw Error('sync-claim-invalid');
}
