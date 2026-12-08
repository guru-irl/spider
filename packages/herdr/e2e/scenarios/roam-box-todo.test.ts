// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { expect } from 'vitest';
import { openDbReadOnly } from '@spider/db-core';
import { mark, parentTurns, text, tool } from '../fixtures/child-scripts.js';
import { configureMachine, launchFixturePi, stageMachine, stageV0Homes } from '../fixtures/roam-relays.js';
import { MODEL, PROVIDER } from '../fixtures/scripted-provider.js';
import { HarnessError } from '../harness/environment.js';
import type { PackedEntry } from '../harness/pack.js';
import { writeScript, type RpcDriver } from '../harness/pi.js';
import { storyId, type ScenarioDefinition } from '../harness/scenario.js';
import type { Suite } from '../harness/suite.js';
import { deadline } from '../harness/wait.js';

const reviewer = 'review-verdict';
const original = `Write the workshop agenda for PR #501. ${mark(reviewer)}`;
const detail = 'Bring a spare cable.';
const unrelated = `Set up the projector and audio for the workshop. ${detail}`;
const restated = `Write workshop agenda for pr 501 ${mark(reviewer)}`;
const beforeGuard = '987f24eb95fd7ec33721c80778ae7f1c5d29e134';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

type ReviewReply = { verdict: 'add'; reason: string } | {
  verdict: 'update' | 'duplicate'; reason: string; session_id: string; seq: number; detail?: string;
};

async function propose(suite: Suite, pi: RpcDriver, marker: string, candidate: string, reply: ReviewReply) {
  // The offline provider finds this marker in the candidate or open entry in
  // the real review prompt. Both calls run in the installed Pi process.
  await writeScript(suite.pi.scriptPath, { story: suite.story, scripts: {
    [marker]: parentTurns(tool(marker, { action: 'todo', op: 'add', text: candidate })),
    [reviewer]: [text(JSON.stringify(reply))],
  } });
  expect((await pi.prompt(mark(marker))).type).toBe('agent_settled');
  const result = await pi.toolResult(marker, deadline(30_000));
  expect(result.isError).toBe(false);
  return result.result;
}

async function installedGuard(suite: Suite): Promise<void> {
  const cores = suite.cores;
  if (process.platform !== 'linux' || !cores) throw new HarnessError('missing-prerequisite', 'The installed todo guard needs an owned Linux box');
  const hub = await stageMachine(suite, cores.local, randomUUID(), 'hub.invalid', 'm0');
  await configureMachine(suite, hub, 'hub', hub.machineId);
  for (const variant of ['before-guard', 'candidate'] as const) {
    const core = { ...cores.dest, env: { ...cores.dest.env, HOME: suite.ownPath(join(suite.root, variant === 'candidate' ? 'h2' : 'h1')) } };
    const box = await stageMachine(suite, core, randomUUID(), cores.machine, variant === 'candidate' ? 'm2' : 'm1');
    await configureMachine(suite, box, 'box', hub.machineId);
    const config = join(box.root, 'config.json');
    await writeFile(`${config}.next`, JSON.stringify({ ...JSON.parse(await readFile(config, 'utf8')),
      'memory.reviewer.enabled': true, 'memory.reviewer.model': `${PROVIDER}/${MODEL}`, 'memory.reviewer.thinking': 'off',
    }), { mode: 0o600, flag: 'wx' });
    await rename(`${config}.next`, config);

    const release: unknown = JSON.parse(await readFile(join(box.root, 'roam', 'active-release.json'), 'utf8'));
    if (typeof release !== 'string' || !release.startsWith(`${core.env.HOME}/`)) throw new Error('Expected a fixture-owned installed release');
    const entry = relative(suite.packed.root, suite.packed.extension) as PackedEntry;
    const extension = suite.ownPath(join(release, entry));
    expect(await realpath(extension)).toBe(extension);
    const bytes = await readFile(extension, 'utf8');
    const packedHash = suite.packed.digests[entry];
    expect(sha256(bytes)).toBe(packedHash);
    if (variant === 'before-guard') {
      // Project N's update rule in an isolated installed copy, not in the
      // candidate package. N checked for verbatim detail without requiring
      // the entire task. Keep the real dispatcher, shortlist and commit code.
      const guard = /\bif\s*\(!isUpdateRestatement\(beforeDetail, target\.text\)\)\s*return unrelatedTarget;/g;
      expect([...bytes.matchAll(guard)], 'the packed update restatement check').toHaveLength(1);
      await writeFile(`${extension}.next`, bytes.replace(guard, ''), { mode: 0o600, flag: 'wx' });
      await rename(`${extension}.next`, extension);
    }
    const installedHash = sha256(await readFile(extension, 'utf8'));
    expect(installedHash === packedHash).toBe(variant === 'candidate');

    const { ids: [id], files: [file], cwds: [cwd], stores: [stores] } = await stageV0Homes(suite, variant, hub, [hub, box], [box]);
    if (!stores) throw new Error('Expected a verified linked project store');
    const sessions: RpcDriver[] = [];
    const rows = () => {
      const db = openDbReadOnly(stores.project);
      if (!db) throw new Error('Expected the fixture project store');
      try { return db.prepare('SELECT * FROM todos WHERE session_id=? ORDER BY seq').all(id); }
      finally { db.close(); }
    };
    try {
      const pi = await launchFixturePi(suite, box.env, cwd, file, variant, id, `todo-${variant}`, sessions);
      const added = await propose(suite, pi, 'original', original, { verdict: 'add', reason: 'New task.' });
      expect(added).toMatchObject({ details: { status: 'added', seq: 1, session: id, text: original } });
      const [before] = rows();
      expect(before).toMatchObject({ seq: 1, text: original, done: 0 });
      const update = await propose(suite, pi, 'unrelated', unrelated,
        { verdict: 'update', session_id: id, seq: 1, detail, reason: 'Both mention the workshop.' });
      const after = rows();
      if (variant === 'before-guard') {
        const merged = `${original}\n\n${detail}`;
        expect(update).toMatchObject({ details: { status: 'updated', seq: 1, session: id, text: merged } });
        expect(after).toEqual([expect.objectContaining({ seq: 1, text: merged, done: 0 })]);
        await suite.evidence('todo-before-guard.json', { control: 'projected update rule', beforeGuard, packedHash, installedHash, update, before, after });
      } else {
        expect(update).toMatchObject({ details: { status: 'added', seq: 2, session: id, text: unrelated, targetRejected: true } });
        expect(after).toEqual([before, expect.objectContaining({ seq: 2, text: unrelated, done: 0 })]);
        // Different wording at the exact-match layer. This must be accepted
        // by the real verdict guard, not by the early exact-text shortcut.
        const duplicate = await propose(suite, pi, 'real-duplicate', restated,
          { verdict: 'duplicate', session_id: id, seq: 1, reason: 'Same numbered task and same task words.' });
        expect(duplicate).toMatchObject({ details: { status: 'duplicate', seq: 1, session: id, text: original } });
        expect(rows()).toEqual(after);
        await suite.evidence('todo-candidate.json', { packedHash, installedHash, update, duplicate, before, after });
      }
    } finally {
      for (const session of sessions) await session.close();
      await suite.keepEvidence(file);
    }
  }
}

export const scenarios: readonly ScenarioDefinition[] = [
  { id: storyId('H-release-box-todo'), title: 'the installed box todo guard preserves unrelated tasks', tiers: ['headless'], run: installedGuard },
];
