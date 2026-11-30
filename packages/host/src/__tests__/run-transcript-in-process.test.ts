import { afterEach, expect, test } from 'vitest';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendRunEvent, openDbAt } from '@spider/db-core';
import { cleanupScratch, scratchDbPath } from '@spider/db-core/testutil';
import { RunStore } from '@spider/subagents';
import { RUN_VIEW_PROTOCOL, type Owner, type RunId, type RunViewFrame } from '@spider/herdr/contracts';
import { createInProcessRunTranscriptSource, createRunTranscriptSource } from '../herdr/run-transcript.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); cleanupScratch(); });

function fixture() {
  const root = resolve('.spider/scratch/run-view-source', randomUUID());
  const dbPath = scratchDbPath('run-view-source');
  const db = openDbAt(dbPath, 'worktree');
  const store = new RunStore(db);
  const owner = { sessionId: 'owner', cwd: root, generation: 'before-reload' };
  const makeRun = (sessionId: string) => {
    const id = store.create({ sessionId, agent: 'worker' }).id as RunId;
    store.start(id);
    return id;
  };
  const run = makeRun(owner.sessionId);
  const foreign = makeRun('other-owner');
  const options = { owner: () => owner, resolveDb: () => ({ db: openDbAt(dbPath, 'worktree'), dbPath }) };
  const ipcOwner = { ...owner, sessionFile: null, name: null,
    terminal: { coreId: 'core', terminalId: 'terminal', address: 'terminal', socket: 'unused', sessionNamespace: 'fixture' } } as Owner;
  const ipc = createRunTranscriptSource({ ...options, owner: () => ipcOwner, transcriptRoots: () => [] });
  const embedded = createInProcessRunTranscriptSource(options);
  const record = (location: { directory: string } | { history: { machineId: string } }) => {
    appendRunEvent(db, { runId: run, sessionId: owner.sessionId, ts: Date.now(), type: 'child_transcript', payload: { version: 1, ...location } });
  };
  const directory = join(root, 'non-default', 'subagent-sessions', run);
  mkdirSync(directory, { recursive: true });
  cleanups.push(() => { embedded.dispose(); ipc.dispose(); db.close(); rmSync(root, { force: true, recursive: true }); });
  return { db, owner, run, foreign, directory, record, ipc, embedded };
}

test('the in-process entry refuses another session’s run ID just like the pane', () => {
  const { embedded, ipc, foreign } = fixture();
  for (const source of [embedded, ipc]) {
    const frames: RunViewFrame[] = [];
    expect(() => source.subscribe(foreign, null, frame => frames.push(frame), { view: RUN_VIEW_PROTOCOL }))
      .toThrow(expect.objectContaining({ code: 'run-not-owned' }));
    expect(frames).toEqual([]);
  }
});

test.each(['recorded', 'unsafe', 'foreign origin'] as const)('both entries make the same decision for a %s child transcript', kind => {
  const { directory, record, run, embedded, ipc } = fixture();
  const file = join(directory, 'the-fork-chose-this-name.jsonl');
  const origin = randomUUID();
  if (kind === 'foreign origin') record({ history: { machineId: origin } });
  else record({ directory });
  if (kind === 'unsafe') {
    const outside = join(directory, '..', 'not-the-child.jsonl');
    writeFileSync(outside, 'not a transcript');
    symlinkSync(outside, file);
  } else writeFileSync(file, '{"type":"session","cwd":"/demo"}\n');
  const read = (source: typeof embedded) => {
    const frames: RunViewFrame[] = [];
    source.subscribe(run, null, frame => frames.push(frame), { view: RUN_VIEW_PROTOCOL })();
    return frames;
  };
  const frames = read(embedded);
  const ipcFrames = read(ipc);
  if (kind === 'unsafe') {
    expect(frames[0]).toEqual(ipcFrames[0]);
    expect(frames.find(frame => frame.kind === 'snapshot')?.data.view?.sessionFile).toBeNull();
  } else expect(frames).toEqual(ipcFrames);
  if (kind === 'recorded') expect(frames[0]).toMatchObject({ kind: 'snapshot', data: { view: { sessionFile: file } } });
  else if (kind === 'unsafe') expect(frames[0]).toMatchObject({ kind: 'gap', data: { reason: 'unsafe-transcript-path' } });
  else expect(frames[0]).toMatchObject({ kind: 'gap', data: { reason: `Transcript unavailable on this machine. Origin machine: ${origin}` } });
});

test('an unsafe saved file never supplies content, but owned recorded events still do', () => {
  const { db, owner, run, embedded, directory, record } = fixture();
  record({ directory });
  const outside = join(directory, '..', 'not-the-child.jsonl');
  writeFileSync(outside, 'Unverified contents');
  symlinkSync(outside, join(directory, 'the-child.jsonl'));
  appendRunEvent(db, { runId: run, sessionId: owner.sessionId, ts: 1, type: 'message', summary: 'Owned recorded answer' });
  const frames: RunViewFrame[] = [];
  const off = embedded.subscribe(run, null, frame => frames.push(frame), { view: RUN_VIEW_PROTOCOL });
  try {
    expect(frames).toContainEqual(expect.objectContaining({ kind: 'gap', data: { reason: 'unsafe-transcript-path' } }));
    expect(frames).toContainEqual(expect.objectContaining({ kind: 'snapshot', data: expect.objectContaining({ view: expect.objectContaining({ sessionFile: null }) }) }));
    expect(JSON.stringify(frames)).toContain('Owned recorded answer');
    expect(JSON.stringify(frames)).not.toContain('Unverified contents');
  } finally { off(); }
});

test('changing the activation stops the in-process reader before new events can arrive', () => {
  const { db, owner, run, embedded } = fixture();
  const frames: RunViewFrame[] = [];
  const off = embedded.subscribe(run, null, frame => frames.push(frame), { view: RUN_VIEW_PROTOCOL });
  cleanups.push(off);
  owner.generation = 'after-reload';
  appendRunEvent(db, { runId: run, sessionId: owner.sessionId, ts: Date.now(), type: 'message', summary: 'new activation only' });
  expect(frames.at(-1)).toMatchObject({ kind: 'end', data: { reason: 'wrong-generation' } });
  expect(JSON.stringify(frames)).not.toContain('new activation only');
});
