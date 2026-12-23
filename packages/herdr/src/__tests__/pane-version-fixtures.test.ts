// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { readAppPaneCapabilities } from '../panes/capabilities.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
for (const version of ['0.1.13', '0.1.16'] as const) describe(`pane capabilities ${version}`, () => {
  test('both fixtures include source digests and NOTICE', () => {
    const file = (name: string) => readFileSync(new URL(`./fixtures/herdr-${version}/${name}`, import.meta.url), 'utf8');
    const manifest = JSON.parse(file('manifest.json'));
    expect(manifest.version).toBe(1);
    expect(manifest.upstreamVersion).toBe(version);
    expect(manifest.source).toMatch(/Herdr/);
    expect(manifest.sources).toEqual(JSON.parse(file('source-hashes.json')));
    for (const [name, sha] of Object.entries(manifest.sources)) expect(digest(file(name))).toBe(sha);
    expect(file('NOTICE')).toContain('Licensed under the Apache License, Version 2.0.');
    expect(manifest.noticeSha256).toBe(digest(file('NOTICE')));
    expect(manifest.apiSha256).toBe(digest(file('herdr.d.ts')));
    expect(file('herdr.d.ts')).toContain('export function panes(');
    expect(manifest.commandsSha256).toBe(digest(file('commands.json')));
    expect(manifest.commandDigest).toBe(digest(JSON.stringify(JSON.parse(file('commands.json')))));
    expect(JSON.stringify(manifest)).not.toMatch(/\/Users\/|\/Applications\/|\.invalid\/t/);
  });

  test('isolated structured commands determine capabilities without admitting a version', () => {
    const commands = JSON.parse(readFileSync(new URL(`./fixtures/herdr-${version}/commands.json`, import.meta.url), 'utf8'));
    expect(readAppPaneCapabilities(commands)).toMatchObject({ backgroundTabCreation: version === '0.1.16', explicitTargetSwap: version === '0.1.16', noFocusConversion: false });
    expect(readAppPaneCapabilities({ ...commands, version: '0.1.12' })).toEqual(readAppPaneCapabilities(commands));
    const changed = structuredClone(commands);
    const tab = changed.commands.find((command: { name: string }) => command.name === 'tab.new');
    tab.args = tab.args.filter((arg: { name: string }) => arg.name !== 'focus');
    expect(readAppPaneCapabilities(changed).backgroundTabCreation).toBe(false);
  });
});
