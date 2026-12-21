import {expect,it} from 'vitest';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deployFakes} from './deploy-fakes';
import {captureWriters,writerDocument,verifyWriterDocument} from '../deploy-writer-enrollment';
import type {Session} from '../deploy-wire';

it('seals a configured child and refuses a changed owner, unknown command or substituted writer document',async({onTestFinished})=>{
  const agentDir=realpathSync(mkdtempSync(join(tmpdir(),'writers-')));
  onTestFinished(()=>rmSync(agentDir,{recursive:true,force:true}));
  writeFileSync(join(agentDir,'mcp.json'),JSON.stringify({mcpServers:{search:{command:'tool',args:['--stdio']}}}));
  const site={...deployFakes().site,agentDir},machine=site.machine,boot='boot',sha='a'.repeat(64);
  const sessions=[{home:{machine,sessionId:'owner',owner:{pid:10,birth:'p10'}},boot,uid:501}] as Session[];
  let birth='p10',arg='--stdio';
  const io={async table(){return '10 1 10 501 pi\n11 10 10 501 tool';},
    async probe(pid:number){return {uid:501,boot,birth:pid===10?birth:'p11',path:'/bin/node',executable:sha};},
    async argv(pid:number){return pid===10?['pi']:['tool',arg];},
    async former(){return {machine,stores:['/synthetic/spider.db'],state:['/synthetic/roam/journal.db'],transcripts:[]};}};
  const capture=()=>captureWriters(site,{sessions,jobs:[]},[site.root],boot,io);
  const writers=await capture();
  expect(writers.pins).toMatchObject([{pid:10,role:'owner'},{pid:11,role:'child',child:{kind:'mcp',session:'owner'}}]);
  const snapshot={artifact:{name:'snapshot.json',bytes:42,sha256:sha},from:{run:'run',action:'snapshot' as const,slot:'act'}};
  const at={machine,specSha256:sha,revision:3,snapshot,rosterSha256:sha,writers};
  const doc=writerDocument(at);
  expect(verifyWriterDocument(at,doc).pins).toEqual(writers.pins);
  expect(()=>verifyWriterDocument({...at,revision:4},doc)).toThrow('writer-authority');
  expect(()=>verifyWriterDocument(at,{...doc,sha256:'b'.repeat(64)})).toThrow('writer-authority');
  birth='reused';await expect(capture()).rejects.toThrow('snapshot-writer');
  birth='p10';arg='--other';await expect(capture()).rejects.toThrow('snapshot-writer');
});
