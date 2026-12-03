// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prWorkers } from './manifest.mjs';

const stripColors = line => line.replace(/(?:\x1b|\^\[)\[[0-9;]*m/g, '');

export function parseGroupLog(log) {
  const phases = {};
  let active;
  for (const raw of log.split('\n')) {
    const line = stripColors(raw);
    const start = /Running (ordinary|serial) phase: (\d+) files \(maxWorkers=(\d+)\)/.exec(line);
    if (start) {
      const [, name, count, workers] = start;
      if (active || phases[name] || Number(workers) !== (name === 'ordinary' ? prWorkers : 1)) throw new Error('Invalid phase start');
      active = phases[name] = { expected: Number(count), workers: Number(workers), files: {}, duration: null };
      continue;
    }
    if (!active) continue;
    const file = /(✓|❯|×|↓)\s+(packages\/\S+?\.test\.ts)\s+\((.*?)\)(?:\s+(\d+)ms)?\s*$/.exec(line);
    if (file) {
      const [, status, name, counts, ms] = file;
      if (Object.hasOwn(active.files, name)) throw new Error(`Duplicate file: ${name}`);
      if (ms === undefined && status !== '↓') throw new Error(`Missing duration: ${name}`);
      active.files[name] = { ms: ms === undefined ? null : Number(ms), status, counts };
    }
    const duration = /Duration\s+([\d.]+)s\s+\(/.exec(line);
    if (duration) {
      if (Object.keys(active.files).length !== active.expected) throw new Error('Incomplete phase');
      active.duration = Number(duration[1]);
      active = undefined;
    }
  }
  if (active || !Object.keys(phases).length) throw new Error('Incomplete group');
  return phases;
}

export function collectRun(info, loadLog) {
  const selection = info.jobs.find(job => job.name === 'select tests');
  if (!selection) throw new Error('Missing selector job');
  const text = stripColors(loadLog(selection.databaseId));
  const matches = [...text.matchAll(/Selection: (\d+) of (\d+) files/g)];
  const counts = [...text.matchAll(/Groups: ([\d, ]+)\./g)];
  if (matches.length !== 1 || counts.length !== 1 || matches[0][1] !== matches[0][2]) throw new Error('Missing full selection summary');
  const expected = counts[0][1].split(',').map(Number);
  if (expected.length !== 5) throw new Error('Expected five groups');
  const groups = {};
  const seen = new Set();
  for (const job of info.jobs) {
    const match = /^tests \((\d)\)$/.exec(job.name);
    if (!match) continue;
    const index = Number(match[1]);
    if (index < 1 || index > 5 || groups[index]) throw new Error('Invalid group');
    const phases = parseGroupLog(loadLog(job.databaseId));
    const files = Object.values(phases).flatMap(phase => Object.keys(phase.files));
    if (files.length !== expected[index-1]) throw new Error('Incomplete group');
    for (const file of files) {
      if (seen.has(file)) throw new Error(`Duplicate file: ${file}`);
      seen.add(file);
    }
    groups[index] = { job: job.databaseId, conclusion: job.conclusion, phases };
  }
  if (Object.keys(groups).length !== 5 || seen.size !== Number(matches[0][1])) throw new Error('Incomplete run');
  return { head: info.headSha, selected: seen.size, groups };
}

if (import.meta.main) {
  const [logDirectory, ...runFiles] = process.argv.slice(2);
  if (!logDirectory || !runFiles.length) throw new Error('Usage: node collect-pr-timings.mjs LOG_DIRECTORY RUN_JSON...');
  const runs = {};
  for (const file of runFiles) {
    const info = JSON.parse(readFileSync(file, 'utf8'));
    if (runs[info.databaseId]) throw new Error('Duplicate run');
    runs[info.databaseId] = collectRun(info, id => readFileSync(join(logDirectory, `${info.databaseId}-${id}.log`), 'utf8'));
  }
  process.stdout.write(`${JSON.stringify(runs, null, 2)}\n`);
}
