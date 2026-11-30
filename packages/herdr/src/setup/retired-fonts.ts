// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { HerdrConfig } from '../contracts.js';
import { HerdrError } from '../client/parse.js';
import { snapshot, type SetupJournal } from './backup.js';
import type { InstallFile } from './installer.js';

const retiredNames = ['GoogleSansFlex.ttf', 'GlassLabel-Bold.ttf', 'GoogleSansFlex-OFL.txt', 'GoogleSansFlex-TRADEMARKS.md'];

export async function retiredFonts(home: string, journal: SetupJournal, replaceChanged = false, fonts?: HerdrConfig['fonts']): Promise<InstallFile[]> {
  const canonical = async (path: string) => realpath(path).catch(error => { if (error.code === 'ENOENT') return resolve(path); throw error; });
  const sources = new Set(await Promise.all(Object.values(fonts ?? {}).flatMap(font => [font.path, font.license]).map(canonical)));
  const files: InstallFile[] = [];
  for (const name of retiredNames) {
    const path = join(home, 'fonts', name), current = await snapshot(path);
    if (!current.bytes) continue;
    if (sources.has(await canonical(path))) throw new HerdrError('retired-font-in-use', `Custom fonts still use ${path}. Move the font and notice to your own files and update the configuration before rerunning setup.`);
    const prior = journal.entries.find(entry => entry.path === path && !entry.managed);
    if (!prior) throw new HerdrError('unowned-clone-collision', `Cannot retire unowned ${path}. Move it elsewhere before rerunning setup.`);
    const matches = prior.after === current.hash || !journal.verified && prior.after === null && prior.before === current.hash;
    if (!matches && !replaceChanged) throw new HerdrError('managed-artifact-changed', `Managed file changed: ${path}. Rerun with --replace-changed to back up your edits before removing it.`);
    files.push({ path, bytes: current.bytes, expected: current.hash, mode: current.mode, replaceBaseline: true });
  }
  return files;
}
