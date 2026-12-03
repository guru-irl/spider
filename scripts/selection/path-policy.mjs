// SPDX-License-Identifier: MIT
import { matchesGlob } from 'node:path';

export const selectionInfrastructurePaths = [
  'scripts/selection/**', '.github/workflows/**', 'scripts/test-resources.json', 'scripts/test-shards.ts',
];

export const matches = (file, patterns, match = matchesGlob) => patterns.reduce((included, pattern) => {
  const excluded = pattern.startsWith('!');
  return match(file, excluded ? pattern.slice(1) : pattern) ? !excluded : included;
}, false);

const literalTree = /^([a-zA-Z0-9._/-]+\/)\*\*$/;

// A named subtree includes every file under it, even dotfiles that the glob would skip.
export const matchesPathPolicy = (file, patterns) => matches(file, patterns, (name, pattern) => {
  const prefix = literalTree.exec(pattern)?.[1];
  return prefix ? name.startsWith(prefix) : matchesGlob(name, pattern);
});
