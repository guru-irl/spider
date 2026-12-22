import { piSessionId } from "./deploy-session-fixture";
import {expect,it} from 'vitest';
import * as authority from '../deploy-trial-authority';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {configuredMcpChild} from '../deploy-ledger-pause';
import {decodeProcessArguments,identifyDescendants} from '../deploy-trial-children';
import {bindJournalPreparation,type JournalPreparationPorts} from '../deploy-ledger-journal-bindings';
import type {Driver} from '../deploy-driver-types';
import {deployFakes} from './deploy-fakes';

it('propagates an inventory-free journal hold before settlement',async()=>{
  const {site}=deployFakes();
  const driver={run:{spec:{hub:site.machine}},async cold(machine:string){
    if(machine!==site.machine)throw Error('wrong target');
    throw Error('stray-db-holder');
  }} as unknown as Driver;
  const bound=bindJournalPreparation(driver,{} as JournalPreparationPorts);
  await expect(bound.preCold!(site.machine)).rejects.toThrow('stray-db-holder');
});

it('rejects unpinned descendants, reparenting and changed argv without persisting extra arguments',async()=>{
  const {site}=deployFakes();
  const owners=new Map([[10,piSessionId(1)]]);
  const table=new Map([[10,{pid:10,parent:1}],[11,{pid:11,parent:10}],[12,{pid:12,parent:11}]]);
  const pins=[11,12].map(pid=>({session:piSessionId(1),pid,birth:`born-${pid}`,kind:'subagent' as const,argv0:'/bin/pi',argvPrefix:['--mode','json','-p']}));
  const argv=async()=>['/bin/pi','--mode','json','-p','not retained'];
  const probe=async(pid:number)=>({birth:`born-${pid}`});
  const scan=()=>identifyDescendants(site,owners,table,pins,argv,probe);
  const result=await scan();
  expect(result.saved).toEqual(pins);
  expect(JSON.stringify(result.saved)).not.toContain('not retained');
  expect(result.observed[1].argv).toEqual(await argv());
  await expect(identifyDescendants(site,owners,table,pins,async()=>['other'],probe)).rejects.toThrow('child-identity');
  table.get(12)!.parent=1;
  await expect(scan()).rejects.toThrow('child-ancestry');
  table.get(12)!.parent=11;pins.pop();
  await expect(scan()).rejects.toThrow('child-pin');
});

it('rejects a store discovered after stop that the former writer census never covered',()=>{
  const {site}=deployFakes(),db=`${site.root}/spider.db`,journal=`${site.root}/roam/journal.db`;
  const inventory={sources:{version:1 as const,machine:site.machine,globalRoot:site.root,transcriptRoots:['/sessions'],projects:[],repos:[],additional:[]},
    stores:[db],state:[journal],replyBytes:1,digest:'a'.repeat(64)};
  const former={machine:site.machine,stores:[db],state:[journal],transcripts:[]};
  expect(()=>authority.requireStoppedCoverage(site,inventory,former)).not.toThrow();
  inventory.stores.push(`${site.root}/private.db`);
  expect(()=>authority.requireStoppedCoverage(site,inventory,former)).toThrow('trial-uncovered-store');
});

it('matches an enrolled MCP child against the same agent configuration and birth',async({onTestFinished})=>{
  const agentDir=realpathSync(mkdtempSync(join(tmpdir(),'agent-')));
  onTestFinished(()=>rmSync(agentDir,{recursive:true,force:true}));
  const site={...deployFakes().site,agentDir};
  writeFileSync(join(agentDir,'mcp.json'),JSON.stringify({mcpServers:{search:{command:'tool',args:['--stdio']}}}));
  const observed={pid:11,birth:'first',session:piSessionId(1),argv:['tool','--stdio']};
  const pin=configuredMcpChild(observed,agentDir)!;
  const scan=(argv:string[],birth='first')=>identifyDescendants(site,new Map([[10,piSessionId(1)]]),new Map([[11,{pid:11,parent:10}]]),[pin],async()=>argv,async()=>({birth}));
  await expect(scan(decodeProcessArguments('darwin',Buffer.from('tool --stdio\n')))).resolves.toMatchObject({saved:[pin]});
  await expect(scan(['tool','--unknown'])).rejects.toThrow('child-identity');
  await expect(scan(observed.argv,'second')).rejects.toThrow('child-identity');
  writeFileSync(join(agentDir,'mcp.json'),JSON.stringify({mcpServers:{search:{command:'tool',args:['two words']}}}));
  const configured=(platform:'darwin'|'linux',bytes:Buffer)=>configuredMcpChild({...observed,argv:decodeProcessArguments(platform,bytes)},agentDir,platform);
  expect(()=>configured('darwin',Buffer.from('tool two words\n'))).toThrow('argv-ambiguous');
  expect(configured('linux',Buffer.from('tool\0two words\0'))).toMatchObject({kind:'mcp'});
  writeFileSync(join(agentDir,'mcp.json'),'{}');
  await expect(scan(observed.argv)).rejects.toThrow('child-identity');
});

it('preserves Linux argv boundaries and refuses ambiguous macOS output',()=>{
  expect(decodeProcessArguments('linux',Buffer.from('tool\0two words\0"quoted"\0'))).toEqual(['tool','two words','"quoted"']);
  for(const line of ['tool "two words"','tool a\tb',"tool 'quoted'",'tool  arg','tool\nextra'])
    expect(()=>decodeProcessArguments('darwin',Buffer.from(`${line}\n`))).toThrow('argv-ambiguous');
});
