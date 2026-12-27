// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SpacesALookVersion } from '@spider/herdr/look/layout';
import { SPACE_ICON_CATALOG } from '../../../herdr/assets/space-icons/catalog.js';
import { fixture, type FixtureOptions, type SetupFixture } from './herdr-setup-fixture.js';

// Keep actual app subprocess calls. Static reads need no Node startup, while
// selections still use the same fake that writes settings and checks backups.
// A null version leaves version queries to tests that change the fake's reply.
// The static case answers --version, ls and commands before the fake's script
// runs, so a test that edits those replies in the script must use fixture().
export async function useStaticSetupApp(f: SetupFixture, version: '0.1.12' | SpacesALookVersion | null = '0.1.21'): Promise<SetupFixture> {
  const binary = f.request.config.app.binary;
  const wrapper = await readFile(binary, 'utf8');
  const shebang = '#!/bin/sh\n';
  if (!wrapper.startsWith(shebang)) throw new Error('Expected the setup fixture app wrapper');
  const versionReply = version === null ? '' : `  --version) printf '%s\\n' 'herdr-app ${version}'; exit 0 ;;\n`;
  await writeFile(binary, `${shebang}case "$1" in\n${versionReply}  ls|commands) printf '%s\\n' '{"spaces":[]}'; exit 0 ;;\nesac\n${wrapper.slice(shebang.length)}`);
  return f;
}

export async function focusedSetupFixture(options: FixtureOptions = { coreTransport: 'socket', localOnly: true }, requireAppBackup = false): Promise<SetupFixture> {
  const f = await fixture('fake', requireAppBackup, options);
  // These scenarios do not exercise the 200-icon catalog. Keep real icons and
  // matching catalogs; the full-package installation test still checks every icon.
  const assets = join(f.root, 'packages/herdr/assets');
  const names = new Set(['terminal', 'rocket', 'search']);
  const catalog = SPACE_ICON_CATALOG.filter(icon => names.has(icon.id));
  if (catalog.length !== names.size) throw new Error('Focused icon fixtures are missing');
  const iconRoot = join(assets, 'space-icons');
  const lookPath = join(assets, 'shared/look.js');
  const look = await readFile(lookPath, 'utf8');
  const updated = look.replace(/(\/\/ BEGIN generated space icon IDs\n)[\s\S]*?(\/\/ END generated space icon IDs)/,
    `$1export const SPACE_ICON_IDS = new Set(${JSON.stringify(catalog.map(icon => icon.id))});\n$2`);
  if (updated === look) throw new Error('Space icon ID section is missing');
  const results = await Promise.allSettled([
    ...((await readdir(join(iconRoot, 'icons'))).filter(name => name.endsWith('.svg') && !names.has(name.slice(0, -4)))
      .map(name => unlink(join(iconRoot, 'icons', name)))),
    writeFile(join(iconRoot, 'catalog.js'), `export const SPACE_ICON_CATALOG = ${JSON.stringify(catalog)};\nexport const SPACE_ICON_IDS = new Set(SPACE_ICON_CATALOG.map(({ id }) => id));\n`),
    writeFile(lookPath, updated),
  ]);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return useStaticSetupApp(f);
}
