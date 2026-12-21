import {expect,it} from 'vitest';
import * as authority from '../deploy-trial-authority';
import {identifyDescendants} from '../deploy-trial-children';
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
  const owners=new Map([[10,'first']]);
  const table=new Map([[10,{pid:10,parent:1}],[11,{pid:11,parent:10}],[12,{pid:12,parent:11}]]);
  const pins=[11,12].map(pid=>({session:'first',pid,birth:`born-${pid}`,kind:'subagent' as const,argv0:'/bin/pi',argvPrefix:['--mode','json','-p']}));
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
