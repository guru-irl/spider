// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, test } from 'vitest';
import type { SessionFeed, CoreId, TerminalId, TerminalAddress, SpaceId } from '../contracts.js';
import { runPanelScene } from './acceptance/i.js';

const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
function feed(id: string, patch: Partial<SessionFeed> = {}): SessionFeed {
  return {
    version: 2, sessionId: id as SessionFeed['sessionId'], generation: 'g' as SessionFeed['generation'], revision: 1, updatedAt: NOW - 1000,
    owner: { sessionId: id as SessionFeed['sessionId'], generation: 'g' as SessionFeed['generation'],
      terminal: { coreId: 'core' as CoreId, terminalId: id as TerminalId, address: id as TerminalAddress, socket: '/fixture/socket', sessionNamespace: 'fixture' },
      cwd: '/fixture', sessionFile: null, name: id },
    placement: { spaceId: 'space-3' as SpaceId, spaceName: 'three', spaceOrder: 0, tabId: null },
    lifecycle: 'live', status: { native: 'idle', effective: 'idle', message: null },
    runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'No counters' },
    approvals: [], notifications: [], ipc: { address: '/fixture/ipc', capabilityFile: '/fixture/capability' }, errors: [], ...patch,
  };
}
const overPace = { scope: 'shared', used: 90, budget: 100, projected: 180, remaining: 10, periodStart: NOW - 86400000, periodEnd: NOW + 29 * 86400000, updatedAt: NOW, unavailableReason: null } as SessionFeed['pace'];

describe('toasts', () => {
  test('no feed notice kind posts a toast', async () => {
    const base = { scope: 'session', sessionId: 'planner', ownerAddress: 'planner', createdAt: NOW - 1000, title: 't', body: 'b', action: { kind: 'focus-owner', sessionId: 'planner', address: 'planner' } };
    const notices = [
      { ...base, id: 'subagent-result:r1', kind: 'subagent-result' },
      { ...base, id: 'escalation:r1:x', kind: 'escalation' },
      { id: 'budget:1:80', kind: 'budget', scope: 'shared', sessionId: null, ownerAddress: null, createdAt: NOW - 1000, title: 'Account usage', body: 'b', action: { kind: 'open-usage', scope: 'shared' } },
      { ...base, id: 'job-result:j1', kind: 'job-result', job: { id: 'j1', runId: null, commandPreview: 'make', machine: 'alpha.invalid', address: 'alpha.invalid/t1', exitCode: 1, signal: null, finishedAt: NOW - 1000 } },
    ] as SessionFeed['notifications'];
    const output = await runPanelScene<{ posts: unknown[] }>(`Date.now=()=>${NOW};const f=JSON.parse(files[0]),notices=f.notifications;f.notifications=[];files[0]=JSON.stringify(f);initView(panel,cx);await tasks[0];f.notifications=notices.map(n=>({...n,createdAt:${NOW}+1}));f.updatedAt=${NOW}+1;Date.now=()=>${NOW}+1;files[0]=JSON.stringify(f);await panel.reload(cx);await drain();console.log(JSON.stringify({posts:notifications}));`, feed('planner', { notifications: notices, pace: overPace }));
    expect(output.posts).toEqual([]);
  });
});

// A live, waiting session with one global memory to review, and an exec that answers the CLI.
const LIVE = `const a=JSON.parse(files[0]);a.updatedAt=Date.now();a.status={native:'blocked',effective:'blocked',message:'Approve?'};
  a.approvals=[{uuid:'u1',scope:'global',repoKey:null,ownerSessionId:null,category:'insight',preview:'Short preview'},
    {uuid:'u2',scope:'repo',repoKey:'/fixture/alpha/.git',ownerSessionId:a.sessionId,category:'convention',preview:'Repo preview'}];
  files[0]=JSON.stringify(a);const execs=[];const decisions={};
  const pending=()=>({ok:true,op:'pending',unavailable:[],items:a.approvals.filter(x=>!decisions[x.uuid]).map(x=>({scope:x.scope,repoKey:x.repoKey,uuid:x.uuid,category:x.category,content:'Full text of '+x.uuid+' that is longer than the preview.',createdAt:1}))});
  api.exec=async(cmd,args)=>{execs.push(args);
    if(args[0]==='-e')return {code:0,stdout:JSON.stringify({feeds:files,errors:[]}),stderr:''};
    if(args[1]==='memory'&&args[2]==='pending')return {code:0,stdout:JSON.stringify(pending())+'\\n',stderr:''};
    if(args[1]==='memory'){const uuid=args[args.indexOf('--uuid')+1];if(uuid==='u2')return {code:1,stdout:JSON.stringify({ok:false,code:'not-pending',message:'This memory is no longer waiting for review.'})+'\\n',stderr:''};
      decisions[uuid]=args[2];a.approvals=a.approvals.filter(x=>x.uuid!==uuid);files[0]=JSON.stringify(a);return {code:0,stdout:JSON.stringify({ok:true,op:args[2],uuid})+'\\n',stderr:''};}
    if(args[1]==='ipc'){const request=JSON.parse(args[5]);return {code:0,stdout:JSON.stringify({ok:true,op:request.op,viewer:'alpha.invalid/t9'})+'\\n',stderr:''};}
    throw new Error('unexpected exec '+JSON.stringify(args));};`;

describe('memory review', () => {
  test('pending approvals do not expose review controls or launch memory', async () => {
    const output = await runPanelScene<Record<string, unknown>>(`${LIVE}
      initView(panel,cx);await tasks[0];await drain();
      console.log(JSON.stringify({button:Boolean(byId(panel.render(cx),'spider-memories-open')),
        memory:execs.filter(e=>e[1]==='memory')}));`, feed('planner'));
    expect(output).toEqual({ button: false, memory: [] });
  });
});
