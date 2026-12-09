// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { RUNTIME_LOCATION_CHECK } from '../../../herdr/src/remote/runtime-location.js';
import type { SetupFixture } from './herdr-setup-fixture.js';

export const runs = async (f: SetupFixture): Promise<{ argv: string[] }[]> => {
  const calls: { argv: string[] }[] = f.h.mode === 'hc'
    ? (await readFile(join(f.h.root, 'observed-core-calls.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
    : await f.h.calls();
  return calls.filter(call => call.argv[0] === 'run');
};

export function expectRootProbeReplay(added: readonly { argv: string[] }[], machineCount: number): void {
  const locationChecks = added.filter(call => call.argv.includes(RUNTIME_LOCATION_CHECK));
  expect(locationChecks.length).toBeGreaterThanOrEqual(machineCount);
  const rootProbes = added.filter(call => !call.argv.includes(RUNTIME_LOCATION_CHECK));
  expect(rootProbes).toHaveLength(machineCount);
  for (const call of rootProbes) { expect(call.argv).toContain('--probe'); expect(call.argv).not.toContain('--version'); }
}

export async function replay(f: SetupFixture): Promise<void> {
  const before = (await runs(f)).length, path = join(f.request.journalRoot, 'journal.json'), journal = await readFile(path);
  let output = '';
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  let result;
  try { result = await setupHerdr(f.request, await f.ports.setupParts(f.request)); } finally { stdout.mockRestore(); }
  const added = (await runs(f)).slice(before);
  expectRootProbeReplay(added, f.request.config.machines.length);
  expect(result.writes).toEqual([]);
  expect(await readFile(path)).toEqual(journal);
  expect(output).not.toContain('verified earlier');
}
