import {recordPauseHold,confirmedPauseHold} from '../deploy-pause-hold';
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {readAdmission} from '../deploy-admission';
import {artifactPath,canonicalJson,actionId,encodeRequest,type Request,type Site} from '../deploy-wire';
import {localCheckpoint,reserveObservation} from '../deploy-site-fence';

function fixture(){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'checkpoint-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run=randomUUID(),site:Site={root,runDir:join(root,'roam/deploy/runs'),agentDir:root,machine:randomUUID(),role:'box'};
  const at={run,action:'a'.repeat(64),slot:'act'};
  mkdirSync(join(site.runDir,run,at.action,'act'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  return {site,at};
}
it('persists the checkpoint before admitting a fence and holds after drift',async()=>{
  const {site,at}=fixture();
  const fence=localCheckpoint(site,at,2,async()=> 'boot');
  await expect(fence.checkpoint()).rejects.toThrow('trial-checkpoint-missing');
  const saved=await fence.close();
  expect(await readAdmission(site.root)).toMatchObject({mode:'closed',generation:2,run:at.run});
  expect(await fence.checkpoint()).toEqual(saved);
  await expect(fence.close()).rejects.toThrow('trial-fence-conflict');
  writeFileSync(artifactPath(site,at.run,at.action,'act','site-fence.json'),'{}');
  await expect(fence.checkpoint()).rejects.toThrow('trial-checkpoint-mismatch');
});
it('does not advance a generation without the matching precondition',async()=>{
  const {site,at}=fixture();
  await expect(localCheckpoint(site,at,4,async()=> 'boot').close()).rejects.toThrow('trial-fence-conflict');
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal',generation:0});
  expect(reserveObservation(site,at).slot).not.toEqual(reserveObservation(site,at).slot);
});

it('a failed pause needs the closed checkpoint, exact inhibition journal and revocation, never a stop permit',async()=>{
  const {site,at}=fixture(),{run}=at,boot='boot',specSha256='b'.repeat(64);
  const action=at.action=actionId(run,site.machine,'pause',specSha256,2);
  mkdirSync(join(site.runDir,run,action,'act'),{recursive:true,mode:0o700});
  const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
  const fence=await localCheckpoint(site,at,2,async()=>boot).close();
  const q:Request={version:1,run,action,role:'act',step:'pause',verb:'pause',target:site.machine,parent:run,revision:4,
    ordinal:2,intentAt:1,nonce:randomUUID(),workerSha256:action,specSha256,inputsSha256:action,input:{name:'spec.json',sha256:specSha256,bytes:1}};
  const put=(name:string,bytes:Buffer)=>writeFileSync(artifactPath(site,run,action,'act',name),bytes,{mode:0o600,flag:'wx'});
  const encode=(v:unknown)=>Buffer.from(canonicalJson(v));
  const bytes=encode({version:1,generation:fence.generation,run,prior:action,source:at});
  const journal={from:at,artifact:{name:'journal.json',bytes:bytes.length,sha256:digest(bytes)}};
  put('request.json',encodeRequest(q));put('journal.json',bytes);put('site-inhibition.json',encode(journal));
  const hold=recordPauseHold(site,q,{fence,journal,binding:action,shimAction:actionId(action,site.machine,'pause',specSha256,0)});
  expect(await confirmedPauseHold(site,q,boot,Error('pause-held'))).toBe(false);
  expect(await confirmedPauseHold(site,q,boot,hold)).toBe(false);
  put('stop-revoked.json',encode({run,machine:site.machine,generation:2,specSha256}));
  expect(await confirmedPauseHold(site,q,boot,hold)).toBe(true);
  expect(await confirmedPauseHold(site,q,'other',hold)).toBe(false);
  expect(await confirmedPauseHold(site,{...q,nonce:randomUUID()},boot,hold)).toBe(false);
  put('ledger-permit.json',encode({}));
  expect(await confirmedPauseHold(site,q,boot,hold)).toBe(false);
});
