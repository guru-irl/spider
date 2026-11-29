// With the renderer's dependencies installed, run:
//   node scripts/readme-assets/check-determinism.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = dirname(fileURLToPath(import.meta.url));
const root = resolve(src, '../..');
const files = ['banner.png', 'herdr.png', 'roaming.png', 'skills.png', 'subagents.png', 'transcript.png', 'decisions-status.png'];

export function verifyRuns(runs, selectedFiles = files) {
  assert.equal(runs.length, 4, 'Expected four complete render runs');
  for (const [index, run] of runs.entries()) {
    for (const file of selectedFiles) {
      assert.ok(run[file], `Run ${index + 1} is missing ${file}`);
      assert.equal(run[file], runs[0][file], `${file} differs in run ${index + 1}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runs = [];
  const selectedFiles = process.argv.includes('--banner-only') ? ['banner.png'] : files;
  for (let index = 0; index < 4; index++) {
    const render = spawnSync(process.execPath, [join(src, 'render.mjs'), ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
    if (render.error) throw render.error;
    assert.equal(render.status, 0, `Render run ${index + 1} failed`);
    const hashes = Object.fromEntries(selectedFiles.map(file => [file,
      createHash('sha256').update(readFileSync(join(root, 'docs/assets/readme', file))).digest('hex')]));
    runs.push(hashes);
    for (const file of selectedFiles) console.log(`run ${index + 1}  ${hashes[file]}  ${file}`);
  }
  verifyRuns(runs, selectedFiles);
  console.log(`${selectedFiles.length} PNG(s) matched across four runs.`);
}
