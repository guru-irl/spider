import { expect, it, onTestFinished, vi } from 'vitest';
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { createDeployTimes } from '../deploy-min';
import { ownMinimal } from '../deploy-min-owner';

it('reports wall seconds per step, including both quiet phases and a conservative pause', () => {
  expect(typeof createDeployTimes).toBe('function');
  let now = 0;
  const times = createDeployTimes(0, () => now);
  const stage = times.start('stage'); now = 5_000; stage();
  now = 8_000; const quietA = times.start('quiet');
  now = 9_000; const quietB = times.start('quiet');
  now = 10_000; quietA(); now = 11_000; quietB();
  now = 12_000; const stopA = times.start('stop');
  now = 14_000; const stopB = times.start('stop');
  now = 18_000; stopA(); now = 20_000; stopB();
  now = 21_000; const sync = times.start('sync'); now = 30_000; sync();
  const quietC = times.start('quiet'); now = 32_000; quietC();
  now = 40_000; const restart = times.start('restart'); now = 50_000; restart();
  const controller = times.start('controller'); now = 52_000; controller();
  const line = times.report(true);
  expect(line).toContain('stage=5.0s');
  expect(line).toContain('quiet=5.0s');
  expect(line).toContain('stop=8.0s');
  expect(line).toContain('sync=9.0s');
  expect(line).toContain('restart=10.0s');
  expect(line).toContain('controller=2.0s');
  expect(line).toContain('pause<=40.0s');
  expect(line).toContain('total=52.0s');
  expect(line).toContain('target=met');
  expect(line.split('\n')).toHaveLength(1);
});

it('logs the timing line after an owner preparation failure', async () => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'timing-'));
  const exec = vi.spyOn(childProcess, 'execFileSync').mockReturnValue(Buffer.alloc(0));
  syncBuiltinESMExports();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => { exec.mockRestore(); syncBuiltinESMExports(); log.mockRestore(); error.mockRestore(); rmSync(dir, { recursive: true, force: true }); });
  await expect(ownMinimal({ root: dir, dir, machine: 'hub.fixture.invalid', alias: 'hub.fixture.invalid', agentDir: dir,
    pkg: dir, trial: true, controller: '', run: 'fixture' })).rejects.toThrow();
  expect(error).toHaveBeenCalled();
  expect(log.mock.calls.at(-1)?.[0]).toMatch(/^Deploy timing .*pause=unconfirmed total=.* target=incomplete$/);
  expect(log.mock.calls.filter(call => String(call[0]).startsWith('Deploy timing '))).toHaveLength(1);
});

it('does not claim the pause or target for an incomplete deploy', () => {
  expect(typeof createDeployTimes).toBe('function');
  let now = 0;
  const times = createDeployTimes(0, () => now);
  const stop = times.start('stop'); now = 1000; stop();
  now = 601_000;
  const line = times.report(false);
  expect(line).toContain('pause=unconfirmed');
  expect(line).toContain('total=601.0s');
  expect(line).toContain('target=incomplete');
  expect(times.report(true)).toContain('target=missed');
});
