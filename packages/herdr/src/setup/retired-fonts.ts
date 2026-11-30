// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { HerdrConfig } from '../contracts.js';
import { HerdrError } from '../client/parse.js';
import { snapshot, type SetupJournal } from './backup.js';
import type { InstallFile } from './installer.js';

const retiredNames = ['GoogleSansFlex.ttf', 'GlassLabel-Bold.ttf', 'GoogleSansFlex-OFL.txt', 'GoogleSansFlex-TRADEMARKS.md'];
export const retiredFontPaths = (home: string): string[] => retiredNames.map(name => join(home, 'fonts', name));

export async function retiredFonts(home: string, journal: SetupJournal, replaceChanged = false, fonts?: HerdrConfig['fonts'], pending: ReadonlyMap<string, string | null> = new Map(), planOnly = false, warn?: (message: string) => void): Promise<InstallFile[]> {
  const canonical = async (path: string) => realpath(path).catch(error => { if (error.code === 'ENOENT') return resolve(path); throw error; });
  const sources = new Set(await Promise.all(Object.values(fonts ?? {}).flatMap(font => [font.path, font.license]).map(canonical)));
  const files: InstallFile[] = [], skipped: string[] = [];
  for (const path of retiredFontPaths(home)) {
    const current = await snapshot(path);
    if (!current.bytes) continue;
    const prior = journal.entries.find(entry => entry.path === path && !entry.managed);
    if (!prior || prior.after === null && journal.verified) { skipped.push(path); continue; }
    if (sources.has(await canonical(path))) throw new HerdrError('retired-font-in-use', `Custom fonts still use ${path}. Move the font and notice to your own files and update the configuration before rerunning setup.`);
    const matches = prior.after === current.hash || !journal.verified && prior.after === null && (prior.before === current.hash || pending.get(path) === current.hash);
    const refusal = !matches && !replaceChanged ? { code: 'managed-artifact-changed', message: `Managed file changed: ${path}. Rerun with --replace-changed to back up your edits before removing it.` } : undefined;
    if (refusal && !planOnly) throw new HerdrError(refusal.code, refusal.message);
    files.push({ path, bytes: current.bytes, expected: current.hash, mode: current.mode, ...(matches || refusal ? {} : { replaceBaseline: true }), ...(refusal ? { refusal } : {}) });
  }
  if (skipped.length) warn?.(`Skipped user-owned retired font files: ${skipped.join(', ')}`);
  return files;
}
