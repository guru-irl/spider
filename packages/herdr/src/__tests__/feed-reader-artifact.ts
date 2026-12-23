// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { resolve } from 'node:path';
import { build } from 'vite';

let artifact: Promise<string> | undefined;
export function buildFeedReaderArtifact(): Promise<string> {
  return artifact ??= (async () => {
    const built = await build({ configFile: resolve('vite.herdr.config.mjs'), mode: 'feed-reader', logLevel: 'error',
      build: { write: false, emptyOutDir: false } });
    for (const output of Array.isArray(built) ? built : [built]) {
      if (!('output' in output)) throw new Error('Feed reader build returned no output');
      const entry = output.output.find(chunk => chunk.type === 'chunk' && chunk.isEntry);
      if (entry?.type === 'chunk') return entry.code;
    }
    throw new Error('Feed reader build returned no entry');
  })();
}
