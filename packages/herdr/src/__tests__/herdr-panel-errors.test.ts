// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { describe, expect, test } from 'vitest';
import { runPanelScene } from './acceptance/i.js';
import { describePanelProblems, panelConfigProblem } from '../../assets/mods/spider-panel/data.js';
import type { SessionFeed, CoreId, TerminalId, TerminalAddress } from '../contracts.js';

function feed(id: string): SessionFeed {
  return {
    version: 2, sessionId: id as SessionFeed['sessionId'], generation: 'generation' as SessionFeed['generation'], revision: 1, updatedAt: Date.now(),
    owner: { sessionId: id as SessionFeed['sessionId'], generation: 'generation' as SessionFeed['generation'],
      terminal: { coreId: 'core' as CoreId, terminalId: id as TerminalId, address: id as TerminalAddress, socket: '/fixture/socket', sessionNamespace: 'fixture' },
      cwd: '/fixture', sessionFile: null, name: id },
    placement: null, lifecycle: 'live', status: { native: 'idle', effective: 'idle', message: null },
    runs: { rows: [], total: 0, truncated: false }, ledger: { ready: true, active: 0, paused: 0, ended: 0, due: 0, review: 0, total: 0, staleReport: false, rows: [], truncated: false }, triggers: [],
    pace: { scope: 'shared', used: null, budget: null, projected: null, remaining: null, periodStart: null, periodEnd: null, updatedAt: null, unavailableReason: 'No counters' },
    approvals: [], notifications: [], ipc: { address: '/fixture/ipc', capabilityFile: '/fixture/capability' }, errors: [],
  };
}

interface Seen { text: string[]; disabled: string[]; code: string[]; ids: string[]; red: number; calls: unknown[] }
// Every scene reports visible text, disabled controls, inline code, element ids and red marks.
const report = `const walk=(el,f)=>{if(!el||typeof el!=='object')return;f(el);for(const c of el.items||[])walk(c,f);};
  const seen=tree=>{const disabled=[],code=[],ids=[];let red=0;walk(tree,el=>{const id=el.styles?.id?.[0];if(id)ids.push(id);
    if(el.styles?.disabled?.[0]===true)disabled.push(id??'?');if(el.styles?.bg?.[0]==='#ffffff12')code.push(texts(el).join(''));
    if(el.styles?.text_color?.[0]==='#ff6b6b')red++;});return {text:texts(tree),disabled,code,ids,red};};`;
const scene = (body: string, fixture: SessionFeed = feed('planner')) => runPanelScene<Seen>(`${report}const calls=[];${body}`, fixture);
const snapshot = (feeds: string, errors: string) => `api.exec=async(cmd,args)=>{calls.push(args[1]??args[0]);return {code:0,stdout:JSON.stringify({feeds:${feeds},errors:${errors}}),stderr:''};};`;

describe('the panel cannot start', () => {
  test.each([
    ['a relative path', `props.feedRoot='relative';`, 'feedRoot'],
    ['no layout props', `api.props=()=>null;`, 'feedRoot'],
  ])('with %s it shows one whole-panel state with the fix as inline code', async (_name, setup, key) => {
    const output = await scene(`${setup}api.exec=async(...args)=>{calls.push(args);return {code:0,stdout:'{}',stderr:''};};
      initView(panel,cx);if(tasks[0])await tasks[0];console.log(JSON.stringify({...seen(panel.render(cx)),calls}));`);
    const text = output.text.join(' ');
    expect(output.text).toContain("Spider panel can't start");
    expect(text).toContain('/herdr-setup');
    expect(output.code).toContain('/herdr-setup');
    expect(text).toContain(key);
    // Only the failure icon is red; there is nothing else to act on.
    expect(output.red).toBe(1);
    expect(text).not.toMatch(/Sessions|No live sessions|Run doctor|unavailable:|Usage unavailable|·/);
    expect(output.ids).not.toContain('spider-doctor'); expect(output.ids).not.toContain('spider-sessions');
    expect(output.disabled).toEqual([]); expect(output.calls).toEqual([]);
  });
});

describe('runtime problems', () => {
  test('one group at the top, plain sentences, merged duplicates and a +N more overflow', async () => {
    const output = await scene(`${snapshot('files', `[{source:'a',message:'unsafe-feed-path'},{source:'b',message:'unsafe-feed-path'},{source:'c',message:'feed-too-large'},
      {source:'d',message:'EACCES'},{source:'sessions',message:'Snapshot truncated: feed total exceeds reply limit'}]`)}
      initView(panel,cx);await tasks[0];panel.unavailable('Notification action','Owner endpoint unavailable',cx);panel.unavailable('Notification action','Owner endpoint unavailable',cx);
      const closed=panel.render(cx);const first=closed.items.find(Boolean)?.styles?.id?.[0];
      byId(closed,'spider-problems-more').events.on_click({},cx);const open=panel.render(cx);
      console.log(JSON.stringify({closed:{...seen(byId(closed,'spider-problems')),first},open:seen(byId(open,'spider-problems')),all:seen(open)}));`) as unknown as { closed: Seen & { first: string }; open: Seen; all: Seen };
    expect(output.closed.first).toBe('spider-problems');
    expect(output.closed.text).toEqual([
      "Spider skipped 2 session feeds that are links or special files.",
      "Spider skipped a session feed larger than 1 MB.",
      "Spider couldn't read a session feed.",
      '+2 more',
    ]);
    expect(output.closed.red).toBe(3);
    expect(output.open.text).toEqual([
      "Spider skipped 2 session feeds that are links or special files.",
      "Spider skipped a session feed larger than 1 MB.",
      "Spider couldn't read a session feed.",
      'Some older sessions are hidden because their feeds exceed what the panel reads at once.',
      "The notice's action didn't run. Its pi session isn't reachable.",
      'Show fewer',
    ]);
    expect(output.all.text.join(' ')).not.toMatch(/unavailable:|unsafe-feed-path|feed-too-large|EACCES|·/);
    // Feeds that were read still list their sessions.
    expect(output.all.text).toContain('Notifications'); expect(output.all.text).not.toContain('No live sessions');
  });
  test('shows action failures but leaves background service warnings out', async () => {
    const output = await scene(`initView(panel,cx);await tasks[0];
      for(const source of ['Feed watch','Notifications','Notification setup','Notification commands','Notification sound'])panel.unavailable(source,'offline',cx);
      panel.unavailable('Notification action','Owner unavailable',cx);panel.unavailable('Notification action','Run /reload to enable session reopening',cx);
      console.log(JSON.stringify(seen(byId(panel.render(cx),'spider-problems'))));`);
    expect(output.text).toEqual([
      "The notice's action didn't run. Its pi session isn't reachable.",
      "The notice's action didn't run. Run /reload to enable session reopening.",
    ]);
  });
  test('action feedback survives a feed reload and expires after a minute', async () => {
    const output = await scene(`let now=Date.now();Date.now=()=>now;initView(panel,cx);await tasks[0];
      panel.unavailable('Notification action','Owner endpoint unavailable',cx);
      await panel.reload(cx);const kept=texts(byId(panel.render(cx),'spider-problems'));
      now+=61000;await panel.reload(cx);console.log(JSON.stringify({kept,gone:byId(panel.render(cx),'spider-problems')===undefined}));`) as unknown as { kept: string[]; gone: boolean };
    expect(output.kept).toEqual(["The notice's action didn't run. Its pi session isn't reachable."]);
    expect(output.gone).toBe(true);
  });
});

describe('problem projections', () => {
  test('cap the visible rows and count the rest', () => {
    const errors = ['Notification action', 'Job output', 'View action', 'Other action', 'Session focus'].map(source => ({ source, message: 'x' }));
    const problems = describePanelProblems(errors, { limit: 3 });
    expect(problems.rows).toHaveLength(3); expect(problems.more).toBe(2);
    expect(describePanelProblems(errors, { limit: 10 }).more).toBe(0);
  });
  test('groups failed session listings as problems and keeps truncation separate', () => {
    const problems = describePanelProblems([
      { source: 'sessions', scope: 'sessions', message: 'permission denied' },
      { source: 'sessions', scope: 'sessions', message: 'device unavailable' },
      { source: 'sessions', scope: 'sessions', message: 'Snapshot truncated: too many feeds' },
    ]);
    expect(problems.rows).toHaveLength(2);
    expect(problems.rows[0]).toMatchObject({ text: "Spider couldn't read the session feeds.", tip: 'permission denied\ndevice unavailable' });
    expect(problems.rows[1]).toMatchObject({ text: 'Some older sessions are hidden because their feeds exceed what the panel reads at once.' });
    expect(problems).not.toHaveProperty('sessions');
  });
  test('name the bad keys in the technical line', () => {
    expect(panelConfigProblem({ feedRoot: '/a', cliPath: 'b', nodePath: '/c', configPath: '/d/../e' })?.detail).toBe('Not absolute paths in the layout props: cliPath, configPath.');
    expect(panelConfigProblem({ feedRoot: '/a', cliPath: '/b', nodePath: '/c', configPath: '/d' })).toBeNull();
  });
});
