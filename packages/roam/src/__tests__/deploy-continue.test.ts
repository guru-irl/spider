import { piSessionId } from "./deploy-session-fixture";
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { deployFakes, fixtureBuild } from './deploy-fakes';
import { actionId, artifactPath, canonicalJson, jobArgv, type Request, type Session, type Site } from '../deploy-wire';
import { runDeployJob } from '../deploy-job';
import { beginPause, endPause } from '../maintenance';
import { writeLaunchHandoff } from '@spider/herdr/sessions/launch-handoff';
import type { ExactSessionLaunchRequest } from '@spider/herdr/sessions/launcher';
import { readTerminalLaunch, saveTerminalLaunch } from '../deploy-terminal-record';
import { setAdmission } from '../deploy-admission';
import { execute, journalStep, readInputs, resolveContinuation } from '../deploy-action';
import { presenceBuild } from '../fleet-record';
import { restartSelectionSha256, restoreRoster, type RestartInputs, type RestartPorts } from '../deploy-supervisor';
import { createAbortAuthorizer, createContinuationVerifier, pinClosedPause, pinContinuation,
  type AbortProof, type ContinuationProof, type Ref } from '../deploy-continue';

vi.mock('@spider/herdr/jobs/handoff',async original=>({...await original<typeof import('@spider/herdr/jobs/handoff')>(),processStartIdentity:()=> 'current'}));
vi.mock('@spider/herdr/sessions/id-lock',async original=>({...await original<typeof import('@spider/herdr/sessions/id-lock')>(),localBootId:async()=> 'boot'}));
const hash = (bytes:string|Buffer) => createHash('sha256').update(bytes).digest('hex');
function put(file:string,data:string) {
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  writeFileSync(file,data,{flag:'wx',mode:0o600});
}
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()),'continue-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  put(join(root,'roam/config.json'),'{}');
  const site:Site = {...deployFakes().site,root,agentDir:join(root,'agent'),runDir:join(root,'roam/deploy/runs')};
  const run = randomUUID(), target = site.machine, workerSha256 = hash('worker'), settings = hash('settings');
  const home = {machine:target,role:'ordinary' as const,sessionId:piSessionId(),epoch:null,owner:{pid:11,birth:'saved'},build:presenceBuild(fixtureBuild)};
  const other = {...home,sessionId:piSessionId(),owner:{pid:12,birth:'other'}};
  const build = ['SPIDER_BUILD_ID=abcdef0@2026-01-01T00:00:00.000Z v1.0.0',`SPIDER_BUILD_COMMIT=abcdef0${'0'.repeat(33)}`];
  const spec = canonicalJson({version:2,run,hub:randomUUID(),machines:[target],workers:{[target]:workerSha256},settings:{[target]:settings},homes:[home,other],build});
  const specSha256 = hash(spec), input = {name:'spec.json',sha256:specSha256,bytes:spec.length};
  function store(action:string,slot:string,name:string,value:unknown):Ref {
    const bytes = canonicalJson(value);
    put(artifactPath(site,run,action,slot,name),bytes);
    return {artifact:{name,sha256:hash(bytes),bytes:Buffer.byteLength(bytes)},from:{run,action,slot}};
  }
  function request(step:Extract<Request['step'],Request['verb']>,ordinal:number,inputs:object):Request {
    const action = actionId(run,target,step,specSha256,ordinal);
    const q:Request = {version:1,run,parent:run,action,step,verb:step,target,ordinal,revision:ordinal+1,intentAt:100+ordinal*50,
      input,specSha256,workerSha256,inputsSha256:hash(canonicalJson(inputs)),role:'act',nonce:randomUUID(),...(step==='restart'?{session:home.sessionId}:{})};
    put(artifactPath(site,run,action,'in','spec.json'),spec);
    store(action,'inputs','inputs.json',inputs);
    store(action,'act','request.json',q);
    store(action,'act','started.json',ordinal===1?{pid:41,birth:'prior'}:{pid:process.pid,birth:'current'});
    return q;
  }
  return {site,run,home,other,settings,store,request};
}
async function recovery(step:'resume'|'finish'='resume',change='') {
  const {site,run,store,request} = fixture();
  await beginPause(site.root,run); await setAdmission(site.root,run,'closed');
  const pause = request('pause',0,{}), resume = request('resume',1,{jobs:[]});
  const source = {run,action:pause.action,slot:'act'};
  const external = store(hash('roster'),'act','external.json',{entries:[]});
  const inhibition = store(pause.action,'act','journal.json',{version:1,source,generation:2,prior:external});
  const observe = async()=>({state:'closed' as const,run,binding:hash('fence'),generation:2,startedAt:10,expiresAt:120010,journal:inhibition});
  if (change==='late pin') await endPause(site.root,run);
  const closed = await pinClosedPause(site,resume,pause,observe);
  if (change==='late journal') await endPause(site.root,run);
  const journal = await pinContinuation(site,resume,closed);
  await endPause(site.root,run); await setAdmission(site.root,run,'services');
  const finishInput = change==='nested' ? {adoption:{version:1},finish:{jobs:[]}} : {jobs:[]};
  const prior = step==='resume'?resume:request('finish',1,finishInput);
  const previous = step==='resume'?journal:await pinContinuation(site,prior,closed);
  const mode = step==='resume'?'services':'normal';
  if (mode==='normal') await setAdmission(site.root,run,'normal');
  const nonce = randomUUID(), slot = `observe-${nonce.replaceAll('-','')}`;
  store(prior.action,slot,'started.json',change==='same writer'?{pid:41,birth:'prior'}:{pid:42,birth:'reader'});
  const facts = {run,step,revision:prior.revision,generation:change==='generation'?3:2,censusAgeMs:change==='stale services'?120001:10,...(change==='missing services'?{}:{jobs:[]})};
  const observation = store(prior.action,slot,'observation.json',{request:{...prior,role:'observe',nonce},boot:'boot',facts});
  const refs = {journal:previous,observation};
  const nextInputs = change==='nested' ? {adoption:{version:1},finish:{jobs:[],prior:refs}} : {jobs:change==='different inputs'?[1]:[],prior:refs};
  const q = request(step,2,change==='unbound refs'?{jobs:[]}:nextInputs);
  const proof:ContinuationProof = {request:q,prior:refs,closed,writer:'settled',outcome:'partial',settledAt:155,requestedAt:160,receivedAt:180,checkedAt:210,boot:'boot',jobs:[],generation:2,nonce};
  const verify = createContinuationVerifier({recoverOutcome:async()=>proof});
  return {site,q,proof,refs,prior,verify:()=>verify(site,q,refs),another:()=>request(step,3,nextInputs)};
}
for (const step of ['resume','finish'] as const) {
  test(`only a verified new ${step} reaches a journaled change`,async()=>{
    const {site,q,verify,another} = await recovery(step);
    const verdict = await verify();
    expect(verdict.check.ok).toBe(true);
    let changes = 0;
    const provider = {...deployFakes().provider,async act() {
      await expect(journalStep(site,q,0,hash('change'),async()=>{changes++})).rejects.toThrow('not-authorized');
      await journalStep(site,q,0,hash('change'),async()=>{changes++},verdict);
      const bytes = canonicalJson({run:q.run,step,revision:q.revision,specSha256:q.specSha256})+'\n';
      put(artifactPath(site,q.run,q.action,'act','claim.json'),bytes);
      return {name:'claim.json',sha256:hash(bytes),bytes:bytes.length};
    }};
    await expect(execute(site,q,provider)).rejects.toThrow('not-authorized');
    await expect(execute(site,q,provider,{...verdict})).rejects.toThrow('not-authorized');
    await expect(execute(site,another(),provider,verdict)).rejects.toThrow('not-authorized');
    await execute(site,q,provider,verdict);
    await expect(execute(site,q,provider,verdict)).rejects.toThrow();
    expect(changes).toBe(1);
  });
}
test('action entry obtains a request-bound continuation verdict and holds without a verifier',async()=>{
  const {site,q,refs,verify} = await recovery();
  await expect(resolveContinuation(site,q)).rejects.toThrow('not-authorized');
  let calls=0;
  const verdict=await resolveContinuation(site,q,async (actualSite,actual,prior)=>{
    calls++; expect(actualSite).toEqual(site); expect(actual).toEqual(q); expect(prior).toEqual(refs); return verify();
  });
  expect(verdict?.check.ok).toBe(true);
  expect(calls).toBe(1);
});
test('finish continuation verifies the combined adoption and finish document',async()=>{
  const {site,q,refs,verify}=await recovery('finish','nested');
  expect((await verify()).check.ok).toBe(true);
  expect((await resolveContinuation(site,q,async (_site,_q,prior)=>{expect(prior).toEqual(refs);return verify();}))?.check.ok).toBe(true);
});
test('job entry passes an independently verified continuation to the fence',async()=>{
  const {site,q,verify}=await recovery();
  rmSync(artifactPath(site,q.run,q.action,'act','started.json'));
  let calls=0;
  const provider={...deployFakes().provider,async act(){
    const bytes=canonicalJson({run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256})+'\n';
    put(artifactPath(site,q.run,q.action,'act','claim.json'),bytes);
    return {name:'claim.json',sha256:hash(bytes),bytes:Buffer.byteLength(bytes)};
  }};
  const args=jobArgv('/node','/entry',q,site.root,'act').slice(4);
  const status=await runDeployJob(site,args,Buffer.alloc(0),{out:()=>{},err:()=>{}},new Map([['resume',provider]]),undefined,
    {continuation:async()=>{calls++;return verify();}});
  expect(status).toBe(0);expect(calls).toBe(1);
});
test.each(['late pin','late journal'])('cannot capture a %s after marker release',async change=>{
  await expect(recovery('resume',change)).rejects.toThrow('not-authorized');
});
test('a later generation cannot use the previous permission',async()=>{
  const {site,q,verify} = await recovery();
  const verdict = await verify();
  await setAdmission(site.root,q.run,'closed'); await setAdmission(site.root,q.run,'services');
  await expect(execute(site,q,deployFakes().provider,verdict)).rejects.toThrow('not-authorized');
});
test('a continuation cannot fall back to ordinary admission',async()=>{
  const {site,q,verify} = await recovery('finish');
  const verdict = await verify();
  await setAdmission(site.root,q.run,'roster');
  const fake = deployFakes();
  await expect(execute(site,q,fake.provider,verdict)).rejects.toThrow('not-authorized');
  await expect(execute(site,q,fake.provider)).rejects.toThrow('not-authorized');
  expect(fake.effects).toHaveLength(0);
});
test('a second interruption gets a separate journal with the original pause pin',async()=>{
  const {site,q,proof,verify} = await recovery();
  await expect(pinContinuation(site,q,proof.closed)).rejects.toThrow('not-authorized');
  const journal = await pinContinuation(site,q,proof.closed,await verify());
  expect(journal.from.action).toBe(q.action);
  expect(journal.artifact.sha256).not.toBe(proof.prior.journal.artifact.sha256);
});
test.each(['different inputs','unbound refs','missing services','generation','same writer','stale services'])('holds on %s',async change=>{
  expect((await (await recovery('resume',change)).verify()).check.ok).toBe(false);
});
test.each(['in flight','unknown','stale','early read','late read','foreign observation','wrong pause','foreign site','wrong run','changed jobs','wrong boot','same action'])('rejects %s proof',async change=>{
  const {proof,verify,prior} = await recovery();
  switch(change) {
    case 'in flight': proof.writer='running'; break;
    case 'unknown': proof.outcome='unknown'; break;
    case 'stale': proof.checkedAt=proof.requestedAt+120001; break;
    case 'early read': proof.requestedAt=proof.settledAt-1; break;
    case 'late read': proof.receivedAt=proof.request.intentAt+1; break;
    case 'foreign observation': proof.nonce=randomUUID(); break;
    case 'wrong pause': proof.closed={...proof.closed,from:{...proof.closed.from,action:hash('other')}}; break;
    case 'foreign site': proof.request={...proof.request,target:randomUUID()}; break;
    case 'wrong run': proof.request={...proof.request,run:randomUUID()}; break;
    case 'changed jobs': proof.jobs=[{mode:'hub',label:'hub',node:'node',definitionSha256:hash('job'),active:false,path:'',pid:null,birth:null}]; break;
    case 'wrong boot': proof.boot='different'; break;
    case 'same action': proof.request=prior; break;
  }
  expect((await verify()).check.ok).toBe(false);
});

vi.mock('../../../subagents/src/process-identity',()=>({processStartTime:()=> 'current'}));
vi.mock('../launcher',()=>({createExactLaunchAdapter:({hc}:{hc:{run(request:object):Promise<unknown>}})=>({
  launch:({sessionId,file,cwd}:ExactSessionLaunchRequest)=>hc.run({sessionId,sessionFile:file,cwd,terminal:{},argv:['pi'],env:{}}),
})}));
async function restart(kind:'abort'|'trial'='abort') {
  const {site,home,other,run,settings,store,request} = fixture();
  await setAdmission(site.root,run,'roster');
  const id = home.sessionId, cwd = site.root, file = join(cwd,'session.jsonl');
  const selection = {provider:'local',model:'model',thinking:'high' as const};
  const session:Session = {home,uid:process.getuid!(),boot:'boot',createdAt:1,kind:'resident',launcher:'herdr-pane',core:'core',terminal:'t1',file,cwd,...selection,placement:{space:null,tab:null}};
  const text = [
    {type:'session',id,version:3,cwd},
    {type:'model_change',id:'a',parentId:null,provider:'local',modelId:'model'},
    {type:'thinking_level_change',id:'b',parentId:'a',thinkingLevel:'high'},
  ].map(row=>canonicalJson({...row,timestamp:'2026-01-01T00:00:00.000Z'})).join('\n')+'\n';
  put(file,text); mkdirSync(site.agentDir,{mode:0o700});
  const pi = {path:join(cwd,'pi'),sha256:hash('pi')};
  writeFileSync(pi.path,'pi',{mode:0o700,flag:'wx'});
  const strict = kind==='trial'?'migration':'compatible';
  const core = {coreId:'core',socket:join(cwd,'core.sock')};
  const final = {session:id,leaf:'b',bytes:text.length,sha256:hash(text)};
  let launchSha256: string | undefined;
  if (strict === 'migration') {
    const owner = {...home.owner,session:id,file,cwd,boot:'boot',address:'t1',created_ms:1};
    const capture = await readTerminalLaunch(site,core,owner,{
      get:async()=>({...owner,state:'live',holder:'worker',keep:true,argv:[pi.path,'--session',file],labels:{},restart_env:{}}),
      holder:async()=>({pid:4,instance:'worker',birth:'holder'}),
      process:async()=>({...home.owner,parent:4,pi:true,env:{}}),
    });
    mkdirSync(join(site.runDir,run),{recursive:true,mode:0o700});
    launchSha256 = saveTerminalLaunch(site,run,capture,capture.sha256);
  }
  const census = store(hash('stop'),'act','census-0123456789abcdef.json',{version:1,strictness:strict,unknown:0,unknownSessions:[],unknownWriters:[],
    homes:[{...home,owner:null}],turns:[{session:id,owner:home.owner,state:'stopped',boot:'boot'}],busy:[],details:[],auxiliaries:[],holders:[],tiedBrokers:[],
    final:[launchSha256 ? {...final,launchSha256} : final],writers:{name:'writers.json',sha256:hash('writers'),bytes:2}});
  const inputs:RestartInputs = {version:1,generation:0,sessions:[session],selection,census,pi,core,
    expectedBuild:home.build,settingsSha256:settings,selectionSha256:restartSelectionSha256(id,selection),strict};
  const q = request('restart',3,inputs);
  // The exact launcher normally publishes this before invoking the terminal.
  if (strict === 'migration') await writeLaunchHandoff(join(site.root,'herdr'),{
    version:1,operationId:q.action,sessionId:id,sessionFile:file,nonce:hash('nonce'),leaseToken:hash('lease'),
  });
  const pin = {build:fixtureBuild,treeSha256:hash('original')};
  const proof:AbortProof = {kind,request:q,generation:0,boot:'boot',publication:'not-started',pin,observed:structuredClone(pin),affected:[id],unaffected:[other]};
  const authorize = createAbortAuthorizer(async()=>proof);
  let launches = 0;
  const ports = {readInputs,expectedWorker:()=>q.workerSha256,verifyCore:async()=>true,verifyHome:async()=>true,modelAvailable:async()=>true,
    migration:async()=>({census:{valid:true,strictness:'migration',unknown:0,busy:[],writers:{name:'writers.json',sha256:hash('writers'),bytes:2},
      homes:[{...home,owner:null},other],turns:[{session:id,state:'stopped'},{session:other.sessionId,state:'idle'}]},restarters:{strictness:'migration',ok:true}}),
    snapshot:async()=>({boot:'boot',uid:session.uid,rows:[],absent:[home.owner]}),
    exact:async()=>({base:{env:{SPIDER_GLOBAL_ROOT:site.root,PI_CODING_AGENT_DIR:site.agentDir},machineId:site.machine,
      core:inputs.core,processIdentity:{pid:process.pid,startIdentity:'current'},launchMs:0},hc:{}}),
    terminalRun:async()=>{launches++;throw Error('lost reply')},observeUnbound:async()=> 'unknown',
  } as unknown as RestartPorts;
  return {proof,check:()=>authorize(site,q,session,inputs),ports,launches:()=>launches,launch:()=>restoreRoster(site,{sessions:[session]},{q,ports})};
}
test.each(['abort','trial'] as const)('accepts the authenticated %s pin for only the affected row',async kind=>{
  expect(await (await restart(kind)).check()).toEqual({ok:true});
});
test.each(['failed','unknown','published','pin','boot','scope','duplicate','owner','missing','kind','action','generation'])('denies old build on %s drift',async change=>{
  const {proof,check} = await restart();
  switch(change) {
    case 'failed': case 'unknown': case 'published': proof.publication=change; break;
    case 'boot': proof.boot='changed'; break;
    case 'pin': proof.observed.treeSha256=hash('other'); break;
    case 'scope': proof.affected=[proof.unaffected[0].sessionId]; break;
    case 'duplicate': proof.affected=[...proof.affected,...proof.affected]; break;
    case 'owner': proof.unaffected[0].owner!.birth='changed'; break;
    case 'missing': proof.unaffected=[]; break;
    case 'kind': proof.kind='trial'; break;
    case 'action': proof.request={...proof.request,nonce:randomUUID()}; break;
    case 'generation': proof.generation++; break;
  }
  expect((await check()).ok).toBe(false);
});
test('old launches fail closed without the port and recheck under spawn admission',async()=>{
  const r = await restart();
  await expect(r.launch()).rejects.toThrow('not-authorized');
  let checks = 0;
  r.ports.authorizeAbort = async()=>++checks===1?r.check():{ok:false,reason:'owner-drift'};
  await expect(r.launch()).rejects.toThrow('not-authorized');
  expect(checks).toBe(2);
  expect(r.launches()).toBe(0);
});
test.each(['abort','trial'] as const)('authorized %s reaches one launch and never retries an unknown outcome',async kind=>{
  const r = await restart(kind);
  r.ports.authorizeAbort = r.check;
  await expect(r.launch()).rejects.toThrow('restart-unbound-unknown');
  await expect(r.launch()).rejects.toThrow('permit-already-consumed');
  expect(r.launches()).toBe(1);
});
