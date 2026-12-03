// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../../.github/workflows/pr.yml', import.meta.url), 'utf8'));
const tests = ['packages/example/src/a.test.ts', 'packages/example/src/b.test.ts'];
const selectionPath = '.spider/scratch/test-results/test-selection.json';
const oldTest = 'packages/roam/src/__tests__/move-ports.test.ts';
const ordinary = ['a', 'b', 'c', 'd', 'e'].map(name => `packages/example/src/${name}.test.ts`);
const phasedGroups = [[oldTest], ...ordinary.slice(0, 3).map(file => [file]), ordinary.slice(3)];
const legacyGroups = [...ordinary.slice(0, 4).map(file => [file]), [ordinary[4], oldTest]];
const good = { result: 'success' };

function fixture(t, { phaseAware = true } = {}) {
  const scratch = resolve('.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'pr-workflow-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const dir of ['bin', 'runner', 'node_modules', dirname(selectionPath), '.spider/scratch/tmp']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const put = (file, text, mode) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text, { mode });
  };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '--', 'scripts', 'packages');
    git('commit', '-qm', 'Fixture change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  for (const file of ['test-resources.json', 'roam-entries.json']) {
    put(`scripts/${file}`, readFileSync(new URL(`../${file}`, import.meta.url)));
  }
  const partitioner = readFileSync(new URL('../test-shards.ts', import.meta.url), 'utf8');
  put('scripts/test-shards.ts', partitioner.split('\nexport function partitionFilesByPhase')[0]);
  put('scripts/test-durations.json', JSON.stringify({ [tests[0]]: 120 }));
  put(tests[0], 'export {};');
  const legacy = commit();
  for (const file of ['select.mjs', 'run.mjs', 'manifest.mjs', 'fixture-bundles.mjs', 'github.mjs', 'balance.mjs',
    'artifact-routing.mjs', 'bundle-keys.mjs', 'bundle-consumers.mjs', 'old-path.mjs', 'old-path-tests.json',
    'run-exact.mjs', 'run-phases.mjs', 'run-root-shard.mjs', 'in-flight-reporter.mjs', 'path-policy.mjs',
    'full-run-required.mjs', 'full-run.json']) {
    put(`scripts/selection/${file}`, readFileSync(new URL(`./${file}`, import.meta.url)));
  }
  // Keep the fixture's phase grouping independent of the production setting.
  const manifest = readFileSync(new URL('./manifest.mjs', import.meta.url), 'utf8');
  put('scripts/selection/manifest.mjs', manifest.replace(/^export const prWorkers = .*$/m, 'export const prWorkers = 4;'));
  put('scripts/selection/pr-timings.json', '{}');
  if (phaseAware) put('scripts/test-shards.ts', partitioner);
  const base = commit();

  put('bin/gh', `#!/bin/sh
case "$2" in
  */actions/runs/99) echo '{"created_at":"2026-11-27T13:00:00Z"}' ;;
  */actions/workflows/selection-map.yml/runs*) echo '[{"workflow_runs":[]}]' ;;
  *) echo "Unexpected API request: $*" >&2; exit 64 ;;
esac
`, 0o700);
  put('vitest.config.mjs', 'export default {};');
  symlinkSync(resolve('node_modules/vitest'), join(root, 'node_modules/vitest'), 'dir');
  const summary = join(root, 'summary');
  const output = join(root, 'runner-output');
  const run = (job, name, extra = {}, group = 1) => {
    const { run } = workflow.jobs[job].steps.find(step => step.name === name);
    return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', run.replaceAll('${{ matrix.group }}', String(group))], {
      cwd: root, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: join(root, 'runner'),
        PATH: `${join(root, 'bin')}:${process.env.PATH}`, BASE_SHA: base, SELECTION_BOOTSTRAP_SHA: base,
        GITHUB_REPOSITORY: 'example/spider', GITHUB_RUN_ID: '99', GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output, ...extra },
    });
  };
  const checkoutMerge = (firstParent = base) => {
    const head = git('rev-parse', 'HEAD');
    const merge = git('commit-tree', `${head}^{tree}`, '-p', firstParent, '-p', head, '-m', 'Tested merge');
    git('checkout', '-q', '--detach', merge);
    return merge;
  };
  const select = (extra, { checkFullRun = false } = {}) => {
    if (!checkFullRun) return run('select', 'Select affected tests', extra);
    const advisory = run('select', 'Check whether full CI is required');
    assert.equal(advisory.status, 0, advisory.stderr);
    const decision = readFileSync(output, 'utf8').trimEnd();
    assert.match(decision, /^decision=/);
    writeFileSync(output, '');
    return run('select', 'Select affected tests', { ...extra, FULL_RUN_REQUIRED: decision.slice('decision='.length) });
  };
  const selection = () => JSON.parse(readFileSync(join(root, selectionPath), 'utf8'));
  const published = () => {
    const lines = readFileSync(output, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 1, 'one manifest for the entire matrix');
    assert.match(lines[0], /^manifest=[A-Za-z0-9+/]+=*$/);
    return lines[0].slice('manifest='.length);
  };
  const restore = (job, manifest) => run(job, 'Restore shared test selection', { SELECTION: manifest });
  return { put, commit, base, legacy, checkoutMerge, select, selection, summary, run, published, restore, root };
}

test('PR compile verifies built artifacts before setting up the harness', () => {
  const steps = workflow.jobs.compile.steps;
  const install = steps.findIndex(step => step.name === 'Install');
  const checks = ['Verify bundle shape', 'Verify package contents'];
  assert.notEqual(install, -1);
  assert.deepEqual(steps.slice(install + 1, install + 3).map(step => step.name), checks);
  for (const step of steps.slice(install + 1, install + 3)) assert.equal(step.if, undefined);
  for (const name of ['Remove runner runtime directory', 'Read pinned core checksum', 'Cache pinned core archive',
    'Install the pinned Linux core', 'Herdr harness tests (pinned core, no app or SSH)']) {
    assert.ok(steps.findIndex(step => step.name === name) > install + 2, name);
  }
});

test('the selection upload cannot hold up the required tests for more than two minutes', () => {
  const upload = workflow.jobs.select.steps.find(step => step.name === 'Save test selection');
  assert.equal(upload['timeout-minutes'], 2);
});

test('the select job publishes the path decision without subscribing to label changes', () => {
  const steps = workflow.jobs.select.steps;
  const advisory = steps.find(step => step.name === 'Check whether full CI is required');
  const selection = steps.find(step => step.name === 'Select affected tests');
  assert.ok(advisory && steps.indexOf(advisory) < steps.indexOf(selection));
  assert.equal(selection.env.FULL_RUN_REQUIRED, `\${{ steps.${advisory.id}.outputs.decision }}`);
  assert.ok(!workflow.on.pull_request.types?.some(event => event === 'labeled' || event === 'unlabeled'));
});

test('all PR shards and the audit receive one selection without transferring test artifacts', t => {
  const { put, commit, checkoutMerge, legacy, select, selection, published, restore, run, root, summary } = fixture(t);
  const paths = [...tests, 'packages/example/src/c.test.ts', 'packages/example/src/d.test.ts', 'packages/example/src/e.test.ts'];
  put('scripts/selection/select.mjs', `
    import { execFileSync } from 'node:child_process';
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { selectionHash } from './manifest.mjs';
    const files = ${JSON.stringify(paths)};
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const selection = { version: 1, head, mode: 'scoped', fallback: null, mapRunId: '44', mapCommit: process.argv[2],
      changedFiles: [], selected: Object.fromEntries(files.map(file => [file, ['fixture']])), groups: files.map(file => [file]) };
    appendFileSync('selector-calls', 'called\\n');
    writeFileSync(process.argv[3], JSON.stringify({ ...selection, selectionHash: selectionHash(selection) }));
  `);
  const base = commit();
  for (const file of paths) put(file, 'import { it } from "vitest"; it("passes", () => {});');
  commit();
  assert.ok(workflow.jobs.select, 'the PR must compute one selection before starting the matrix');
  const merge = checkoutMerge(base);
  const result = select({ BASE_SHA: legacy }, { checkFullRun: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(selection().head, merge);
  assert.equal(selection().mapCommit, base);
  assert.deepEqual(selection().fullRunRequired, { required: false, reasons: [] });
  assert.match(readFileSync(summary, 'utf8'), /^Full CI before merge: not required by changed paths\. Check the `full-ci` label at merge time\.$/m);
  const shared = published();
  const selectSteps = workflow.jobs.select.steps;
  const uploads = Object.entries(workflow.jobs).flatMap(([job, { steps = [] }]) => steps
    .filter(step => step.uses?.startsWith('actions/upload-artifact@'))
    .map(step => ({ job, step })));
  assert.equal(uploads.length, 1);
  const [{ job: producer, step: upload }] = uploads;
  assert.equal(producer, 'select');
  assert.ok(selectSteps.indexOf(upload) > selectSteps.findIndex(step => step.id === 'selection'));
  assert.equal(upload['continue-on-error'], true, 'audit storage cannot block required tests');
  assert.equal(upload.if, undefined, 'do not upload a failed selection');
  assert.deepEqual(upload.with, {
    name: 'test-selection', path: selectionPath, 'include-hidden-files': true,
    'if-no-files-found': 'error', overwrite: true, 'retention-days': 30,
  });
  assert.deepEqual(readFileSync(join(root, upload.with.path)), gunzipSync(Buffer.from(shared, 'base64')));
  assert.deepEqual(selection().groups, paths.map(file => [file]));

  const matrix = workflow.jobs.tests;
  assert.deepEqual(matrix.needs, ['select']);
  assert.deepEqual(matrix.strategy.matrix.group, [1, 2, 3, 4, 5]);
  assert.equal(matrix['runs-on'], parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')).jobs.test['runs-on']);
  assert.equal(workflow.jobs.select.outputs.manifest, '${{ steps.selection.outputs.manifest }}');
  assert.equal(workflow.jobs.select.steps.find(step => step.id === 'selection').name, 'Select affected tests');
  assert.equal(matrix.steps.find(step => step.name === 'Restore shared test selection').env.SELECTION,
    '${{ needs.select.outputs.manifest }}');
  assert.notEqual(restore('tests', '').status, 0, 'missing output must not run tests');
  assert.notEqual(restore('tests', 'dGVzdA==').status, 0, 'corrupt output must not run tests');
  for (const group of matrix.strategy.matrix.group) {
    put(selectionPath, '{}'); // No local selection from the producer may survive.
    const restored = restore('tests', shared);
    assert.equal(restored.status, 0, restored.stderr);
    const tested = run('tests', 'Test selected group', {}, group);
    assert.equal(tested.status, 0, tested.stdout + tested.stderr);
    const report = JSON.parse(readFileSync(join(root, dirname(selectionPath), `group-${group}.json`), 'utf8'));
    assert.deepEqual(report.testResults.map(row => row.name.slice(root.length + 1)), [paths[group - 1]]);
  }
  assert.equal(readFileSync(join(root, 'selector-calls'), 'utf8'), 'called\n');
  assert.ok(Object.values(workflow.jobs).every(job => !Object.hasOwn(job, 'continue-on-error') &&
    (job.steps ?? []).every(step => (step === upload || !Object.hasOwn(step, 'continue-on-error')) &&
      !step.uses?.startsWith('actions/download-artifact@'))));
});

test('the pinned bootstrap runner accepts the fallback fifth group when the base has no selector', t => {
  const { put, commit, checkoutMerge, legacy, base, select, selection, run, summary } = fixture(t);
  assert.match(workflow.env.SELECTION_BOOTSTRAP_SHA, /^[a-f\d]{40}$/);
  // The fixture's base is an immutable ancestor containing the runner files.
  // Pin it instead of fetching the real commit from the outer checkout.
  put('scripts/selection/run.mjs', 'throw new Error("untrusted head runner");');
  put(tests[1], 'export {};');
  commit();
  checkoutMerge(legacy);
  const selected = select({}, { checkFullRun: true });
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selection().groups.length, 5);
  const manifest = selection();
  assert.deepEqual(manifest.fullRunRequired, { required: true, reasons: ['Selection infrastructure changed'] });
  const notes = readFileSync(summary, 'utf8');
  assert.match(notes, /^Full CI before merge: required \(Selection infrastructure changed\)\./m);
  assert.ok(notes.split('\n').includes(`Hash: ${manifest.selectionHash}`));
  const tested = run('tests', 'Test selected group', { SELECTION_BOOTSTRAP_SHA: base }, 5);
  assert.equal(tested.status, 0, tested.stdout + tested.stderr);
  assert.match(tested.stdout, /Group 5\/5 is empty/);
});

test('PR compile rejects a deleted old-path test even when the policy did not change', t => {
  const { put, commit, checkoutMerge, run, root } = fixture(t);
  put(tests[1], 'export {};');
  put('scripts/selection/old-path-tests.json', JSON.stringify({ files: [tests[0]] }));
  const base = commit();
  const check = () => run('compile', 'Check old-path test inventory');
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  rmSync(join(root, tests[0]));
  commit();
  checkoutMerge(base);
  const stale = check();
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stderr, /Remove deleted tests from old-path-tests\.json: packages\/example\/src\/a\.test\.ts/);
});

test('the required PR check accepts the selected story and its skip path', t => {
  const { run } = fixture(t);
  assert.deepEqual(workflow.jobs.checks.needs, ['compile', 'select', 'tests', 'roam-story']);
  const required = { compile: good, select: { ...good, outputs: { roam_story: 'true' } }, tests: good, 'roam-story': good };
  const check = needs => run('checks', 'Require selection, compile, tests and selected story to pass', { NEEDS_JSON: JSON.stringify(needs) });
  assert.equal(check(required).status, 0);
  for (const job of Object.keys(required)) for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.notEqual(check({ ...required, [job]: { result } }).status, 0, `${job}: ${result}`);
  }
  const notNeeded = { ...required, select: { ...good, outputs: { roam_story: 'false' } }, 'roam-story': { result: 'skipped' } };
  assert.equal(check(notNeeded).status, 0);
  for (const result of ['success', 'failure', 'cancelled']) {
    assert.notEqual(check({ ...notNeeded, 'roam-story': { result } }).status, 0, `unselected: ${result}`);
  }
  assert.notEqual(check({ ...notNeeded, select: { ...good, outputs: { roam_story: '' } } }).status, 0);
});

test('PR runner rejects an invalid selection even when the head runner and manifest accept it', t => {
  const { put, commit, checkoutMerge, run, base, legacy } = fixture(t);
  put('scripts/selection/run.mjs', 'console.log("Head runner always passes");');
  put('scripts/selection/manifest.mjs', 'export const validateSelection = () => ({ groups: [[], [], [], [], []] });');
  commit();
  put(selectionPath, '{}');
  for (const firstParent of [base, legacy]) {
    checkoutMerge(firstParent);
    const result = run('tests', 'Test selected group', { BASE_SHA: firstParent });
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /Selection belongs to a different checkout/);
  }
});

for (const [label, body] of [
  ['before writing', `import './missing-dependency.mjs';`],
  ['after writing a scoped manifest', `
    import { execFileSync } from 'node:child_process';
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { selectionHash } from './manifest.mjs';
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const scoped = { version: 1, head, mode: 'scoped', fallback: null, mapRunId: '44', mapCommit: process.argv[2],
      changedFiles: [], selected: { '${tests[0]}': ['fixture'] }, groups: [['${tests[0]}'], [], [], [], []] };
    writeFileSync(process.argv[3], JSON.stringify({ ...scoped, selectionHash: selectionHash(scoped) }));
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'Unfinished scoped selection\\n');
    process.exit(17);
  `],
]) {
  test(`PR uses the full head inventory if the base selector fails ${label}`, t => {
    const { put, commit, checkoutMerge, selection, select, summary } = fixture(t);
    put('scripts/selection/select.mjs', body);
    const broken = commit();
    put('scripts/selection/select.mjs', `console.log('HEAD SELECTOR RAN'); process.exit(9);`);
    put('scripts/test-shards.ts', `throw new Error('HEAD PARTITIONER RAN');`);
    put(tests[1], 'export {};');
    commit();
    checkoutMerge(broken);
    const result = select({ BASE_SHA: broken });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /HEAD (?:SELECTOR|PARTITIONER) RAN/);
    const manifest = selection();
    assert.equal(manifest.mode, 'full');
    assert.equal(manifest.mapRunId, null);
    assert.deepEqual(Object.keys(manifest.selected), tests);
    assert.deepEqual(manifest.groups, [[tests[0]], [tests[1]], [], [], []]);
    const notes = readFileSync(summary, 'utf8');
    assert.match(notes, /Selection: 2 of 2 files \(base selector failed\)/);
    assert.doesNotMatch(notes, /Unfinished scoped selection/);
  });
}

function putPhaseFixtures(put) {
  for (const file of [...ordinary, oldTest]) put(file, 'import { it } from "vitest"; it("passes", () => {});');
  put('scripts/test-durations.json', JSON.stringify({
    ...Object.fromEntries(ordinary.map((file, i) => [file, 25 - i])), [oldTest]: 6,
  }));
}

function assertFullSelection(result, fallback, groups) {
  assert.equal(result.fallback, fallback);
  assert.equal(result.mode, 'full');
  assert.deepEqual(result.selected, Object.fromEntries([...ordinary, oldTest].map(file => [file, [`full fallback: ${fallback}`]])));
  assert.deepEqual(result.groups, groups);
}

test('no-map PR fallback and execution both use the base old-path policy, not the head list', t => {
  const { put, commit, checkoutMerge, selection, select, published, restore, run, root } = fixture(t);
  putPhaseFixtures(put);
  const base = commit();
  put('scripts/selection/old-path-tests.json', JSON.stringify({ files: [ordinary[4]] }));
  commit();
  const head = checkoutMerge(base);
  const selected = select();
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selection().head, head);
  assertFullSelection(selection(), 'no usable ancestor selection map',
    [[oldTest], [ordinary[0]], [ordinary[1]], [ordinary[2]], [ordinary[3], ordinary[4]]]);
  assert.equal(restore('tests', published()).status, 0);
  for (const [group, phase, files] of [[1, 'serial', [oldTest]], [5, 'ordinary', ordinary.slice(3)]]) {
    const tested = run('tests', 'Test selected group', {}, group);
    assert.equal(tested.status, 0, tested.stdout + tested.stderr);
    const report = JSON.parse(readFileSync(join(root, dirname(selectionPath), `${phase}-group-${group}.json`), 'utf8'));
    assert.deepEqual(report.testResults.map(row => row.name.slice(root.length + 1)).sort(), files.sort());
  }
});

for (const phaseAware of [true, false]) {
  test(`selector-error fallback uses only the pinned ${phaseAware ? 'phase-aware' : 'pre-phase'} partitioner`, t => {
    const { put, commit, checkoutMerge, selection, select, root } = fixture(t, { phaseAware });
    putPhaseFixtures(put);
    put('scripts/selection/select.mjs', 'throw new Error("base selector broke");');
    if (!phaseAware) {
      // A base from before the bridge contains neither policy nor phase helper.
      for (const file of ['old-path.mjs', 'old-path-tests.json']) rmSync(join(root, 'scripts/selection', file));
    }
    const base = commit();
    put('scripts/selection/old-path-tests.json', JSON.stringify({ files: [ordinary[4]] }));
    put('scripts/test-shards.ts', 'throw new Error("head partitioner ran");');
    commit();
    checkoutMerge(base);
    const result = select();
    assert.equal(result.status, 0, result.stderr);
    assertFullSelection(selection(), 'base selector failed', phaseAware ? phasedGroups : legacyGroups);
  });
}

test('full fallback weights serial files with the base PR worker count', t => {
  const { put, commit, checkoutMerge, selection, select } = fixture(t);
  putPhaseFixtures(put);
  const manifest = readFileSync(new URL('./manifest.mjs', import.meta.url), 'utf8');
  const setWorkers = workers => put('scripts/selection/manifest.mjs',
    `${manifest.replace(/^export const prWorkers = .*\n/m, '')}\nexport const prWorkers = ${workers};\n`);
  put('scripts/selection/select.mjs', 'throw new Error("base selector broke");');
  setWorkers(5);
  const base = commit();
  setWorkers(1);
  commit();
  checkoutMerge(base);
  const result = select();
  assert.equal(result.status, 0, result.stderr);
  assertFullSelection(selection(), 'base selector failed',
    [[oldTest], [ordinary[0]], [ordinary[1]], [ordinary[2]], [ordinary[3], ordinary[4]]]);
});

test('oversized selections fall back to a compact full manifest without rerunning the selector', t => {
  const { put, commit, checkoutMerge, selection, select, published, summary } = fixture(t);
  put('scripts/selection/select.mjs', `
    import { createHash } from 'node:crypto';
    import { appendFileSync, writeFileSync } from 'node:fs';
    const payload = Array.from({ length: 3000 }, (_, i) => createHash('sha256').update(String(i)).digest('hex'));
    writeFileSync(process.argv[3], JSON.stringify({ reasons: payload }));
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, 'Oversized scoped selection');
  `);
  putPhaseFixtures(put);
  const base = commit();
  put('scripts/selection/old-path-tests.json', JSON.stringify({ files: [ordinary[4]] }));
  commit();
  checkoutMerge(base);
  const result = select({ BASE_SHA: base });
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(gunzipSync(Buffer.from(published(), 'base64')));
  assert.deepEqual(manifest, selection());
  assertFullSelection(manifest, 'selection exceeds the job output limit', phasedGroups);
  assert.doesNotMatch(readFileSync(summary, 'utf8'), /Oversized scoped selection/);
});
