// SPDX-License-Identifier: MIT
import { defineConfig } from 'vite';
import { builtinModules } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { captureBuildId, formatBuildId, pruneOrphanChunksPlugin } from './scripts/build-id.mjs';
import { archiveMaps, sourcemap } from './scripts/selection/build-maps.mjs';

const entries = {
  cli: 'packages/herdr/src/bin/cli.ts',
  'deploy-cut-screen': 'packages/host/src/roam/deploy-cut-main.ts',
  'pane-endpoint': 'packages/host/src/herdr/bin/pane-endpoint-main.ts',
  'feed-reader': 'packages/host/src/herdr/bin/feed-reader.ts',
  viewer: 'packages/herdr/src/bin/viewer.ts',
  'viewer-pi': 'packages/herdr/src/viewers/pi-main.ts',
  'remote-runtime': 'packages/herdr/src/remote/runtime-entry.ts',
  'subagent-supervisor': 'packages/subagents/src/supervisor-main.ts',
};
const peers = [
  'better-sqlite3', 'sqlite-vec', 'onnxruntime-node', 'onnxruntime-web', 'fastembed',
  '@huggingface/transformers', '@xenova/transformers', 'turndown',
  '@earendil-works/pi-ai', '@earendil-works/pi-agent-core', '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-tui', 'typebox',
];
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
export default defineConfig(({ mode }) => {
  const entry = entries[mode];
  if (!entry) throw new Error(`Unknown Herdr build entry: ${mode}`);
  const buildMarker = mode === 'feed-reader' ? formatBuildId(captureBuildId({
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    version: process.env.SPIDER_RELEASE_VERSION ?? JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version,
  })) : null;
  return {
    define: buildMarker ? { __SPIDER_FEED_READER_BUILD__: JSON.stringify(buildMarker) } : {},
    plugins: [pruneOrphanChunksPlugin(), ...archiveMaps('herdr')],
    ssr: { target: 'node', noExternal: true },
    build: {
      target: 'node22', outDir: 'dist/herdr', emptyOutDir: mode === 'cli',
      minify: false, sourcemap, ssr: entry,
      rollupOptions: {
        external: id => builtins.has(id) || peers.some(peer => id === peer || id.startsWith(`${peer}/`)),
        // These doctor-only modules have no required import side effects. Without this,
        // their unused exports pull heavy dependencies into every short CLI command.
        treeshake: { moduleSideEffects: id => mode !== 'cli' || !['/packages/host/src/compaction/legacy.ts', '/packages/subagents/src/durable-adoption.ts', '/packages/subagents/src/schemas.ts'].some(file => id.endsWith(file)) },
        output: {
          format: 'es', entryFileNames: `${mode}.mjs`, codeSplitting: false,
          banner: `/*! SPDX-License-Identifier: MIT — Herdr runtime. See NOTICE.md. SPIDER_HERDR_RUNTIME_ENTRY=${mode === 'remote-runtime'} SPIDER_PANE_ENDPOINT_ENTRY=${mode === 'pane-endpoint'}${buildMarker ? ` ${buildMarker}` : ''} */`,
        },
      },
    },
  };
});
