import { expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

test.each(['SIGINT', 'SIGTERM'] as const)('fresh-program check removes its fixture on %s', async signal => {
  const base = join(dirname(resolve('.')), '.spider/scratch');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'fresh-signal-'));
  const fixture = join(root, 'package'), temp = join(root, 'temp');
  mkdirSync(join(fixture, 'dist/herdr'), { recursive: true }); mkdirSync(temp);
  writeFileSync(join(fixture, 'package.json'), '{"dependencies":{}}');
  writeFileSync(join(fixture, 'dist/herdr/cli.mjs'), `process.kill(process.ppid, ${JSON.stringify(signal)}); console.log('usage:');`);
  const script = pathToFileURL(resolve('scripts/assert-fresh-programs.mjs')).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { assertFreshPrograms } from ${JSON.stringify(script)}; await assertFreshPrograms(${JSON.stringify(fixture)});`],
    { cwd: resolve('.'), env: { ...process.env, TMPDIR: temp, HOME: root }, stdio: 'ignore' });
  try {
    const [code] = await once(child, 'close');
    expect(code).toBe(signal === 'SIGINT' ? 130 : 143);
    expect(readdirSync(temp)).toEqual([]);
  } finally { child.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }); }
});
