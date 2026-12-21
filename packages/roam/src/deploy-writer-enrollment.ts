import {pinEventsClient,type EventsClient} from './deploy-events-client';
import {captureTerminalPins,type TerminalPin} from './deploy-writer-terminals';
import {ownerFiles} from './deploy-writer-state';
import {verifyLegacyBroker,type BrokerProof} from './deploy-legacy-broker';
import {createHash} from 'node:crypto';
import {stat} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {privateBytes} from './fleet-observe';
import {canonicalJson,strictFleetJson,type Job,type Session,type Site} from './deploy-wire';
import {parseProcessCandidates} from './deploy-processes';
import {formerWritersIndependent,parseWriterTable,type LedgerEvidence,type WriterIO} from './deploy-ledger-writers';
import {configuredMcpChild,identifyPiChild,type KnownPiChild,type ObservedPiChild} from './deploy-ledger-pause';
import {ledgerPlatform} from './deploy-ledger-descriptors';
import {processArguments} from './deploy-trial-children';
import type {PreStopAuthority} from './deploy-trial-authority';
import type {SnapshotRef} from './deploy-snapshot-map';

const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
function requireWriter(ok:unknown):asserts ok {if(!ok)throw Error('snapshot-writer');}
type Identity=LedgerEvidence['pins'][number] & {argvSha256:string};
export type WriterSnapshot={formerWritersSha256:string;ownerFiles?:readonly string[];terminals?:readonly TerminalPin[];pins:Identity[]};
type Input={sessions?:readonly Session[];jobs:readonly Job[];packageDir?:string;herdr?:EventsClient};
type Reads=Pick<WriterIO,'probe'|'table'> & {
  argv:typeof processArguments;former:typeof formerWritersIndependent;
  gone?(pid:number):Promise<boolean>;now?():number;
};

// A null birth probe can also mean a zombie. Require absence, not just
// an unreadable identity, and refuse if the PID has already reappeared.
async function confirmedGone(pid:number):Promise<boolean>{
  if(process.platform==='linux'){
    try{await stat(`/proc/${pid}/stat`);return false;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return false;}
  }
  try{process.kill(pid,0);return false;}
  catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
}

function childIdentity(site:Site,input:Input,observed:ObservedPiChild,exe:string):KnownPiChild {
  const {session,pid,birth,argv}=observed,argv0=argv[0];
  const configured=configuredMcpChild(observed,site.agentDir,process.platform);
  if(configured)return configured;
  requireWriter(argv0===exe);
  const prefix=(kind:'broker'|'embedding'|'subagent',argvPrefix:readonly string[])=>
    identifyPiChild(observed,{kind,session,pid,birth,argv0,argvPrefix});
  const broker=input.packageDir && prefix('broker',[join(input.packageDir,'dist/intercom/broker.mjs')]);
  const offset=basename(argv0)==='pi'?0:1;
  const child=broker || prefix('embedding',argv.slice(1,4)) || prefix('subagent',argv.slice(1,offset+(argv[offset+2]==='json'?4:3)));
  requireWriter(child);return child;
}

/** The snapshot receipt binds argument vectors by digest; never publish command-line secrets. */
export async function captureWriters(site:Site,input:Input,roots:readonly string[],boot:string,
    io:Reads={...ledgerPlatform(process.platform),argv:processArguments,former:formerWritersIndependent}):Promise<WriterSnapshot>{
  const now=io.now??(()=>performance.now()),deadline=now()+2000;
  // Charge the first pass to the retry budget without limiting a stable first capture.
  const checkBudget=()=>{if(now()>=deadline)throw Error('writer-capture-unstable');};
  let snapshot=await captureAttempt(site,input,roots,boot,io);
  for(let attempt=2;!snapshot && attempt<=3;attempt++){
    checkBudget();
    snapshot=await captureAttempt(site,input,roots,boot,io,checkBudget);
    checkBudget();
  }
  if(!snapshot)throw Error('writer-capture-unstable');
  return snapshot;
}

async function captureAttempt(site:Site,input:Input,roots:readonly string[],boot:string,io:Reads,
    checkBudget?:()=>void):Promise<WriterSnapshot|null>{
  const former=await io.former(site,roots);
  checkBudget?.();
  const table=parseWriterTable(await io.table());
  requireWriter(former.machine===site.machine && input.sessions);
  const owners=new Map<number,Session>(),services=new Map<number,string>();
  for(const session of input.sessions){
    const owner=session.home.owner;
    requireWriter(owner && session.boot===boot && table.has(owner.pid) && !owners.has(owner.pid));
    owners.set(owner.pid,session);
  }
  for(const job of input.jobs)if(job.active){
    requireWriter(table.has(job.pid) && !owners.has(job.pid) && !services.has(job.pid));services.set(job.pid,job.birth);
  }
  // Finish checking the other rows so an exit cannot mask a missing
  // owner, an active service or an unidentified live process later on.
  let unstable=false;
  async function probe(pid:number){
    checkBudget?.();
    const live=await io.probe(pid);
    if(live===null){
      requireWriter(!owners.has(pid) && !services.has(pid) && await (io.gone??confirmedGone)(pid));
      unstable=true;
    }
    return live;
  }
  const pins:Identity[]=[];
  for(const {pid,parent,command,uid} of table.values()){
    const owner=owners.get(pid),service=services.get(pid);
    const seen=new Set([pid]);let ancestor=parent;
    while(table.has(ancestor) && !owners.has(ancestor)){
      requireWriter(!seen.has(ancestor));seen.add(ancestor);ancestor=table.get(ancestor)!.parent;
    }
    const host=owners.get(ancestor),kind=parseProcessCandidates(`${pid} ${command}`)[0]?.kind;
    if(!owner && !service && !host && !kind){
      requireWriter(!input.herdr || !command.includes(`${input.herdr.binary} events --json`));
      continue;
    }
    const live=await probe(pid);
    if(live===null)continue;
    requireWriter(live?.path && live.boot===boot && live.uid===uid);
    checkBudget?.();
    const {birth,path,executable}=live,argv=await io.argv(pid);
    requireWriter(argv.length && argv[0]);
    let role:Identity['role'],child:KnownPiChild|undefined;
    if(owner){
      requireWriter(!host && kind==='pi' && owner.uid===uid && owner.home.owner?.birth===birth);role='owner';
    }else if(service){
      requireWriter(!host && service===birth);role='service';
    }else if(host){
      const session=host.home.sessionId,client=input.herdr;
      if(client && (argv[0]===client.binary || argv[1]===client.binary || argv.at(-2)==='events' && argv.at(-1)==='--json')){
        const listener=pinEventsClient(argv,client,{path,executable});
        requireWriter(listener && parent===ancestor && uid===host.uid && host.home.owner?.pid===parent);
        const liveOwner=await probe(parent);
        requireWriter(liveOwner?.birth===host.home.owner.birth && liveOwner.uid===uid && liveOwner.boot===boot);
        child={session,pid,birth,...listener};
      }else child=childIdentity(site,input,{session,pid,birth,argv},path);
      role=child.kind==='broker'?'broker':'child';
    }else{
      requireWriter(kind==='broker' && input.packageDir && argv[0]===path && argv[1]===join(input.packageDir,'dist/intercom/broker.mjs'));
      role='broker';
    }
    const end=await probe(pid);
    if(end===null)continue;
    requireWriter(end && end.birth===birth && end.boot===boot && end.executable===executable && end.uid===uid && end.path===path);
    pins.push({pid,uid,boot,birth,path,executable,role,argvSha256:hash(argv),...(child?{child}:{})});
  }
  if(unstable)return null;
  checkBudget?.();
  const candidates=new Set(input.sessions.flatMap(row=>ownerFiles(site,row)));
  const captured=former.state.filter(path=>candidates.has(path));
  const terminals=await captureTerminalPins(site,input.sessions,former.state);
  return {formerWritersSha256:hash(former),...(terminals.length?{terminals}:{}),...(captured.length?{ownerFiles:captured}:{}),pins:pins.sort((a,b)=>a.pid-b.pid)};
}

type Enrollment={machine:Site['machine'];specSha256:string;revision:number;snapshot:SnapshotRef;rosterSha256:string;writers:WriterSnapshot};
export type WriterFrame={machine:Site['machine'];specSha256:string;revision:number;authority:PreStopAuthority;pins:Identity[]};
type WriterDocument={name:'writer-authority.json';sha256:string;frame:WriterFrame};
export function writerDocument({machine,specSha256,revision,snapshot,rosterSha256,writers}:Enrollment):WriterDocument{
  requireWriter(writers && /^[a-f0-9]{64}$/.test(writers.formerWritersSha256) && Array.isArray(writers.pins));
  const authority={snapshot,rosterSha256,formerWritersSha256:writers.formerWritersSha256};
  const frame={machine,specSha256,revision,authority,pins:structuredClone(writers.pins)};
  return {name:'writer-authority.json',sha256:hash(frame),frame};
}
export function verifyWriterDocument(input:Enrollment,value:unknown):WriterFrame{
  const expected=writerDocument(input);
  if(canonicalJson(expected)!==canonicalJson(value))throw Error('trial-writer-authority-mismatch');
  return expected.frame;
}

export function checkWriterSnapshot(value:WriterSnapshot,input:Input,boot:string,uid:number):void{
  requireWriter(value && /^[a-f0-9]{64}$/.test(value.formerWritersSha256) && Array.isArray(value.pins));
  const owners=new Map(input.sessions?.map(s=>[s.home.owner?.pid,s]));
  const services=new Map(input.jobs.flatMap(j=>j.active?[[j.pid,j.birth] as const]:[]));
  const seen=new Set<number>();
  for(const pin of value.pins){
    requireWriter(pin && Number.isSafeInteger(pin.pid) && pin.pid>0 && !seen.has(pin.pid) && pin.uid===uid && pin.boot===boot &&
      typeof pin.birth==='string' && pin.birth && pin.path?.startsWith('/') && /^[a-f0-9]{64}$/.test(pin.executable) && /^[a-f0-9]{64}$/.test(pin.argvSha256));
    seen.add(pin.pid);
    if(pin.role==='owner')requireWriter(!pin.child && owners.get(pin.pid)?.home.owner?.birth===pin.birth && owners.delete(pin.pid));
    else if(pin.role==='service')requireWriter(!pin.child && services.get(pin.pid)===pin.birth && services.delete(pin.pid));
    else {
      requireWriter(pin.role==='broker' || pin.role==='child' && pin.child);
      if(pin.child)requireWriter(pin.child.pid===pin.pid && pin.child.birth===pin.birth && (pin.child.kind==='broker')===(pin.role==='broker') &&
        input.sessions?.some(s=>s.home.sessionId===pin.child!.session));
    }
  }
  requireWriter(!owners.size && !services.size);
}

/** A restart can replace a process identity, not enroll a new command. The
 * independent writer scan still verifies ancestry, sockets, clients and FDs. */
export async function recoverDescendants(site:Site,pins:readonly Identity[],owners:readonly {session:string;pid:number;birth:string}[],
    proof:BrokerProof,io:Pick<Reads,'probe'|'table'|'argv'> & Partial<Pick<ReturnType<typeof ledgerPlatform>,'sockets'>>={...ledgerPlatform(process.platform),argv:processArguments},
    brokerBuild:()=>unknown=()=>strictFleetJson(privateBytes(join(site.agentDir,'intercom','broker-build.json'),4096))):Promise<Identity[]>{
  const result=structuredClone([...pins]);
  if(!owners.length)return result;
  const table=parseWriterTable(await io.table()),bound=new Map(owners.map(owner=>[owner.pid,owner.session]));
  for(const {pid,birth} of owners)requireWriter(table.has(pid) && (await io.probe(pid))?.birth===birth);
  const replaced=new Set<number>();
  for(const {pid,parent,command,uid} of table.values()){
    let ancestor=parent;
    const seen=new Set([pid]);
    while(table.has(ancestor) && !bound.has(ancestor)){
      requireWriter(!seen.has(ancestor));seen.add(ancestor);ancestor=table.get(ancestor)!.parent;
    }
    const session=bound.get(ancestor),broker=parseProcessCandidates(`${pid} ${command}`)[0]?.kind==='broker';
    if(!session && (!broker || pins.some(pin=>pin.pid===pid)))continue;
    const live=await io.probe(pid),argv=await io.argv(pid),digest=hash(argv);
    requireWriter(live && live.uid===uid && !pins.some(pin=>pin.pid===pid));
    if(broker && proof.legacyBroker)await verifyLegacyBroker(site,proof.legacyBroker,{pid,uid,birth:live.birth,boot:live.boot},io);
    const matches=pins.filter(pin=>pin.uid===uid && pin.boot===live.boot && pin.executable===live.executable && pin.path===live.path &&
      pin.argvSha256===digest && (broker?pin.role==='broker':pin.role==='child' && pin.child?.session===session));
    const old=matches[0];
    requireWriter(matches.length===1 && !replaced.has(old.pid) && !table.has(old.pid) && await io.probe(old.pid)===null);
    replaced.add(old.pid);
    const birth=live.birth,next={...old,pid,birth};
    if(broker && !proof.legacyBroker){
      const {brokerSha256}=proof;
      requireWriter(/^[a-f0-9]{64}$/.test(brokerSha256) && canonicalJson(brokerBuild())===canonicalJson({version:1,pid,birth,boot:old.boot,sha256:brokerSha256}));
    }
    if(session){
      if(old.child?.kind==='herdr-events')requireWriter(parent===ancestor && table.get(parent)?.uid===uid);
      const expected=old.child??{kind:'broker' as const,argv0:argv[0],argvPrefix:[argv[1]]};
      const child=identifyPiChild({session,pid,birth,argv},{...expected,session,pid,birth},site.agentDir);
      requireWriter(child && broker===(child.kind==='broker'));next.child=child;
    }else{
      requireWriter(broker && !old.child);
    }
    result[pins.indexOf(old)]=next;
  }
  return result;
}
