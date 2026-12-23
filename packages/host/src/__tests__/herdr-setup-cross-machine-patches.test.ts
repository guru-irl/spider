// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import * as fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { mkdir, readFile, writeFile, rm, readdir, stat } from 'node:fs/promises';
import { setupHerdr } from '../../../herdr/src/setup/installer.js';
import { readJournal } from '../../../herdr/src/setup/backup.js';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { cleanup } from './herdr-setup-fixture.js';
import { fastRelease, tree } from './herdr-setup-cross-machine-fixture.js';
import { releaseFixture } from './herdr-setup-release-fixture.js';
import { useStaticSetupApp } from './herdr-setup-focused-fixture.js';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, rename: vi.fn(actual.rename), link: vi.fn(actual.link), mkdir: vi.fn(actual.mkdir) };
});
const realFs = await vi.importActual<typeof fs>('node:fs/promises');
// Vitest otherwise compares each byte of large staged files as an object key.
// Let Vitest handle augmented buffers and subclasses to preserve its equality semantics.
expect.addEqualityTesters([(left: unknown, right: unknown) => {
  if (!Buffer.isBuffer(left) || !Buffer.isBuffer(right)
    || Object.getPrototypeOf(left) !== Buffer.prototype || Object.getPrototypeOf(right) !== Buffer.prototype
    || left.constructor !== Buffer || right.constructor !== Buffer
    || left[Symbol.iterator] !== Buffer.prototype[Symbol.iterator] || right[Symbol.iterator] !== Buffer.prototype[Symbol.iterator]
    || Object.keys(left).length !== left.length || Object.keys(right).length !== right.length
    || Object.getOwnPropertySymbols(left).length || Object.getOwnPropertySymbols(right).length) return undefined;
  return Buffer.prototype.equals.call(left, right);
}]);
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn((...args: Parameters<typeof actual.execFileSync>) => args[0] === 'ps' && args[1]?.[0] === '-U' ? '' : actual.execFileSync(...args)) };
});
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); for (const name of ['rename', 'link', 'mkdir'] as const) vi.mocked(fs[name]).mockImplementation(realFs[name] as never); });

const stageOnlyRelease = async (version: Parameters<typeof releaseFixture>[0]) =>
  useStaticSetupApp(await releaseFixture(version, { startCores: false, localOnly: true }), version);

test('staged-file equality checks bytes, length, and metadata', () => {
  const file = { path: 'example.js', bytes: Buffer.from([1, 2]) };
  expect([{ ...file, bytes: Buffer.from([1, 2]) }]).toEqual([file]);
  expect([{ ...file, bytes: Buffer.from([1, 3]) }]).not.toEqual([file]);
  expect([{ ...file, bytes: Buffer.from([1, 2, 0]) }]).not.toEqual([file]);
  expect([{ ...file, path: 'other.js' }]).not.toEqual([file]);
  const left = Object.assign(Buffer.from([1, 2]), { tag: 'left' });
  const right = Object.assign(Buffer.from([1, 2]), { tag: 'right' });
  expect(left).not.toEqual(right);
  const customIterator = Buffer.from([1, 2]);
  Object.defineProperty(customIterator, Symbol.iterator, { value: function* () { yield 1; yield 3; } });
  expect(customIterator).not.toEqual(Buffer.from([1, 2]));
});

test('finished helper bytes affect the setup fingerprint', async () => {
  const f = await fastRelease('0.1.21'), path = join(f.root, 'packages/herdr/assets/pane/actions.js');
  const first = await f.parts.preflight(f.request);
  await writeFile(path, Buffer.concat([await readFile(path), Buffer.from('\n// changed helper\n')]));
  const changed = await f.parts.preflight(f.request);
  expect(changed.fingerprint).not.toBe(first.fingerprint);
});

test('rejects different bytes offered for the same staged path', async () => {
  const f = await releaseFixture('0.1.21', { startCores: false, localOnly: true });
  const exec = vi.mocked(execFileSync);
  const fallback = exec.getMockImplementation()!;
  onTestFinished(() => { exec.mockReset(); });
  exec.mockImplementation((...args) =>
    args[0] === f.request.config.app.binary && Array.isArray(args[1]) && args[1][0] === '--version'
      ? 'herdr-app 0.1.21\n' : fallback(...args));
  const shared = join(f.root, 'packages/herdr/assets/agents/shared');
  await mkdir(shared);
  await writeFile(join(shared, 'feed.js'), 'export const alternate = true;\n');
  const context = { ...f.context, modProps: [...f.context.modProps, ...['picker', 'toast', 'agent-machine-menu'].map(name => ({ directory: join(f.h.directories.app, 'mods', `spider-${name}`), props: { ...f.context.modProps[0]!.props, modId: `spider-${name}` } }))] };
  const path = join(f.h.directories.app, 'mods/spider-agents/shared/feed.js');
  await expect(f.parts.stageLook(f.request, context, 'export')).rejects.toMatchObject({ code: 'duplicate-install-path', message: expect.stringContaining(path) });
});

for (const version of ['0.1.21'] as const) {
  test(`${version} publishes complete mods before the layout can reference them`, async () => {
    const f = await fastRelease(version), mods = join(f.h.directories.app, 'mods');
    const layout = join(f.h.directories.app, 'layouts/Spider.json');
    const incomplete: string[] = [], published: string[] = [];
    const inspect = async (directory: string) => {
      const files = await readdir(directory).catch((): string[] => []);
      if (!files.includes('mod.json') || !files.includes('main.js')) { incomplete.push(basename(directory)); return; }
      const source = (await readFile(join(directory, 'main.js'), 'utf8')).replace(/^\s*\/\/[^\n]*$/gm, '');
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]/g))
        if (!await stat(resolve(directory, match[1]!)).then(info => info.isFile(), () => false)) incomplete.push(`${basename(directory)} imports ${match[1]}`);
    };
    for (const name of ['mkdir', 'rename', 'link'] as const) {
      const original = realFs[name] as (...args: any[]) => Promise<any>;
      vi.mocked(fs[name]).mockImplementation((async (...args: any[]) => {
        const result = await original(...args), destination = String(name === 'mkdir' ? args[0] : args[1]);
        if (dirname(destination) === mods && basename(destination).startsWith('spider-')) { published.push(basename(destination)); await inspect(destination); }
        if (destination === layout) for (const mod of ['spider-pane', 'spider-tabs', 'spider-menu', 'spider-new-menu']) await inspect(join(mods, mod));
        return result;
      }) as never);
    }
    const writes = (await setupHerdr(f.request, f.parts)).writes;
    const entries = writes.filter(path => /^spider-[^/]+\/main\.js$/.test(relative(mods, path)));
    expect(entries.length).toBeGreaterThan(5);
    expect(incomplete).toEqual([]);
    const agentMenu = join(mods, 'spider-agent-machine-menu'), agentMenuFeed = join(agentMenu, 'shared/feed.js');
    expect(writes.filter(path => path === agentMenuFeed)).toEqual([agentMenuFeed]);
    expect(await readFile(join(agentMenu, 'roam-actions.js'), 'utf8')).toContain("from './shared/feed.js'");
    expect(await readFile(agentMenuFeed, 'utf8')).toBe(await readFile(join(f.root, 'packages/herdr/assets/shared/feed.js'), 'utf8'));
    expect(published.sort()).toEqual(entries.map(entry => basename(dirname(entry))).sort());
    for (const entry of entries) {
      expect(writes).toContain(join(dirname(entry), 'mod.json'));
      const source = (await readFile(entry, 'utf8')).replace(/^\s*\/\/[^\n]*$/gm, '');
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.[^'"]+)['"]/g)) expect(writes).toContain(resolve(dirname(entry), match[1]!));
    }
  });

  test(`${version} production staging includes the finished mods with its picker and keys`, async () => {
    const f = await fastRelease(version);
    const preflight = await f.parts.preflight(f.request);
    const context = { ...f.context, modProps: preflight.mods.map(copy => ({ directory: copy.directory, props: { ...f.context.modProps[0]!.props, modId: basename(copy.directory) } })) };
    const files = await f.parts.stageLook(f.request, context, 'export');
    expect(await f.parts.stageLook(f.request, context, 'export')).toEqual(files);
    for (const mod of ['agents', 'spaces', 'pane', 'tabs', 'chrome', 'menu', 'new-menu']) {
      const body = files.find(file => file.path === join(f.h.directories.app, 'mods', `spider-${mod}`, 'main.js'))?.bytes;
      expect(body).toEqual(await readFile(join(f.root, 'packages/herdr/assets/mods', `spider-${mod}`, 'main.js')));
    }
    const agents = files.find(file => file.path.endsWith('/spider-agents/main.js'))!.bytes.toString('utf8');
    expect(agents).toContain('spider-look:a-notification-import');
    expect(agents).toContain('this.spiderNotificationSound ??= createNotificationSound(');
    const keyFile = (await f.parts.installFiles(f.request, context)).find(file => file.path.endsWith('/keys.json'))!;
    for (const key of ['cmd-t', 'cmd-d', 'cmd-shift-d']) expect(keyFile.keys?.global).not.toHaveProperty(key);
    expect(keyFile.keys?.['layout:Spider']?.['cmd-shift-w']).toBe('spider-pane.close');
    for (const name of ['spider-machine-picker', 'spider-machine-picker-right', 'spider-machine-picker-down']) {
      for (const file of ['main.js', 'picker.js', 'mod.json', 'config.json']) expect(files.some(entry => entry.path === join(f.h.directories.app, 'mods', name, file))).toBe(true);
    }
  });
}
