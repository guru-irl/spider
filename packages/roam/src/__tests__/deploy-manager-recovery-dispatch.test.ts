import {expect,it,onTestFinished,vi} from 'vitest';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import * as composition from '../deploy-trial-compose';
import type {MigrationState} from '../fleet-migration';
import * as fleetRecord from '../fleet-record';
import {runDeploy} from '../deploy-cli';
const state={targets:[
  {target:'never',history:[]},
  {target:'success',history:[{intent:{step:'pause'},result:{kind:'success'}}]},
  {target:'failed',history:[{intent:{step:'pause'},result:{kind:'failed'}}]},
  {target:'pending',history:[{intent:{step:'pause'},result:null}]},
]} as unknown as MigrationState;
const recovery=(composition as unknown as {recoverIncompleteManagers?:Function}).recoverIncompleteManagers;
it('checks each incomplete pause on owner resume without redoing successful pauses',async()=>{
  expect(recovery).toBeTypeOf('function');const seen:string[]=[];
  await recovery!(state,async(machine:string)=>({recoverManager:async()=>{seen.push(machine);return machine==='pending'?'pending':'none';}}),false);
  expect(seen).toEqual(['failed','pending']);
});
it('waits for an in-flight pause before entering trial restoration',async()=>{
  expect(recovery).toBeTypeOf('function');
  await expect(recovery!(state,async(machine:string)=>({recoverManager:async()=>machine==='pending'?'pending':'none'}),true))
    .rejects.toThrow('manager-recovery-pending');
});
it('holds rather than calling a manager-only receipt a restored site',async()=>{
  expect(recovery).toBeTypeOf('function');
  await expect(recovery!(state,async()=>({recoverManager:async()=>'recovered'}),true)).rejects.toThrow('pause-recovery-incomplete');
});
it('fails closed if a selected site does not support recovery',async()=>{
  expect(recovery).toBeTypeOf('function');
  await expect(recovery!(state,async()=>({}),true)).rejects.toThrow('manager-recovery-unavailable');
});
it('persists a named hold against the exact recovery head and never treats it as completion',async()=>{
  const {persistRecoveryHold,readRecoveryHold}=await import('../deploy-recovery-hold');
  const directory=mkdtempSync(join(realpathSync(tmpdir()),'recovery-hold-'));
  onTestFinished(()=>rmSync(directory,{recursive:true,force:true}));
  const run={...state,directory,revision:7,specSha256:'a'.repeat(64),outcome:'active'} as MigrationState;
  expect(readRecoveryHold(run)).toBeNull();
  await expect(composition.holdRecoveryFailure({read:async()=>run},async()=>{throw Error('keep-recovery-unavailable');}))
    .rejects.toThrow('keep-recovery-unavailable');
  expect(readRecoveryHold(run)).toBe('keep-recovery-unavailable');
  persistRecoveryHold(run,Error('keep-recovery-unavailable'));
  expect(readRecoveryHold({...run,revision:8})).toBeNull();
  expect(readRecoveryHold({...run,outcome:'trial-restored'})).toBeNull();
  expect(()=>persistRecoveryHold(run,Error('manager-recovery-unproven'))).toThrow('recovery-hold-conflict');
  const later={...run,revision:8};
  await expect(composition.holdRecoveryFailure({read:async()=>later},async()=>{throw Error('trial-receipt');})).rejects.toThrow('trial-receipt');
  expect(readRecoveryHold(later)).toBe('pause-recovery-unverified');
});
it('reports a recovery hold as blocked without marking the run complete',async()=>{
  const {persistRecoveryHold}=await import('../deploy-recovery-hold');
  const root=mkdtempSync(join(realpathSync(tmpdir()),'recovery-status-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const id='00000000-0000-4000-8000-000000000001',directory=join(root,'roam/deploy/runs',id);
  mkdirSync(directory,{recursive:true,mode:0o700});writeFileSync(join(directory,'fleet.json'),'{}',{mode:0o600});
  const run={...state,directory,revision:7,specSha256:'a'.repeat(64),outcome:'active',spec:{run:id,cut:{mode:'trial'}}} as unknown as MigrationState;
  persistRecoveryHold(run,Error('keep-recovery-unavailable'));
  const spy=vi.spyOn(fleetRecord,'readFleetRecordAny').mockResolvedValue({v:3,run} as Awaited<ReturnType<typeof fleetRecord.readFleetRecordAny>>);
  onTestFinished(()=>spy.mockRestore());
  const out:string[]=[];
  expect(await runDeploy(root,['--status',id],{out:text=>out.push(text),err:()=>{}})).toBe(1);
  expect(JSON.parse(out.join(''))).toMatchObject({run:id,outcome:'blocked',reason:'keep-recovery-unavailable',revision:7});
});
