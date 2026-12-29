// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { afterEach, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile, symlink, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import * as backup from '../setup/backup.js';
import { setupHerdr, type InstallFile, type SetupContext, type SetupRequest } from '../setup/installer.js';
import { fixture as setupFixture, registerSetupCleanup } from './setup-fixture.js';
import { createInProcessHerdrHarness } from './setup-inprocess-harness.js';
import { usePlatform } from './fake-platform.js';
import { createProductionHerdrCliPorts } from '../../../host/src/herdr/ports.js';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFile: vi.fn(actual.readFile), rename: vi.fn(actual.rename), open: vi.fn(actual.open), unlink: vi.fn(actual.unlink) };
});
registerSetupCleanup();
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fx() {
  const parent = join(process.env.SPIDER_GLOBAL_ROOT!, 'setup-upgrade'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'case-')); roots.push(root);
  return { root, path: join(root, 'keys.json'), journal: await backup.readJournal(root) };
}
const desired = JSON.parse(await readFile(join(process.cwd(), 'packages/herdr/assets/keys.json'), 'utf8'));
async function publish(root: string, file: InstallFile, journal: backup.SetupJournal) {
  await backup.validateFiles([file], journal); await backup.prepareBackups(root, [file], journal); return backup.applyFiles(root, [file], journal);
}
test('keys: pre-A install, A upgrade, rollback without user edits restores the pre-spider bytes', async () => {
  const { root, path, journal } = await fx();
  // Herdr's own order (not alphabetical), as in the shipped default map.
  const pristine = Buffer.from('{\n  "global": {\n    "cmd-shift-w": "pane.close",\n    "cmd-p": "mod.open:picker",\n    "cmd-n": "space.new"\n  },\n  "terminal": {\n    "ctrl-v": "terminal.paste_image"\n  }\n}\n');
  await writeFile(path, pristine);
  const legacyKeys = desired.terminal as Record<string, string>;
  const legacy: InstallFile = { path, expected: backup.digest(pristine), bytes: backup.mergeTerminalKeys(pristine, legacyKeys, {}, true), terminalKeys: legacyKeys, managed: { kind: 'json', section: 'terminal', fields: Object.keys(legacyKeys) } };
  await publish(root, legacy, journal); journal.verified = true; await backup.saveJournal(root, journal);
  const before = await readFile(path);
  const sections = Object.fromEntries(Object.entries(desired).map(([s, b]) => [s, Object.keys(b as object)]));
  const next = { path, expected: backup.digest(before), bytes: backup.mergeKeys(before, desired, { terminal: legacyKeys }, false), keys: desired, managed: { kind: 'keys', sections } } as unknown as InstallFile;
  await publish(root, next, await backup.readJournal(root).then(j => { Object.assign(journal, j); return journal; }));
  const restored = await backup.rollbackFiles(root, await backup.readJournal(root));
  const after = await readFile(path);
  expect(JSON.parse(after.toString())).toEqual(JSON.parse(pristine.toString()));
  expect(after.toString()).toBe(pristine.toString());
});
test('keys: fresh A install then rollback restores bytes (control)', async () => {
  const { root, path, journal } = await fx();
  const pristine = Buffer.from('{\n  "global": {\n    "cmd-shift-w": "pane.close",\n    "cmd-p": "mod.open:picker",\n    "cmd-n": "space.new"\n  },\n  "terminal": {\n    "ctrl-v": "terminal.paste_image"\n  }\n}\n');
  await writeFile(path, pristine);
  const sections = Object.fromEntries(Object.entries(desired).map(([s, b]) => [s, Object.keys(b as object)]));
  const next = { path, expected: backup.digest(pristine), bytes: backup.mergeKeys(pristine, desired, {}, false), keys: desired, managed: { kind: 'keys', sections } } as unknown as InstallFile;
  await publish(root, next, journal);
  await backup.rollbackFiles(root, await backup.readJournal(root));
  expect((await readFile(path)).toString()).toBe(pristine.toString());
});
test('settings: pre-A install, A upgrade, rollback without user edits restores the pre-spider bytes', async () => {
  const { root, journal } = await fx(), path = join(root, 'settings.json');
  const pristine = '{\n    "zoom": 1.25,\n    "theme": "stock",\n    "layout": "main"\n}';
  await writeFile(path, pristine);
  // Pre-A: the app commits theme and layout itself (compact, as the fake app does).
  const legacyInstalled = Buffer.from(JSON.stringify({ zoom: 1.25, theme: 'spider-glass', layout: 'spider-glass' }));
  const legacy: InstallFile = { path, expected: backup.digest(Buffer.from(pristine)), bytes: legacyInstalled, managed: { kind: 'json', fields: ['theme', 'layout'] } };
  await publish(root, legacy, journal); journal.verified = true; await backup.saveJournal(root, journal);
  const current = await readFile(path);
  // A's production installFiles bytes: JSON.stringify(..., null, 2) + newline.
  const installed = Buffer.from(JSON.stringify({ ...JSON.parse(current.toString()), sounds: { enabled: false } }, null, 2) + '\n');
  const next = { path, expected: backup.digest(current), bytes: installed, managed: { kind: 'json-paths', paths: ['theme', 'layout', 'sounds.enabled'] } } as unknown as InstallFile;
  await publish(root, next, journal); await backup.saveJournal(root, journal);
  const saved = await backup.readJournal(root);
  await backup.rollbackFiles(root, saved);
  const after = (await readFile(path)).toString();
  expect(JSON.parse(after)).toEqual(JSON.parse(pristine));
  expect(after).toBe(pristine);
});
test('keys: rollback after the user deleted keys.json', async () => {
  const { root, path, journal } = await fx();
  const pristine = Buffer.from(JSON.stringify({ global: { 'cmd-p': 'mod.open:picker', 'cmd-n': 'space.new', 'cmd-shift-w': 'pane.close' }, terminal: { 'ctrl-v': 'terminal.paste_image' } }));
  await writeFile(path, pristine);
  const sections = Object.fromEntries(Object.entries(desired).map(([s, b]) => [s, Object.keys(b as object)]));
  const next = { path, expected: backup.digest(pristine), bytes: backup.mergeKeys(pristine, desired, {}, false), keys: desired, managed: { kind: 'keys', sections } } as unknown as InstallFile;
  await publish(root, next, journal);
  await rm(path);
  const warnings: string[] = [];
  const saved = await backup.readJournal(root);
  await backup.rollbackFiles(root, saved, { warn: w => warnings.push(w) });
  await backup.rollbackFiles(root, saved, { warn: w => warnings.push(w) });
  expect(saved.entries).toEqual([]);
  expect(warnings).toEqual([expect.stringMatching(/keys\.json.*deleted.*released/i)]);
  expect(await readFile(path).then(() => true, () => false)).toBe(false);
});

test('enrollment preserves recovered owners and saved paths across a bin switch', async () => {
  const f = await setupFixture('fake', createInProcessHerdrHarness);
  const assets = join(f.h.root, 'packages/herdr/assets/shell'), cli = join(f.h.root, 'dist/herdr/cli.mjs');
  await mkdir(assets, { recursive: true }); await mkdir(dirname(cli), { recursive: true });
  await writeFile(join(assets, 'resume.sh'), await readFile(join(process.cwd(), 'packages/herdr/assets/shell/resume.sh')));
  await writeFile(cli, `process.stdout.write("printf resume-ok")`);
  const ports = createProductionHerdrCliPorts(f.h.root, { SPIDER_GLOBAL_ROOT: f.request.config.globalRoot, HC_SOCKET: f.h.localSocket, HC_SESSION: 'fixture' });
  f.parts.installResume = (await ports.setupParts(f.request)).installResume;
  await writeFile(f.request.config.shellRc, 'alias mine=keep\n');
  const first = await setupHerdr(f.request, f.parts), preflight = f.parts.preflight;
  usePlatform('darwin');
  const nodeBin = join(f.request.config.globalRoot, 'node-bin'), stable = join(nodeBin, 'node');
  const one = join(f.h.root, 'bin-one'), two = join(f.h.root, 'bin-two');
  await mkdir(one); await mkdir(two); await symlink(process.execPath, join(one, 'node')); await symlink(process.execPath, join(two, 'node'));
  await chmod(f.request.config.globalRoot, 0o700); await symlink(one, nodeBin);
  f.parts.preflight = async request => ({ ...await preflight(request), recoveredCutover: first.cutover!, cutoverActions: [] });
  const cutover = vi.fn(async () => { throw new Error('Must not restart recovered owners'); });
  f.parts.cutover = cutover;
  await setupHerdr(f.request, f.parts);
  const enrolled = await backup.readJournal(f.request.journalRoot);
  expect(enrolled.launcherNodePath).toBe(stable);
  expect(cutover).not.toHaveBeenCalled();
  const props = JSON.parse(await readFile(f.paths.props, 'utf8'));
  expect(props.mods.every((mod: { props: { nodePath: string } }) => mod.props.nodePath === stable)).toBe(true);
  const rc = await readFile(f.request.config.shellRc, 'utf8');
  expect(rc).toContain(stable); expect(rc).toContain('alias mine=keep');
  await symlink(two, join(f.h.root, 'next')); await rename(join(f.h.root, 'next'), nodeBin); await rm(one, { recursive: true });
  expect((await setupHerdr(f.request, f.parts)).writes).toEqual([]);
  expect((await backup.readJournal(f.request.journalRoot)).cutoverFingerprint).toBe(enrolled.cutoverFingerprint);
  const launcher = ports.spacePorts(f.request).launcher.nodePath;
  expect(launcher).toBe(stable);
  expect(execFileSync(launcher, ['--version'], { encoding: 'utf8' }).trim()).toBe(process.version);
  expect(execFileSync('/bin/bash', ['-f', '-i', '-c', `. '${f.request.config.shellRc}'`], {
    env: { HOME: f.h.root, PATH: '/usr/bin:/bin', HC_TERMINAL_ID: 'fixture', HC_TERMINAL_SOCKET: join(f.h.root, 'core.sock') }, encoding: 'utf8',
  })).toContain('resume-ok');
  await writeFile(f.request.config.shellRc, rc.replace('# spider:resume:start', '# spider:resume:start\nuser change'));
  await expect(setupHerdr(f.request, f.parts)).rejects.toMatchObject({ code: 'managed-artifact-changed' });
  await writeFile(f.request.config.shellRc, rc);
  const reconcile = vi.fn(async (_request: SetupRequest, context: SetupContext) => { await context.recordCutover(first.cutover!); return first.cutover!; });
  f.parts.reconcileCutover = reconcile;
  f.parts.preflight = async request => ({ ...await preflight(request), recoveredCutover: first.cutover!, cutoverActions: ['allocate'], cutoverNeedsRecheck: true });
  await setupHerdr(f.request, f.parts);
  expect(reconcile).toHaveBeenCalledOnce();
  await ports.dispose();
});

test('an unchanged install repairs a stale launcher-only journal entry', async () => {
  const f = await setupFixture('fake', createInProcessHerdrHarness); usePlatform('darwin');
  const bin = join(f.h.root, 'bin'); await mkdir(bin); await symlink(process.execPath, join(bin, 'node'));
  const stable = join(f.request.config.globalRoot, 'node-bin', 'node');
  await chmod(f.request.config.globalRoot, 0o700); await symlink(bin, join(f.request.config.globalRoot, 'node-bin'));
  const first = await setupHerdr(f.request, f.parts), preflight = f.parts.preflight;
  f.parts.preflight = async request => ({ ...await preflight(request), recoveredCutover: first.cutover!, cutoverActions: [] });
  const journal = await backup.readJournal(f.request.journalRoot); journal.launcherNodePath = '/obsolete/node';
  await backup.saveJournal(f.request.journalRoot, journal);
  expect((await setupHerdr(f.request, f.parts)).writes).toEqual([]);
  expect((await backup.readJournal(f.request.journalRoot)).launcherNodePath).toBe(stable);
});
