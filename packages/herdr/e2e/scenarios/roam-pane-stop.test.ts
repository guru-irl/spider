// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { openDbReadOnly, type Db } from '@spider/db-core';
import { localEntries } from '@spider/db-core/roam/local-state';
import { createSessionStopStore } from '../../../roam/src/relocate/session-stop-store.js';
import type { OperationBinding, SessionStatus } from '../../../roam/src/relocate/session-stop-types.js';
import type { SessionId } from '../../../roam/src/relocate/types.js';
import { parseFeed } from '../../assets/shared/feed.js';
import { parsePanePresentation, parsePaneTerminal } from '../../src/panes/codec.js';
import { createPanePlacementStore } from '../../src/panes/store.js';
import type { PanePresentation, PaneRoamOutcome, PaneRoamRequest } from '../../src/panes/types.js';
import { held, parentTurns, runChild, scripts, text, tool } from '../fixtures/child-scripts.js';
import { sessionStopFixture, type StopFixtureProof } from '../fixtures/roam-session-stop.js';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';
import { deadline, waitFor } from '../harness/wait.js';

const birth = [text('ordinary source reply')];
// Same retry, publication, supervisor, and observation budget as R20.
const reconnectWaitMs = 75_000;
type Action = Extract<PaneRoamRequest, { op: 'roam-session-action' }>;
type Binding = Pick<Action, 'machineId' | 'homeEpoch'>;
type Owner = NonNullable<StopFixtureProof['owner']>;
const presentationBinding = (p: PanePresentation) => ({ presentationId: p.id, expectedRevision: p.revision });
function homeBinding({ machineId, homeEpoch }: Pick<PaneRoamOutcome, 'machineId' | 'homeEpoch'>): Binding {
  if (machineId === null || homeEpoch === null) throw new Error('Cached session has no home binding');
  return { machineId, homeEpoch };
}

async function paneStopAndStart(suite: Suite): Promise<void> {
  const fixture = await sessionStopFixture(suite);
  const { sessionId, hub, box } = fixture;
  const store = createPanePlacementStore(suite.ownPath(join(hub.root, 'roam/placement')));
  const hubDb = <T>(read: (db: Db) => T): T => {
    const db = openDbReadOnly(join(hub.root, 'spider.db'));
    if (!db) throw new Error('Missing fixture hub store');
    try { return read(db); } finally { db.close(); }
  };
  const savedStops = () => hubDb(db => localEntries<OperationBinding>(db, 'session-transition-operation')
    .filter(({ value }) => value.action === 'stop' && value.request.sessionId === sessionId).map(({ key }) => key));
  const proof = async (stage: string) => {
    const snapshot = await fixture.proof();
    await suite.evidence(`R21-${stage}.json`, snapshot);
    return snapshot;
  };
  const roam = async (request: PaneRoamRequest): Promise<PaneRoamOutcome> => {
    const reply = await fixture.pane(request);
    if (reply.kind !== 'roam-session-outcome') throw new Error(`Expected roaming outcome: ${JSON.stringify(reply)}`);
    expect(reply).toMatchObject({ operationId: request.operationId, sessionId });
    return reply;
  };
  const readStatus = () => roam({ version: 1, op: 'roam-session-status', operationId: randomUUID(), sessionId });
  const awaitStatus = (wanted: PaneRoamOutcome['status'], ms = 35_000) => waitFor(`packed pane cache reports ${wanted}`, readStatus,
    row => row.outcome === 'complete' && row.status === wanted, deadline(ms), { reconcileMs: 750 });
  const mutate = async (action: Action['action'], { machineId, homeEpoch }: Binding, presentation?: PanePresentation) => {
    const request = { version: 1, op: 'roam-session-action', operationId: randomUUID(), sessionId, action, machineId, homeEpoch } as const;
    const reply = await roam(presentation ? { ...request, ...presentationBinding(presentation) } : request);
    expect(reply.outcome, reply.reason ?? undefined).not.toBe('refused');
    return reply;
  };
  const snapshot = async () => {
    const reply = await fixture.pane({ version: 1, op: 'snapshot', operationId: randomUUID() });
    if (reply.kind !== 'snapshot') throw new Error('Expected pane snapshot');
    return reply;
  };

  // Seed the existing placement store with the real terminal incarnation and
  // feed generation that correspond to the lock-verified owner. Never seed the
  // home, membership, operation, or proof records consumed by the pane service.
  const seed = async (state: StopFixtureProof, closeOperationId: string | null = null) => {
    const { owner, file, hub: { home } } = state;
    const terminal = state.box.terminals.find(row => row.pid === owner?.pid);
    if (!owner || !terminal || home?.state !== 'running' || home.machine_id !== box.id) throw new Error('No observed running box owner');
    const coreId = suite.cores!.dest.coreId;
    const detail = await suite.hc(['get', terminal.address, '--json'], box.side);
    expect(detail.exitCode, detail.stderr).toBe(0);
    const facts = parsePaneTerminal(detail.json);
    expect(facts).toMatchObject({ createdMs: expect.any(Number), terminal: { state: 'live', address: terminal.address }, identityLabels: {
      'spider.session': sessionId, 'spider.machine': box.id, 'spider.roam.epoch': String(home.epoch),
    } });
    expect(facts.createdMs).toBeGreaterThan(0);
    const feedPath = suite.ownPath(join(box.root, 'herdr/sessions', sessionId, 'session.json'));
    const feed = await waitFor('live owner feed for the captured terminal', async () => {
      try { return parseFeed(await readFile(feedPath, 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    }, value => value?.lifecycle === 'live' && value.sessionId === sessionId && value.owner.sessionFile === file &&
      value.owner.terminal.coreId === coreId && value.owner.terminal.terminalId === terminal.address, deadline(20_000));
    if (!feed) throw new Error('No live feed for the captured terminal');
    const presentation = parsePanePresentation({ id: randomUUID(), revision: 1, role: 'agent', mode: 'proxy', proxy: null, slot: null,
      visibility: closeOperationId ? 'closing' : 'parked', closeOperationId, launch: 'acknowledged', conversion: null,
      target: { coreId, terminalId: terminal.address, address: `${coreId}/${terminal.address}`, createdMs: facts.createdMs,
        identityLabels: facts.identityLabels, alias: null, machineId: home.machine_id, kind: 'session', sessionId, generation: feed.generation,
        homeEpoch: home.epoch, runId: null, consoleId: null, name: feed.owner.name, cwd: state.cwd },
    });
    const saved = await store.update(current => ({ ...current, presentations: [...current.presentations, presentation] }));
    const observed = saved.presentations.find(row => row.id === presentation.id);
    if (!observed) throw new Error('Placement store did not retain the fixture binding');
    return observed;
  };
  const remove = (p: PanePresentation) => store.update(current => ({ ...current, presentations: current.presentations.filter(row => row.id !== p.id) }));

  try {
    const original = await proof('original');
    const { file: originalFile, cwd, owner: originalOwner, transcriptPrefixHash } = original;
    const runningHome = original.hub.home;
    if (!originalOwner || !runningHome) throw new Error('Missing original owner or home');
    expect(original).toMatchObject({ liveOwnerCount: 1, hub: { home: { state: 'running', machine_id: box.id } }, box: { home: runningHome } });
    const checkout = await fixture.checkoutIdentity();
    const initialPresentation = await seed(original);
    const stoppedHome = { ...runningHome, epoch: runningHome.epoch + 1, state: 'stopped' };

    const release = suite.ownPath(join(cwd, '.spider/r21-job-release'));
    const releaseJob = () => writeFile(release, 'release\n', { mode: 0o600 });
    let runId: string, jobId: string;
    let releaseChild: (() => void) | undefined;
    try {
      const gates = await scripts(suite, { birth,
        'spawn-child': parentTurns(runChild('r21-child', 'pane-stop-child', 'held-child')),
        'held-child': [held('r21-child-ready', 'held child')],
        'launch-job': [tool('r21-job', { action: 'exec', language: 'javascript', background: true, timeout: 1_000,
          code: `const fs = require('node:fs');
const expires = Date.now() + 90_000;
const poll = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) clearInterval(poll);
  else if (Date.now() >= expires) { clearInterval(poll); process.exitCode = 1; }
}, 50);` }), text('job detached')],
      });
      await fixture.prompt('spawn-child', 'r21-child');
      const child = await gates.ready('r21-child-ready', deadline(30_000));
      releaseChild = () => gates.release('r21-child-ready');
      await fixture.prompt('launch-job', 'r21-job');
      const before = await proof('owned-work');
      expect(before.hostedRuns).toHaveLength(1);
      expect(before.hostedRuns[0].child.pid).toBe(child.pid);
      expect(before.liveOwned).toContainEqual(before.hostedRuns[0].child);
      expect(before.jobEvidence).toHaveLength(1);
      expect(before.jobEvidence[0].live.length).toBeGreaterThan(0);
      runId = before.hostedRuns[0].id;
      jobId = before.jobEvidence[0].manifest.id;
      const stopping = await mutate('stop', homeBinding(initialPresentation.target), initialPresentation);
      expect(stopping.outcome).toBe('pending');
      await waitFor('the pane cache names the held detached job', readStatus,
        row => row.outcome === 'complete' && row.status === 'stop-pending' && Boolean(row.reason?.includes(jobId)),
        deadline(35_000), { reconcileMs: 750 });
      const pending = await proof('graceful-awaiting-owned-work');
      expect(pending.liveOwned).toContainEqual(before.hostedRuns[0].supervisor);
      expect(pending.liveOwned).toContainEqual(before.hostedRuns[0].child);
      expect(pending).toMatchObject({ jobs: [{ id: jobId, exitVerified: false }] });
    } finally {
      // Graceful Stop observes hosted work. Only Kill now may signal it.
      try { releaseChild?.(); }
      finally { await releaseJob(); }
    }
    await awaitStatus('stopped');
    await remove(initialPresentation);
    const stoppedSnapshot = await snapshot();
    expect(stoppedSnapshot.presentations).toEqual([]);
    const stoppedWithoutPane = stoppedSnapshot.roamSessions?.find(row => row.sessionId === sessionId);
    expect(stoppedWithoutPane).toMatchObject({ sessionId, status: 'stopped', homeEpoch: stoppedHome.epoch });
    if (!stoppedWithoutPane) throw new Error('Stopped session was lost when the pane disappeared');

    const twoStoppedPasses: StopFixtureProof[] = [];
    let after = Date.now();
    for (const pass of [1, 2]) {
      const scan = await fixture.supervisorScanAfter(after);
      await suite.evidence(`R21-supervisor-pass-${pass}.json`, scan);
      twoStoppedPasses.push(await proof(`stopped-pass-${pass}`));
      after = scan.at + 9_000;
    }
    expect(twoStoppedPasses).toHaveLength(2);
    for (const checked of twoStoppedPasses) expect(checked).toMatchObject({ hub: { home: stoppedHome }, box: { home: stoppedHome },
      liveOwnerCount: 0, liveOwned: [], runs: [{ id: runId, status: 'done' }], jobs: [{ id: jobId, exitVerified: true }] });

    const start = async (binding: Binding, previous: Owner, stage: string) => {
      await mutate('start', binding);
      const running = await awaitStatus('running');
      expect(running.homeEpoch).toBe(binding.homeEpoch + 1);
      const started = await waitFor(`one verified new owner (${stage})`, () => proof(stage),
        state => state.liveOwnerCount === 1 && state.owner !== null, deadline(20_000), { reconcileMs: 750 });
      expect(started).toMatchObject({ sessionId, file: originalFile, cwd, liveOwnerCount: 1, transcriptPrefixHash });
      expect(started.owner).not.toEqual(previous);
      expect(started.box.home).toEqual(started.hub.home);
      expect(await fixture.checkoutIdentity()).toEqual(checkout);
      if (!started.owner) throw new Error('Start left no verified owner');
      return { running, owner: started.owner, proof: started };
    };
    const started = await start(stoppedWithoutPane, originalOwner, 'started-from-list');
    await mutate('kill-now', homeBinding(started.running));
    const killed = await awaitStatus('stopped');
    expect(await proof('after-kill')).toMatchObject({ box: { home: { state: 'stopped', epoch: killed.homeEpoch } },
      boxStopMode: { mode: 'hard', home: { epoch: killed.homeEpoch } }, liveOwnerCount: 0, liveOwned: [] });

    const beforeCut = await start(homeBinding(killed), started.owner, 'running-before-cut');
    const priorStops = savedStops();
    await fixture.partition(true);
    const whileCut = await mutate('stop', homeBinding(beforeCut.running));
    expect(whileCut.outcome).toBe('pending');
    await waitFor('cached stop remains pending while the route is down', readStatus,
      row => row.status === 'stop-pending' && Boolean(row.reason?.includes('the box is unreachable')), deadline(35_000), { reconcileMs: 750 });
    const disconnected = await proof('disconnected');
    expect(disconnected).toMatchObject({ hub: { home: { state: 'stopped', epoch: beforeCut.proof.hub.home!.epoch + 1 } },
      box: { home: beforeCut.proof.box.home }, owner: beforeCut.owner, liveOwnerCount: 1 });
    await fixture.partition(false);
    const restoredStatus = await awaitStatus('stopped', reconnectWaitMs);
    const transition = hubDb(db => createSessionStopStore(db).current(sessionId as SessionId));
    const observed = transition?.action === 'stop' && transition.observations.find(row => row.machineId === box.id &&
      row.home?.epoch === restoredStatus.homeEpoch && row.evidence.kind === 'confirmed');
    if (!observed || observed.observedAt === null) throw new Error('No saved box exit check for the current home');
    expect(restoredStatus).toMatchObject({ outcome: 'complete', status: 'stopped', observedAt: observed.observedAt });
    expect(savedStops().filter(id => !priorStops.includes(id))).toEqual([whileCut.operationId]);
    expect(await proof('reconnected')).toMatchObject({ hub: { home: disconnected.hub.home }, box: { home: disconnected.hub.home }, liveOwnerCount: 0, liveOwned: [] });
    const cli = await fixture.cli('status', '--json');
    expect(cli.exitCode, cli.stderr).toBe(0);
    const cached = (JSON.parse(cli.stdout) as { sessions: SessionStatus[] }).sessions.find(row => row.sessionId === sessionId);
    expect(cached).toMatchObject({ sessionId, machineId: restoredStatus.machineId, homeEpoch: restoredStatus.homeEpoch,
      homeState: restoredStatus.homeState, status: restoredStatus.status, reason: restoredStatus.reason, observedAt: restoredStatus.observedAt });

    const beforeClose = await start(homeBinding(restoredStatus), beforeCut.owner, 'running-before-close');
    const old = await seed(beforeClose.proof, randomUUID());
    const priorCloseStops = savedStops();
    const ignored = await fixture.pane({ version: 1, op: 'close-confirmed', operationId: old.closeOperationId!, ...presentationBinding(old), target: old.target });
    expect(ignored).toMatchObject({ kind: 'outcome', outcome: { status: 'refused', reason: 'view-on-mac' } });
    expect(savedStops()).toEqual(priorCloseStops);
    expect(await proof('after-old-close')).toMatchObject({ hub: { home: beforeClose.proof.hub.home }, box: { home: beforeClose.proof.box.home }, owner: beforeClose.owner });
    await remove(old);
    const fresh = await seed(beforeClose.proof);
    const closeId = randomUUID();
    const closed = await fixture.pane({ version: 1, op: 'close-confirmed', operationId: closeId, ...presentationBinding(fresh), target: fresh.target });
    expect(closed.kind).toBe('outcome');
    if (closed.kind !== 'outcome') throw new Error('Close returned the wrong reply kind');
    expect(closed.outcome.status, closed.outcome.reason).not.toBe('refused');
    const closedStatus = await awaitStatus('stopped');
    const closeHome = { ...beforeClose.proof.hub.home!, epoch: beforeClose.proof.hub.home!.epoch + 1, state: 'stopped' };
    expect(closedStatus.homeEpoch).toBe(closeHome.epoch);
    expect(savedStops().filter(id => !priorCloseStops.includes(id))).toEqual([closeId]);
    expect((await store.read()).presentations).toEqual([fresh]);
    expect(await proof('after-managed-close')).toMatchObject({ hub: { home: closeHome }, box: { home: closeHome }, liveOwnerCount: 0, liveOwned: [] });
  } finally { await fixture.close(); }
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R21'), title: 'packaged pane actions stop and start without a live pane', tiers: ['headless'],
    script: { scripts: { birth } }, run: paneStopAndStart },
];
registerScenarios(scenarios);
