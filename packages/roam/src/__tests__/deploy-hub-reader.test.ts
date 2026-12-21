import {helperPins} from './deploy-helper-fixture';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test,expect,vi,onTestFinished} from 'vitest';
import {fixtureBuild} from './deploy-fakes';
import {runDeploy} from '../deploy-cli';
import * as records from '../fleet-record';
import {migrationJournal,replayMigration,type MigrationLog,type MigrationSpec} from '../fleet-migration';
import * as reader from '../deploy-hub-reader';
import {actionId,canonicalJson,encodeRequest,type Site} from '../deploy-wire';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const run=id(10),machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],digest=hash('release');
const workers=Object.fromEntries(machines.map(m=>[m,hash(m)]));
const spec:MigrationSpec={version:3,hub,run,machines,build:fixtureBuild,readyAt:1,schema:15,runtime:'node',drainBudgetMs:120000,
  archiveSha256:digest,releaseSha256:digest,rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:workers,...records.workerPins(run,workers),
  homes:[],generations:Object.fromEntries(machines.map(m=>[m,2])),cutPin:{attempt:run,sha256:hash('retained'),bytes:42},
  cut:{id:'ledger-v15',mode:'trial',attempt:run,approval:hash('approval'),scope:hash('scope'),release:digest,old:workers,helperManifestSha256:'a'.repeat(64),helper:helperPins(Object.keys(workers),digest),policy:digest,
    window:{start:1,end:Number.MAX_SAFE_INTEGER},environment:'isolated'}};
test('status reads a sealed migration journal without contact or mutation',async ({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'v3-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'roam/deploy/runs',run);mkdirSync(dir,{recursive:true,mode:0o700});
  const journal=migrationJournal(dir,spec,{actionId:()=>digest,verify:()=>false,beforeIntent:async()=>false});
  await journal.open();
  const prior=readFileSync(join(dir,'fleet.json')),out:string[]=[];
  expect(await runDeploy(root,['--status',run],{out:s=>out.push(s),err:()=>{}})).toBe(3);
  expect(JSON.parse(out.join(''))).toMatchObject({version:3,run,outcome:'active'});
  expect((await records.readFleetRecordAny(dir)).v).toBe(3);
  expect(readFileSync(join(dir,'fleet.json'))).toEqual(prior);
  writeFileSync(join(dir,'spec.json'),'{}');
  await expect(records.readFleetRecordAny(dir)).rejects.toThrow();
});
test.each([['trial-restored',1],['trial-complete',0],['active',3],['blocked',1]] as const)('status and resume report %s',async(outcome,exit)=>{
  const root=mkdtempSync(join(tmpdir(),'v3-state-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'roam/deploy/runs',run);mkdirSync(dir,{recursive:true,mode:0o700});
  await migrationJournal(dir,spec,{actionId:()=>digest,verify:()=>false,beforeIntent:async()=>false}).open();
  const record=await records.readFleetRecordAny(dir);
  if(record.v!==3)throw Error('migration expected');
  const reader=vi.spyOn(records,'readFleetRecordAny').mockResolvedValue({v:3,run:{...record.run,outcome}});
  onTestFinished(()=>{reader.mockRestore();});
  const unused=async():Promise<never>=>{throw Error('unexpected dispatch');};
  const ports={async ownerOperation(){return 'trial' as const;},trial:{bindings:unused,pipeline:unused,retirementFiles:unused},
    async launchDeploy(){return {run,cli:'resume'};}};
  for(const flag of ['--status','--resume']){
    const out:string[]=[];
    expect(await runDeploy(root,[flag,run],{out:s=>out.push(s),err:()=>{}},ports)).toBe(exit);
    expect(JSON.parse(out.join(''))).toMatchObject({run,outcome});
  }
});
test('no compatible driver refuses release before enrollment, caching or approval use',async()=>{
  const err:string[]=[];let reads=0;
  expect(await runDeploy('/not-used',['--release','/file.tgz'],{out:()=>{},err:s=>err.push(s)},{async enrollment(){reads++;throw Error('unexpected');}})).toBe(1);
  expect(reads).toBe(0);
  expect(err.join('')).toContain('driver unavailable');
});

test('replays the delivered head on a peer without opening the hub, and refuses a forged row or unverified revocation',({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'peer-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site=(machine:string):Site=>{
    const base=join(root,machine),runDir=join(base,'roam/deploy/runs');
    for(const dir of [runDir,join(runDir,run),join(runDir,run,'site')])mkdirSync(dir,{mode:0o700,recursive:true});
    return {machine,root:base,agentDir:base,runDir,role:machine===hub?'hub':'box'};
  };
  const source=site(hub),target=site(machines[1]),m=target.machine,dir=join(source.runDir,run);
  const specSha256=hash(spec),nonce=id(51),action=actionId(run,m,'preflight',specSha256,0);
  const effect={step:'preflight' as const,target:m,action};
  const clock=(at:number)=>({boot:id(55),mono:at,up:at,at});
  const log:MigrationLog={spec,specSha256,revision:2,start:clock(1000),journal:[
    {...clock(1001),nonce,event:{...effect,kind:'intent',inputsSha256:digest}},
    {...clock(1002),event:{...effect,kind:'unpublished'}},
  ]};
  const request=encodeRequest({...effect,version:1,run,parent:run,ordinal:0,revision:1,intentAt:1001,verb:'preflight',role:'act',nonce,
    specSha256,workerSha256:workers[m],inputsSha256:digest,input:{name:'spec.json',bytes:Buffer.byteLength(canonicalJson(spec)),sha256:specSha256}});
  mkdirSync(join(dir,'outbox'),{mode:0o700});writeFileSync(join(dir,'outbox',`${action}.json`),request,{mode:0o600});
  expect(()=>reader.workerEvidence(source,target,log)).toThrow('transition-invalid');
  writeFileSync(join(dir,`${action}.revoked`),request,{mode:0o600});
  const verified=reader.workerEvidence(source,target,log);
  const approved={spec,documents:{}},body={seq:0,prev:null,approvedSha256:hash(approved),log,documents:{'journal-evidence':verified}};
  const head=hash(body);
  for(const [name,value] of [['approved',approved],['log',{...body,digest:head}]] as const)
    writeFileSync(join(target.runDir,run,'site',`${name}.json`),canonicalJson(value),{mode:0o600});
  rmSync(dir,{recursive:true});
  const ports=reader.workerPorts(target,run,head);
  expect(replayMigration(log,spec,ports).targets[1].history[0].result?.kind).toBe('unpublished');
  const changed=structuredClone(log);changed.journal[1].at++;
  expect(()=>replayMigration(changed,spec,ports)).toThrow('transition-invalid');
  expect(ports.confirmedRevocations!(spec,{revision:1,at:1000,sites:[{machine:m,pause:action,generation:2}]})).toEqual([]);
  expect(()=>reader.workerPorts(target,run,digest)).toThrow('head-mismatch');
  const file=join(target.runDir,run,action,'act','started.json');mkdirSync(join(target.runDir,run,action,'act'),{recursive:true,mode:0o700});
  writeFileSync(file,'{}',{mode:0o600});
  expect(()=>replayMigration(log,spec,ports)).toThrow('transition-invalid');
});
