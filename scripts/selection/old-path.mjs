// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { rootTest, safePath } from './manifest.mjs';

export function readOldPathTests() {
  const { files } = JSON.parse(readFileSync(new URL('./old-path-tests.json', import.meta.url), 'utf8'));
  if (!Array.isArray(files) || !files.length || files.some(file => !safePath(file) || !rootTest.test(file))
      || new Set(files).size !== files.length) throw new Error('Invalid old-path test list');
  return new Set(files);
}

export function splitOldPathTests(files, oldPath) {
  const ordinary = [], serial = [];
  for (const file of files) (oldPath.has(file) ? serial : ordinary).push(file);
  return { ordinary, serial };
}
