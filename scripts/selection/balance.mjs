// SPDX-License-Identifier: MIT
import { medianDuration, sortByDuration } from '../test-shards.ts';

// The recorder traces subprocesses and measures case spans; PR console file
// durations use untraced runs. This is their median ratio for recorded files
// whose map span was at least one second. Per-file ratios are blended with it.
const uncalibratedMapScale = 0.73;

export function calibratedDurations(durations, calibration, fromMap) {
  const result = Object.fromEntries(Object.entries(durations).map(([file, ms]) =>
    [file, fromMap ? ms * uncalibratedMapScale : ms]));
  for (const [file, [observed, reference]] of Object.entries(calibration)) {
    const current = durations[file];
    const ratio = fromMap && current !== undefined && reference > 0
      ? Math.max(0.5, Math.min(2, current / reference)) : null;
    result[file] = ratio === null ? observed : 0.8 * observed * ratio + 0.2 * current * uncalibratedMapScale;
  }
  return result;
}

export function partitionPrFiles(files, durations, count, serialFiles, ordinaryWorkers) {
  if (!Number.isInteger(count) || count < 1) throw new Error('group count must be a positive integer');
  if (!Number.isInteger(ordinaryWorkers) || ordinaryWorkers < 1) throw new Error('workers must be a positive integer');
  const fallback = medianDuration(durations);
  const weight = file => durations[file] ?? fallback;
  const groups = Array.from({ length: count }, () => []);
  const tails = Array(count).fill(0);
  const workers = Array.from({ length: count }, () => Array(ordinaryWorkers).fill(0));

  // Serial work executes after every group's ordinary workers finish.
  for (const file of sortByDuration(files.filter(file => serialFiles.has(file)), durations)) {
    const group = tails.indexOf(Math.min(...tails));
    groups[group].push(file);
    tails[group] += weight(file);
  }
  for (const file of sortByDuration(files.filter(file => !serialFiles.has(file)), durations)) {
    let best = 0, slot = 0, finish = Infinity, previousFinish = Infinity;
    for (let group = 0; group < count; group++) {
      const lane = workers[group].indexOf(Math.min(...workers[group]));
      const previous = Math.max(...workers[group]) + tails[group];
      const candidate = Math.max(...workers[group], workers[group][lane] + weight(file)) + tails[group];
      if (candidate < finish || (candidate === finish && previous < previousFinish)) {
        best = group; slot = lane; finish = candidate; previousFinish = previous;
      }
    }
    workers[best][slot] += weight(file);
    groups[best].push(file);
  }
  return groups;
}
