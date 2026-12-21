// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitOldPathTests } from './old-path.mjs';

// Internal exit code. A normal process failure must not look like a completed
// run with a failed test. The group and shard commands translate this to 1.
export const reportedTestFailure = 42;
const exactRunner = fileURLToPath(new URL('./run-exact.mjs', import.meta.url));
const counts = ['numTotalTestSuites', 'numPassedTestSuites', 'numFailedTestSuites', 'numPendingTestSuites',
  'numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests'];

export function assertExactFiles(files, reportedPaths) {
  const actual = reportedPaths.map(file => relative(process.cwd(), resolve(file)).replaceAll('\\', '/')).sort();
  // Compare multisets, not sets: repeated report rows count as a runner error.
  if (actual.length !== files.length || [...files].sort().some((file, i) => file !== actual[i])) {
    throw new Error('Vitest did not report exactly the assigned phase');
  }
}

function readPhase(file, files, failed) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  assertExactFiles(files, report.testResults.map(row => row.name));
  const cases = report.testResults.flatMap(row => row.assertionResults);
  if (counts.some(key => !Number.isSafeInteger(report[key]) || report[key] < 0)
      || report.numTotalTests !== cases.length || cases.some(row => row.status === 'pending')
      || report.success !== !failed) throw new Error('Incomplete or inconsistent Vitest phase report');
  return report;
}

function combineReports(reports) {
  const [first] = reports;
  if (reports.length === 1) return first;
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
  const snapshots = reports.map(report => report.snapshot);
  return {
    ...first,
    ...Object.fromEntries(counts.map(key => [key, sum(reports, key)])),
    snapshot: Object.fromEntries(Object.entries(first.snapshot).map(([key, value]) => [key,
      Array.isArray(value) ? snapshots.flatMap(row => row[key])
        : typeof value === 'number' ? sum(snapshots, key) : snapshots.some(row => row[key]),
    ])),
    startTime: Math.min(...reports.map(report => report.startTime)),
    success: reports.every(report => report.success),
    testResults: reports.flatMap(report => report.testResults),
  };
}

// Native verification pins ancestor ctimes through the filesystem root.
// A sibling fork creating or removing its PID directory changes that evidence.
const trustedParentTests = ['native-policy', 'policy-draft', 'site-producers', 'site-worker',
  'v14-native-closure', 'v14-neutral-loader', 'v14-sync'].map(name => `packages/roam/src/__tests__/deploy-${name}.test.ts`);

export function runPhases(files, oldPath, { maxWorkers, reportFile }) {
  const { ordinary, serial } = splitOldPathTests(files, new Set([...oldPath, ...trustedParentTests]));
  const phases = [['ordinary', ordinary, maxWorkers], ['serial', serial, 1]].map(([label, files, workers]) => ({
    label, files, workers, output: join(dirname(reportFile), `${label}-${basename(reportFile)}`),
  }));
  rmSync(reportFile, { force: true });
  for (const { output } of phases) {
    rmSync(output, { force: true });
    rmSync(`${output}.partial`, { force: true });
  }
  const reports = [];
  for (const { label, files, workers, output } of phases) {
    if (!files.length) continue;
    console.log(`Running ${label} phase: ${files.length} files (maxWorkers=${workers})`);
    const pending = `${output}.partial`;
    const { error, signal, status } = spawnSync(process.execPath, [exactRunner, String(workers), pending, ...files], { stdio: 'inherit' });
    if (error) throw error;
    const failed = status === reportedTestFailure;
    if (status !== 0 && !failed) throw new Error(`The ${label} phase did not complete (${signal ?? `exit ${status}`})`);
    reports.push(readPhase(pending, files, failed));
    renameSync(pending, output);
  }
  if (!reports.length) return true;
  const combined = combineReports(reports);
  const pending = `${reportFile}.partial`;
  writeFileSync(pending, `${JSON.stringify(combined)}\n`);
  renameSync(pending, reportFile);
  return combined.success;
}
