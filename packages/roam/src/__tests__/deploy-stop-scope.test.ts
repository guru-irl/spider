import { piSessionId } from "./deploy-session-fixture";
import { createHash, randomBytes } from 'node:crypto';
import { bindLaunch, consumeLaunch, grantLaunch, setAdmission } from '../deploy-admission';
import { createSessionLeases } from '@spider/herdr/sessions/lease';
import { claimIdLock } from '@spider/herdr/sessions/id-lock';
import { createProcessPresence } from '@spider/herdr/sessions/presence';
import type { SessionId, Owner, TerminalAddress } from '@spider/herdr/contracts';
import { createTerminalRegistry } from '@spider/herdr/sessions/registry';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { observeApprovedRoots } from '../deploy-site-producers';
import { sessionDigest } from '../deploy-preflight';
import { preStopScope } from '../deploy-trial-authority';
import { formerWritersIndependent, readLedgerEvidence } from '../deploy-ledger-writers';
import { captureWriters } from '../deploy-writer-enrollment';
import type { RetainedSite } from '../deploy-site-record';
import { actionId, canonicalJson, encodeRequest, type Session } from '../deploy-wire';
import { recoveryJournal } from '../deploy-recovery-journal';
import { parseRestartInputs } from '../deploy-supervisor';
import { deployFakes } from './deploy-fakes';

async function fixture(withTerminal = false, leaseMode?: 'switch'|'bookkeeping'|'wrong pid'|'wrong birth'|'wrong boot'|'other session') {
  const base=mkdtempSync(join(tmpdir(),'stop-scope-')),agentDir=join(base,'agent'),root=join(agentDir,'spider'),herdr=join(root,'herdr');
  onTestFinished(()=>rmSync(base,{recursive:true,force:true}));
  const site={...deployFakes().site,root,agentDir,runDir:join(root,'roam/deploy/runs')}, machine=site.machine, run='00000000-0000-4000-8000-000000000020';
  const boot='boot', uid=process.getuid!(), agentSessions=join(agentDir,'sessions');
  mkdirSync(root,{mode:0o700,recursive:true});mkdirSync(agentSessions,{mode:0o700});mkdirSync(join(root,'roam'),{mode:0o700});
  const presence=createProcessPresence(herdr);
  for(const path of [join(root,'spider.db'),join(root,'roam/journal.db')])writeFileSync(path,'not opened',{mode:0o600});
  async function enroll(pid:number) {
    const sessionId=piSessionId(pid) as SessionId, file=join(agentSessions,`${pid}.jsonl`);
    const birth=`birth-${pid}`, identity={pid,startIdentity:birth};
    writeFileSync(file,'transcript',{mode:0o600});
    const lock=await claimIdLock(herdr,leaseMode==='other session' && pid===11?'different':sessionId,identity,async()=>({kind:'absent'}),{bootId:async()=>leaseMode==='wrong boot'?'other':boot});
    await presence.record({...identity,sessionId,sessionFile:file,kind:'top-level',sessionName:null,hcAddress:withTerminal && pid===11?'t11' as TerminalAddress:null});
    const session:Session={home:{sessionId,owner:{pid,birth},machine,role:'ordinary',epoch:1,build:'original'},uid,boot,
      core:'core',terminal:`t${pid}`,cwd:root,file,kind:'managed',launcher:'herdr-pane',createdAt:1,provider:'p',model:'m',thinking:'off'};
    return {session,lock,remove:()=>presence.remove(identity)};
  }
  const first=await enroll(11), second=await enroll(12), sessions=[first.session,second.session];
  const registry=createTerminalRegistry(herdr);
  const terminal = async (session: Session, pid: number, birth: string, activityId: string) => {
    const owner = {sessionId:session.home.sessionId,sessionFile:session.file,cwd:session.cwd,name:null,generation:'generation',
      terminal:{coreId:session.core,terminalId:session.terminal,address:session.terminal,socket:join(root,'core.sock'),sessionNamespace:'default'}} as Owner;
    await registry.record({owner,activityId,environment:{agentDirectory:agentDir,extensionArguments:[]},recordedAt:pid,coreStartedAt:1,
      launch:{program:'/bin/pi',argv:[],cwd:session.cwd,variables:{}}},{pid,startIdentity:birth});
  };
  if(withTerminal)await terminal(first.session,11,'birth-11','1'.repeat(32));
  if(leaseMode){
    const leases=createSessionLeases(herdr),identity={pid:leaseMode==='wrong pid'?22:11,startIdentity:leaseMode==='wrong birth'?'reused':'birth-11'};
    const own={...presence,async list(){return (await presence.list()).filter(p=>p.pid!==identity.pid);}};
    const lease=await leases.claim(first.session.file,identity,{presence:own,leases,processes:async()=>[],probe:async()=>({kind:'absent'})},
      leaseMode==='switch'?{mode:'switch',sessionId:first.session.home.sessionId as SessionId}:{mode:'bookkeeping'});
    expect(lease.bootId).toBeUndefined();
  }
  const writers=await captureWriters(site,{sessions,jobs:[]},[base],boot,{
    async table(){return `11 1 11 ${uid} pi\n12 1 12 ${uid} pi`;},
    async probe(pid){return {uid,boot,birth:`birth-${pid}`,path:'/bin/node',executable:'a'.repeat(64)};},
    async argv(){return ['pi'];},former:formerWritersIndependent,
  });
  const stop={intent:{step:'stop',target:machine,session:first.session.home.sessionId},result:null as null|{kind:string}};
  const specSha256='d'.repeat(64);
  const history:typeof stop[]=[], state={specSha256,targets:[{target:machine,history}],roots:[]};
  const record={site,run,sessions,approved:{run,workers:{[machine]:'f'.repeat(64)},snapshots:{[machine]:{from:{run}}},generations:{[machine]:0}},
    discovery:{roots:[base],rootIdentities:observeApprovedRoots([base]),transcriptRoots:[agentSessions]},
    snapshot:{rosterSha256:sessionDigest(sessions),writers},state,async current(){return state;}} as unknown as RetainedSite;
  function launch(address:string, generation:number){
    const saved=first.session,session=saved.home.sessionId,action=actionId(run,machine,'restart',specSha256,0);
    const hash=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
    const {provider,model,thinking}=saved,selection={provider,model,thinking};
    const census={from:{run,action:'c'.repeat(64),slot:'act'},artifact:{name:'census-0123456789abcdef.json',sha256:hash('{}'),bytes:2}};
    const inputs=parseRestartInputs({version:1,generation,sessions:[saved],selection,census,pi:{path:'/bin/pi',sha256:'b'.repeat(64)},
      core:{socket:join(root,'core.sock'),coreId:saved.core},expectedBuild:'build',settingsSha256:'e'.repeat(64),selectionSha256:'f'.repeat(64),strict:'migration'});
    const inputsSha256=hash(canonicalJson(inputs));
    const q={version:1 as const,run,parent:run,action,session,target:machine,ordinal:0,revision:1,intentAt:1,step:'restart' as const,verb:'restart' as const,
      role:'act' as const,nonce:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',specSha256,workerSha256:'f'.repeat(64),inputsSha256,input:{name:'spec.json',sha256:specSha256,bytes:2}};
    const dir=join(site.runDir,run,action),prior=join(site.runDir,run,census.from.action,'act');
    for(const path of [join(dir,'act'),join(dir,'inputs'),prior])mkdirSync(path,{recursive:true,mode:0o700});
    writeFileSync(join(prior,census.artifact.name),'{}',{mode:0o600});
    writeFileSync(join(dir,'act','request.json'),encodeRequest(q),{mode:0o600});
    writeFileSync(join(dir,'inputs','inputs.json'),canonicalJson(inputs),{mode:0o600});
    const journal=recoveryJournal(site,q,inputs);
    journal.begin({id:action,kind:'exact-session-launch',machineId:machine,expectedEpoch:saved.home.epoch,args:{sessionId:session}});
    journal.record(action,'exact-attempt',{attemptId:run});journal.record(action,'exact-core',{coreId:saved.core});
    journal.record(action,'exact-terminal',{terminalId:address});
    return {action,inputsSha256};
  }
  return {site,root,agentSessions,herdr,first,second,stop,history,run,machine,terminal,launch,read:()=>preStopScope(record)};
}

it('reopens the real owner lock and presence inventory during stop and after the receipt', async()=>{
  const f=await fixture(), original=await f.read();
  f.history.push(f.stop);
  const actor=await f.read();
  await f.first.lock.release();
  const unlocked=await actor.reobserve();
  expect(original.former.state.filter(path=>!unlocked.state.includes(path))).toEqual([expect.stringContaining('/herdr/id-locks/')]);
  await f.first.remove();
  const observed=await f.read();
  expect(unlocked.state.filter(path=>!observed.former.state.includes(path))).toEqual([expect.stringContaining('/herdr/processes/')]);
  f.stop.result={kind:'success'};
  const after=await f.read();
  expect(after.former).toEqual(observed.former);
  expect(after.authority).toEqual(original.authority);
  expect(after.former.transcripts).toEqual(original.former.transcripts);
});

it.each(['no intent','failed','other owner','unexpected lock','extra transcript','new store'] as const)(
  'does not explain unrelated writer changes by a stop: %s',async change=>{
    const f=await fixture();
    if(change!=='no intent')f.history.push(f.stop);
    f.stop.result={kind:change==='failed'?'failed':'success'};
    await f.first.lock.release();
    if(change==='other owner')await f.second.lock.release();
    if(change==='unexpected lock')await claimIdLock(f.herdr,'extra',{pid:44,startIdentity:'other'},async()=>({kind:'absent'}),{bootId:async()=>'boot'});
    if(change==='extra transcript')writeFileSync(join(f.agentSessions,'new.jsonl'),'new',{mode:0o600});
    if(change==='new store')writeFileSync(join(f.agentSessions,'other.db'),'new',{mode:0o600});
    await expect(f.read()).rejects.toThrow('trial-former-writers-unbound');
  });

async function restart(change:'unmapped'|'same'|'new', reply?:string, generation=0, withLease=false){
  const f=await fixture(change!=='unmapped',withLease?'switch':undefined);
  const {root,run,herdr,first,history,stop,machine,read}=f;
  const {sessionId}=first.session.home,key=randomBytes(32);
  stop.result={kind:'success'};history.push(stop);
  await first.lock.release();await first.remove();
  const leases=createSessionLeases(herdr);
  if(withLease){
    const prior=await leases.get(first.session.file);
    await leases.release(first.session.file,prior!.token,{mode:'switch'});
  }
  const before=await read(),address=change==='new'?'t99':'t11';
  const {action,inputsSha256}=f.launch(reply??address,generation);
  const restart={intent:{step:'restart',target:machine,session:sessionId,action},result:null,inputsSha256};
  history.push(restart);
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  await setAdmission(root,run,'roster');
  await grantLaunch(root,{run,action,session:sessionId,generation:0},createHash('sha256').update(key).digest('hex'));
  const claim=await consumeLaunch(root,sessionId,key);
  const presence=createProcessPresence(herdr),owner={pid:123,startIdentity:'successor'};
  const publish=(startIdentity:string,hcAddress=address)=>presence.record({...owner,startIdentity,sessionId:sessionId as SessionId,
    sessionFile:first.session.file,kind:'top-level',sessionName:null,hcAddress:change==='unmapped'?null:hcAddress as TerminalAddress});
  await publish(owner.startIdentity);
  await expect(read()).rejects.toThrow('trial-former-writers-unbound');
  expect(await bindLaunch(root,sessionId,`${action}.${claim!.token}`,{pid:owner.pid,birth:owner.startIdentity})).not.toBeNull();
  if(withLease){
    await claimIdLock(herdr,sessionId,owner,async()=>({kind:'absent'}),{bootId:async()=>'boot'});
    await leases.claim(first.session.file,owner,{presence,leases,processes:async()=>[],probe:async()=>({kind:'absent'})},{mode:'bookkeeping'});
  }
  return {...f,before,publish,owner,successor:{...first.session,terminal:address}};
}

it.each(['unmapped','same','new'] as const)('requires the exact bound launch to replace the process and terminal records: %s',async change=>{
  const {site,owner,terminal,read,before,successor,publish}=await restart(change);
  if(change!=='unmapped')await terminal(successor,owner.pid,owner.startIdentity,'2'.repeat(32));
  const next=await read();
  expect(next.authority).toEqual(before.authority);
  expect(next.former.state).toContainEqual(expect.stringContaining('/herdr/processes/123-'));
  if(change!=='unmapped'){
    expect(next.former.state).toContainEqual(expect.stringContaining(`/live-${'2'.repeat(32)}-123`));
    const data=await readLedgerEvidence(site,next,async()=>({pins:[],residents:[]}),async()=>[]);
    expect(data.panes.map(row=>row.terminal)).toEqual([successor.terminal]);
    expect(data.claims).toContainEqual(expect.objectContaining({pid:owner.pid,birth:owner.startIdentity}));
    expect(data.files.map(file=>file.path)).toEqual(expect.arrayContaining([...next.former.state]));
  }
  await publish('another birth');
  await expect(read()).rejects.toThrow('trial-former-writers-unbound');
});

it.each(['wrong pid','wrong birth','wrong file','wrong cwd','wrong core','wrong address','wrong reply','wrong generation','extra mapping',
  'unreferenced marker','unreferenced launch','deleted predecessor','changed launch'] as const)(
  'does not treat %s as a terminal replacement',async change=>{
    const {terminal,successor,owner,read,before,publish,herdr,second}=await restart('new',change==='wrong reply'?'t77':undefined,change==='wrong generation'?1:0);
    const row={...successor};
    if(change==='wrong file')row.file=second.session.file;
    if(change==='wrong cwd')row.cwd=herdr;
    if(change==='wrong core')row.core='another';
    await terminal(row,change==='wrong pid'?321:owner.pid,change==='wrong birth'?'another':owner.startIdentity,'2'.repeat(32));
    if(change==='wrong address')await publish(owner.startIdentity,'t77');
    if(change==='extra mapping')await terminal({...row,terminal:'t33'},owner.pid,owner.startIdentity,'3'.repeat(32));
    if(change==='deleted predecessor')unlinkSync(before.former.state.find(path=>path.includes('/live-'))!);
    if(change==='unreferenced marker' || change==='unreferenced launch' || change==='changed launch'){
      const current=(await read()).former.state.filter(path=>!before.former.state.includes(path));
      const path=current.find(path=>path.includes(change==='unreferenced marker'?'/live-':'/launch-environments/'))!;
      const bytes=readFileSync(path);
      if(change==='changed launch')writeFileSync(path,JSON.stringify({...JSON.parse(bytes.toString()),sessionId:second.session.home.sessionId}));
      else writeFileSync(path+'.other',bytes,{mode:0o600});
    }
    await expect(read()).rejects.toThrow(/trial-former-writers-unbound|ledger-former-writers-incomplete/);
  });

it.each(['switch','bookkeeping'] as const)('uses the exact ID lock boot for the real %s lease',async mode=>{
  const f=await fixture(true,mode);
  const data=await readLedgerEvidence(f.site,await f.read(),async()=>({pins:[],residents:[]}),async()=>[]);
  const expected={session:f.first.session.home.sessionId,pid:11,birth:'birth-11',boot:'boot'};
  expect(data.claims.filter(c=>c.session===expected.session && c.boot)).toEqual([expected,expected]);
});

it.each(['wrong pid','wrong birth','wrong boot','other session','missing lock'] as const)('refuses a bootless lease with %s',async problem=>{
  const f=await fixture(true,problem==='missing lock'?'switch':problem);
  if(problem==='missing lock'){ f.history.push(f.stop);await f.first.lock.release(); }
  await expect(readLedgerEvidence(f.site,await f.read(),async()=>({pins:[],residents:[]}),async()=>[])).rejects.toThrow('ledger-writer-incomplete');
});

it('binds the successor lease to the new terminal while watching both marker files',async()=>{
  const f=await restart('new',undefined,0,true);
  await f.terminal(f.successor,f.owner.pid,f.owner.startIdentity,'2'.repeat(32));
  const data=await readLedgerEvidence(f.site,await f.read(),async()=>({pins:[],residents:[]}),async()=>[]);
  expect(data.panes.map(row=>row.terminal)).toEqual(['t99']);
  expect(data.claims.filter(c=>c.session===f.successor.home.sessionId && c.boot)).toEqual(Array(2).fill({
    session:f.successor.home.sessionId,pid:f.owner.pid,birth:f.owner.startIdentity,boot:'boot'}));
  expect(data.files.filter(row=>row.path.includes('/live-'))).toHaveLength(2);
  expect(data.claims).toContainEqual({session:f.first.session.home.sessionId,pid:11,birth:'birth-11'});
});

it('does not excuse an absent lock when a pending stop is not the latest entry',async()=>{
  const f=await fixture();
  f.history.push(f.stop);
  await f.first.lock.release();
  await expect(f.read()).resolves.toBeDefined();
  f.history.push({intent:{...f.stop.intent,session:f.second.session.home.sessionId},result:{kind:'success'}});
  await expect(f.read()).rejects.toThrow('trial-former-writers-unbound');
});
