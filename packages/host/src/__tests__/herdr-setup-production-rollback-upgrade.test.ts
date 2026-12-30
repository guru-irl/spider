import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { verifiedHerdrFile } from '../herdr/ports.js';
import { setupHerdr, rollbackHerdr } from '../../../herdr/src/setup/installer.js';
import { doctorHerdr } from '../../../herdr/src/setup/doctor.js';
import { readJournal, digest } from '../../../herdr/src/setup/backup.js';
import { cleanup, fixture } from './herdr-setup-fixture.js';
import { focusedSetupFixture } from './herdr-setup-focused-fixture.js';
import { editUnrelated } from './herdr-setup-production-helpers.js';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const fastFixture = () => focusedSetupFixture();

test('production upgrade rollback removes newly installed artifacts and restores user originals', async () => {
  const f = await focusedSetupFixture({ coreTransport: 'socket' });
  const settings = join(f.h.directories.agent, 'settings.json'), original = await readFile(settings);
  const mods = join(f.h.directories.app, 'mods'), panelRoot = join(mods, 'spider-panel');
  const helpers = ['spider-children.js', 'shared/navigation.js', 'shared/pane-service-state.js', 'shared/open-failure.js', 'shared/presentations.js'];
  const stage = f.parts.stageLook; let oldRecipe = true, upgradedHelpers: string[] | null = null;
  f.parts.stageLook = async (...args) => {
    const files = [...await stage(...args)];
    if (oldRecipe) for (const name of helpers) {
      const pickerFile = files.find(file => file.path === join(mods, 'spider-picker', name))!;
      files.push({ ...pickerFile, path: join(panelRoot, name), expected: null });
    } else upgradedHelpers = files.filter(file => helpers.some(name => file.path === join(panelRoot, name))).map(file => file.path);
    return files;
  };
  await setupHerdr(f.request, f.parts);
  const oldHelpers = await Promise.all(helpers.map(name => readFile(join(panelRoot, name))));
  oldRecipe = false;
  const panel = join(f.h.directories.app, 'mods/spider-panel/main.js');
  const source = join(f.root, 'packages/herdr/assets/mods/spider-panel/main.js');
  const before = (await readJournal(f.request.journalRoot)).entries.find(e => e.path === panel)!;
  await writeFile(source, (await readFile(source, 'utf8')) + '\n// next version\n');
  const upgraded = await setupHerdr(f.request, f.parts);
  expect(upgradedHelpers).toEqual([]);
  expect(upgraded.doctor.failures).toEqual([]);
  expect(await Promise.all(helpers.map(name => readFile(join(panelRoot, name))))).toEqual(oldHelpers);
  const after = (await readJournal(f.request.journalRoot)).entries.find(e => e.path === panel)!;
  expect({ before: after.before, backup: after.backup, mode: after.mode }).toEqual({ before: before.before, backup: before.backup, mode: before.mode });
  await rollbackHerdr(f.request, f.parts);
  expect(await readFile(panel).then(() => true, () => false)).toBe(false);
  expect(await readFile(settings)).toEqual(original);
});

test('setup can follow a managed rollback that preserved unrelated edits', async () => {
  const f = await fastFixture(); await setupHerdr(f.request, f.parts); await editUnrelated(f);
  await rollbackHerdr(f.request, f.parts);
  expect((await setupHerdr(f.request, f.parts)).doctor.failures).toEqual([]);
  expect(JSON.parse(await readFile(join(f.h.directories.agent, 'settings.json'), 'utf8')).unrelated).toBe('edited');
});
