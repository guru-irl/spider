// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Setup and doctor use the same self-contained Reports mod. */
export async function planReportModFiles(assets: string, appHome: string): Promise<{ path: string; bytes: Buffer }[]> {
  const directory = join(appHome, 'mods/spider-reports');
  const sources = {
    'main.js': 'mods/spider-reports/main.js',
    'backend.js': 'mods/spider-reports/backend.js',
    'mod.json': 'mods/spider-reports/mod.json',
    'data.js': 'mods/spider-panel/data.js',
    'shared/look.js': 'shared/look.js',
    'shared/italic.js': 'shared/italic.js',
  };
  return Promise.all(Object.entries(sources).map(async ([name, source]) => ({
    path: join(directory, name), bytes: await readFile(join(assets, source)),
  })));
}
