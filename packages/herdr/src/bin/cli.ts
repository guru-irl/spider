import { fileURLToPath } from 'node:url';
import { resolve, dirname, join, delimiter } from 'node:path';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { findPiPackageRootFromEntry } from '../../../subagents/src/pi-spawn.js';
import { bundleDirectoryOf, piPackageRoot, resolvePiFrom } from '../viewers/pi-loader.js';
import { runHerdrCli } from '../setup/cli.js';
import { createProductionHerdrCliPorts } from '../../../host/src/herdr/ports.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), import.meta.url.includes('/packages/herdr/src/bin/') ? '../../../..' : '../..');
const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) process.exit(await runHerdrCli(argv));
if (['setup', 'rollback', 'doctor'].includes(argv[0])) {
  let piRoot = piPackageRoot(), executable: string | undefined;
  if (!piRoot) {
    executable = (process.env.PATH ?? '').split(delimiter).map(dir => resolve(dir || '.', 'pi')).find(path => {
      try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
    });
    if (executable) {
      try { piRoot = findPiPackageRootFromEntry(realpathSync(executable)) ?? null; } catch { /* It may be a wrapper. */ }
      if (!piRoot) {
        // Ask a wrapper for the entry it actually runs, without starting Pi itself.
        const probe = 'process.stdout.write("\\nspider-pi-entry:"+JSON.stringify(process.argv[1])+"\\n");process.exit(0)';
        const result = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000,
          env: { ...process.env, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(probe)}` } });
        try {
          const entry = JSON.parse(/\nspider-pi-entry:(.+)\n/.exec(result.stdout ?? '')?.[1] ?? 'null');
          if (typeof entry === 'string') piRoot = findPiPackageRootFromEntry(realpathSync(entry)) ?? null;
        } catch { /* This wrapper does not expose a Pi entry. */ }
      }
    }
  }
  if (piRoot) resolvePiFrom(piRoot, bundleDirectoryOf(import.meta.url));
  else {
    const cause = executable ? `Cannot resolve Pi from the wrapper at ${executable}.` : 'Cannot find Pi on PATH.';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@earendil-works/pi-coding-agent') throw new Error(cause);
      return next(specifier, context);
    } });
  }
}
const ports = createProductionHerdrCliPorts(root);
if (argv[0] === 'machines' && ports.machines) ports.machines.deadline = Date.now() - process.uptime() * 1000 + 4000;
let code = 1;
try { code = await runHerdrCli(argv[0] === 'ipc' ? process.argv : argv, ports); }
finally { await ports.dispose(); }
// Pipes are asynchronous on macOS, and exiting would cut a long reply short.
await new Promise<void>(done => { process.stdout.once('error', () => done()).write('', () => done()); });
process.exit(code);
