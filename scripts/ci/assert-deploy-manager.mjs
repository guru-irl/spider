// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';

const title = 'explicit stop leaves a Restart=always user service inactive for three seconds';
const file = '/packages/roam/src/__tests__/deploy-inhibit.test.ts';
try {
  if (process.argv.length !== 3) throw new Error('one report is required');
  const report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (report?.success !== true || !Array.isArray(report.testResults)) throw new Error('test run failed');
  const matches = report.testResults.flatMap(row =>
    typeof row.name === 'string' && row.name.endsWith(file) && Array.isArray(row.assertionResults)
      ? row.assertionResults.filter(test => test.title === title && test.fullName === title) : []);
  if (matches.length !== 1 || matches[0].status !== 'passed') throw new Error('manager test did not pass');
  console.log('real user-systemd stop test passed');
} catch (error) {
  console.error(`real user-systemd evidence refused: ${error instanceof Error ? error.message : 'invalid report'}`);
  process.exitCode = 1;
}
