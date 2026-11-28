import { afterEach, expect, it, vi } from 'vitest';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { cleanup } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';
import { doctor, feedChecks, stop, writer } from './herdr-setup-doctor-feed-fixture.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

it.each(['missing', 'unreadable', 'malformed'])('doctor never treats %s writer provenance as ended', async kind => {
  const f = await focusedSetupFixture({ coreTransport: 'socket' }); await setupHerdr(f.request, f.parts);
  const w = await writer(f), bytes = await readFile(w.path); await stop(w.child);
  const record = join(f.request.config.globalRoot, 'herdr/feed-writers', w.owner.sessionId + '.json');
  if (kind === 'missing') await rm(record);
  else if (kind === 'unreadable') await chmod(record, 0);
  else await writeFile(record, '{');
  const result = await doctor(f);
  expect(result.code, result.output).toBe(0);
  expect(result.output).toMatch(/inspection-unavailable:.*writer/i);
  expect(result.output).not.toContain('feed-stale:');
  expect(result.output).not.toContain('left by a session that ended without quitting');
  expect(await readFile(w.path)).toEqual(bytes);
}, 60000);

it('requires the feed if live top-level presence proves an owner without writer provenance', async () => {
  const f = await feedChecks();
  const live = await f.activate(f.owner('t1', 'live-session'));
  await rm(live.writerPath); await rm(live.path);
  for (const result of await f.inspect()) {
    expect(result.failures).toEqual([expect.objectContaining({ code: 'feed-stale', message: expect.stringMatching(/t1.*missing/i) })]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'inspection-unavailable', message: expect.stringMatching(/t1.*writer/i) }));
  }
});

it('reports unavailable when a live terminal record cannot resolve its process', async () => {
  const f = await feedChecks();
  const owner = f.owner('t1', 'unresolved-session');
  await f.registry.record(f.mapping(owner));
  await f.hc.configure({ terminals: [{ ...f.terminal('t1'), pid: null }] });
  for (const result of await f.inspect()) {
    expect(result.failures).toEqual([]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: 'inspection-unavailable', message: expect.stringContaining('t1') }));
    expect(result.information ?? []).toEqual([]);
  }
});
