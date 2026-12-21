import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test,expect} from 'vitest';
import {fixtureBuild} from './deploy-fakes';
import {runDeploy} from '../deploy-cli';
import * as records from '../fleet-record';
import {migrationJournal,type MigrationSpec} from '../fleet-migration';
import {canonicalJson} from '../deploy-wire';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const run=id(10),machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],digest=hash('release');
const workers=Object.fromEntries(machines.map(m=>[m,hash(m)]));
const spec:MigrationSpec={version:3,hub,run,machines,build:fixtureBuild,readyAt:1,schema:15,runtime:'node',drainBudgetMs:120000,
  archiveSha256:digest,releaseSha256:digest,rosterSha256:digest,scopeSha256:digest,authoritySha256:digest,settings:workers,...records.workerPins(run,workers),
  homes:[],generations:Object.fromEntries(machines.map(m=>[m,2])),cutPin:{attempt:run,sha256:hash('retained'),bytes:42},
  cut:{id:'ledger-v15',mode:'trial',attempt:run,approval:hash('approval'),scope:hash('scope'),release:digest,old:workers,helper:digest,policy:digest,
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
  expect((await records.readDeployRun(dir)).v).toBe(3);
  expect(readFileSync(join(dir,'fleet.json'))).toEqual(prior);
  writeFileSync(join(dir,'spec.json'),'{}');
  await expect(records.readDeployRun(dir)).rejects.toThrow();
});
test('no compatible driver refuses release before enrollment, caching or approval use',async()=>{
  const err:string[]=[];let reads=0;
  expect(await runDeploy('/not-used',['--release','/file.tgz'],{out:()=>{},err:s=>err.push(s)},{async enrollment(){reads++;throw Error('unexpected');}})).toBe(1);
  expect(reads).toBe(0);
  expect(err.join('')).toContain('driver unavailable');
});
