// SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';
// @ts-ignore Runtime-tested JavaScript workflow boundary.
import { writeStorySummary, writeUploadAction } from './ci-story-uploads.mjs';

type Step = { name: string; if: string; id?: string; run?: string; with?: Record<string, unknown> };
function fixture(stories: string, outcome = 'failure', status = outcome) {
  const cwd = mkdtempSync(join(tmpdir(), 'story-uploads-'));
  onTestFinished(() => rmSync(cwd, { force: true, recursive: true }));
  const output = join(cwd, 'output'), summary = join(cwd, 'summary');
  const options = { cwd, env: { STORIES: stories, STORY_OUTCOME: outcome, JOB_STATUS: status, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary } };
  const manifest = join(cwd, '.spider/scratch/herdr-ci/uploads/action.yml');
  const write = (file: string, value: unknown) => {
    const path = join(cwd, '.spider/scratch', file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  const run = (id: string, name: string, result: string, passed = result === 'passed', otherRows: { id: string; result: string }[] = []) => {
    write(`e2/${name}/invocation.json`, { options: { ids: [id] } });
    write(`e2/${name}/matrix.json`, [...otherRows, { id, result }]);
    write(`herdr-ci/outcomes/${id}.json`, { passed });
  };
  const plan = (): Step[] => {
    writeUploadAction(options);
    if (!existsSync(manifest)) return [];
    expect(readFileSync(output, 'utf8')).toBe('ready=true\n');
    const action = parse(readFileSync(manifest, 'utf8'));
    expect(action.runs.using).toBe('composite');
    return action.runs.steps;
  };
  return { options, output, manifest, summary, write, run, plan };
}
const artifactNames = (steps: Step[]) => steps.flatMap(step => step.with ? [step.with.name] : []);
const artifact = (steps: Step[], name: string) => steps.find(step => step.with?.name === `herdr-headless-${name}`);

it('takes each story verdict from its own invocation and uploads failures before evidence and fallbacks', () => {
  const job = fixture('R11,R19,R24');
  job.run('R11', '000aaa', 'failed', false, [{ id: 'R19', result: 'failed' }]);
  job.run('R19', '000bbb', 'passed', true, [{ id: 'R11', result: 'passed' }]);
  job.run('R24', '000ccc', 'failed');
  const steps = job.plan();
  expect(artifactNames(steps)).toEqual([
    'herdr-headless-failures-R11', 'herdr-headless-failures-R24', 'herdr-headless-evidence-R19',
    'herdr-headless-evidence-R24', 'herdr-headless-failures-R19',
  ]);
  expect(artifact(steps, 'failures-R11')).toMatchObject({ if: '${{ !cancelled() }}', with: {
    path: '.spider/scratch/herdr-ci/R11/e2.tar.gz', 'include-hidden-files': true, 'if-no-files-found': 'ignore',
  } });
  const tar = steps.find(step => step.name === 'Archive R11 failure');
  expect(tar?.run).toMatch(/-C \.spider\/scratch e2\/000aaa$/);
  expect(tar?.run).not.toContain('000bbb');
  expect(steps.indexOf(tar!)).toBeLessThan(steps.indexOf(artifact(steps, 'failures-R11')!));
  const evidence = artifact(steps, 'evidence-R19');
  expect(evidence?.with).toMatchObject({
    path: '.spider/scratch/e2/000bbb/stories/R19.json\n.spider/scratch/e2/_evidence/R19/',
    'if-no-files-found': 'error', 'retention-days': 7, 'include-hidden-files': true,
  });
  expect(artifact(steps, 'evidence-R24')?.with?.['if-no-files-found']).toBe('warn');
  expect(artifact(steps, 'failures-R19')?.if).toBe(`\${{ !cancelled() && steps.${evidence?.id}.outcome == 'failure' }}`);
  const annotations: string[] = [];
  writeStorySummary(job.options, (line: string) => annotations.push(line));
  expect(annotations).toEqual(['::error::Failed headless stories: R11, R24']);
  expect(readFileSync(job.summary, 'utf8')).toContain('| R19 | passed |');
});

it('attributes a nonzero runner exit even if every matrix row passed', () => {
  const job = fixture('R11,R19');
  job.run('R11', '000aaa', 'passed', false);
  job.run('R19', '000bbb', 'passed', true);
  const steps = job.plan();
  expect(artifact(steps, 'failures-R11')?.if).toBe('${{ !cancelled() }}');
  expect(artifact(steps, 'evidence-R19')?.with?.['if-no-files-found']).toBe('error');
});

it('fails closed if a runner exit cannot be proved even when the report passed', () => {
  const job = fixture('R19');
  job.write('e2/000bbb/invocation.json', { options: { ids: ['R19'] } });
  job.write('e2/000bbb/matrix.json', [{ id: 'R19', result: 'passed' }]);
  expect(artifactNames(job.plan())).toEqual(['herdr-headless-failures-R19']);
  const annotations: string[] = [];
  writeStorySummary(job.options, (line: string) => annotations.push(line));
  expect(annotations).toEqual(['::error::Failed headless stories: R19']);
  expect(readFileSync(job.summary, 'utf8')).toContain('| R19 | failed (no runner exit record) |');
});

it('does not use a sibling root when a runner dies before writing its own', () => {
  const job = fixture('R11,R24');
  job.write('herdr-ci/outcomes/R11.json', { passed: false });
  job.run('R24', '000ccc', 'passed', true, [{ id: 'R11', result: 'failed' }]);
  expect(artifactNames(job.plan())).toEqual(['herdr-headless-evidence-R24', 'herdr-headless-failures-R24']);
  const annotations: string[] = [];
  writeStorySummary(job.options, (line: string) => annotations.push(line));
  expect(annotations).toEqual(['::error::Failed headless stories: R11']);
  expect(readFileSync(job.summary, 'utf8')).toContain('| R11 | failed (no run root) |');
});

it('preserves the owned archive if the runner dies before writing a matrix', () => {
  const job = fixture('R11');
  job.write('e2/000aaa/invocation.json', { options: { ids: ['R11'] } });
  expect(artifactNames(job.plan())).toEqual(['herdr-headless-failures-R11']);
});

it('names stories not run after failed setup without substituting a failure archive', () => {
  const job = fixture('R19,R24', 'skipped', 'failure');
  expect(job.plan()).toEqual([]);
  const annotations: string[] = [];
  writeStorySummary(job.options, (line: string) => annotations.push(line));
  expect(annotations).toEqual(['::error::Failed headless stories: R19, R24']);
  expect(readFileSync(job.summary, 'utf8')).toContain('| R24 | not run (setup) |');
});

it('keeps the explicit evidence policies and successful no-upload case', () => {
  const job = fixture('R23,R22,H-relay-poll,R24-homed,R24-old-box');
  for (const [index, id] of ['R23', 'R22', 'H-relay-poll', 'R24-homed', 'R24-old-box'].entries()) {
    job.run(id, `000aa${index}`, id === 'R24-old-box' ? 'failed' : 'passed');
  }
  const steps = job.plan();
  for (const [id, days, missing] of [['R23', 3, 'error'], ['R22', 7, 'error'], ['H-relay-poll', 7, 'error'],
    ['R24-homed', 7, 'error'], ['R24-old-box', 7, 'warn']]) {
    expect(artifact(steps, `evidence-${id}`)?.with).toMatchObject({ 'retention-days': days, 'if-no-files-found': missing });
  }
  const noUpload = fixture('R10', 'success');
  noUpload.run('R10', '000aaa', 'passed');
  expect(noUpload.plan()).toEqual([]);
});

it.each(['R19,../outside', 'R24,R24', 'R24,', ''])('refuses invalid story lists %j without publishing an action', stories => {
  const job = fixture(stories);
  expect(() => job.plan()).toThrow('Invalid CI story list');
  expect(existsSync(job.manifest)).toBe(false);
  expect(existsSync(job.output)).toBe(false);
});

it('fails closed if an upload action already exists', () => {
  const job = fixture('R24', 'success');
  job.run('R24', '000ccc', 'passed');
  job.write('herdr-ci/uploads/action.yml', 'existing');
  expect(() => job.plan()).toThrow(expect.objectContaining({ code: 'EEXIST' }));
  expect(readFileSync(job.manifest, 'utf8')).toBe('"existing"');
  expect(existsSync(job.output)).toBe(false);
});
