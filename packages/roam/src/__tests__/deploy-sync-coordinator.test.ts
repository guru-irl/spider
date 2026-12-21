import * as coordinator from '../deploy-hub-delivery';
import {observeStatuses} from '../deploy-ledger-delivery';
import {readV14Statuses} from '../deploy-v14-streams';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {expect,onTestFinished,test} from 'vitest';
import {applyCensus,readCold,containConversion} from '../deploy-hub-bindings';
import {journalParts,planIndex,readPreparationOutput} from '../deploy-preparation-plan';
import {hubPreparation} from '../deploy-hub-preparation';
import {physicalDelivery} from '../deploy-hub-delivery';
import {claimSync} from '../deploy-sync-process';
import {digest,encode,slot,type HubChannel} from '../deploy-hub-channel';
import {artifactPath,encodeReceipt,type Site} from '../deploy-wire';
import type {MigrationState,Pin} from '../fleet-migration';
import type {Driver} from '../deploy-driver';
import {helperPins} from './deploy-helper-fixture';

function fixture(){
  const root=mkdtempSync(join(tmpdir(),'physical-sync-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
  const machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],run=id(9),parent=digest(encode(run));
  const site:Site={root,agentDir:root,runDir:join(root,'runs'),machine:hub,role:'hub'};
  const cohort=machines.map((id,i)=>({id,core:`core-${i}`}));
  const cut={helper:helperPins(machines,parent),scope:parent,old:Object.fromEntries(machines.map(m=>[m,parent]))};
  const spec={machines,hub,run,cut,workers:cut.old,homes:[],generations:Object.fromEntries(machines.map(m=>[m,2]))};
  const path=(from:Pin['ref']['from'],name:string,machine=hub)=>artifactPath(machine===hub?site:
    {...site,runDir:join(site.runDir,run,'replicas',machine)},run,from.action,from.slot,name);
  function put(file:string,data:Buffer){
    mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,data,{mode:0o600});
  }
  function pin(machine:string,name:string,value:unknown,location='act',action=digest(encode([machine,name]))):Pin {
    const from={run,action,slot:location},data=encode(value);
    put(path(from,name,machine),data);
    return {machine,ref:{from,artifact:{name,sha256:digest(data),bytes:data.length}}};
  }
  function read({machine,ref:{from,artifact}}:Pin){
    const data=readFileSync(path(from,artifact.name,machine));expect(digest(data)).toBe(artifact.sha256);return data;
  }
  const child=(verb:string,pin:Pin)=>({parent,step:'prepare',action:pin.ref.from.action,target:pin.machine,verb,sample:0,nonce:id(52),result:{outcome:'success',pin}});
  const inventories=machines.map(machine=>pin(machine,'inventory.json',{digest:parent}));
  const backups=machines.map(machine=>pin(machine,'backup.json',{machine,generation:'A',inventory:parent}));
  const publication=pin(hub,'backup-index.json',{version:1,generation:'A',run,parent,backups});
  const readings=machines.map((machine,i)=>({run,machine,source:backups[i],nonce:id(7),at:1,readiness:{helper:parent,
    keys:i===1?['global']:['global','repo:main'],pending:{map:0,operation:0,move:0,launch:0}}}));
  const verified=machines.map((machine,i)=>pin(hub,'backup-verified.json',{version:1,machine,backup:backups[i].ref,verified:true},slot(id(7)),backups[i].ref.from.action));
  function proof(){return pin(hub,'backup-reads.json',{generation:'A',source:publication,verified,
    readings:readings.map(row=>pin(row.machine,'backup-read.json',row,slot(id(7))))},slot(id(7)),publication.ref.from.action);}
  const state={spec,specSha256:digest(encode(spec)),revision:31,outcome:'active',events:[],roots:[{intent:{step:'prepare',action:parent},result:null}],
    children:[...inventories.map(p=>child('db:inventory',p)),...backups.map(p=>child('db:backup-a',p)),child('pin:backup-a',publication)],
    producers:[proof()],planned:[],targets:machines.map(target=>({target,history:[{intent:{step:'pause',action:digest(encode(target))},result:{kind:'success'}}]})),
  } as unknown as MigrationState;
  const sessions={busy:'',restarted:'',observed:new Set<string>()};
  const channel={fresh:async(p:Pin)=>read(p),evidence:{read},async refresh(machine:string,q:{kind:string;nonce:string;action:string},revision:number){
    expect(q.kind).toBe('cold');expect(revision).toBe(state.revision);
    if(machine===sessions.restarted)throw Error('herdr-core-restarted');
    const location=slot(q.nonce),writers=pin(machine,'writers.json',{},location,q.action).ref.artifact;
    const census={strictness:'migration',homes:[],turns:[],valid:true,unknown:0,busy:[],writers},restarters={strictness:'migration',ok:true};
    const saved=pin(machine,'ledger-cold.json',{kind:'cold',census,restarters},'act',q.action);
    const at=Date.now(),expiresAt=at+120000;
    sessions.observed.add(machine);
    const observation=pin(machine,'cold-read.json',{role:'cold',slot:location,at,expiresAt,machine,generation:2,specSha256:state.specSha256,
      pin:saved,census:{...census,unknown:machine===sessions.busy?1:0},restarters},location,q.action).ref;
    return {kind:'cold',pin:saved,observation,expiresAt};
  }} as unknown as HubChannel;
  const driver={sites:machines,cut,run:state,check:async()=>{}} as unknown as Driver;
  const open=()=>physicalDelivery(channel,state.spec,site,cohort,async()=>state);
  const rows=machines.slice(1).map(machine=>({machine,code:0,startedAt:10,finishedAt:15,reason:'done'}));
  const sync=pin(hub,'sync.json',rows),act=(name:string)=>path(sync.ref.from,name);
  function start(){
    const job={...child('db:sync',sync),input:publication,result:null};
    Object.assign(state,{children:[...state.children,job]});
    claimSync(site,state,parent,job.action,publication.ref);
    return ()=>{
      Object.assign(job,{result:{outcome:'success',pin:sync}});
      const owner=spawnSync(process.execPath,['-e',''],{env:{}});expect(owner.status).toBe(0);
      const receipt=encodeReceipt({role:'act',version:1,run,nonce:job.nonce,machine:hub,workerSha256:parent,boot:'boot',
        action:job.action,outcome:'success',effectSha256:parent,artifacts:[sync.ref.artifact]});
      put(act('started.json'),encode({pid:owner.pid,birth:'fixture'}));put(act('receipt.json'),receipt);
      put(act('exit.json'),encode({pid:owner.pid,exit:0,digest:digest(receipt)}));
      put(act('sync-result.json'),Buffer.from(JSON.stringify(rows)));
    };
  }
  return {driver,site,state,open,cohort,channel,sessions,readings,proof,publication,parent,act,start,sync,put,read,rows};
}

test('builds stable delivery scope from all eight A observations and refuses pending or unrelated work',async()=>{
  const f=fixture(),ports=f.open(),read=()=>ports.context(f.driver);
  const c=await read();
  expect(c.sites.map(s=>s.common)).toEqual([['global','repo:main'],['global'],...Array(6).fill(['global','repo:main'])]);
  expect(c.configured).toHaveLength(7);expect(c.grant.peers).toHaveLength(7);
  expect(await f.open().context(f.driver)).toEqual(c);
  f.readings[2].readiness.pending.map=1;Object.assign(f.state,{producers:[f.proof()]});
  await expect(read()).rejects.toThrow();
  f.readings[2].readiness.pending.map=0;Object.assign(f.state,{producers:[f.proof()]});
  f.state.children[1].parent='f'.repeat(64);await expect(read()).rejects.toThrow();
});

test('status counts only the stores shared with each of seven peers, even with an extra cached cursor',async()=>{
  const f=fixture(),{site,state,rows,cohort}=f,{hub,run}=state.spec,root=site.root;
  const global={storeKey:'global',stream:run,through:2},repo={storeKey:'repo:main',stream:hub,through:1};
  const stores=[global,repo].map(({storeKey,stream},i)=>{
    const file=join(root,`${i}.db`),db=new DatabaseSync(file);
    try {
      db.exec(`PRAGMA user_version=14; PRAGMA synchronous=OFF;
        CREATE TABLE roam_meta(id,machine_id,stream_id,store_key);
        CREATE TABLE roam_changes(seq); INSERT INTO roam_changes VALUES (3);
        CREATE TABLE roam_receipts(peer_machine,peer_stream,after_seq,batch_id);
        CREATE TABLE roam_cursors(peer_machine,peer_stream,last_seq)`);
      db.prepare('INSERT INTO roam_meta VALUES (1,?,?,?)').run(hub,stream,storeKey);
    } finally {db.close();}
    chmodSync(file,0o600);return file;
  });
  function cache(first:typeof global[]){
    const db=new DatabaseSync(stores[0]);
    try {
      db.exec('PRAGMA synchronous=OFF; DELETE FROM roam_cursors');
      for(const {machine} of rows){
        const observation={machineId:machine,connected:true,observedAt:11,lastSyncAt:14,cursors:machine===rows[0].machine?first:[global,repo]};
        db.prepare("INSERT INTO roam_cursors VALUES ('',?,0)").run(`spider-local:sync-peer:${JSON.stringify([machine,{observation}])}`);
      }
    } finally {db.close();}
  }
  const at=f.sync.ref.from,ports=f.open();
  const status=async()=>{
    const peers=await coordinator.statusPeers(site,state,cohort);
    const data={sources:{version:1 as const,machine:hub,globalRoot:root,projects:[],repos:[],transcriptRoots:[],additional:[]},stores,state:[],replyBytes:1024};
    const inventory={...data,digest:digest(encode(data))};
    const result=await observeStatuses(site,inventory,at,ports.cold,rows,peers.toReversed(),(files,windows)=>readV14Statuses(files,hub,windows));
    return result.map(row=>row.backlog);
  };
  cache([global]);
  await expect(status()).resolves.toEqual([1,3,3,3,3,3,3]);
  cache([global,repo]);
  await expect(status()).resolves.toEqual([1,3,3,3,3,3,3]);
  for(const through of [-1,4]){
    cache([global,{...repo,through}]);
    await expect(status()).rejects.toThrow('delivery-status-invalid');
  }
  cache([global]);
  f.readings[1].readiness.keys.push('repo:main');Object.assign(state,{producers:[f.proof()]});
  await expect(status()).rejects.toThrow('delivery-status-invalid');
  cache([global,repo]);
  const window=rows[0];
  for(const common of [['repo:main'],['global','global']]){
    expect(()=>readV14Statuses(stores,hub,[{...window,common}])).toThrow('delivery-status-invalid');
  }
  stores.pop();
  await expect(status()).rejects.toThrow('delivery-status-invalid');
});

test('the A grant is single-use; a success row cannot replace drain, worker exit and closure',async()=>{
  const f=fixture(),ports=f.open(),d=f.driver;
  expect(await ports.prior(d)).toBe('unpublished');
  const complete=f.start();expect(await ports.prior(d)).toBe('existing');
  expect(()=>claimSync(f.site,f.state,f.parent,f.sync.ref.from.action,f.publication.ref)).toThrow();
  await expect(ports.close(d)).rejects.toThrow();
  complete();expect(await ports.settle(d)).toBe('gone');
  expect(await ports.syncRows(d)).toEqual(f.rows);
  f.put(f.act('sync-result.json'),encode([]));await expect(ports.close(d)).rejects.toThrow();
  f.put(f.act('sync-result.json'),Buffer.from(JSON.stringify(f.rows)));await ports.close(d);await f.open().close(d);
  f.put(f.act('started.json'),encode({pid:process.pid,birth:'fixture'}));await expect(ports.close(d)).rejects.toThrow();
});


test('a surviving peer handler blocks closure even when the hub drained and exited',async()=>{
  const f=fixture(),ports=f.open(),d=f.driver;
  f.start()();f.sessions.busy=d.sites[3];
  expect(await ports.settle(d)).not.toBe('gone');
  await expect(ports.close(d)).rejects.toThrow();
  f.sessions.busy='';await ports.close(d);
  const proof=await ports.gone(d,d.sites);
  expect(proof.proof.peersGone).toEqual(d.sites.slice(1));
  expect(f.read(proof.ref)).toEqual(encode(proof.proof));
  f.sessions.busy=d.sites[5];
  await expect(ports.gone(d,d.sites)).rejects.toThrow();
});


test('the locked first apply decision requires all eight current core and keep observations',async()=>{
  const {state,channel,sessions}=fixture();
  Object.assign(state.spec.cut,{mode:'apply',window:{start:Date.now()-1,end:Date.now()+120000}});
  const event={kind:'child',first:{child:{verb:'db:apply'}}} as Parameters<ReturnType<typeof applyCensus>>[1];
  const authorize=applyCensus(channel,async()=>true);
  sessions.restarted=state.spec.machines[4];
  await expect(authorize(state,event,Date.now())).rejects.toThrow('herdr-core-restarted');
  sessions.restarted='';sessions.observed.clear();
  expect(await authorize(state,event,Date.now())).toBe(true);
  expect(sessions.observed.size).toBe(8);
  sessions.observed.clear();
  const unchanged=applyCensus(channel,async()=>!sessions.observed.size);
  expect(await unchanged(state,event,Date.now())).toBe(false);
  expect(sessions.observed.size).toBe(8);
  sessions.observed.clear();
  expect(await applyCensus(channel,async()=>false)(state,event,Date.now())).toBe(false);
  expect(sessions.observed.size).toBe(0);
});


test('the planner resolves original parts to the unique hub transfers from the same preparation',async()=>{
  const {state,parent,driver,channel,site}=fixture(),{machines,hub}=state.spec;
  const pairs=machines.map((m,i)=>{
    const artifact={name:'part-first.json',sha256:digest(encode(m)),bytes:1};
    const original={machine:m,ref:{from:{run:state.spec.run,action:digest(encode([m,i])),slot:'act'},artifact}};
    const local=i?{machine:hub,ref:{from:{run:state.spec.run,action:digest(encode([m,hub])),slot:'in'},artifact}}:original;
    return {original,local};
  });
  const children=pairs.map(({original})=>({parent,step:'prepare',action:original.ref.from.action,target:original.machine,verb:'db:collect',sample:0,result:{outcome:'success',pin:original}}));
  const transfers=pairs.slice(1).map(({original,local})=>({parent,kind:'transfer',source:original,pin:local}));
  Object.assign(state,{children,transfers});
  expect(journalParts(state)).toEqual(pairs);
  expect(planIndex(pairs)).not.toBe(planIndex([...pairs].reverse()));
  const scope={cohort:machines.map(id=>({id,core:id})),limits:Object.fromEntries(machines.map(id=>[id,{planBytes:12,partBytes:20}]))} as unknown as import('../deploy-cut-approval').ScopeDocument;
  state.spec.cut.scope=digest(encode(scope));
  const input=hubPreparation(site,channel,scope,async()=>state).inputDocument;
  const refs=pairs.flatMap(p=>[p.original,p.local]);
  expect(await input(driver,hub,'db:plan',0,refs)).toEqual({version:1,verb:'db:plan',partsSha256:planIndex(pairs),limit:12});
  await expect(input(driver,hub,'db:plan',0,[...refs].reverse())).rejects.toThrow();
  transfers[0].parent=digest(encode('other'));
  expect(()=>journalParts(state)).toThrow();
  transfers[0].parent=parent;transfers.push(transfers[0]);
  expect(()=>journalParts(state)).toThrow();
});

test('independent preparation readback rejects a substituted output or receipt nonce',()=>{
  const f=fixture();f.start()();
  const child=f.state.children.at(-1)!;
  expect(readPreparationOutput(f.site,f.state,child,'sync.json').data).toEqual(encode(f.rows));
  expect(()=>readPreparationOutput(f.site,f.state,{...child,nonce:f.state.spec.run},'sync.json')).toThrow();
  f.put(f.act('sync.json'),encode([]));
  expect(()=>readPreparationOutput(f.site,f.state,child,'sync.json')).toThrow();
});

test('restore reopens the revoked sync on the hub, including the original closed claim and drain',async()=>{
  const f=fixture(),ports=f.open(),d=f.driver;
  const state=()=>({...f.state,events:[{kind:'revoke-permits' as const,revision:32,at:20}],roots:f.state.roots.map(r=>({...r,result:{}}))} as unknown as MigrationState);
  const check=()=>coordinator.requireSyncRevoked(f.site,state());
  expect(check).not.toThrow();
  const complete=f.start();
  expect(check).toThrow('sync-unsettled');
  const failure={...state(),children:f.state.children.map(c=>c.verb==='db:sync'?{...c,result:{outcome:'failed',pin:null,observation:null}}:c)} as MigrationState;
  expect(()=>coordinator.requireSyncRevoked(f.site,failure)).toThrow('sync-unsettled');
  complete();
  expect(check).toThrow();
  await ports.close(d);
  expect(check).not.toThrow();
  f.put(f.act('sync-result.json'),encode([]));
  expect(check).toThrow('sync-drain');
  f.put(f.act('sync-result.json'),Buffer.from(JSON.stringify(f.rows)));
  f.put(f.act('sync-closed.json'),encode({}));
  expect(check).toThrow('sync-closure');
});

test('the publication barrier resamples the original cold action after verify but never after resume',async()=>{
  const {state,channel,sessions}=fixture(),{hub:machine,run,cut}=state.spec;
  const history=state.targets.find(t=>t.target===machine)!.history,prior=history[0];
  const origin=prior.intent.action,parent=digest(encode('convert')),firstApply={machine,ref:state.producers[0].ref};
  const entry=(step:string)=>({intent:{step,target:machine,action:digest(encode(step))},result:{kind:'success'}});
  Object.assign(cut,{id:'ledger-v15',mode:'apply',attempt:run});
  Object.assign(state,{progress:{converted:true,ready:false},firstApply,applyIntent:{child:{parent,target:machine},firstApply:firstApply.ref},
    roots:[{intent:{step:'convert',action:parent},result:{kind:'success'} }],
    children:['db:apply','db:committed'].map(verb=>({verb,parent,step:'convert',target:machine,document:firstApply,result:{outcome:'success'}}))});
  const read=()=>readCold(channel,state,machine,'00000000-0000-4000-8000-000000000087');
  Object.assign(state.targets.find(t=>t.target===machine)!,{history:[prior,entry('install'),entry('verify')]});
  expect((await read()).proof.pin.ref.from.action).toBe(origin);
  sessions.restarted=machine;
  await expect(read()).rejects.toThrow('herdr-core-restarted');
  sessions.restarted='';
  Object.assign(state,{firstApply:null});await expect(read()).rejects.toThrow();
  Object.assign(state,{firstApply});
  for(const tail of [[entry('verify')],[entry('install'),entry('verify'),entry('resume')],[entry('install'),{...entry('verify'),result:null}]]){
    Object.assign(state.targets.find(t=>t.target===machine)!,{history:[prior,...tail]});
    await expect(read()).rejects.toThrow('cold-origin');
  }
});

test('the conversion seal reopens the closed v14 sync and takes a fresh cold sample',async()=>{
  const f=fixture(),{state,channel,site,driver,sessions,parent}=f;
  const convert=digest(encode('convert')),machine=state.spec.machines[3];
  Object.assign(state.spec.cut,{mode:'apply'});
  f.start()();await f.open().close(driver);
  Object.assign(state,{roots:[{intent:{step:'prepare',action:parent},result:{kind:'success'}},
    {intent:{step:'convert',action:convert},result:null}],progress:{plan:f.sync,converted:false}});
  sessions.observed.clear();
  const seal=coordinator.conversionSeal(site,channel,async()=>state);
  await seal(driver,machine);
  expect([...sessions.observed]).toEqual([machine]);
  sessions.restarted=machine;
  await expect(seal(driver,machine)).rejects.toThrow('herdr-core-restarted');
  sessions.restarted='';sessions.busy=machine;
  await expect(seal(driver,machine)).rejects.toThrow();
  sessions.busy='';
  const original=readFileSync(f.act('sync-closed.json'));
  f.put(f.act('sync-closed.json'),encode({}));await expect(seal(driver,machine)).rejects.toThrow('sync-closure');
  f.put(f.act('sync-closed.json'),original);
  await seal(driver,machine);
  Object.assign(state,{firstApply:f.sync});await expect(seal(driver,machine)).rejects.toThrow();
  Object.assign(state,{firstApply:null});f.put(f.act('sync-result.json'),encode([]));await expect(seal(driver,machine)).rejects.toThrow('sync-drain');
});

test('containment targets the latched conversion on all eight sites even when one fails',async()=>{
  const f=fixture(),{state,driver,channel}=f,{machines}=state.spec;
  const root=digest(encode('convert')),seen=new Set<string>();
  Object.assign(state.spec.cut,{mode:'apply'});
  Object.assign(state,{progress:{converted:false,ready:false},firstApply:f.sync,applyIntent:{child:{parent:root}},
    roots:[{intent:{step:'convert',action:root},result:null}]});
  let unavailable=machines[1],advanced='';
  const contain=containConversion(async()=>state,{...channel,async contain(machine,action,revision){
    expect(action).toBe(root);expect(revision).toBe(state.revision);seen.add(machine);
    if(machine===unavailable)throw Error('disconnected');
    return state.spec.generations[machine]+(machine===advanced?1:0);
  }});
  await expect(contain(driver)).rejects.toThrow('ledger-containment-unverified');
  expect(seen).toEqual(new Set(machines));
  unavailable='';advanced=machines[3];
  await expect(contain(driver)).rejects.toThrow('ledger-containment-unverified');
  advanced='';await expect(contain(driver)).resolves.toBeUndefined();
  seen.clear();Object.assign(state.progress,{converted:true});
  await expect(contain(driver)).rejects.toThrow();expect(seen.size).toBe(0);
  Object.assign(state.progress,{converted:false});Object.assign(state,{firstApply:null});
  await expect(contain(driver)).rejects.toThrow();expect(seen.size).toBe(0);
});
