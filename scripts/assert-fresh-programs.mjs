// Exercise the actual built entries, not the checkout's module resolution.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function isolatedDirectory() {
  // TMPDIR may be inside the checkout, where Node would find development peers.
  for (const base of [tmpdir(), dirname(source)]) {
    let root;
    try {
      root = mkdtempSync(join(base, 'spider-fresh-'));
      const probe = createRequire(join(root, 'probe.cjs'));
      const found = ['typebox', '@earendil-works/pi-tui', '@earendil-works/pi-coding-agent'].some(name => {
        try { probe.resolve(name); return true; } catch (error) { return error.code !== 'MODULE_NOT_FOUND'; }
      });
      if (!found) return root;
    } catch { /* Try the next writable location. */ }
    if (root) rmSync(root, { recursive: true, force: true });
  }
  throw new Error('Cannot create a fresh package fixture outside Pi module resolution');
}

function awaitMarker(file, args, marker, options) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [file, ...args], { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', found = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 10000);
    const observe = chunk => {
      output += chunk.toString();
      if (!found && output.includes(marker)) { found = true; child.kill('SIGTERM'); }
    };
    child.stdout.on('data', observe); child.stderr.on('data', observe);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', () => {
      clearTimeout(timer);
      if (found) resolvePromise(); else reject(new Error(`${file} did not start: ${output.slice(-1500)}`));
    });
  });
}

export async function assertFreshPrograms(packageRoot) {
  const root = isolatedDirectory();
  try {
    cpSync(join(packageRoot, 'dist'), join(root, 'dist'), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    // These are Spider's runtime dependencies, not Pi's peers. Resolve their
    // real installations so native binaries and transitive dependencies work.
    const dependencies = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).dependencies ?? {};
    for (const name of Object.keys(dependencies)) {
      if (name === 'typebox' || name.startsWith('@earendil-works/pi-')) throw new Error(`Fresh fixture must not have a Pi peer: ${name}`);
      const path = join(source, 'node_modules', name), destination = join(root, 'node_modules', name);
      if (!existsSync(path)) throw new Error(`Missing installed dependency ${name}`);
      mkdirSync(dirname(destination), { recursive: true });
      symlinkSync(path, destination, 'junction');
    }
    const env = { PATH: process.env.PATH ?? '', HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      PI_CODING_AGENT_DIR: join(root, 'pi'), SPIDER_GLOBAL_ROOT: join(root, 'global') };
    const options = { cwd: root, env, encoding: 'utf8', timeout: 10000, input: '{}' };
    const run = (file, args, status, expected) => {
      const result = spawnSync(process.execPath, [join(root, 'dist', file), ...args], options);
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      if (result.error || result.status !== status || !output.includes(expected))
        throw new Error(`${file} failed to load: ${result.error ?? output.slice(-1500)}`);
    };
    run('herdr/cli.mjs', ['--help'], 0, 'usage:');
    run('herdr/subagent-supervisor.mjs', [], 1, 'A subagent supervisor request file is required.');
    run('herdr/pane-endpoint.mjs', [], 1, 'invalid-pane-command');
    run('herdr/feed-reader.mjs', [], 1, 'Feed reader requires an absolute root.');
    run('herdr/remote-runtime.mjs', [], 127, 'A runtime request file is required');
    run('herdr/viewer.mjs', ['--help'], 0, 'usage: viewer');
    // cli loads cli-main; this second invocation loads intercom-helper.
    run('roam/cli.mjs', ['--help'], 0, 'Usage:');
    run('roam/cli.mjs', ['--global-root', join(root, 'global'), 'roam', 'intercom', 'exchange'], 0, 'invalid-request');
    run('roam/supervisor.mjs', ['--help'], 0, 'Usage:');
    await awaitMarker(join(root, 'dist/intercom/broker.mjs'), [], 'Intercom broker started', { cwd: root, env });

    const viewer = join(root, 'dist/herdr/viewer.mjs');
    await awaitMarker(viewer, ['--feed-root', root, '--session', 'fixture', '--run', 'fixture', '--pi-root', join(root, 'missing')], 'Using the text view.', { cwd: root, env });

    // The viewer must resolve its renderer from the separately installed host
    // Pi. The wrapper's marker runs only after viewer-pi and its imports load.
    const piRoot = resolve(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), '..');
    const viewerPi = pathToFileURL(join(root, 'dist/herdr/viewer-pi.mjs')).href;
    const wrapper = `export { startPiViewer } from ${JSON.stringify(viewerPi)}; process.stdout.write('fresh-viewer-pi-loaded\\n');`;
    const hook = join(root, 'viewer-hook.mjs');
    writeFileSync(hook, `import { registerHooks } from 'node:module';\nregisterHooks({resolve(s,c,n){if(s===${JSON.stringify(viewerPi)} && c.parentURL?.endsWith('/viewer.mjs')) return {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(wrapper))},shortCircuit:true};return n(s,c);}});\n`);
    await awaitMarker('--import', [hook, viewer, '--feed-root', root, '--session', 'fixture', '--run', 'fixture', '--pi-root', piRoot], 'fresh-viewer-pi-loaded', { cwd: root, env });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
