#!/usr/bin/env node
// Summarize SPARSE_TIMING records from a Vitest log or `gh run view --log`.
// Local: SPARSE_INSPECTION_TIMING=1 npx vitest run <file> --maxWorkers=1
// Pass a log containing successful runs: node scripts/summarize-sparse-inspection.mjs <log>
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file || process.argv.length !== 3) throw new Error("usage: summarize-sparse-inspection.mjs <log>");
const records = [];
for (const line of readFileSync(file, "utf8").split("\n")) {
  const marker = "SPARSE_TIMING ";
  const at = line.indexOf(marker);
  if (at < 0) continue;
  const record = JSON.parse(line.slice(at + marker.length));
  if (typeof record.version !== "string" || !Number.isFinite(record.caseMs) || !Array.isArray(record.timings) || !record.timings.length ||
      record.timings.some(row => !Array.isArray(row) || row.length !== 3 || typeof row[0] !== "string" || typeof row[1] !== "string" || !Number.isFinite(row[2]) || row[2] < 0)) {
    throw new Error("invalid timing record");
  }
  records.push(record);
}
if (!records.length) throw new Error("no timing records found");
const median = values => {
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const format = values => `${median(values).toFixed(1)} [${Math.min(...values).toFixed(1)}-${Math.max(...values).toFixed(1)}]`;
for (const label of new Set(records.map(record => record.version))) {
  const runs = records.filter(record => record.version === label);
  console.log(`\n${label}: ${runs.length} runs; case ms median [range] ${format(runs.map(run => run.caseMs))}`);
  console.log(`Git launches median [range] ${format(runs.map(run => run.timings.length))}; Git ms ${format(runs.map(run => run.timings.reduce((sum, row) => sum + row[2], 0)))}`);
  const keys = new Set(runs.flatMap(run => run.timings.map(([phase, command]) => `${phase}\t${command}`)));
  console.log("phase\tcommand\tlaunches/run median [range]\tGit ms/run median [range]");
  for (const key of [...keys].sort()) {
    const [phase, command] = key.split("\t");
    const matches = runs.map(run => run.timings.filter(row => row[0] === phase && row[1] === command));
    console.log(`${phase}\t${command}\t${format(matches.map(rows => rows.length))}\t${format(matches.map(rows => rows.reduce((sum, row) => sum + row[2], 0)))}`);
  }
}
