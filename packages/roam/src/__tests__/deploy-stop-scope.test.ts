import { createHash, randomBytes } from 'node:crypto';
import { bindLaunch, consumeLaunch, grantLaunch, setAdmission } from '../deploy-admission';
import { claimIdLock } from '@spider/herdr/sessions/id-lock';
import { createProcessPresence } from '@spider/herdr/sessions/presence';
import type { SessionId } from '@spider/herdr/contracts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { observeApprovedRoots } from '../deploy-site-producers';
import { sessionDigest } from '../deploy-preflight';
import { preStopScope } from '../deploy-trial-authority';
import { formerWritersIndependent } from '../deploy-ledger-writers';
import { captureWriters } from '../deploy-writer-enrollment';
import type { RetainedSite } from '../deploy-site-record';
import type { Session } from '../deploy-wire';
import { deployFakes } from './deploy-fakes';

async function fixture() {
  const root=mkdtempSync(join(tmpdir(),'stop-scope-')), agentDir=join(root,'agent'), herdr=join(root,'herdr');
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site={...deployFakes().site,root,agentDir}, machine=site.machine, run='00000000-0000-4000-8000-000000000020';
  const boot='boot', uid=process.getuid!(), agentSessions=join(agentDir,'sessions');
  mkdirSync(agentDir,{mode:0o700});mkdirSync(agentSessions,{mode:0o700});mkdirSync(join(root,'roam'),{mode:0o700});
  const presence=createProcessPresence(herdr);
  async function enroll(pid:number) {
    const sessionId=`00000000-0000-4000-8000-0000000000${pid}` as SessionId, file=join(agentSessions,`${pid}.jsonl`);
    const birth=`birth-${pid}`, identity={pid,startIdentity:birth};
    writeFileSync(file,'transcript',{mode:0o600});
    const lock=await claimIdLock(herdr,sessionId,identity,async()=>({kind:'absent'}),{bootId:async()=>boot});
    await presence.record({...identity,sessionId,sessionFile:file,kind:'top-level',sessionName:null,hcAddress:null});
    const session:Session={home:{sessionId,owner:{pid,birth},machine,role:'ordinary',epoch:1,build:'original'},uid,boot,
      core:'core',terminal:`t${pid}`,cwd:root,file,kind:'managed',launcher:'herdr-pane',createdAt:1,provider:'p',model:'m',thinking:'off'};
    return {session,lock,remove:()=>presence.remove(identity)};
  }
  const first=await enroll(11), second=await enroll(12), sessions=[first.session,second.session];
  const writers=await captureWriters(site,{sessions,jobs:[]},[root],boot,{
    async table(){return `11 1 11 ${uid} pi\n12 1 12 ${uid} pi`;},
    async probe(pid){return {uid,boot,birth:`birth-${pid}`,path:'/bin/node',executable:'a'.repeat(64)};},
    async argv(){return ['pi'];},former:formerWritersIndependent,
  });
  const stop={intent:{step:'stop',target:machine,session:first.session.home.sessionId},result:null as null|{kind:string}};
  const history:typeof stop[]=[], state={targets:[{target:machine,history}],roots:[]};
  const record={site,run,sessions,approved:{run,snapshots:{[machine]:{from:{run}}},generations:{[machine]:0}},
    discovery:{roots:[root],rootIdentities:observeApprovedRoots([root]),transcriptRoots:[agentSessions]},
    snapshot:{rosterSha256:sessionDigest(sessions),writers},state,async current(){return state;}} as unknown as RetainedSite;
  return {root,agentSessions,herdr,first,second,stop,history,run,machine,read:()=>preStopScope(record)};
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

it('requires the exact bound launch to replace the stopped process record',async()=>{
  const {root,run,herdr,first,history,stop,machine,read}=await fixture();
  const {sessionId}=first.session.home,action='a'.repeat(64),key=randomBytes(32);
  stop.result={kind:'success'};history.push(stop);
  await first.lock.release();await first.remove();
  const before=await read();
  const restart={intent:{step:'restart',target:machine,session:sessionId,action},result:null};
  history.push(restart);
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  await setAdmission(root,run,'roster');
  await grantLaunch(root,{run,action,session:sessionId,generation:0},createHash('sha256').update(key).digest('hex'));
  const claim=await consumeLaunch(root,sessionId,key);
  const presence=createProcessPresence(herdr),owner={pid:123,startIdentity:'successor'};
  const publish=(startIdentity:string)=>presence.record({...owner,startIdentity,sessionId:sessionId as SessionId,
    sessionFile:first.session.file,kind:'top-level',sessionName:null,hcAddress:null});
  await publish(owner.startIdentity);
  await expect(read()).rejects.toThrow('trial-former-writers-unbound');
  expect(await bindLaunch(root,sessionId,`${action}.${claim!.token}`,{pid:owner.pid,birth:owner.startIdentity})).not.toBeNull();
  const next=await read();
  expect(next.authority).toEqual(before.authority);
  expect(next.former.state).toContainEqual(expect.stringContaining('/herdr/processes/123-'));
  await publish('another birth');
  await expect(read()).rejects.toThrow('trial-former-writers-unbound');
});
