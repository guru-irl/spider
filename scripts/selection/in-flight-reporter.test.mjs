// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InFlightReporter, formatInFlight } from './in-flight-reporter.mjs';

test('formats a relative path, elapsed seconds and optional full test name', () => {
  assert.equal(formatInFlight('packages/a.test.ts', 125_999, 'suite > case'),
    '[in-flight] packages/a.test.ts 125s suite > case');
  assert.equal(formatInFlight('packages/b.test.ts', 120_000), '[in-flight] packages/b.test.ts 120s');
});

test('reports long-running modules until they finish and clears its unrefed timer', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
  const lines = [];
  const reporter = new InFlightReporter(line => lines.push(line));
  const a = { id: 'a', relativeModuleId: 'packages/a.test.ts' };
  const b = { id: 'b', relativeModuleId: 'packages/b.test.ts' };
  const first = { id: 'first', module: a, fullName: 'suite > first' };
  const second = { id: 'second', module: a, fullName: 'suite > second' };
  reporter.onTestRunStart();
  reporter.onTestModuleStart(a);
  reporter.onTestCaseReady(first);
  t.mock.timers.tick(60_000);
  reporter.onTestModuleStart(b);
  reporter.onTestCaseReady(second);
  t.mock.timers.tick(59_999);
  assert.deepEqual(lines, []);
  t.mock.timers.tick(1);
  assert.deepEqual(lines, ['[in-flight] packages/a.test.ts 120s suite > second']);
  reporter.onTestCaseResult(second);
  t.mock.timers.tick(60_000);
  assert.deepEqual(lines.slice(1), [
    '[in-flight] packages/a.test.ts 180s suite > first',
    '[in-flight] packages/b.test.ts 120s',
  ]);
  reporter.onTestCaseResult(first);
  reporter.onTestModuleEnd(a);
  t.mock.timers.tick(60_000);
  assert.equal(lines.at(-1), '[in-flight] packages/b.test.ts 180s');
  reporter.onTestRunEnd();
  t.mock.timers.tick(120_000);
  assert.equal(lines.length, 4);
});

test('reports collection in flight and keeps the original start time when tests start', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
  const lines = [];
  const reporter = new InFlightReporter(line => lines.push(line));
  const module = { id: 'a', relativeModuleId: 'packages/a.test.ts' };
  reporter.onTestRunStart();
  t.after(() => reporter.onTestRunEnd());
  reporter.onTestModuleQueued(module);
  t.mock.timers.tick(60_000);
  assert.deepEqual(lines, []);
  t.mock.timers.tick(60_000);
  assert.deepEqual(lines, ['[in-flight] packages/a.test.ts 120s']);
  reporter.onTestModuleStart(module);
  t.mock.timers.tick(60_000);
  assert.equal(lines.at(-1), '[in-flight] packages/a.test.ts 180s');
});

test('unrefs the heartbeat interval', t => {
  let interval;
  const original = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (...args) => (interval = original(...args)));
  const reporter = new InFlightReporter();
  reporter.onTestRunStart();
  t.after(() => reporter.onTestRunEnd());
  assert.equal(interval.hasRef(), false);
});
