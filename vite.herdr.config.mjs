// SPDX-License-Identifier: MIT
import { defineConfig } from 'vite';
import { builtinModules } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { captureBuildId, formatBuildId, pruneOrphanChunksPlugin } from './scripts/build-id.mjs';

const entries = {
  cli: 'packages/herdr/src/bin/cli.ts',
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
    plugins: [pruneOrphanChunksPlugin()],
    ssr: { target: 'node', noExternal: true },
    build: {
      target: 'node22', outDir: 'dist/herdr', emptyOutDir: mode === 'cli',
      minify: false, sourcemap: false, ssr: entry,
      rollupOptions: {
        external: (id, importer) => builtins.has(id) || !(mode === 'cli' && id === '@earendil-works/pi-tui' && importer?.endsWith('/packages/herdr/src/shortcuts/register.ts')) &&
          peers.some(peer => id === peer || id.startsWith(`${peer}/`)),
        // These CLI-only unused exports otherwise pull UI initialization and
        // schemas into short commands. The key matcher is bundled for doctor.
        treeshake: { moduleSideEffects: id => mode !== 'cli' || (
          id !== 'typebox/value' && id !== '@earendil-works/pi-tui' && !id.includes('/node_modules/@earendil-works/pi-tui/') && ![
            '/packages/host/src/compaction/legacy.ts', '/packages/subagents/src/durable-adoption.ts',
            '/packages/subagents/src/schemas.ts', '/packages/ui/src/components/hinge.ts',
            '/packages/ui/src/components/intro-web.ts', '/packages/ui/src/components/intro-updates.ts',
          ].some(file => id.endsWith(file))
        ) },
        output: {
          format: 'es', entryFileNames: `${mode}.mjs`, codeSplitting: false,
          banner: `/*! SPDX-License-Identifier: MIT — Herdr runtime. See NOTICE.md. SPIDER_HERDR_RUNTIME_ENTRY=${mode === 'remote-runtime'} SPIDER_PANE_ENDPOINT_ENTRY=${mode === 'pane-endpoint'}${buildMarker ? ` ${buildMarker}` : ''} */`,
        },
      },
    },
  };
});
