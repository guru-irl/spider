// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { doctorHerdr } from '../../../herdr/src/setup/doctor.js';
import { readJournal } from '../../../herdr/src/setup/backup.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

const fixture = () => focusedSetupFixture({ coreTransport: 'socket' });

// The fake core cannot execute Node bootstraps. Model the endpoint's real
// missing-installation response without touching a remote machine.
const missingEndpoint = { steps: [{ argvPrefix: ['exec'], stderr: '{"code":"pane-installation-missing"}', exitCode: 1 }] };


test('setup verifies a connected remote runtime without contacting its unconfigured pane endpoint', async () => {
  const f = await fixture();
  await f.h.scenario(missingEndpoint);
  const result = await setupHerdr(f.request, f.parts);
  expect(result.doctor.failures).toEqual([]);
  expect(result.doctor.information).toContainEqual(expect.objectContaining({ item: 'pane-installation', message: expect.stringMatching(/remote\.invalid.*not a pane source/i) }));
  expect(await readJournal(f.request.journalRoot)).toMatchObject({ verified: true, runtimes: [expect.objectContaining({ machine: 'remote.invalid' })] });
  const doctor = await doctorHerdr(f.request, await f.ports.doctorParts(f.request));
  expect(doctor.failures).toEqual([]);
  expect(doctor.information).toContainEqual(expect.objectContaining({ item: 'pane-installation', message: expect.stringMatching(/remote\.invalid.*not a pane source/i) }));
  const calls = await f.h.calls();
  expect(calls.filter(call => call.argv.includes('--on') && call.argv.some(arg => arg.includes('pane-installation-missing')))).toEqual([]);
});

test('a local opt-out skips endpoint planning, staging, and doctor probing', async () => {
  const f = await focusedSetupFixture({ coreTransport: 'socket', localOnly: true });
  f.request.config.paneSource = false;
  expect(await f.parts.paneEndpointPlan!(f.request)).toMatchObject({ paths: [], changed: false });
  expect(await f.parts.stagePaneEndpoint!(f.request)).toEqual([]);
  const report = await (await f.ports.doctorParts(f.request)).inspect('pane-installation', f.request);
  expect(report.failures).toEqual([]);
  expect(report.information).toContainEqual(expect.objectContaining({ message: expect.stringMatching(/local.*not a pane source/i) }));
});

test('doctor cannot pass a remote source when the local verification bundle is missing', async () => {
  const f = await fixture();
  f.request.config.paneSource = false;
  f.request.config.machines[0] = { ...f.request.config.machines[0], paneSource: true };
  await unlink(join(f.root, 'dist/herdr/pane-endpoint.mjs'));
  const report = await (await f.ports.doctorParts(f.request)).inspect('pane-installation', f.request);
  expect(report.failures).toContainEqual(expect.objectContaining({ code: 'pane-installation-missing', message: expect.stringMatching(/local.*bundle/i) }));
});

test('a connected opted-in source without an endpoint remains a doctor failure', async () => {
  const f = await fixture();
  await setupHerdr(f.request, f.parts);
  expect((await readJournal(f.request.journalRoot)).runtimes).toContainEqual(expect.objectContaining({ machine: 'remote.invalid' }));
  await f.h.scenario(missingEndpoint);
  f.request.config.machines[0] = { ...f.request.config.machines[0], paneSource: true };
  const report = await (await f.ports.doctorParts(f.request)).inspect('pane-installation', f.request);
  expect(report.failures).toContainEqual(expect.objectContaining({ item: 'pane-installation', code: 'pane-installation-missing', message: expect.stringContaining('remote.invalid') }));
  expect(report.information ?? []).not.toContainEqual(expect.objectContaining({ item: 'pane-installation', message: expect.stringContaining('remote.invalid') }));
});
