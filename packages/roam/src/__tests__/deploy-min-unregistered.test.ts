import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as hc from '@spider/herdr/client/hc';
import * as handoff from '@spider/herdr/jobs/handoff';
import * as local from '../relocate/local';
import { createProcessPresence, type PresenceRecord } from '@spider/herdr/sessions/presence';
import { agents } from '../deploy-min-agents';
import { stepScript } from '../deploy-min-site';

const fake = vi.hoisted(() => ({ list: vi.fn(), readlink: vi.fn() }));
vi.mock('node:child_process', async original => {
  const child = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...child, execFile: Object.assign(child.execFile.bind(null), { [promisify.custom]: fake.list }) };
});
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, readlink: fake.readlink };
});

type Case = 'unregistered' | 'registered' | 'child' | 'subagent' | 'reused' | 'unreadable' | 'unknown';
async function scenario(mode: Case) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'inventory-'));
  onTestFinished(() => { vi.restoreAllMocks(); fake.list.mockReset(); fake.readlink.mockReset(); rmSync(root, { recursive: true, force: true }); });
  const directory = join(root, 'subagent'); mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, 'state.json'), JSON.stringify({ version: 1, directory, sessionId: 'other', supervisorPid: 60,
    supervisorStartTime: 'supervisor', childPid: 43, childStartTime: 'child' }), { mode: 0o600 });
  const presence = createProcessPresence(join(root, 'herdr'));
  if (mode === 'registered' || mode === 'child' || mode === 'reused') await presence.record({
    pid: 43, startIdentity: mode === 'reused' ? 'old' : 'child', kind: mode === 'child' ? 'child' : 'top-level',
    sessionId: 'saved' as PresenceRecord['sessionId'], sessionName: null, sessionFile: null, hcAddress: null });
  let scanned = false, stopped = false;
  const identity = vi.spyOn(handoff, 'processStartIdentity').mockImplementation(pid => {
    if (pid === 60) return 'supervisor';
    if (pid === 42) return 'birth';
    if (pid === 43) return mode === 'reused' ? 'new' : mode === 'registered' ? stopped ? null : 'child' : scanned ? 'child' : null;
    return null;
  });
  vi.spyOn(local, 'probeLocalProcess').mockResolvedValue({ kind: 'live', pi: true, startIdentity: 'child' });
  vi.spyOn(hc, 'observeCoreIdentity').mockResolvedValue({ coreId: 'fixture', socket: 'fixture', sessionNamespace: 'fixture' } as never);
  const signals = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (mode === 'registered' && pid === 43 && signal === 'SIGTERM') { stopped = true; return true; }
    throw Error('unexpected signal');
  });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  fake.list.mockImplementation(async (binary: string, args: string[]) => {
    if (binary === '/bin/ps' && args.includes('-A')) {
      scanned = true;
      if (mode === 'registered') expect(stopped).toBe(true);
      if (mode === 'unreadable') throw Error('fixture process list unavailable');
      const uid = process.getuid!();
      const another = ['child', 'subagent', 'reused'].includes(mode);
      return { stderr: '', stdout: `42 1 42 ${uid} S pi\n` + (another ? `43 ${mode === 'subagent' ? 60 : 1} 43 ${uid} S pi\n` : '') +
        (mode === 'subagent' ? `60 1 60 ${uid} S node\n` : '') };
    }
    if (binary === '/bin/ps') return { stderr: '', stdout: `/fixture/node /fixture/subagent-supervisor.mjs ${directory}/request.json\n` };
    return { stderr: '', stdout: `p42\0fcwd\0${mode === 'unknown' ? '' : 'n/work/a\0'}\np43\0fcwd\0n/work/b\0\n` };
  });
  fake.readlink.mockImplementation(async (path: string) => {
    if (mode === 'unknown' && path.includes('/42/')) throw Error('unreadable');
    return path.includes('/42/') ? '/work/a' : '/work/b';
  });
  await agents(root, root, 'site-a', '', 'fixture').stop();
  if (mode === 'registered') expect(signals.mock.calls).toEqual([[43, 'SIGTERM']]);
  else expect(signals).not.toHaveBeenCalled();
  const rows: string[] = JSON.parse(readFileSync(join(root, 'stop-warnings.json'), 'utf8'));
  const log = warning.mock.calls.flat().join('\n');
  expect(fake.list.mock.calls.filter(([binary, args]) => binary === '/bin/ps' && args.includes('-A'))).toHaveLength(1);
  return { rows, log, identity };
}

it('reports an unregistered Pi with its machine and folder', async () => {
  const { rows, log } = await scenario('unregistered');
  expect(rows).toEqual([expect.stringMatching(/site-a.*PID 42.*\/work\/a.*not registered.*not updated.*restart it yourself/i)]);
  expect(log).toContain(rows[0]);
});

it.each(['registered', 'child', 'subagent'] as const)('does not report a %s Pi as unregistered', async mode => {
  const { rows } = await scenario(mode);
  const inventory = rows.filter(row => row.includes('not registered'));
  expect(inventory).toHaveLength(1);
  expect(inventory[0]).toMatch(/PID 42/);
  expect(inventory.join(' ')).not.toMatch(/PID 43/);
});

it('reports a reused PID when its birth differs from the old presence', async () => {
  const { rows } = await scenario('reused');
  expect(rows.join('\n')).toMatch(/site-a.*PID 43.*\/work\/b.*not registered/i);
  expect(rows.join('\n')).toMatch(/PID 42/);
});

it('warns once when the process list cannot be read', async () => {
  const { rows, log } = await scenario('unreadable');
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatch(/site-a.*(?:process|inventory).*(?:unavailable|could not|cannot)/i);
  expect(log).toContain(rows[0]);
});

it('forwards an inventory warning at stop even if restart never runs', () => {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'stop-output-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const message = 'site-a: PID 42 /work/a: not registered, not updated; restart it yourself';
  writeFileSync(join(dir, 'stop-warnings.json'), JSON.stringify([message]));
  const module = join(dir, 'step.mjs');
  writeFileSync(module, 'export async function runDeploySite() {}\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', stepScript,
    pathToFileURL(module).href, JSON.stringify({ dir, alias: 'site-a' }), 'stop', 'fixture'], { encoding: 'utf8' });
  expect(output.split('\n').filter(line => line.includes(message))).toHaveLength(1);
});

it('reports an unknown folder without inventing one', async () => {
  const { rows } = await scenario('unknown');
  expect(rows).toEqual([expect.stringMatching(/PID 42.*(?:unknown|unavailable).*not registered/i)]);
  expect(rows.join(' ')).not.toContain('/work/a');
});
