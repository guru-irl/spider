import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { createServer } from 'vite';

const site = JSON.parse(process.argv[2]), point = process.env.USAGE_TEST_KILL;
const die = () => process.kill(process.pid, 'SIGKILL');
if (point) {
  const rename = fs.renameSync, copy = fs.copyFileSync, rm = fs.rmSync, access = fs.accessSync;
  fs.renameSync = (from, to) => {
    if (point === 'before-backup' && String(to) === join(site.dir, 'backup/usage')) die();
    const result = rename(from, to);
    if (point === 'after-backup' && String(to) === join(site.dir, 'backup/usage') ||
        point === 'after-swap' && String(to) === join(site.root, 'usage.db')) die();
    return result;
  };
  fs.copyFileSync = (from, to, flags) => {
    const result = copy(from, to, flags);
    if (point === 'after-copy' && String(from) === join(site.dir, 'backup/usage/usage.db')) die();
    return result;
  };
  const spawn = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    const result = spawn(command, args, options);
    if (point === 'after-copy' && command === '/bin/cp' && args[1] === join(site.dir, 'backup/usage/usage.db')) die();
    return result;
  };
  fs.accessSync = (path, mode) => {
    const result = access(path, mode);
    if (point === 'before-live-checkpoint' && String(path) === join(site.root, 'usage.db')) die();
    return result;
  };
  fs.rmSync = (path, options) => {
    if (point === 'before-sidecars' && String(path) === join(site.root, 'usage.db-wal')) die();
    const result = rm(path, options);
    if (point === 'after-wal' && String(path) === join(site.root, 'usage.db-wal') ||
        point === 'after-sidecars' && String(path) === join(site.root, 'usage.db-shm')) die();
    return result;
  };
  syncBuiltinESMExports();
}
const vite = await createServer({ configFile: false, appType: 'custom', logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, watch: null }, ssr: { noExternal: [/^@spider\//] } });
try {
  const { runDeploySite } = await vite.ssrLoadModule('/packages/roam/src/deploy-min-site.ts');
  await runDeploySite(site, process.argv[3] ?? 'convert', 'first');
} finally { await vite.close(); }
