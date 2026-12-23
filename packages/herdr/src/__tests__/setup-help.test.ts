// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runHerdrCli } from '../setup/cli.js';

test('CLI help marks doctor and rollback configuration paths optional', async () => {
  let output = '';
  expect(await runHerdrCli(['--help'], {
    request: async () => { throw new Error('Help must not read configuration'); },
    setupParts: async () => { throw new Error('Help must not compose setup'); },
    doctorParts: async () => { throw new Error('Help must not compose doctor'); },
    stdout: text => output += text,
    stderr: text => { throw new Error(text); },
  })).toBe(0);
  expect(output).toContain('doctor [--config <absolute-user-file>]');
  expect(output).toContain('rollback [--undo-upgrade [--replace-changed]] [--config <absolute-user-file>]');
});

test('commands called by shipped mods remain in the CLI list', async () => {
  const commands = new Set<string>();
  async function collect(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await collect(path);
      else if (entry.name.endsWith('.js')) {
        const source = await readFile(path, 'utf8');
        for (const match of source.matchAll(/\bcliPath\s*,\s*['"]([a-z-]+)['"]/g)) commands.add(match[1]);
      }
    }
  }
  await collect(resolve('packages/herdr/assets/mods'));
  await collect(resolve('packages/herdr/assets/shared'));
  expect(commands).toContain('machines');
  let help = '';
  expect(await runHerdrCli(['--help'], {
    stdout: text => help += text, stderr: () => {},
    request: async () => { throw new Error('unexpected request'); },
    setupParts: async () => { throw new Error('unexpected setup'); },
    doctorParts: async () => { throw new Error('unexpected doctor'); },
  })).toBe(0);
  const listed = new Set([...help.matchAll(/^  ([a-z-]+)(?:\s|$)/gm)].map(match => match[1]));
  expect([...commands].filter(command => !listed.has(command))).toEqual([]);
});

test('an unknown command returns usage without opening configuration', async () => {
  let error = '';
  expect(await runHerdrCli(['not-a-command'], {
    stdout: () => {}, stderr: text => { error += text; },
    request: async () => { throw new Error('unexpected request'); },
    setupParts: async () => { throw new Error('unexpected setup'); },
    doctorParts: async () => { throw new Error('unexpected doctor'); },
  })).toBe(2);
  expect(error).toContain('usage:');
});

test('Herdr NOTICE names the published spider package root licence', async () => {
  const notice = await readFile(resolve('packages/herdr/assets/look/NOTICE'), 'utf8');
  expect(notice).toContain('The complete licence is shipped at licenses/herdr-apache-2.0.txt at the root of the spider package.');
  const manifest = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
  expect(manifest.files).toContain('licenses/herdr-apache-2.0.txt');
  expect(await readFile(resolve('licenses/herdr-apache-2.0.txt'), 'utf8')).toContain('Copyright [yyyy] [name of copyright owner]');
});
