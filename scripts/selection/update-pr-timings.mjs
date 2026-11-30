// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';

export function timingCalibration(observed, map) {
  const values = new Map();
  if (!Object.keys(observed).length || !map?.tests) throw new Error('Missing observations or map tests');
  for (const run of Object.values(observed)) {
    const seen = new Set();
    for (const group of Object.values(run.groups)) {
      for (const phase of Object.values(group.phases)) {
        if (Object.keys(phase.files).length !== phase.expected) throw new Error('Incomplete phase');
        for (const [file, { ms }] of Object.entries(phase.files)) {
          if (seen.has(file)) throw new Error(`Duplicate file: ${file}`);
          seen.add(file);
          if (ms === null) continue;
          if (!Number.isFinite(ms) || ms < 0) throw new Error(`Invalid duration: ${file}`);
          if (!values.has(file)) values.set(file, []);
          values.get(file).push(ms);
        }
      }
    }
    if (seen.size !== run.selected) throw new Error('Incomplete run');
  }
  return Object.fromEntries([...values].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, values]) => {
    values.sort((a,b) => a-b);
    const middle = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[middle] : (values[middle-1] + values[middle]) / 2;
    const reference = map.tests[file]?.ms ?? 0;
    if (!Number.isFinite(reference) || reference < 0) throw new Error(`Invalid map duration: ${file}`);
    return [file, [median, reference]];
  }));
}

if (import.meta.main) {
  const [observationsFile, mapFile] = process.argv.slice(2);
  if (!observationsFile || !mapFile) throw new Error('Usage: node update-pr-timings.mjs OBSERVATIONS MAP');
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  const calibration = timingCalibration(read(observationsFile), read(mapFile));
  const lines = Object.entries(calibration).map(([file, times]) => `  ${JSON.stringify(file)}: [${times.join(', ')}]`);
  process.stdout.write(`{\n${lines.join(',\n')}\n}\n`);
}
