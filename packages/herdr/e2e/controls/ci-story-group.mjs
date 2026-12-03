// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ciStories = JSON.parse(readFileSync(new URL('./ci-stories.json', import.meta.url), 'utf8'));
export const reportRoot = '.spider/scratch/e2';
const ciRoot = '.spider/scratch/herdr-ci';
export const outcomesRoot = `${ciRoot}/outcomes`;
const callReserveSeconds = 20;
const shutdownSeconds = 10; // runnerCleanupDeadline in scripts/herdr-e2e.mjs

export function parseStoryList(value) {
  const ids = value?.split(',') ?? [];
  if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id))) {
    throw new Error('Invalid CI story list');
  }
  return ids;
}

export function storyMinutes(id) {
  const minutes = Object.hasOwn(ciStories.timeouts, id) ? ciStories.timeouts[id] : 5;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 5) throw new Error(`Invalid timeout for ${id}`);
  return minutes;
}

export function storyJobBudget(ids) {
  const sumMinutes = ids.reduce((sum, id) => sum + storyMinutes(id), 0);
  // Keep the original shutdown and upload reserve for one story. Give each
  // additional story time for its archive, evidence, and artifact uploads.
  const reserveSeconds = callReserveSeconds + 20 * (ids.length - 1);
  // Each call can use minutes * 60 - 20 for work, plus up to 10 for
  // shutdown. Allow 30 s for shared setup and time between calls. The final
  // shutdown is already part of the output reserve; don't count it twice.
  const worstCaseSeconds = sumMinutes * 60 - (callReserveSeconds - shutdownSeconds) * ids.length;
  const minutes = ids.length === 1 ? sumMinutes : Math.ceil((30 + worstCaseSeconds - shutdownSeconds + reserveSeconds) / 60);
  return { minutes, reserveSeconds };
}

export function overallDeadline(start, { minutes, reserveSeconds }, short) {
  if (!Number.isSafeInteger(start) || start < 0) throw new Error('Invalid story job start');
  const allowance = minutes * 60 - reserveSeconds;
  if (short && (!/^[1-9][0-9]{0,2}$/.test(short) || Number(short) > allowance)) {
    throw new Error('Invalid shorter story deadline');
  }
  return start + (short ? Number(short) : allowance) * 1000;
}

export function storyDeadline(id, start, overall) {
  return Math.min(overall, start + (storyMinutes(id) * 60 - callReserveSeconds) * 1000);
}

export function isRunDirectory(name) {
  return /^[\da-f]{6}$/.test(name);
}

export function storyRunRoots(stories, invocations) {
  const roots = new Map(), ambiguous = new Set();
  for (const [name, invocation] of invocations) {
    const ids = invocation?.options?.ids;
    if (!isRunDirectory(name) || !Array.isArray(ids) || ids.length !== 1 || !stories.includes(ids[0])) continue;
    if (roots.has(ids[0])) ambiguous.add(ids[0]);
    roots.set(ids[0], name);
  }
  for (const id of ambiguous) roots.delete(id);
  return roots;
}

export function runStoryGroup({ cwd, env, now = Date.now, spawnStory = spawnSync }) {
  const stories = parseStoryList(env.STORIES);
  const deadline = overallDeadline(Number(env.JOB_STARTED_AT || NaN), storyJobBudget(stories), env.SHORT_DEADLINE);
  const childEnv = { ...env, XDG_RUNTIME_DIR: '', TMPDIR: join(cwd, '.spider/scratch/tmp') };
  for (const key of ['PI_SUBAGENT_CHILD', 'PI_SUBAGENT_RUN_ID', 'PI_SPIDER_DB_PATH', 'PI_SPIDER_SESSION_ID', 'SPIDER_HERDR_E2E', 'SPIDER_HERDR_APP_TESTS', 'SPIDER_HERDR_REAL_MACHINE', 'SPIDER_HERDR_TEST_DISPLAY_UUID']) delete childEnv[key];
  const outcomes = join(cwd, outcomesRoot);
  mkdirSync(outcomes, { recursive: true });
  let exit = 0;
  for (const id of stories) {
    const at = storyDeadline(id, now(), deadline);
    console.log(`Story ${id}: deadline ${at} (Unix ms)`);
    const result = spawnStory('npm', ['run', 'test:herdr:e2e', '--', '--built', '--tier', 'headless', '--story', id], {
      cwd, env: { ...childEnv, SPIDER_HERDR_E2E_DEADLINE: String(at) }, stdio: 'inherit',
    });
    const passed = result.status === 0;
    // The runner may emit a passing matrix but still exit nonzero. Record
    // the process outcome separately; the planner must not guess from rows.
    writeFileSync(join(outcomes, `${id}.json`), JSON.stringify({ passed }), { flag: 'wx' });
    if (!passed) {
      exit = 1;
      if (result.error || result.signal) console.warn(`Story ${id} runner stopped: ${result.error ?? result.signal}`);
    }
  }
  return exit;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(`Runner load: ${readFileSync('/proc/loadavg', 'utf8').trimEnd()}`); } catch { /* Linux only */ }
  process.exitCode = runStoryGroup({ cwd: process.cwd(), env: process.env });
}
