// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectionHash } from './manifest.mjs';

const runner = process.env.SELECTION_RUN_SCRIPT ?? fileURLToPath(new URL('./run.mjs', import.meta.url));
const testFile = 'packages/one/src/example.test.ts';
const oldTest = 'packages/roam/src/__tests__/move-ports.test.ts';
const simplePass = `import { it } from 'vitest'; it('passes', () => {});`;
const simpleFail = `import { it, expect } from 'vitest'; it('fails', () => expect(1).toBe(2));`;
const read = (root, file) => JSON.parse(readFileSync(join(root, file), 'utf8'));

function putTest(root, file, body) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body);
}

function setup(t, body) {
  const root = mkdtempSync(join(tmpdir(), 'selection-run-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, 'node_modules/.bin'), { recursive: true });
  symlinkSync(resolve('node_modules/vitest'), join(root, 'node_modules/vitest'), 'dir');
  writeFileSync(join(root, 'node_modules/.bin/selection-shim'), '#!/bin/sh\nprintf shim\n');
  chmodSync(join(root, 'node_modules/.bin/selection-shim'), 0o755);
  putTest(root, testFile, body);
  writeFileSync(join(root, 'vitest.config.mjs'), 'export default {};\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '--', testFile], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture'], { cwd: root });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  return { root, head };
}

function manifest(head, files) {
  const selection = { version: 1, head, mode: 'scoped', fallback: null, mapRunId: '44', mapCommit: 'a'.repeat(40),
    changedFiles: [], selected: Object.fromEntries(files.map(file => [file, ['fixture']])), groups: [files, [], [], [], []] };
  return { ...selection, selectionHash: selectionHash(selection) };
}

function invoke(root, selection, group = 1, entry = runner) {
  writeFileSync(join(root, 'selection.json'), JSON.stringify(selection));
  const env = { ...process.env, TEST: 'false', VITEST: 'false' };
  delete env.NODE_ENV;
  return spawnSync(process.execPath, [entry, 'selection.json', String(group), 'report.json', 'hash.json'],
    { cwd: root, env, encoding: 'utf8' });
}

const passing = `import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
it('has the CI execution environment', () => {
  expect(process.env.TEST).toBe('true');
  expect(process.env.VITEST).toBe('true');
  expect(process.env.NODE_ENV).toBe('test');
  expect(execFileSync('selection-shim', { encoding: 'utf8' })).toBe('shim');
});`;

test('runs the assigned group with the test environment and installed-command PATH', t => {
  const { root, head } = setup(t, passing);
  const selection = manifest(head, [testFile]);
  const result = invoke(root, selection);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'hash.json'), 'utf8')),
    { group: 1, selectionHash: selection.selectionHash, mapRunId: '44', fallback: null });
  assert.ok(existsSync(join(root, 'report.json')));
  assert.ok(existsSync(join(root, 'ordinary-report.json')));
  assert.ok(!existsSync(join(root, 'serial-report.json')));
});

test('uses the worker pool configured by Vitest', t => {
  const { root, head } = setup(t, `import { it, expect } from 'vitest';
    import { isMainThread } from 'node:worker_threads';
    it('runs in a worker thread', () => expect(isMainThread).toBe(false));`);
  writeFileSync(join(root, 'vitest.config.mjs'), `export default { test: { pool: 'threads' } };`);
  const result = invoke(root, manifest(head, [testFile]));
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

// Replace only the Vitest adapter so the tests can observe initialization or
// simulate a broken reporter without relying on a slow or flaky suite.
function withVitestAdapter(root, source) {
  const harness = join(root, 'harness');
  const pkg = join(harness, 'node_modules/vitest');
  mkdirSync(pkg, { recursive: true });
  copyFileSync(runner, join(harness, 'run.mjs'));
  for (const file of ['manifest.mjs', 'run-phases.mjs', 'run-exact.mjs', 'in-flight-reporter.mjs', 'old-path.mjs', 'old-path-tests.json']) {
    const url = new URL(file, import.meta.url);
    if (existsSync(url)) copyFileSync(url, join(harness, file));
  }
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: { './node': './node.mjs' } }));
  writeFileSync(join(pkg, 'node.mjs'), source);
  return join(harness, 'run.mjs');
}

test('passes test variables to Vitest before initialization', t => {
  const { root, head } = setup(t, passing);
  const entry = withVitestAdapter(root, `import { writeFileSync } from 'node:fs';
    writeFileSync('vitest-env.json', JSON.stringify({ TEST: process.env.TEST, VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV }));
    export { createVitest } from ${JSON.stringify(import.meta.resolve('vitest/node'))};
  `);
  const result = invoke(root, manifest(head, [testFile]), 1, entry);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(read(root, 'vitest-env.json'), { TEST: 'true', VITEST: 'true', NODE_ENV: 'test' });
});

test('runs trusted-parent checks without sibling fixture churn', t => {
  const { root, head } = setup(t, simplePass);
  const pinned = ['native-policy', 'policy-draft', 'site-producers', 'site-worker',
    'v14-native-closure', 'v14-neutral-loader', 'v14-sync'].map(name => `packages/roam/src/__tests__/deploy-${name}.test.ts`);
  for (const file of pinned) putTest(root, file, simplePass);
  const result = invoke(root, manifest(head, [testFile, ...pinned]));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(read(root, 'ordinary-report.json').testResults.map(row => relative(root, row.name)), [testFile]);
  assert.deepEqual(read(root, 'serial-report.json').testResults.map(row => relative(root, row.name)).sort(), pinned.sort());
});

test('runs only the assigned files and closes the ordinary process before the serial phase', t => {
  const { root, head } = setup(t, `import { it } from 'vitest';
    import { writeFileSync } from 'node:fs';
    it('passes first', () => writeFileSync('ordinary-pid', String(process.ppid)));
  `);
  putTest(root, oldTest, `import { it, expect } from 'vitest';
    import { readFileSync } from 'node:fs';
    it('runs after the ordinary runner exits', () => {
      const pid = Number(readFileSync('ordinary-pid', 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    });
    it.skip('retains the skip', () => {});
  `);
  putTest(root, `packages/one/src/nested/${testFile}`, simpleFail);
  const result = invoke(root, manifest(head, [oldTest, testFile]));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = read(root, 'report.json');
  const ordinary = read(root, 'ordinary-report.json');
  const serial = read(root, 'serial-report.json');
  assert.deepEqual(ordinary.testResults.map(row => relative(root, row.name)), [testFile]);
  assert.deepEqual(serial.testResults.map(row => relative(root, row.name)), [oldTest]);
  assert.deepEqual(report.testResults, [...ordinary.testResults, ...serial.testResults]);
  assert.equal(report.numTotalTests, 3);
  assert.equal(report.numPassedTests, 2);
  assert.equal(report.numPendingTests, 1);
  assert.equal(report.success, true);
  assert.equal(serial.testResults[0].assertionResults[1].status, 'skipped');
});

test('serial files do not overlap one another', t => {
  const { root, head } = setup(t, simpleFail);
  const files = [oldTest, 'packages/roam/src/__tests__/move-faults.test.ts'];
  const lockTest = `import { it } from 'vitest';
    import { closeSync, openSync, unlinkSync } from 'node:fs';
    import { setTimeout } from 'node:timers/promises';
    it('holds the exclusive lock', async () => {
      const lock = openSync('serial.lock', 'wx');
      try {
        await setTimeout(200);
      } finally {
        closeSync(lock);
        unlinkSync('serial.lock');
      }
    });`;
  for (const file of files) putTest(root, file, lockTest);
  const result = invoke(root, manifest(head, files));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { testResults } = read(root, 'serial-report.json');
  assert.deepEqual(testResults.map(row => [relative(root, row.name), row.assertionResults[0].status]).sort(),
    files.sort().map(file => [file, 'passed']));
});

test('does not start an ordinary phase for a serial-only group', t => {
  const { root, head } = setup(t, simpleFail);
  putTest(root, oldTest, simplePass);
  const result = invoke(root, manifest(head, [oldTest]));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(read(root, 'report.json').testResults.map(row => relative(root, row.name)), [oldTest]);
  assert.ok(existsSync(join(root, 'serial-report.json')));
  assert.ok(!existsSync(join(root, 'ordinary-report.json')));
  assert.ok(existsSync(join(root, 'hash.json')));
});

for (const failingFile of [testFile, oldTest]) {
  test(`a failed case in ${failingFile} leaves both phases in a red report, without a hash`, t => {
    const { root, head } = setup(t, failingFile === testFile ? simpleFail : simplePass);
    putTest(root, oldTest, failingFile === oldTest ? simpleFail : simplePass);
    writeFileSync(join(root, 'hash.json'), 'stale');
    const result = invoke(root, manifest(head, [testFile, oldTest]));
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = read(root, 'report.json');
    assert.equal(report.success, false);
    assert.equal(report.numFailedTests, 1);
    assert.equal(report.numPassedTests, 1);
    assert.deepEqual(report.testResults.map(row => [relative(root, row.name), row.assertionResults[0].status]),
      [testFile, oldTest].map(file => [file, file === failingFile ? 'failed' : 'passed']));
    assert.ok(!existsSync(join(root, 'hash.json')));
  });
}

for (const [label, change, error] of [
  ['a duplicated file row', 'report.testResults.push(report.testResults[0]);', /did not report exactly the assigned phase/],
  ['an omitted file row', 'report.testResults.pop();', /did not report exactly the assigned phase/],
  ['a process crash after reporting', 'process.exit(1);', /phase did not complete/],
  ['an unhandled runner error', 'result.unhandledErrors.push(new Error("unhandled"));', /Vitest reported unhandled errors/],
]) {
  test(`does not publish complete evidence after ${label}`, t => {
    const { root, head } = setup(t, simplePass);
    const entry = withVitestAdapter(root, `import { resolve } from 'node:path';
      import { writeFileSync } from 'node:fs';
      export const createVitest = async (_mode, { include: [file], outputFile }) => ({
        start: async () => {
          const moduleId = resolve(file);
          const report = { testResults: [{ name: moduleId, status: 'passed', assertionResults: [] }], success: true };
          const result = { testModules: [{ moduleId, ok: () => true }], unhandledErrors: [] };
          writeFileSync(outputFile, JSON.stringify(report));
          ${change}
          writeFileSync(outputFile, JSON.stringify(report));
          return result;
        },
        config: { teardownTimeout: 100 }, logger: { error() {} }, close: async () => {},
      });
    `);
    writeFileSync(join(root, 'report.json'), 'stale');
    const result = invoke(root, manifest(head, [testFile]), 1, entry);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, error);
    assert.ok(!existsSync(join(root, 'report.json')));
    assert.ok(!existsSync(join(root, 'hash.json')));
  });
}

test('rejects a phase whose global teardown failed after the cases ran', t => {
  const { root, head } = setup(t, simplePass);
  writeFileSync(join(root, 'vitest.config.mjs'), `export default { test: { globalSetup: './global.mjs' } };`);
  writeFileSync(join(root, 'global.mjs'), `export function teardown() { throw new Error('incomplete teardown'); }`);
  const result = invoke(root, manifest(head, [testFile]));
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /incomplete teardown/);
  assert.ok(!existsSync(join(root, 'report.json')));
});

test('does not publish complete evidence when a handle outlives Vitest teardown', t => {
  const { root, head } = setup(t, simplePass);
  writeFileSync(join(root, 'vitest.config.mjs'), `export default { test: {
    globalSetup: './global.mjs', teardownTimeout: 100,
  } };`);
  // Leak in the Vitest coordinator, not a worker that close() shuts down.
  // The timer clears itself so a regression fails the assertion rather than hanging this test.
  writeFileSync(join(root, 'global.mjs'), `export function teardown() { setTimeout(() => {}, 1_500); }`);
  const result = invoke(root, manifest(head, [testFile]));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Vitest did not exit within its teardown timeout \(100 ms\)\n\[[^\n]*"Timeout"[^\n]*\]/);
  assert.match(result.stderr, /ordinary phase did not complete/);
  assert.ok(!existsSync(join(root, 'report.json')));
  assert.ok(!existsSync(join(root, 'ordinary-report.json')));
  assert.ok(!existsSync(join(root, 'hash.json')));
});

test('does not attest a failed test or a group Vitest did not report', t => {
  const { root, head } = setup(t, simpleFail);
  const failed = invoke(root, manifest(head, [testFile]));
  assert.notEqual(failed.status, 0);
  assert.equal(existsSync(join(root, 'hash.json')), false);
  const missing = invoke(root, manifest(head, [testFile, 'packages/one/src/missing.test.ts']));
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /did not report exactly the assigned phase/);
  assert.equal(existsSync(join(root, 'hash.json')), false);
  assert.equal(existsSync(join(root, 'report.json')), false);
});

test('attests an empty group without running Vitest', t => {
  const { root, head } = setup(t, passing);
  const selection = manifest(head, [testFile]);
  const result = invoke(root, selection, 5);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Group 5\/5 is empty/);
  assert.equal(JSON.parse(readFileSync(join(root, 'hash.json'), 'utf8')).group, 5);
  assert.equal(existsSync(join(root, 'report.json')), false);
});
