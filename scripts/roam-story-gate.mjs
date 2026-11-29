// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { changedBetween, git } from './selection/select.mjs';

const patterns = JSON.parse(readFileSync(new URL('../packages/herdr/e2e/controls/roam-story-gate.json', import.meta.url), 'utf8'));
const root = process.cwd();
const base = git(root, 'rev-parse', '--verify', 'HEAD^1').trim();
const changes = changedBetween(root, base, 'HEAD');
process.stdout.write(`${changes.some(({ file }) => patterns.some(pattern => matchesGlob(file, pattern)))}\n`);
