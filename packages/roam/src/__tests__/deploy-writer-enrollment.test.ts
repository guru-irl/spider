import { piSessionId } from "./deploy-session-fixture";
import {expect,it} from 'vitest';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deployFakes} from './deploy-fakes';
import {recoverDescendants,captureWriters,writerDocument,verifyWriterDocument} from '../deploy-writer-enrollment';
import type {Session} from '../deploy-wire';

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
