import { createServer } from 'vite';

const vite = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, watch: null }, ssr: { noExternal: [/^@spider\//] } });
try {
  const { runDeploySite } = await vite.ssrLoadModule('/packages/roam/src/deploy-min-site.ts');
  await runDeploySite(JSON.parse(process.argv[2]), 'convert', 'first');
} finally { await vite.close(); }
