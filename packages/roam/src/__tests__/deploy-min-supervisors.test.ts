import { expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import timers from 'node:timers/promises';
import * as agentModule from '../deploy-min-agents';
import * as usage from '../deploy-min-usage';
import { runDeploySite, type Site } from '../deploy-min-site';

it.each(['exits', 'remains', 'unreadable', 'unreadable-late'] as const)('waits after Pi exit without signalling supervisors (%s)', async mode => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'supervisors-'));
  const pkg = join(root, 'package');
  const site: Site = { root, dir: root, pkg, agentDir: root, machine: 'hub.fixture.invalid',
    alias: 'hub.fixture.invalid', trial: true, controller: '', run: 'fixture' };
  let time = 0, stopped = false;
  vi.spyOn(performance, 'now').mockImplementation(() => time);
  vi.spyOn(timers, 'setTimeout').mockImplementation(async ms => { time += Number(ms); });
  vi.spyOn(agentModule, 'agents').mockReturnValue({
    async stop() { stopped = true; writeFileSync(join(root, 'stop-warnings.json'), JSON.stringify(['earlier warning'])); },
    async quiet() {}, async services() {}, async restart() {},
  });
  vi.spyOn(usage, 'stopUsageDashboard').mockResolvedValue();
  vi.spyOn(childProcess, 'spawnSync').mockImplementation(() => {
    expect(stopped).toBe(true);
    if (mode === 'unreadable' || mode === 'unreadable-late' && time >= 5000) return { status: 1, stdout: '', stderr: 'unavailable' } as never;
    const supervisor = mode === 'remains' || mode === 'unreadable-late' || time < 1000
      ? ` 61001 ${process.getuid!()} S /fixture/node ${join(pkg, 'dist/herdr/subagent-supervisor.mjs')} /fixture/request.json\n` : '';
    const other = ` 61002 ${process.getuid!()} S /fixture/node /other/dist/herdr/subagent-supervisor.mjs /fixture/request.json\n`;
    return { status: 0, stdout: supervisor + other, stderr: '' } as never;
  });
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Error('unexpected signal'); });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  syncBuiltinESMExports();
  onTestFinished(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); rmSync(root, { recursive: true, force: true }); });

  await expect(runDeploySite(site, 'stop')).resolves.toBeUndefined();
  expect(kill).not.toHaveBeenCalled();
  const warnings = JSON.parse(readFileSync(join(root, 'stop-warnings.json'), 'utf8')) as string[];
  expect(warnings).toContain('earlier warning');
  if (mode === 'exits') {
    expect(time).toBeGreaterThanOrEqual(1000);
    expect(time).toBeLessThan(5000);
    expect(warnings).toHaveLength(1);
  } else if (mode === 'remains' || mode === 'unreadable-late') {
    expect(time).toBeGreaterThanOrEqual(5000);
    expect(time).toBeLessThanOrEqual(5000);
    expect(warnings.join(' ')).toMatch(/61001/);
    expect(warnings.join(' ')).not.toMatch(/61002/);
    expect(warning.mock.calls.flat().join(' ')).toMatch(/61001/);
  } else {
    expect(warnings.join(' ')).toMatch(/supervisor.*(?:unavailable|could not|cannot)/i);
  }
});
