import { test, expect } from 'vitest';
import { setup, setupIsolated, pi, user, assistant, summaryCalls } from './harness.js';
// Test-only deep import: pi does not root-export prepareCompaction.
const { prepareCompaction } = await import(new URL('../../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js', import.meta.url).href);

// Break: excluded shell output or a retain-none checkpoint changes the child cut or its file history.
test.each([false, true])('matches pi with excluded shell output and self-kept checkpoint: %s', async selfKept => {
  const f = setupIsolated(true);
  const sm = pi.SessionManager.inMemory(f.ctx.cwd);
  sm.appendMessage(user('BEFORE ' + 'b'.repeat(1200)));
  if (selfKept) {
    const id = sm.appendCompaction('## Goal\nPRIOR', null, 8000, { readFiles: ['prior.ts'], modifiedFiles: ['prior-edit.ts'] });
    expect(sm.getBranch().at(-1)).toMatchObject({ type: 'compaction', id, firstKeptEntryId: id });
  }
  sm.appendMessage(user('EARLY ' + 'h'.repeat(1200)));
  sm.appendMessage({ ...assistant(''), content: [{ type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'seen.ts' } }], stopReason: 'toolUse' });
  sm.appendMessage({ role: 'toolResult', toolCallId: 'read', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 3 });
  const bash = { role: 'bashExecution' as const, command: 'secret', output: 'x'.repeat(5000), exitCode: 0,
    cancelled: false, truncated: false, timestamp: 4, excludeFromContext: true };
  const older = { ...bash, command: 'older secret' };
  sm.appendMessage(older);
  const middle = sm.appendMessage(user('MIDDLE ' + 'm'.repeat(100)));
  const excluded = sm.appendMessage(bash);
  sm.appendMessage(user('end'));
  f.ctx.sessionManager = sm;
  const prep = prepareCompaction(sm.getBranch(), { enabled: false, reserveTokens: 1000, keepRecentTokens: 20 });
  expect(prep).toBeDefined();
  expect(prep.firstKeptEntryId).toBe(pi.estimateTokens(bash) === 0 ? middle : excluded);
  expect([...prep.messagesToSummarize, ...prep.turnPrefixMessages]).toContainEqual(older);
  const draft = (await f.handlers.get('turn_end')({ outcome: 'completed', entries: [], toolResults: [{}] }, f.ctx))?.entries.at(-1);
  expect(draft?.firstKeptEntryId).toBe(prep.firstKeptEntryId);
  expect(summaryCalls.at(-1).currentMessages).toEqual([...prep.messagesToSummarize, ...prep.turnPrefixMessages]);
  expect(summaryCalls.at(-1).previousSummary).toBe(prep.previousSummary);
  const modified = new Set([...prep.fileOps.edited, ...prep.fileOps.written]);
  expect(draft.details.readFiles).toEqual([...prep.fileOps.read].filter((file: string) => !modified.has(file)).sort());
  expect(draft.details.modifiedFiles).toEqual([...modified].sort());
  expect(draft.details.readFiles).toEqual(selfKept ? ['prior.ts', 'seen.ts'] : ['seen.ts']);
  expect(draft.details.modifiedFiles).toEqual(selfKept ? ['prior-edit.ts'] : []);
});

// Break: child cut or history extraction diverges from pi, or parent recency becomes sorted/forward.
const seeds = [7, 11, 23];
const run = Number(process.env.GITHUB_RUN_ID ?? Math.floor(Date.now() / 86400000));
const seed = Number(process.env.SPIDER_TEST_SEED ?? seeds[run % seeds.length]);
test.each([seed])('seed %s preserves child boundaries and parent newest-touch file order', async initialSeed => {
  let seed = initialSeed;
  const next = () => { seed = Math.imul(seed, 1664525) + 1013904223 >>> 0; return seed; };
  for (let i = 0; i < 80; i++) {
    const f = setup(true); const sm = pi.SessionManager.inMemory(f.ctx.cwd);
    sm.appendMessage(user('HISTORY ' + 'h'.repeat(2000)));
    const paths: string[] = [];
    const count = 4 + next() % 10;
    for (let j = 0; j < count; j++) {
      const path = `file-${next() % 12}.ts`; paths.push(path);
      sm.appendMessage({ ...assistant(''), content: [{ type: 'toolCall', id: `c${j}`, name: 'read', arguments: { path } }], stopReason: 'toolUse' });
      sm.appendMessage({ role: 'toolResult', toolCallId: `c${j}`, toolName: 'read', content: [{ type: 'text', text: 'x'.repeat(160) }], isError: false, timestamp: j });
      if (j < count - 1 && next() % 2) sm.appendMessage(user('intervening input'));
    }
    f.ctx.sessionManager = sm;
    const prep = prepareCompaction(sm.getBranch(), { enabled: false, reserveTokens: 1000, keepRecentTokens: 20 });
    expect(prep).toBeDefined();
    const child = await f.handlers.get('turn_end')({ outcome: 'completed', entries: [], toolResults: [{}] }, f.ctx);
    expect(child?.entries.at(-1)?.firstKeptEntryId).toBe(prep.firstKeptEntryId);
    expect(summaryCalls.at(-1).currentMessages).toEqual([...prep.messagesToSummarize, ...prep.turnPrefixMessages]);
    expect(f.requests).toHaveLength(1);
    const parent = setup();
    parent.event.preparation = prep; parent.event.branchEntries = sm.getBranch();
    const r = (await parent.run()).compaction;
    // The last tool turn is retained. All earlier read paths follow reverse touch order.
    const expected = [...new Set(paths.slice(0, -1).reverse())];
    expect(r.details.readFiles).toEqual(expected);
    expect(r.details.modifiedFiles).toEqual([]);
  }
});
