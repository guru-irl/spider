import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { MachineId } from '@spider/db-core/roam/types';
import type { ComposedSite } from '../deploy-composed-site';
import type { MigrationSpec, MigrationState } from '../fleet-migration';
import { canonicalJson } from '../deploy-wire';
import * as hubEvidence from '../deploy-hub-evidence';

test.each(['convert','ready'] as const)('replays an apply %s finish without a plan pin',step=>{
  const spec={cut:{mode:'apply'},run:'run'} as MigrationSpec;
  const {verify}=hubEvidence.retainedEvidence(spec,{runDir:'/unused'} as Parameters<typeof hubEvidence.retainedEvidence>[1]);
  const row={event:{kind:'finish',action:'action',pin:null}} as Parameters<typeof verify>[1];
  const root={intent:{step,action:'action'}} as Parameters<typeof verify>[2];
  expect(verify(spec,row,root)).toBe(true);
});
test('replays a completed apply journal only in apply mode',()=>{
  const spec={cut:{mode:'apply'},run:'run'} as MigrationSpec;
  const {verify}=hubEvidence.retainedEvidence(spec,{runDir:'/unused'} as Parameters<typeof hubEvidence.retainedEvidence>[1]);
  const row={event:{kind:'close',outcome:'completed'}} as Parameters<typeof verify>[1];
  expect(verify(spec,row,null)).toBe(true);
});

test('a successful revoke RPC cannot replace any of the eight immutable markers',async ({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'rev-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const machines=Array.from({length:8},(_,i)=>`11111111-1111-4111-8111-${String(i).padStart(12,'0')}` as MachineId);
  const hub=machines[0],run='22222222-2222-4222-8222-222222222222';
  const sites=machines.map((machine,i)=>({machine,pause:String(i).repeat(64),generation:i+2}));
  const generations=Object.fromEntries(sites.map(s=>[s.machine,s.generation]));
  const spec={run,hub,machines,generations} as unknown as MigrationSpec;
  const specSha256=createHash('sha256').update(canonicalJson(spec)).digest('hex');
  const targets=sites.map(s=>({target:s.machine,history:[{intent:{action:s.pause,step:'pause'},result:{kind:'success'}}]}));
  const state={spec,specSha256,targets} as unknown as MigrationState;
  const request={revision:15,at:20,sites};
  const dir=join(root,run);mkdirSync(dir,{mode:0o700});
  const members=new Map<MachineId,ComposedSite>();
  let forged=true;
  for (const {machine,pause,generation} of sites) {
    const site={machine,runDir:root,role:machine===hub?'hub':'box'};
    const data=canonicalJson({machine,generation,specSha256,run});
    if (machine===hub) {
      mkdirSync(join(dir,pause,'act'),{mode:0o700,recursive:true});
      writeFileSync(join(dir,pause,'act','stop-revoked.json'),data,{mode:0o600});
    }
    const route={async transfer(direction:string,r:string,action:string,slot:string,ref:{name:string},file:string){
      expect([direction,r,action,slot,ref.name]).toEqual(['get',run,pause,'act','stop-revoked.json']);
      writeFileSync(file,forged && machine===machines[7]?canonicalJson({machine:hub,generation,specSha256,run}):data,{mode:0o600,flag:'wx'});
    }};
    members.set(machine,{ctx:{site},route:machine===hub?null:route} as unknown as ComposedSite);
  }
  const confirmations=hubEvidence.revocations(spec,members);
  expect(confirmations.confirmedRevocations(spec,request)).toEqual([hub]);
  for(const m of machines.slice(0,-1)) await confirmations.readMarker(state,m);
  await expect(confirmations.readMarker(state,machines[7])).rejects.toThrow('revocation');
  expect(confirmations.confirmedRevocations(spec,request)).not.toContain(machines[7]);
  forged=false;
  await confirmations.readMarker(state,machines[7]);
  expect(hubEvidence.revocations(spec,members).confirmedRevocations(spec,request)).toEqual(machines);
  expect(confirmations.confirmedRevocations(spec,{...request,sites:sites.map(s=>({...s,generation:10}))})).toEqual([]);
  writeFileSync(join(dir,sites[0].pause,'act','stop-revoked.json'),'{}');
  expect(confirmations.confirmedRevocations(spec,request)).not.toContain(hub);
});
