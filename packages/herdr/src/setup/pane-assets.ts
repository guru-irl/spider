// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { absolutePath, HerdrError } from '../client/parse.js';
import { snapshot } from './backup.js';
import { shellQuote } from '../sessions/resume.js';

export const PANE_ENTRY_MODS = ['spider-machine-picker', 'spider-machine-picker-right', 'spider-machine-picker-down', 'spider-agent-machine-menu', 'spider-pane-waiting'] as const;

export async function planPaneModFiles(input: { appHome: string; nodePath: string; cliPath: string; roamCliPath: string; fonts: unknown; inspection?: boolean }): Promise<{ path: string; bytes: Buffer; mode: number }[]> {
  for (const path of [input.appHome, input.nodePath, input.cliPath, input.roamCliPath]) absolutePath(path);
  const files: { path: string; bytes: Buffer; mode: number }[] = [];
  for (const name of ['spider-machine-picker', 'spider-machine-picker-right', 'spider-machine-picker-down', 'spider-agent-machine-menu']) {
    const path = join(input.appHome, 'mods', name, 'config.json'), current = await snapshot(path);
    if (!input.inspection && current.bytes !== null && current.mode !== 0o600) throw new HerdrError('picker-config-insecure', `Picker configuration must be private: ${path}. Run chmod 600 ${shellQuote(path)}, then retry.`);
    const config = name === 'spider-agent-machine-menu'
      ? { version: 1, nodePath: input.nodePath, roamCliPath: input.roamCliPath, fonts: input.fonts }
      : { version: 1, nodePath: input.nodePath, cliPath: input.cliPath, checkMode: false, fonts: input.fonts };
    files.push({ path, mode: 0o600, bytes: Buffer.from(JSON.stringify(config, null, 2) + '\n') });
  }
  return files;
}
