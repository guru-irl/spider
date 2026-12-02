// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { writeScript } from '../pi.js';

let readDuringWrite: (() => void) | undefined;
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile: typeof fs.writeFile = async (path, data, options) => {
    if (!readDuringWrite || typeof path !== 'string' || typeof data !== 'string') {
      return fs.writeFile(path, data, options);
    }
    // Force the scripted provider's read between two writes, without sleeps.
    await fs.writeFile(path, data.slice(0, 8192), options);
    readDuringWrite();
    await fs.appendFile(path, data.slice(8192));
  };
  return { ...fs, writeFile };
});

test('provider reads a complete script while its replacement is being written', async () => {
  const root = await mkdtemp(join(tmpdir(), 'script-publication-'));
  const path = join(root, 'script.json');
  const previous = { story: 'R11', scripts: { ready: [{ steps: [{ text: 'ready' }] }] } };
  const next = { ...previous, scripts: { ...previous.scripts, cancel: [{ steps: [{ text: 'x'.repeat(10_000) }] }] } };
  try {
    await writeScript(path, previous);
    let observed: string | undefined;
    readDuringWrite = () => { observed = readFileSync(path, 'utf8'); };
    await writeScript(path, next);
    expect(JSON.parse(observed!)).toEqual(previous);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(next);
  } finally {
    readDuringWrite = undefined;
    await rm(root, { recursive: true, force: true });
  }
});
