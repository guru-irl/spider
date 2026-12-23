import { mkdtemp, mkdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { stageRoamDestination } from './roam-destination.js';

it('prepares an isolated agent and routes the packaged CLI through the destination environment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'roam-destination-'));
  try {
    const sourceAgent = join(root, 'source'), box = join(root, 'box'), home = join(root, 'home');
    const release = join(root, 'release'), checkout = join(root, 'checkout');
    const sdk = join(checkout, 'node_modules/@earendil-works/pi-coding-agent'), cli = join(release, 'dist/roam/cli.mjs');
    for (const dir of [sourceAgent, box, home, join(release, 'dist/roam'), join(release, 'scripts'), join(sdk, 'dist')]) await mkdir(dir, { recursive: true });
    await writeFile(join(sourceAgent, 'settings.json'), JSON.stringify({ packages: [release] }));
    await writeFile(join(release, 'dist/extension.js'), 'fixture release');
    await writeFile(join(release, 'scripts/intercom-switchover.mjs'), '');
    await writeFile(join(release, 'scripts/extension-shim.mjs'), '');
    await writeFile(join(sdk, 'dist/index.js'), 'fixture sdk');
    await writeFile(cli, 'console.log(JSON.stringify({home:process.env.HOME,agent:process.env.PI_CODING_AGENT_DIR,arg:process.argv[2]}));');
    for (const name of ['better-sqlite3', 'bindings', 'file-uri-to-path', 'sqlite-vec']) {
      const pkg = join(checkout, 'node_modules', name);
      await mkdir(pkg);
      await writeFile(join(pkg, 'package.json'), JSON.stringify({ name }));
    }
    // A locally staged pack may have an ancestor link. It is not installed proof.
    await mkdir(join(release, 'node_modules'));
    await symlink(join(checkout, 'node_modules', 'better-sqlite3'), join(release, 'node_modules', 'better-sqlite3'));
    const turndown = join(checkout, 'node_modules', 'turndown');
    await mkdir(turndown);
    await writeFile(join(turndown, 'package.json'), '{"name":"turndown"}');
    await symlink(turndown, join(release, 'node_modules', 'turndown'));
    const staged = await stageRoamDestination({ root, sourceAgent, box, home, release, checkout, cli });
    const installed = join(home, '.local/spider-releases', 'a'.repeat(64), 'node_modules/@guru-irl/spider');
    expect(staged.agent).not.toBe(sourceAgent);
    expect(JSON.parse(await readFile(join(staged.agent, 'settings.json'), 'utf8'))).toEqual({ packages: [installed] });
    expect(JSON.parse(await readFile(join(box, 'roam/active-release.json'), 'utf8'))).toBe(installed);
    expect(await readFile(join(installed, 'dist/extension.js'), 'utf8')).toBe(await readFile(join(release, 'dist/extension.js'), 'utf8'));
    const requireInstalled = createRequire(join(installed, 'dist', 'extension.js'));
    expect(await readlink(join(installed, 'node_modules', 'turndown'))).toBe(turndown);
    const installModules = await realpath(join(installed, '..', '..'));
    for (const name of ['better-sqlite3', 'bindings', 'file-uri-to-path', 'sqlite-vec']) {
      const manifest = requireInstalled.resolve(`${name}/package.json`);
      expect(await realpath(manifest)).toBe(join(installModules, name, 'package.json'));
    }
    expect(await readlink(join(home, '.local/lib/node_modules/@earendil-works/pi-coding-agent'))).toBe(sdk);
    await writeFile(cli, "throw new Error('source CLI was used');");
    const run = spawnSync(process.execPath, [staged.cli, 'probe'], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ home, agent: staged.agent, arg: 'probe' });
    await writeFile(join(sourceAgent, 'settings.json'), JSON.stringify({ packages: [] }));
    await expect(stageRoamDestination({ root, sourceAgent, box, home, release, checkout, cli })).rejects.toThrow('fixture settings must declare the release once');
    await writeFile(join(sourceAgent, 'settings.json'), JSON.stringify({ packages: [release] }));
    await rm(join(release, 'scripts/extension-shim.mjs'));
    await expect(stageRoamDestination({ root, sourceAgent, box, home, release, checkout, cli })).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('installs the pinned release dependencies inside its own release directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'roam-pinned-destination-'));
  try {
    const sourceAgent = join(root, 'source'), box = join(root, 'box'), home = join(root, 'home');
    const current = join(root, 'current'), release = join(root, 'pinned/package'), dependencies = join(root, 'pinned/node_modules');
    const checkout = join(root, 'checkout'), sdk = join(checkout, 'node_modules/@earendil-works/pi-coding-agent');
    const cli = join(release, 'dist/roam/cli.mjs');
    for (const dir of [sourceAgent, box, home, join(release, 'dist/roam'), join(release, 'scripts'), join(sdk, 'dist'), dependencies])
      await mkdir(dir, { recursive: true });
    await writeFile(join(sourceAgent, 'settings.json'), JSON.stringify({ packages: [current] }));
    await writeFile(join(release, 'dist/extension.js'), 'fixture release');
    await writeFile(join(release, 'scripts/intercom-switchover.mjs'), '');
    await writeFile(join(release, 'scripts/extension-shim.mjs'), '');
    await writeFile(join(sdk, 'dist/index.js'), 'fixture sdk');
    await writeFile(cli, '');
    for (const name of ['better-sqlite3', 'bindings', 'file-uri-to-path', 'sqlite-vec', 'other-dependency']) {
      await mkdir(join(dependencies, name));
      await writeFile(join(dependencies, name, 'package.json'), JSON.stringify({ name, version: 'pinned' }));
    }
    await symlink(dependencies, join(release, 'node_modules'));

    const staged = await stageRoamDestination({ root, sourceAgent, box, home, release, sourceRelease: current, checkout, cli });
    const installed = JSON.parse(await readFile(join(staged.agent, 'settings.json'), 'utf8')).packages[0] as string;
    const installModules = join(home, '.local/spider-releases', 'a'.repeat(64), 'node_modules');
    const requireInstalled = createRequire(join(installed, 'dist/extension.js'));
    for (const name of ['better-sqlite3', 'bindings', 'file-uri-to-path', 'sqlite-vec', 'other-dependency']) {
      const manifest = await realpath(requireInstalled.resolve(`${name}/package.json`));
      expect(manifest).toBe(join(installModules, name, 'package.json'));
      expect(JSON.parse(await readFile(manifest, 'utf8')).version).toBe('pinned');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
