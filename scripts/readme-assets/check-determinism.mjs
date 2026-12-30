// With the renderer's dependencies installed, run:
//   node scripts/readme-assets/check-determinism.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = dirname(fileURLToPath(import.meta.url));
const root = resolve(src, '../..');
const files = ['banner.png', 'herdr.png', 'roaming.png', 'skills.png', 'agents-table.png', 'run-view.png', 'transcript.png', 'ledger.png', 'status.png', 'decisions.png', 'routing-tree.png', 'routing.png', 'usage.png'];

export function verifyRuns(runs, requiredFiles = files) {
  assert.equal(runs.length, 4, 'Expected four complete render runs');
  const renderedFiles = new Set([...requiredFiles, ...runs.flatMap(Object.keys)]);
  for (const [index, run] of runs.entries()) {
    for (const file of renderedFiles) {
      assert.ok(run[file], `Run ${index + 1} is missing ${file}`);
      assert.equal(run[file], runs[0][file], `${file} differs in run ${index + 1}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runs = [];
  const requiredFiles = process.argv.includes('--banner-only') ? ['banner.png'] : files;
  const scratch = join(root, '.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, 'readme-determinism-'));
  for (let index = 0; index < 4; index++) {
    const manifest = join(work, `run-${index + 1}.json`);
    const render = spawnSync(process.execPath, [join(src, 'render.mjs'), ...process.argv.slice(2), `--manifest=${manifest}`], { cwd: root, stdio: 'inherit' });
    if (render.error) throw render.error;
    assert.equal(render.status, 0, `Render run ${index + 1} failed`);
    const rendered = JSON.parse(readFileSync(manifest, 'utf8'));
    assert.ok(Array.isArray(rendered) && rendered.every(file => /^[a-z-]+\.png$/.test(file)), 'Invalid PNG manifest');
    const hashes = Object.fromEntries(rendered.map(file => [file,
      createHash('sha256').update(readFileSync(join(root, 'docs/assets/readme', file))).digest('hex')]));
    runs.push(hashes);
    for (const file of rendered) console.log(`run ${index + 1}  ${hashes[file]}  ${file}`);
  }
  verifyRuns(runs, requiredFiles);
  console.log(`${Object.keys(runs[0]).length} PNG(s) matched across four runs.`);
}
