import {expect,it,onTestFinished} from 'vitest';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {ledgerPlatform} from '../deploy-ledger-descriptors';
import type {WriterIO} from '../deploy-ledger-writers';
import { piSessionId } from "./deploy-session-fixture";
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deployFakes} from './deploy-fakes';
import {recoverDescendants,captureWriters,writerDocument,verifyWriterDocument} from '../deploy-writer-enrollment';
import type {Job,Session} from '../deploy-wire';

function raceFixture(owner=10){
  const agentDir=realpathSync(mkdtempSync(join(tmpdir(),'capture-')));
  onTestFinished(()=>rmSync(agentDir,{recursive:true,force:true}));
  const site={...deployFakes().site,agentDir},machine=site.machine,boot='boot',uid=process.getuid!();
  const sessions=[{home:{machine,sessionId:piSessionId(1),owner:{pid:owner,birth:`p${owner}`}},boot,uid}] as Session[];
  const jobs:Job[]=[],reads={former:0,table:0},row=`${owner} 1 ${owner} ${uid} pi`;
  const child=(pid:number)=>`\n${pid} ${owner} ${owner} ${uid} tool`;
  const live=(pid:number)=>({uid,boot,birth:`p${pid}`,path:'/bin/node',executable:'a'.repeat(64)});
  const io={
    async former(){return {machine,stores:[`/store/${++reads.former}`],state:[],transcripts:[]};},
    async table(){return row+(++reads.table===1?child(11):'');},
    async probe(pid:number):ReturnType<WriterIO['probe']>{return pid===owner?live(pid):null;},
    async gone(_pid:number){return true;},
    async argv(pid:number){return pid===owner?['pi']:['/bin/node','/pkg/dist/intercom/broker.mjs'];},
    now:()=>0,
  };
  const input={sessions,jobs,packageDir:'/pkg'};
  const capture=()=>captureWriters(site,input,[site.root],boot,io);
  return {site,boot,input,io,capture,reads,row,child,live};
}

it.each(['first','final'])('rebuilds the entire capture when a child exits before its %s probe',async when=>{
  const {capture,io,reads,live}=raceFixture();
  let probes=0;
  io.probe=async pid=>{
    if(pid===11)return ++probes===1 && when==='final'?live(pid):null;
    return {...live(pid),path:`/node/${reads.table}`};
  };
  const snapshot=await capture();
  expect(snapshot.pins).toMatchObject([{pid:10,role:'owner',path:'/node/2'}]);
  expect(reads).toEqual({former:2,table:2});
});

it('refuses unstable capture after three different children vanish',async()=>{
  const {capture,io,reads,row,child}=raceFixture();
  io.table=async()=>row+child(10+(++reads.table));
  await expect(capture()).rejects.toThrow('writer-capture-unstable');
  expect(reads).toEqual({former:3,table:3});
});

it('does not start a retry after the two second capture budget',async()=>{
  const {capture,io,reads}=raceFixture();
  io.now=()=>reads.table?2000:0;
  await expect(capture()).rejects.toThrow('writer-capture-unstable');
  expect(reads).toEqual({former:1,table:1});
});

it('stops a retry if the former writer scan spends the remaining budget',async()=>{
  const {capture,io,reads}=raceFixture();
  io.now=()=>reads.former===2?2001:0;
  await expect(capture()).rejects.toThrow('writer-capture-unstable');
  expect(reads).toEqual({former:2,table:1});
});

it('does not accept a retry that finished outside the original budget',async()=>{
  const {capture,io,reads}=raceFixture();
  io.now=()=>reads.table===2?2001:0;
  await expect(capture()).rejects.toThrow('writer-capture-unstable');
  expect(reads).toEqual({former:2,table:2});
});

it('checks a new live child on the fresh table',async()=>{
  const {capture,io,reads,row,child,live}=raceFixture();
  io.table=async()=>row+child(10+(++reads.table));
  io.probe=async pid=>pid===11?null:live(pid);
  io.argv=async pid=>pid===10?['pi']:['/bin/node','unknown.js'];
  await expect(capture()).rejects.toThrow('snapshot-writer');
  expect(reads.table).toBe(2);
});

it.each(['owner','service'])('refuses a vanished %s immediately even after a child exits',async role=>{
  const {capture,io,reads,input,row,child,live}=raceFixture();
  if(role==='service')input.jobs.push({mode:'hub',label:'hub',node:'/bin/node',path:'/bin',definitionSha256:'a'.repeat(64),active:true,pid:12,birth:'p12'});
  io.table=async()=>{reads.table++;return child(11)+'\n'+row+`\n12 1 12 ${process.getuid!()} hub`;};
  io.probe=async pid=>pid===10 && role==='service'?live(pid):null;
  await expect(capture()).rejects.toThrow('snapshot-writer');
  expect(reads.table).toBe(1);
});

it('refuses a null child probe without proof of exit',async()=>{
  const {capture,io,reads}=raceFixture();
  io.gone=async()=>false;
  await expect(capture()).rejects.toThrow('snapshot-writer');
  expect(reads.table).toBe(1);
});

it('refuses a child PID reused between the two live probes',async()=>{
  const {capture,io,reads,live}=raceFixture();
  let probes=0;
  io.probe=async pid=>pid===11 && ++probes===2?{...live(pid),birth:'reused'}:live(pid);
  await expect(capture()).rejects.toThrow('snapshot-writer');
  expect(probes).toBe(2);
  expect(reads.table).toBe(1);
});

it('refuses a live unidentified child without retrying it away',async()=>{
  const {capture,io,reads,live}=raceFixture();
  io.probe=async pid=>live(pid);
  io.argv=async pid=>pid===10?['pi']:['/bin/node','unknown.js'];
  await expect(capture()).rejects.toThrow('snapshot-writer');
  expect(reads.table).toBe(1);
});

it('recaptures after a real child exits between the table and its platform probe',async()=>{
  const {site,input,boot,io,row,child,live,reads}=raceFixture(process.pid);
  const proc=spawn('/bin/sh',['-c','read line'],{stdio:['pipe','ignore','ignore']});
  const exited=once(proc,'exit');
  onTestFinished(async()=>{if(proc.exitCode===null)proc.kill();await exited;});
  const platform=ledgerPlatform(process.platform);
  const writers=await captureWriters(site,input,[site.root],boot,{
    former:io.former,argv:io.argv,now:io.now,
    async table(){
      if(++reads.table>1)return row;
      const table=row+child(proc.pid!);
      proc.stdin.end('done\n');
      expect(await exited).toEqual([0,null]);
      return table;
    },
    async probe(pid){return pid===process.pid?live(pid):platform.probe(pid);},
  });
  expect(writers.pins).toMatchObject([{pid:process.pid,role:'owner'}]);
  expect(reads.table).toBe(2);
});

it('seals a configured child and refuses a changed owner, unknown command or substituted writer document',async({onTestFinished})=>{
  const agentDir=realpathSync(mkdtempSync(join(tmpdir(),'writers-')));
  onTestFinished(()=>rmSync(agentDir,{recursive:true,force:true}));
  writeFileSync(join(agentDir,'mcp.json'),JSON.stringify({mcpServers:{search:{command:'tool',args:['--stdio']}}}));
  const site={...deployFakes().site,agentDir},machine=site.machine,boot='boot',sha='a'.repeat(64);
  const sessions=[{home:{machine,sessionId:piSessionId(1),owner:{pid:10,birth:'p10'}},boot,uid:501}] as Session[];
  let birth='p10',arg='--stdio';
  const io={async table(){return '10 1 10 501 pi\n11 10 10 501 tool';},
    async probe(pid:number){return {uid:501,boot,birth:pid===10?birth:'p11',path:'/bin/node',executable:sha};},
    async argv(pid:number){return pid===10?['pi']:['tool',arg];},
    async former(){return {machine,stores:['/synthetic/spider.db'],state:['/synthetic/roam/journal.db'],transcripts:[]};}};
  const capture=()=>captureWriters(site,{sessions,jobs:[]},[site.root],boot,io);
  const writers=await capture();
  expect(writers.pins).toMatchObject([{pid:10,role:'owner'},{pid:11,role:'child',child:{kind:'mcp',session:piSessionId(1)}}]);
  const snapshot={artifact:{name:'snapshot.json',bytes:42,sha256:sha},from:{run:'run',action:'snapshot' as const,slot:'act'}};
  const at={machine,specSha256:sha,revision:3,snapshot,rosterSha256:sha,writers};
  const doc=writerDocument(at);
  expect(verifyWriterDocument(at,doc).pins).toEqual(writers.pins);
  expect(()=>verifyWriterDocument({...at,revision:4},doc)).toThrow('writer-authority');
  expect(()=>verifyWriterDocument(at,{...doc,sha256:'b'.repeat(64)})).toThrow('writer-authority');
  birth='reused';await expect(capture()).rejects.toThrow('snapshot-writer');
  birth='p10';arg='--other';await expect(capture()).rejects.toThrow('snapshot-writer');
});

it('rebinds an enrolled broker and MCP child only after their original processes exit and a new owner is bound',async({onTestFinished})=>{
  const agentDir=realpathSync(mkdtempSync(join(tmpdir(),'recovery-writers-')));
  onTestFinished(()=>rmSync(agentDir,{recursive:true,force:true}));
  writeFileSync(join(agentDir,'mcp.json'),JSON.stringify({mcpServers:{search:{command:'tool',args:['--stdio']}}}));
  const site={...deployFakes().site,agentDir},machine=site.machine,boot='boot',sha='a'.repeat(64);
  const sessions=[{home:{machine,sessionId:piSessionId(1),owner:{pid:10,birth:'p10'}},boot,uid:501}] as Session[];
  const broker='/pkg/dist/intercom/broker.mjs';
  let current=false,arg='--stdio',old=false,parent=20;
  const io={async table(){return current?`20 1 20 501 pi\n21 ${parent} 20 501 tool\n22 20 20 501 /bin/node ${broker}`:`10 1 10 501 pi\n11 10 10 501 tool\n12 10 10 501 /bin/node ${broker}`;},
    async probe(pid:number){if(current && pid<20 && !old)return null;return {uid:501,boot,birth:`p${pid}`,path:'/bin/node',executable:sha};},
    async argv(pid:number){return pid%10===0?['pi']:pid%10===1?['tool',arg]:['/bin/node',broker];},
    async former(){return {machine,stores:[],state:[],transcripts:[]};}};
  const {pins}=await captureWriters(site,{sessions,jobs:[],packageDir:'/pkg'},[site.root],boot,io);
  current=true;
  const owner={session:piSessionId(1),pid:20,birth:'p20'},receipt={version:1,boot,pid:22,birth:'p22',sha256:sha};
  const read=()=>recoverDescendants(site,pins,[owner],{brokerSha256:sha},io,()=>receipt);
  expect(await read()).toMatchObject([{pid:10},{pid:21,child:{pid:21,birth:'p21',kind:'mcp'}},{pid:22,child:{pid:22,birth:'p22',kind:'broker'}}]);
  expect(pins.map(pin=>pin.pid)).toEqual([10,11,12]);
  old=true;await expect(read()).rejects.toThrow('snapshot-writer');old=false;
  arg='--other';await expect(read()).rejects.toThrow('snapshot-writer');arg='--stdio';
  receipt.birth='p23';await expect(read()).rejects.toThrow('snapshot-writer');receipt.birth='p22';
  parent=1;expect((await read())[1].pid).toBe(11); // Not rebound; the strict classifier must reject an unclaimed writer.
});
