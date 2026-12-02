// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { openDb, openDbReadOnly } from '@spider/db-core';
import { relocateFixture, type RelocateFixture } from '../fixtures/roam-relocate.js';
import { verifyRelocatedTranscript } from '../fixtures/relocate-transcript.js';
import { assertDistinctInodes, assertPiProjectStore, assertRelocatedCopy, waitForReplicatedHome } from '../fixtures/relocate-assertions.js';
import { deadline } from '../harness/wait.js';
import { text, tool } from '../fixtures/child-scripts.js';
import { shellQuote } from '../fixtures/payloads/index.js';
import type { ScriptTurn } from '../fixtures/scripted-provider.js';
import { writeScript, type ObservedEvent } from '../harness/pi.js';
import { registerScenarios, storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';

const hubTodo = 'Fixture source todo';
const hubMemory = 'Fixture source repo convention';
const boxTodo = 'Fixture todo written on the box';
const boxMemory = 'Fixture repo memory written on the box';
const boxFile = 'box-only.txt';
const birth = text('ordinary source reply');
const remember = (id: string, content: string): ScriptTurn => tool(id, { action: 'remember', scope: 'repo', category: 'convention', content,
  justification: 'This durable convention applies to agents working in this fixture repository only.' });
const seed = [tool('hub-todo', { action: 'todo', op: 'add', text: hubTodo }), remember('hub-memory', hubMemory), birth];

function withDb<T>(file: string, run: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(file, { fileMustExist: true });
  try { return run(db); } finally { db.close(); }
}

function reportPhase(suite: Suite, phase: string, start: number): void {
  console.info(`${suite.story} phase ${phase}: ${Math.round(performance.now() - start)} ms`);
}

function reportSlowestMoveStep(fixture: RelocateFixture, story: Suite['story']): void {
  const journal = openDbReadOnly(join(fixture.hub.root, 'roam', 'journal.db'));
  try {
    const slowest = journal?.prepare(`SELECT json_extract(result_json, '$.timing.step') AS step,
      json_extract(result_json, '$.timing.elapsedMs') AS elapsedMs,
      json_extract(result_json, '$.checkpoint.plan.source.machineId') AS source
      FROM roam_operation_actions WHERE action='relocate-checkpoint' AND elapsedMs IS NOT NULL
      ORDER BY elapsedMs DESC LIMIT 1`).get() as { step: string; elapsedMs: number; source: string } | undefined;
    if (!slowest) console.info(`${story}: no move step timing recorded`);
    else console.info(`${story}: slowest move step ${slowest.step} (${slowest.source === fixture.hub.id ? 'outbound' : 'return'}), ${Math.round(slowest.elapsedMs)} ms`);
  } finally { journal?.close(); }
}

function toolResult(events: ObservedEvent[], callId: string): unknown {
  const event = events.find(row => row.type === 'tool_execution_end' && row.toolCallId === callId);
  expect(event, callId).toMatchObject({ isError: false });
  return event?.result;
}

function assertArrival(before: Buffer, after: Buffer, id: string, source: string, dest: string,
  home: NonNullable<ReturnType<RelocateFixture['home']>>, box: boolean) {
  const evidence = verifyRelocatedTranscript(before, after, id, source, dest);
  const content = `Moved to ${home.machine_id} in ${dest}. Only the session and Spider context moved. Workspace files stayed on the previous machine.` +
    (box ? ' See the box agent instructions before setting up the workspace.' : '');
  // Check both legs even on a base without arrival-note finalization.
  expect.soft(evidence.arrivalNotes, `one arrival note at epoch ${home.epoch}`).toEqual([
    expect.objectContaining({ content, display: true, details: { moveId: home.move_id, sessionId: id, epoch: home.epoch } }),
  ]);
  return evidence;
}

async function startR18Fixture(suite: Suite, dirtySource: boolean): Promise<RelocateFixture> {
  const hub = suite.ledger.read().cores.find(core => core.side === 'local');
  if (!hub || !suite.cores) throw new Error('R18 requires the pinned Linux fixture core');
  // The client still checks the real server and machine identity on every remote call.
  // Keep the recorder on launches and transfers, not the repeated read-only probes.
  const hubCoreWrapper = suite.ownPath(join(suite.root, 'bin', 'relocate-hc'));
  await writeFile(hubCoreWrapper, `#!/bin/sh
if [ "$#" -eq 3 ] && [ "$3" = --json ]; then
  case "$1/$2" in
    server/status|machine/ls) exec ${shellQuote(hub.hcBinary)} "$@" ;;
  esac
fi
exec ${shellQuote(suite.cores.wrapper)} "$@"
`, { mode: 0o700, flag: 'wx' });
  return relocateFixture(suite, { hubCoreWrapper, dirtySource });
}

async function roundTrip(suite: Suite): Promise<void> {
  const setupAt = performance.now();
  const fixture = await startR18Fixture(suite, true);
  const { hub, box, original, nativeStores } = fixture, id = original.sessionId;
  try {
    expect(fixture.home()).toBeNull();
    const source = await fixture.owner(hub, original.terminal, id);
    expect(source).toEqual(original);
    const hubGitBefore = await fixture.gitState(source.cwd);
    expect(hubGitBefore).toMatchObject({ status: 'MM tracked.txt\n?? untracked.txt', staged: 'staged', working: 'working\n', untracked: 'untracked fixture\n' });
    expect(withDb(nativeStores.project, db => db.prepare('SELECT text FROM todos WHERE session_id=?').pluck().get(id))).toBe(hubTodo);
    expect(withDb(nativeStores.repo, db => db.prepare('SELECT status FROM memory WHERE content=?').pluck().get(hubMemory))).toBe('active');
    const nativeInodes = await Promise.all(Object.values(nativeStores).map(async file => (await lstat(file, { bigint: true })).ino));
    const before = await readFile(source.file);
    await suite.evidence('R18-before.jsonl', before);
    const exec = (callId: string, code: string): ScriptTurn => tool(callId, { action: 'exec', language: 'shell', code });
    const readContext = (prefix: string): ScriptTurn[] => [
      tool(`${prefix}-todo`, { action: 'todo', op: 'list' }),
      tool(`${prefix}-memory`, { action: 'recall', query: hubMemory, scope: 'repo' }),
    ];
    await writeScript(suite.pi.scriptPath, { story: suite.story, scripts: {
      birth: seed,
      away: [...readContext('away'), exec('agent-clone', `git clone ${shellQuote(source.cwd)} .`), text('fixture machine reply')],
      reopened: [...readContext('reopened'), tool('box-todo', { action: 'todo', op: 'add', text: boxTodo }),
        remember('box-memory', boxMemory),
        exec('box-file', `printf '%s\\n' 'box file content' > ${boxFile}`), text('continued box reply')],
      home: [text('returned session reply')],
    } });

    await expect(lstat(fixture.arrival)).rejects.toMatchObject({ code: 'ENOENT' });
    reportPhase(suite, 'setup', setupAt);
    const outAt = performance.now();
    const outward = await fixture.relocate(id, suite.cores!.machine);
    const awayHome = fixture.home();
    if (!awayHome) throw new Error('outbound home is missing');
    expect(awayHome).toMatchObject({ session_id: id, machine_id: box.id, epoch: 3, state: 'running', destination: null });
    expect(fixture.home(box)).toEqual(awayHome);
    const away = await fixture.owner(box, outward.terminal, id, outward);
    expect(away.cwd).toBe(fixture.arrival);
    expect(away.file).toBe(join(box.agent, 'sessions', 'roaming', `${id}.jsonl`));
    expect(await readdir(away.cwd)).toEqual([]);
    assertRelocatedCopy(source, away, fixture.arrival, box.agent);
    assertDistinctInodes(source, away);
    const stores = fixture.stores(box);
    await assertPiProjectStore(away.pid, stores.project);
    expect(stores.project).not.toBe(nativeStores.project);
    expect(stores.repo).not.toBe(nativeStores.repo);
    const arrived = await readFile(away.file);
    await suite.evidence('R18-away.jsonl', arrived);
    const outwardTranscript = assertArrival(before, arrived, id, source.cwd, away.cwd, awayHome, true);
    reportPhase(suite, 'outbound', outAt);

    const boxAt = performance.now();
    const assertContext = (events: ObservedEvent[], prefix: string) => {
      expect(JSON.stringify(toolResult(events, `${prefix}-todo`))).toContain(hubTodo);
      expect(JSON.stringify(toolResult(events, `${prefix}-memory`))).toContain(hubMemory);
    };
    const awayEvents = await fixture.turn(box, away, 'away', 'fixture machine reply');
    assertContext(awayEvents, 'away');
    toolResult(awayEvents, 'agent-clone');
    expect(await readFile(join(away.cwd, 'tracked.txt'), 'utf8')).toBe('base\n');
    const afterClone = await readFile(away.file);
    const start = await fixture.reopen(box);
    const reopened = await fixture.owner(box, start.terminal, id, start);
    expect(reopened).toMatchObject({ file: away.file, cwd: away.cwd });
    expect(reopened.pid).not.toBe(away.pid);
    expect(await readFile(reopened.file)).toEqual(afterClone);
    expect(fixture.stores(box)).toEqual(stores);
    await assertPiProjectStore(reopened.pid, stores.project);
    const resumed = await fixture.turn(box, reopened, 'reopened', 'continued box reply');
    assertContext(resumed, 'reopened');
    for (const callId of ['box-todo', 'box-memory', 'box-file']) toolResult(resumed, callId);
    expect(await readFile(join(reopened.cwd, boxFile), 'utf8')).toBe('box file content\n');
    await expect(lstat(join(reopened.cwd, '.spider'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(join(reopened.cwd, '.git', 'spider'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(withDb(stores.repo, db => db.prepare('SELECT status FROM memory WHERE content=?').pluck().get(boxMemory))).toBe('active');
    const afterAway = await readFile(reopened.file);
    expect(afterAway.subarray(0, arrived.length)).toEqual(arrived);
    await suite.evidence('R18-away-after-turn.jsonl', afterAway);

    const boxHome = fixture.home(box);
    if (!boxHome) throw new Error('reopened home is missing');
    reportPhase(suite, 'box work and reopen', boxAt);
    const backAt = performance.now();
    const returning = await fixture.relocate(id, 'mac');
    const finalHome = fixture.home();
    expect(finalHome).toMatchObject({ session_id: id, machine_id: hub.id, epoch: boxHome.epoch + 2, state: 'running', destination: null });
    if (!finalHome) throw new Error('final home is missing');
    await waitForReplicatedHome(() => fixture.home(box), finalHome, deadline(20_000));
    const returned = await fixture.owner(hub, returning.terminal, id, returning);
    assertRelocatedCopy(reopened, returned, original.cwd, hub.agent);
    assertDistinctInodes(reopened, returned);
    expect(returned).toMatchObject({ file: original.file, cwd: original.cwd });
    expect(fixture.stores(hub)).toEqual(nativeStores);
    await assertPiProjectStore(returned.pid, nativeStores.project);
    expect(await Promise.all(Object.values(nativeStores).map(async file => (await lstat(file, { bigint: true })).ino))).toEqual(nativeInodes);
    const hubGitAfter = await fixture.gitState(returned.cwd);
    expect(hubGitAfter).toEqual(hubGitBefore);
    await expect(lstat(join(returned.cwd, boxFile))).rejects.toMatchObject({ code: 'ENOENT' });
    const returnedTodo = withDb(nativeStores.project, db => db.prepare('SELECT text FROM todos WHERE session_id=? AND text=?').pluck().get(id, boxTodo));
    expect(returnedTodo).toBe(boxTodo);
    expect(withDb(nativeStores.repo, db => db.prepare('SELECT status FROM memory WHERE content=?').pluck().get(boxMemory))).toBe('staged');
    const homeBytes = await readFile(returned.file);
    await suite.evidence('R18-return.jsonl', homeBytes);
    const returnTranscript = assertArrival(afterAway, homeBytes, id, away.cwd, returned.cwd, finalHome, false);
    await fixture.turn(hub, returned, 'home', 'returned session reply');
    const afterHomeTurn = await readFile(returned.file);
    expect(afterHomeTurn.length).toBeGreaterThan(homeBytes.length);
    expect(afterHomeTurn.subarray(0, homeBytes.length)).toEqual(homeBytes);
    await suite.evidence('R18-relocate.json', { sessionId: id, outwardTranscript, returnTranscript, stores,
      owners: [source, away, reopened, returned], finalHome, boxHome: fixture.home(box) });
    reportPhase(suite, 'return', backAt);
    reportSlowestMoveStep(fixture, suite.story);
  } finally { await fixture.close(); }
}

async function immediateReturn(suite: Suite): Promise<void> {
  const setupAt = performance.now();
  const fixture = await startR18Fixture(suite, false);
  const { hub, box, original } = fixture, id = original.sessionId;
  try {
    reportPhase(suite, 'setup', setupAt);
    const moveAt = performance.now();
    await fixture.relocate(id, suite.cores!.machine);
    // No intervening reads, pause, or retry. This is the first return request.
    const back = await fixture.relocate(id, 'mac');
    const home = fixture.home();
    expect(home).toMatchObject({ session_id: id, machine_id: hub.id, epoch: 5, state: 'running', destination: null });
    if (!home) throw new Error('final home is missing');
    await waitForReplicatedHome(() => fixture.home(box), home, deadline(20_000));
    expect(await fixture.owner(hub, back.terminal, id, back)).toMatchObject({ file: original.file, cwd: original.cwd });
    reportPhase(suite, 'immediate return (both moves)', moveAt);
    reportSlowestMoveStep(fixture, suite.story);
  } finally { await fixture.close(); }
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('R18'), title: 'packaged Pi moves its transcript and context without its workspace', tiers: ['headless'],
    script: { scripts: { birth: seed } }, run: roundTrip },
  { id: storyId('R18-return'), title: 'packaged Pi returns on the first request after arrival', tiers: ['headless'],
    script: { scripts: { birth: [birth] } }, run: immediateReturn },
];
registerScenarios(scenarios);
