// SPDX-License-Identifier: MIT
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
// @ts-ignore Runtime-tested JavaScript workflow boundary.
import { overallDeadline, runStoryGroup, storyDeadline, storyJobBudget, storyRunRoots } from './ci-story-group.mjs';

it('keeps the single-story allowance and only accepts a shorter dispatch deadline', () => {
  const budget = storyJobBudget(['R24']);
  expect(budget).toMatchObject({ minutes: 3, reserveSeconds: 20 });
  expect(overallDeadline(1_000_000, budget, '')).toBe(1_160_000);
  expect(overallDeadline(1_000_000, budget, '90')).toBe(1_090_000);
  for (const invalid of ['0', '01', '161', '1234', '1+1']) {
    expect(() => overallDeadline(1_000_000, budget, invalid)).toThrow('Invalid shorter story deadline');
  }
  expect(storyDeadline('R24', 1_010_000, 1_090_000)).toBe(1_090_000);
  expect(storyDeadline('R10', 1_000_000, 2_000_000)).toBe(1_280_000);
});

it.each([
  { ids: ['R18', 'R18-return', 'R10'], minutes: 12, end: 660, deadlines: [190, 360, 650] },
  { ids: ['R11', 'R24-route', 'R24'], minutes: 10, end: 540, deadlines: [190, 360, 530] },
])('fits serial hangs and shutdowns before the upload reserve for $ids', ({ ids, minutes, end, deadlines }) => {
  const budget = storyJobBudget(ids);
  expect(budget).toMatchObject({ minutes, reserveSeconds: 60 });
  const jobDeadline = overallDeadline(0, budget, '');
  expect(jobDeadline).toBe(end * 1000);
  let now = 30_000; // Setup and time between calls are charged before the reserve.
  for (const [index, id] of ids.entries()) {
    const deadline = storyDeadline(id, now, jobDeadline);
    expect(deadline).toBe(deadlines[index]! * 1000);
    expect(deadline - now).toBeLessThan(300_000);
    now = deadline + 10_000; // Runner shutdown at its maximum allowance.
  }
  expect(minutes * 60 - now / 1000).toBe(60);
  expect(storyJobBudget(ids.slice(0, 2)).reserveSeconds).toBe(40);
});

it('uses one ordered runner call per story, including after a signal or a nonzero exit', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'story-calls-'));
  onTestFinished(() => rmSync(cwd, { force: true, recursive: true }));
  const calls: { program: string; args: string[]; deadline: string; runtime: string }[] = [];
  const clock = [1_030_000, 1_200_000, 1_405_000];
  const result = runStoryGroup({ cwd, env: {
    STORIES: 'R18,R10,R18-return', JOB_STARTED_AT: '1000000', SHORT_DEADLINE: '430',
    PI_SUBAGENT_CHILD: '1', XDG_RUNTIME_DIR: '/inherited',
  }, now: () => clock.shift(), spawnStory: (program: string, args: string[], options: { env: Record<string, string>; shell?: boolean }) => {
    expect(options.shell).not.toBe(true);
    expect(options.env).not.toHaveProperty('PI_SUBAGENT_CHILD');
    calls.push({ program, args, deadline: options.env.SPIDER_HERDR_E2E_DEADLINE!, runtime: options.env.XDG_RUNTIME_DIR! });
    return [{ status: null, signal: 'SIGKILL' }, { status: 1 }, { status: 0 }][calls.length - 1];
  } });
  expect(result).toBe(1);
  expect(calls).toEqual(['R18', 'R10', 'R18-return'].map((id, i) => ({
    program: 'npm', args: ['run', 'test:herdr:e2e', '--', '--built', '--tier', 'headless', '--story', id],
    deadline: ['1190000', '1430000', '1430000'][i], runtime: '',
  })));
  expect(['R18', 'R10', 'R18-return'].map(id => JSON.parse(readFileSync(join(cwd, `.spider/scratch/herdr-ci/outcomes/${id}.json`), 'utf8'))))
    .toEqual([{ passed: false }, { passed: false }, { passed: true }]);
});

it('only maps exact single-story invocations and refuses ambiguous roots', () => {
  const invocations = new Map([
    ['aaa111', { options: { ids: ['R24'] } }],
    ['bbb222', { options: { ids: ['R24-route'] } }],
    ['ccc333', { options: { ids: ['R24-route'] } }],
    ['ddd444', { options: { ids: ['R11', 'R24'] } }],
    ['eeeeee', undefined],
    ['../bad', { options: { ids: ['R11'] } }],
    ['ffffff', { options: { ids: 'R11' } }],
  ]);
  expect(storyRunRoots(['R24', 'R24-route', 'R11'], invocations)).toEqual(new Map([['R24', 'aaa111']]));
});
