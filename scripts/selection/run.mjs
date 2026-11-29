// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { groupCount, prWorkers, validateSelection } from './manifest.mjs';
import { readOldPathTests } from './old-path.mjs';
import { runPhases } from './run-phases.mjs';

const [file, groupText, reportFile, hashFile] = process.argv.slice(2);
const group = Number(groupText);
if (!file || !reportFile || !hashFile || !Number.isInteger(group) || group < 1 || group > groupCount) {
  throw new Error('Usage: node scripts/selection/run.mjs MANIFEST GROUP REPORT HASH_FILE');
}
rmSync(hashFile, { force: true });
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const selection = validateSelection(JSON.parse(readFileSync(file, 'utf8')), head);
const files = selection.groups[group - 1];
if (!files.length) console.log(`Group ${group}/${groupCount} is empty, as recorded in the verified selection.`);
const passed = runPhases(files, readOldPathTests(), { maxWorkers: prWorkers, reportFile });
if (!passed) process.exitCode = 1;
else writeFileSync(hashFile, `${JSON.stringify({ group, selectionHash: selection.selectionHash,
  mapRunId: selection.mapRunId, fallback: selection.fallback })}\n`);
