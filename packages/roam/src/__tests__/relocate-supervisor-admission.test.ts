import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createReplica } from '@spider/db-core/testutil';
import * as processIdentity from '../../../subagents/src/process-identity';
import { beginPause, endPause } from '../maintenance';
import { setAdmission } from '../deploy-admission';
import { DEFAULT_LIMITS, disabledIntercom } from '../contracts';
import { openJournal } from '../journal';
import { createLocalRuntime, type LocalIO } from '../relocate/local';
import type { RelocateAdapterOptions, RunningHome, SessionId, LegacySessionPlacement } from '../relocate/types';
import { deferred } from './relocate-fakes';

it('does not spawn a queued ordinary retry after pause ends in roster mode', async () => {
  const machine = '11111111-1111-4111-8111-111111111111';
  const id = '33333333-3333-4333-8333-333333333333' as SessionId;
  const replica = createReplica('global',machine), root = replica.root;
  const identity = vi.spyOn(processIdentity,'processStartTime').mockReturnValue('fixture-start');
  const entered = deferred(), release = deferred();
  let pending:Promise<unknown> | undefined;
  onTestFinished(async () => {
    try { release.resolve(); await pending?.catch(() => {}); }
    finally { identity.mockRestore(); replica.close(); }
  });
  mkdirSync(join(root,'roam'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'roam','config.json'),'{}',{mode:0o600});
  const home:RunningHome = {sessionId:id,machineId:machine,epoch:3,state:'running',destination:null,moveId:'v0-run' as RunningHome['moveId'],updatedAt:1};
  const placement:LegacySessionPlacement = {sessionId:id,machineId:machine,repoKey:'repo',workspaceId:'workspace',repository:'/mapped',cwd:'/mapped/sub',file:'/sessions/exact.jsonl',stores:['global'],historyMachine:machine};
  const journal = openJournal(join(root,'journal.db'));
  const run:RelocateAdapterOptions['git']['run'] = async () => { throw Error('unexpected git'); };
  const options:RelocateAdapterOptions = {root,globalDb:replica.db,homes:{read:async()=>home,list:async()=>[home],initialize:async()=>home,compareAndSwap:async()=>({kind:'conflict',home})},journal,
    config:{enabled:false,role:'hub',machineId:machine,hubMachineId:machine,peers:[],discoveryRoots:[],coreUnit:'core',syncMs:10000,limits:{...DEFAULT_LIMITS,readyMs:30},intercom:disabledIntercom()},
    sync:{start(){},stop(){},sync:async()=>[],barriers:async()=>true},transport:{resolve:async peer=>peer,bootstrapProbe:async()=>{throw Error('unused');},exec:async()=>{throw Error('unexpected remote');},run:async()=>({terminal:'t'}),read:async()=>Buffer.alloc(0),write:async()=>{}},
    clock:{now:()=>0,later:()=>()=>{}},git:{run,journal,limits:DEFAULT_LIMITS,scratch:join(root,'git'),worktreeCommand:null},
    workspaceImport:{run,journal,limits:DEFAULT_LIMITS,scratch:join(root,'git'),worktreeCommand:null,resolveCommonRepository:async()=>null,lastExportedSnapshot:async()=>null,verifiedArtifactPath:async()=>null},limits:{...DEFAULT_LIMITS,readyMs:30}};
  let spawnCount = 0;
  const io:LocalIO = {inspect:async()=>null,probe:async()=>({kind:'absent'}),removeStaleLock:async()=>{},bootId:async()=> 'boot',signal:async()=>{},shutdown:async()=>({delivered:false}),
    pause:async()=>{},terminals:async()=>[],tree:async()=>({descendants:[],groups:[]}),groupBlockers:async()=>[],writerBlockers:async()=>[],
    launch:async (_request,_before,_remaining,admit)=>{
      entered.resolve(); await release.promise;
      if (!admit) throw Error('missing spawn guard');
      return admit(async()=>{spawnCount++;return {terminal:'fixture'};});
    }};
  const runId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await beginPause(root,runId); await setAdmission(root,runId,'roster'); await endPause(root,runId);
  pending = createLocalRuntime(options,io).start(home,placement);
  await entered.promise; release.resolve();
  expect(await pending).toMatchObject({ok:false,refusal:{code:'start-pending',message:'Maintenance prevents a new session start.'}});
  expect(spawnCount).toBe(0);
});
