// SPDX-License-Identifier: MIT
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { complete } from '../../../../scripts/herdr-e2e.mjs';
import { isRunDirectory, outcomesRoot, parseStoryList, reportRoot, storyRunRoots } from './ci-story-group.mjs';

const successOnly = new Set(['R19', 'R22', 'H-relay-poll']);
const ciRoot = '.spider/scratch/herdr-ci';
const notCancelled = '${{ !cancelled() }}';
const upload = (kind, id, path, ifMissing, retention) => ({
  name: `Upload ${id} ${kind}`,
  uses: 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
  with: {
    name: `herdr-headless-${kind}-${id}`, path, 'include-hidden-files': true,
    'if-no-files-found': ifMissing, ...(retention ? { 'retention-days': retention } : {}),
  },
});

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
}

function readStoryResults(cwd, env) {
  const stories = parseStoryList(env.STORIES);
  const directory = join(cwd, reportRoot);
  let runs = [];
  try { runs = readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  // The shared build contains no runner roots. Each job has a fresh checkout
  // and calls each ID once; ambiguous or incomplete invocations don't match.
  const invocations = runs.filter(entry => entry.isDirectory() && isRunDirectory(entry.name))
    .map(({ name }) => [name, readJson(join(directory, name, 'invocation.json'))]);
  const roots = storyRunRoots(stories, invocations);
  const ran = env.STORY_OUTCOME === 'success' || env.STORY_OUTCOME === 'failure';
  return stories.map(id => {
    const root = roots.get(id);
    if (!ran) return { id, root, failed: env.JOB_STATUS === 'failure', ran, status: 'not run (setup)' };
    const matrix = root && readJson(join(directory, root, 'matrix.json'));
    const rows = Array.isArray(matrix) ? matrix.filter(row => row?.id === id) : [];
    const outcome = readJson(join(cwd, outcomesRoot, `${id}.json`))?.passed;
    let status;
    if (!root) status = 'failed (no run root)';
    else if (rows.length !== 1) status = 'failed (no unique matrix row)';
    else if (!complete(rows, [id])) {
      status = rows[0].result === 'blocked' ? 'failed (blocked)' : 'failed (see matrix)';
    } else if (outcome === false) status = 'failed (runner exited nonzero)';
    else if (outcome !== true) status = 'failed (no runner exit record)';
    else status = rows[0].result;
    return { id, root, failed: status.startsWith('failed'), ran, status };
  });
}

function failureSteps(id, root, condition) {
  if (!root) return []; // No archive exists; never substitute a sibling's.
  const directory = `${ciRoot}/${id}`, archive = `${directory}/e2.tar.gz`;
  return [{
    name: `Archive ${id} failure`, if: condition, shell: 'bash',
    run: `mkdir -p ${directory}\ntar --ignore-failed-read -czf ${archive} -C .spider/scratch e2/${root}`,
  }, { ...upload('failures', id, archive, 'ignore'), if: condition }];
}

export function writeUploadAction({ cwd, env }) {
  const failures = [], evidence = [], fallbacks = [];
  for (const [index, { id, root, failed, ran }] of readStoryResults(cwd, env).entries()) {
    if (failed) failures.push(...failureSteps(id, root, notCancelled));
    if (!ran || !((!failed && successOnly.has(id)) || id === 'R23' || id.startsWith('R24'))) continue;
    const evidenceId = `evidence-${index}`;
    const storyReport = root ? `${reportRoot}/${root}/stories/${id}.json\n` : '';
    evidence.push({ ...upload('evidence', id, `${storyReport}${reportRoot}/_evidence/${id}/`,
      failed ? 'warn' : 'error', id === 'R23' ? 3 : 7), id: evidenceId, if: notCancelled });
    if (!failed) fallbacks.push(...failureSteps(id, root, `\${{ !cancelled() && steps.${evidenceId}.outcome == 'failure' }}`));
  }
  const steps = [...failures, ...evidence, ...fallbacks];
  if (!steps.length) return;
  const actionRoot = join(cwd, ciRoot, 'uploads');
  mkdirSync(actionRoot, { recursive: true });
  writeFileSync(join(actionRoot, 'action.yml'), JSON.stringify({
    name: 'Upload headless story artifacts', description: 'Publish evidence and failures by story ID',
    runs: { using: 'composite', steps },
  }), { flag: 'wx' });
  appendFileSync(env.GITHUB_OUTPUT, 'ready=true\n');
}

export function writeStorySummary({ cwd, env }, annotate = console.log) {
  const results = readStoryResults(cwd, env);
  appendFileSync(env.GITHUB_STEP_SUMMARY, [
    '## Headless stories', '', '| Story | Outcome |', '| --- | --- |',
    ...results.map(({ id, status }) => `| ${id} | ${status} |`), '',
  ].join('\n'));
  const failed = results.filter(result => result.failed).map(result => result.id);
  if (failed.length) annotate(`::error::Failed headless stories: ${failed.join(', ')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = { cwd: process.cwd(), env: process.env };
  if (process.argv[2] === '--summary') writeStorySummary(options);
  else writeUploadAction(options);
}
