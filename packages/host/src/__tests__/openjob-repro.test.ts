import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';

const env = { ...process.env };
for (const name of Object.keys(env)) if (name.startsWith('VITEST') || name.startsWith('PI_SUBAGENT_')) delete env[name];
for (let run = 1; run <= 5; run++) {
  it(`seed 17 run ${run}`, () => {
    const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'packages/host/src/__tests__/herdr-wiring-remote.test.ts', '--maxWorkers=1', '--sequence.shuffle', '--sequence.seed', '17', '--reporter=verbose'], { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 180000 });
    if (result.error) throw result.error;
    console.log(`OPENJOB seed=17 run=${run} exit=${result.status}`);
    if (result.status !== 0) console.error((result.stdout || '') + (result.stderr || ''));
    expect(result.status).toBe(0);
  }, 200000);
}
