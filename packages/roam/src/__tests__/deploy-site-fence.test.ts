import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {readAdmission} from '../deploy-admission';
import {artifactPath,type Site} from '../deploy-wire';
import {localCheckpoint,reserveObservation} from '../deploy-site-fence';

function fixture(){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'checkpoint-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run=randomUUID(),site:Site={root,runDir:join(root,'roam/deploy/runs'),agentDir:root,machine:randomUUID(),role:'box'};
  const at={run,action:'a'.repeat(64),slot:'act'};
  mkdirSync(join(site.runDir,run,at.action,'act'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  return {site,at};
}
it('persists the checkpoint before admitting a fence and holds after drift',async()=>{
  const {site,at}=fixture();
  const fence=localCheckpoint(site,at,2,async()=> 'boot');
  await expect(fence.checkpoint()).rejects.toThrow('trial-checkpoint-missing');
  const saved=await fence.close();
  expect(await readAdmission(site.root)).toMatchObject({mode:'closed',generation:2,run:at.run});
  expect(await fence.checkpoint()).toEqual(saved);
  await expect(fence.close()).rejects.toThrow('trial-fence-conflict');
  writeFileSync(artifactPath(site,at.run,at.action,'act','site-fence.json'),'{}');
  await expect(fence.checkpoint()).rejects.toThrow('trial-checkpoint-mismatch');
});
it('does not advance a generation without the matching precondition',async()=>{
  const {site,at}=fixture();
  await expect(localCheckpoint(site,at,4,async()=> 'boot').close()).rejects.toThrow('trial-fence-conflict');
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal',generation:0});
  expect(reserveObservation(site,at).slot).not.toEqual(reserveObservation(site,at).slot);
});
