// SPDX-License-Identifier: MIT
import { delimiter, resolve } from 'node:path';
import { rootTest, safePath } from './manifest.mjs';
import { assertExactFiles, reportedTestFailure } from './run-phases.mjs';

const [workerText, reportFile, ...files] = process.argv.slice(2);
const maxWorkers = Number(workerText);
if (!reportFile || !Number.isSafeInteger(maxWorkers) || maxWorkers < 1 || !files.length
    || files.some(file => !safePath(file) || !rootTest.test(file)) || new Set(files).size !== files.length) {
  throw new Error('Usage: node scripts/selection/run-exact.mjs WORKERS REPORT FILE...');
}

// Match npx vitest, including the pi shim available to child processes.
process.env.PATH = `${resolve('node_modules/.bin')}${delimiter}${process.env.PATH ?? ''}`;
process.env.TEST = process.env.VITEST = 'true';
process.env.NODE_ENV ??= 'test';
const { createVitest } = await import('vitest/node');
const ctx = await createVitest('test', { run: true, watch: false, include: files, changed: false,
  pool: 'forks', maxWorkers, reporters: ['default', 'json'], outputFile: reportFile });
let failed, closeFailed = false;
try {
  const { testModules, unhandledErrors } = await ctx.start();
  if (unhandledErrors.length) throw new Error('Vitest reported unhandled errors');
  assertExactFiles(files, testModules.map(module => module.moduleId));
  failed = testModules.some(module => !module.ok());
} finally {
  // Vitest logs teardown failures instead of rejecting close(). Do not let a
  // report written before teardown count as a completed phase in that case.
  const logError = ctx.logger.error.bind(ctx.logger);
  ctx.logger.error = (...args) => { closeFailed = true; logError(...args); };
  await ctx.close();
}
if (closeFailed || (process.exitCode && !failed)) throw new Error('Vitest did not finish the phase cleanly');
if (failed) process.exitCode = reportedTestFailure;
