import { piSessionId } from "./deploy-session-fixture";
import {createHash} from 'node:crypto';
import {chmodSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {captureWriters,recoverDescendants} from '../deploy-writer-enrollment';
import {identifyDescendants} from '../deploy-trial-children';
import type {Session} from '../deploy-wire';
import {deployFakes} from './deploy-fakes';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function fixture(form:'native'|'node'|'env'='native'){
  const agentDir=realpathSync(mkdtempSync(join(tmpdir(),'listener-')));
  onTestFinished(()=>rmSync(agentDir,{recursive:true,force:true}));
  const site={...deployFakes().site,agentDir},uid=process.getuid!(),boot='boot';
  const binary=join(agentDir,form==='native'?'hc':'hc.mjs'),node=join(agentDir,'node');
  writeFileSync(binary,'client',{mode:0o755});writeFileSync(node,'node',{mode:0o755});
  const owner={pid:10,birth:'p10'};
  const sessions=[{home:{machine:site.machine,sessionId:piSessionId(1),owner},boot,uid}] as Session[];
  const input={sessions,jobs:[],herdr:{binary,node:{path:node,sha256:hash('node')}}};
  const exe=form==='native'?binary:node;
  const argv=[...(form==='native'?[binary]:[form==='env'?'node':node,binary]),'events','--json'];
  const state={argv,childUid:uid,parent:10,pid:11,ownerPid:10,ownerBirth:owner.birth,exe,extra:''};
  const io={async table(){return `${state.ownerPid} 1 10 ${uid} pi\n${state.pid} ${state.parent} 10 ${state.childUid} ${state.exe} ${state.argv.join(' ')}${state.extra}`;},
    async probe(pid:number){
      if(pid!==state.ownerPid && pid!==state.pid)return null;
      const child=pid===state.pid;
      return {uid:child?state.childUid:uid,boot,birth:child?`p${pid}`:state.ownerBirth,path:child?state.exe:node,
        executable:hash(child && form==='native'?'client':'node')};
    },async argv(pid:number){return pid===state.pid?state.argv:['pi'];},
    async former(){return {machine:site.machine,stores:[],state:[],transcripts:[]};}};
  const capture=()=>captureWriters(site,input,[site.root],boot,io);
  return {site,binary,node,state,io,capture};
}

it.each(['native','node','env'] as const)('pins the exact v14 %s events listener and rechecks it after restart',async form=>{
  const f=fixture(form),{pins}=await f.capture();
  expect(pins).toHaveLength(2);
  const child=pins.find(p=>p.pid===11)?.child;
  expect(child).toMatchObject({kind:'herdr-events',session:piSessionId(1),pid:11,birth:'p11',clientSha256:hash('client')});
  const table=new Map([[10,{pid:10,parent:1}],[11,{pid:11,parent:10}]]);
  const census=()=>identifyDescendants(f.site,new Map([[10,piSessionId(1)]]),table,[child!],f.io.argv,f.io.probe);
  await expect(census()).resolves.toMatchObject({saved:[child]});
  table.set(12,{pid:12,parent:10});table.get(11)!.parent=12;
  await expect(census()).rejects.toThrow('trial-child-ancestry');
  Object.assign(f.state,{pid:21,parent:20,ownerPid:20,ownerBirth:'p20'});
  const recover=()=>recoverDescendants(f.site,pins,[{session:piSessionId(1),pid:20,birth:'p20'}],{brokerSha256:''},f.io);
  expect((await recover()).find(pin=>pin.pid===21)?.child).toMatchObject({kind:'herdr-events',birth:'p21'});
  writeFileSync(f.binary,'another');
  await expect(recover()).rejects.toThrow();
});

it.each(['subcommand','extra','unknown script','alias','foreign uid','reused owner','orphan','wrong executable','writable client'] as const)(
  'refuses an events lookalike: %s',async change=>{
    const f=fixture('node'),{state,binary}=f;
    if(change==='subcommand')state.argv[2]='get';
    if(change==='extra')state.argv.push('--other');
    if(change==='unknown script')writeFileSync(state.argv[1]=`${binary}.other`,'client',{mode:0o755});
    if(change==='alias')symlinkSync(binary,state.argv[1]=`${binary}.link`);
    if(change==='foreign uid')state.childUid++;
    if(change==='reused owner')state.ownerBirth='another';
    if(change==='orphan')state.parent=1;
    if(change==='wrong executable')state.exe=`${f.node}.other`;
    if(change==='writable client')chmodSync(binary,0o777);
    await expect(f.capture()).rejects.toThrow();
  });

it('refuses the native listener when identical bytes run from a different path',async()=>{
  const f=fixture();
  writeFileSync(f.state.exe=f.binary+'.other','client',{mode:0o755});
  await expect(f.capture()).rejects.toThrow('snapshot-writer');
});
