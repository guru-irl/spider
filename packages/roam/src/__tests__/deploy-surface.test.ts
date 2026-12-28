import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { main } from '../cli';

const launch = vi.hoisted(() => vi.fn(() => '/fixture/deploy.log'));
vi.mock('../deploy-min-owner', () => ({ launchMinimal: launch }));

afterEach(() => { vi.unstubAllEnvs(); launch.mockClear(); });
function io() {
  const out: string[] = [], err: string[] = [];
  return { out, err, write: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}
function isolatedRoot() {
  vi.stubEnv('SPIDER_GLOBAL_ROOT', join(process.cwd(), '.spider/scratch/deploy-surface-unused'));
}
it('shows only the minimal deploy command in the roaming help', async () => {
  isolatedRoot(); const f = io();
  expect(await main(['roam', '--help'], f.write)).toBe(0);
  expect(f.out.join('')).toContain('roam deploy --release <tarball> [--trial]');
  expect(f.out.join('')).not.toContain('deploy --approve');
  expect(f.out.join('')).not.toContain('deploy-policy');
});
it('shows deploy-specific help without launching anything', async () => {
  isolatedRoot(); const f = io();
  expect(await main(['roam', 'deploy', '--help'], f.write)).toBe(0);
  expect(f.out.join('')).toContain('roam deploy --release <tarball> [--trial]');
  expect(launch).not.toHaveBeenCalled();
});
it.each([false, true])('submits the minimal release path (trial=%s)', async trial => {
  isolatedRoot(); const f = io();
  expect(await main(['roam', 'deploy', '--release', '/fixture/release.tgz', ...(trial ? ['--trial'] : [])], f.write)).toBe(0);
  expect(launch).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('deploy-surface-unused'), '/fixture/release.tgz', trial);
  expect(f.out.join('')).toContain('/fixture/deploy.log');
});
it.each(['/fixture/pi.tgz', 'previous:11111111-1111-4111-8111-111111111111'])(
  'submits an optional Pi source %s', async pi => {
    isolatedRoot(); const f = io();
    expect(await main(['roam', 'deploy', '--release', '/fixture/release.tgz', '--pi', pi, '--trial'], f.write)).toBe(0);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('deploy-surface-unused'), '/fixture/release.tgz', true, pi);
    for (const args of [['--pi'], ['--pi', '--trial'], ['--pi', 'previous:bad'], ['--pi', 'previous:'], ['--pi', '/fixture/pi', 'extra']]) {
      launch.mockClear();
      expect(await main(['roam', 'deploy', '--release', '/fixture/release.tgz', ...args], io().write)).toBe(2);
      expect(launch).not.toHaveBeenCalled();
    }
  });

it('rejects retired deploy status without launching', async () => {
  isolatedRoot(); const f = io();
  expect(await main(['roam', 'deploy', '--status', '00000000-0000-4000-8000-000000000001'], f.write)).toBe(2);
  expect(launch).not.toHaveBeenCalled();
});
