// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { execFileSync, spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { builtinModules } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, cpSync, writeFileSync, symlinkSync, chmodSync, existsSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHerdrHarness } from './testutil.js';
import { replacePackageFile, snapshotPackage } from './packaging-copy.js';
import { createProcessRunners } from './packaging-process.js';
import { releaseRemoteJob } from '../jobs/observer.js';
import { PANE_ENDPOINT_BOOTSTRAP } from '../../../host/src/herdr/pane-installation.js';
import type { JobRecord, JobId } from '../contracts.js';

const root = resolve('.');
const scratch = join(root, '.spider/scratch/packaging');
const env = { ...process.env, TMPDIR: join(root, '.spider/scratch/tmp'), COPYFILE_DISABLE: '1' };
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
let packedRoot: string;
let files: string[];
let tarball: string;
const { run, runAsync } = createProcessRunners(root, env);
const pnpm = (args: string[]) => execFileSync('pnpm', args, { cwd: root, env, encoding: 'utf8', timeout: 180_000 });

// A missing build entry or package allowlist entry must fail through pnpm's real artifact.
const h = {
  async buildAndInspectPackage() {
    // CI's frozen install already runs prepare and builds this checkout.
    if (process.env.CI !== 'true') pnpm(['run', 'build']);
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const marker = readFileSync(join(root, 'dist/extension.js'), 'utf8').slice(0, 16 * 1024).match(/SPIDER_BUILD_ID=([0-9a-f]{7,40})(?:-dirty)?@/);
    expect(marker?.[1], 'Run pnpm run build for the current commit before packaging').toBe(commit);
    const manifest = JSON.parse(pnpm(['pack', '--json', '--config.ignore-scripts=true', '--pack-destination', packedRoot]));
    tarball = manifest.filename;
    execFileSync('tar', ['-xzf', tarball, '-C', packedRoot]);
    files = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).trim().split('\n').map(path => path.replace(/^package\//, ''));
    const remote = files.includes('dist/herdr/remote-runtime.mjs') ? readFileSync(join(packedRoot, 'package/dist/herdr/remote-runtime.mjs'), 'utf8') : '';
    const imports = [...remote.matchAll(/\b(?:from\s*|import\s*\(|require\s*\()\s*["']([^"']+)["']/g)].map(match => match[1]);
    return {
      files,
      frozenBuiltinMods: files.filter(path => /^packages\/herdr\/assets\/mods\/(?!spider(?:-rail|-reports)?\/)/.test(path)),
      remoteNonBuiltinImports: imports.filter(name => !builtins.has(name)),
    };
  },
};

beforeAll(() => {
  mkdirSync(scratch, { recursive: true });
  mkdirSync(env.TMPDIR!, { recursive: true });
  packedRoot = mkdtempSync(join(scratch, 'pack-'));
});
afterAll(() => { rmSync(packedRoot, { recursive: true, force: true }); });

const identityArtifacts = new Map<string, string>();
function packageWithIdentity(sha: string, missingViewer = false, release = false): string {
  const key = JSON.stringify([sha, missingViewer, release]);
  const existing = identityArtifacts.get(key);
  if (existing) return existing;
  const directory = mkdtempSync(join(packedRoot, 'identity-'));
  try {
    snapshotPackage(join(packedRoot, 'package'), join(directory, 'package'));
    const extension = join(directory, 'package/dist/extension.js');
    for (const file of [extension, `${extension}.ready`]) {
      replacePackageFile(file, readFileSync(file, 'utf8').replace(/SPIDER_BUILD_ID=(?:unknown|[0-9a-f]{7,40})(?:-dirty)?@/, `SPIDER_BUILD_ID=${sha}@`));
    }
    if (missingViewer) rmSync(join(directory, 'package/dist/herdr/viewer.mjs'));
    if (release) writeFileSync(join(directory, 'package/npm-shrinkwrap.json'), '{"lockfileVersion":3,"packages":{}}\n');
    const artifact = join(directory, 'artifact.tgz');
    execFileSync('tar', ['-czf', artifact, '-C', directory, 'package'], { env });
    identityArtifacts.set(key, artifact);
    return artifact;
  } finally { rmSync(join(directory, 'package'), { recursive: true, force: true }); }
}

function publishCommands(name: string): string {
  const workflow = readFileSync(join(root, '.github/workflows/publish.yml'), 'utf8');
  const step = workflow.split(/^      - /m).find(text => text.startsWith(`name: ${name}\n`));
  const run = step?.match(/^        run: \|\n((?: {10}[^\n]*\n)+)/m);
  if (!run) throw new Error(`Missing publish workflow script: ${name}`);
  return run[1];
}

describe.sequential('published Herdr artifact', () => {
  it('declares the Herdr workspace for every consuming package in manifests and lock metadata', () => {
    const lock = parse(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'));
    for (const consumer of ['host', 'context', 'subagents']) {
      const manifest = JSON.parse(readFileSync(join(root, `packages/${consumer}/package.json`), 'utf8'));
      expect(manifest.dependencies['@spider/herdr'], consumer).toBe('workspace:*');
      expect(lock.importers[`packages/${consumer}`].dependencies['@spider/herdr'], consumer).toEqual({ specifier: 'workspace:*', version: 'link:../herdr' });
    }
    const herdr = JSON.parse(readFileSync(join(root, 'packages/herdr/package.json'), 'utf8'));
    expect(herdr.license).toBe('MIT AND Apache-2.0');
    expect(lock.importers['packages/herdr']).toBeDefined();
    expect(lock.importers['.'].devDependencies['@spider/herdr'].version).toBe('link:packages/herdr');
  });
  it('the packed package contains the runtimes, optional pi view and assets without frozen mods', async () => {
    const packed = await h.buildAndInspectPackage();
    expect(packed.files).toEqual(expect.arrayContaining([
      'dist/herdr/cli.mjs', 'dist/herdr/viewer.mjs', 'dist/herdr/feed-reader.mjs', 'dist/herdr/remote-runtime.mjs', 'dist/herdr/viewer-pi.mjs', 'dist/herdr/subagent-supervisor.mjs', 'dist/herdr/pane-endpoint.mjs',
      'packages/herdr/assets/themes/dracula-plus-glass.json',
      'packages/herdr/assets/themes/spider-glass.json',
      'packages/herdr/assets/shared/feed.js', 'packages/herdr/assets/shared/open-failure.js',
      'packages/herdr/assets/shared/move-progress.js', 'packages/herdr/assets/agents/move-rows.js', 'packages/herdr/assets/toast/move-progress.js',
      'packages/herdr/assets/spaces/local.js', 'packages/herdr/assets/look/spaces-a-sidebar/agents-mod.json', 'packages/herdr/assets/agents/grouping.js',
      'packages/herdr/assets/agents/connections.js', 'packages/herdr/assets/agents/console-groups.js',
      'packages/herdr/assets/shared/navigation.js', 'packages/herdr/assets/shared/presentations.js', 'packages/herdr/assets/picker/model.js', 'packages/herdr/assets/pane/park.js', 'packages/herdr/assets/pane/machine.js', 'packages/herdr/assets/pane/actions.js',
      'packages/herdr/assets/machines/picker.js', 'packages/herdr/assets/machines/actions.js',
      'packages/herdr/assets/picker/main.js', 'packages/herdr/assets/picker/mod.json', 'packages/herdr/assets/picker/NOTICE', 'packages/herdr/assets/mods/spider/sound.js', 'packages/herdr/assets/toast/main.js', 'packages/herdr/assets/toast/mod.json', 'packages/herdr/assets/toast/filter.js', 'packages/herdr/assets/toast/NOTICE',
      ...['main.js', 'model.js', 'catalog.js', 'mod.json', 'LICENSE-LUCIDE.txt', 'icons/rocket.svg']
        .map(file => `packages/herdr/assets/space-icons/${file}`),
      'packages/herdr/assets/look/spaces-a-sidebar/agents-0.1.13.json', 'packages/herdr/assets/look/spaces-a-sidebar/agents-0.1.16.json',
      'packages/herdr/assets/look/spaces-a-sidebar/spaces-0.1.13.json', 'packages/herdr/assets/look/spaces-a-sidebar/spaces-0.1.16.json',
      'packages/herdr/assets/look/spaces-a-goto/menu-0.1.13.json', 'packages/herdr/assets/look/spaces-a-goto/menu-0.1.16.json',
      'packages/herdr/assets/tabs/spider.svg', 'packages/herdr/assets/tabs/autohide.js',
      'packages/herdr/assets/mods/spider/main.js',
      ...['main.js', 'backend.js', 'mod.json'].map(name => `packages/herdr/assets/mods/spider-reports/${name}`),
      'packages/herdr/assets/mods/spider-rail/main.js', 'packages/herdr/assets/mods/spider-rail/mod.json',
      'packages/herdr/assets/agents/children.js', 'packages/herdr/assets/agents/move.js', 'packages/herdr/assets/agents/move-menu.js', 'packages/herdr/assets/agents/bot.svg', 'packages/herdr/assets/agents/list.svg', 'packages/herdr/assets/agents/bell.svg', 'packages/herdr/assets/agents/chevron-up.svg',
      'packages/herdr/assets/look/patches.json', 'packages/herdr/assets/look/cross-machine-patches.json', 'packages/herdr/assets/look/layout-edits.json',
      'packages/herdr/assets/look/native-navigation-0.1.16.json', 'packages/herdr/assets/look/native-panel-0.1.16.json', 'packages/herdr/assets/look/native-picker-0.1.16.json',
      'packages/herdr/assets/look/pane-navigation-b.json', 'packages/herdr/assets/look/pane-panel-b.json', 'packages/herdr/assets/look/pane-picker-b.json', 'packages/herdr/assets/shared/pane-service-state.js',
      'packages/herdr/assets/keys.json', 'packages/herdr/assets/templates/role.md',
      'packages/herdr/assets/templates/role-instructions.md', 'packages/herdr/assets/shell/resume.sh',
      'packages/herdr/LICENSE', 'NOTICE.md', 'LICENSE',
    ]));
    expect(packed.files).toContain('packages/herdr/assets/agents/corner-up-left.svg');
    expect(packed.files).toContain('packages/herdr/assets/shared/look.js');
    for (const shape of ['triangle', 'diamond', 'pentagon', 'hexagon', 'heptagon', 'octagon', 'star']) expect(packed.files).toContain(`packages/herdr/assets/agents/space-${shape}.svg`);
    expect(packed.files).not.toContain('packages/herdr/assets/agents/space-square.svg');
    expect(packed.files).not.toContain('dist/herdr/metrics-runtime.mjs');
    expect(packed.frozenBuiltinMods).toEqual([]);
    expect(packed.remoteNonBuiltinImports).toEqual([]);
    expect(packed.files.filter(path => /(?:__tests__|recordings|\.d\.ts$|config\.example\.json$|\.map$)/.test(path))).toEqual([]);
  }, 180_000);

  it('the packed feed reader serves and closes from only an explicit fixture root', async () => {
    const feedRoot = join(packedRoot, 'reader-root');
    const connection = JSON.parse(run([join(packedRoot, 'package/dist/herdr/feed-reader.mjs'), '--root', feedRoot], packedRoot));
    const request = (route: string) => fetch(`http://127.0.0.1:${connection.port}${route}`, { method: 'POST', headers: { authorization: `Bearer ${connection.token}` }, body: JSON.stringify(route === '/snapshot' ? { known: {} } : {}) });
    try {
      const snapshot = await request('/snapshot'); expect(snapshot.ok).toBe(true);
      expect(await snapshot.json()).toEqual({ version: 1, entries: [], changes: [], errors: [], moves: {} });
    } finally { expect((await request('/close')).ok).toBe(true); }
  });

  it('CLI usage never accidentally runs the remote runtime entry', () => {
    const result = spawnSync(process.execPath, [join(packedRoot, 'package/dist/herdr/cli.mjs'), '--invalid-command'], { cwd: packedRoot, env, encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/^cli-usage:/);
    expect(result.stderr).not.toContain('ENOENT');
  });

  it.each(['cli', 'viewer'])('the shipped %s offers help with stdin closed and never runs remote main', entry => {
    const home = join(packedRoot, 'help-home');
    const help = spawnSync(process.execPath, [join(packedRoot, `package/dist/herdr/${entry}.mjs`), '--help'], {
      cwd: packedRoot, env: { ...env, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: join(home, 'state'), HERDR_APP_HOME: join(home, 'app') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
    });
    expect(help.error).toBeUndefined();
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/usage:/i);
    expect(help.stderr).toBe('');
  });

  it('packed pane endpoint handshakes without source configuration or effects', () => {
    const path = join(packedRoot, 'package/dist/herdr/pane-endpoint.mjs');
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    const reply = JSON.parse(run([path, '--json', JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest })], packedRoot));
    expect(reply).toEqual({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest });
    const invalid = spawnSync(process.execPath, [path, '--json', '{'], { cwd: packedRoot, env, encoding: 'utf8' });
    expect(invalid.status).toBe(1); expect(invalid.stderr.trim()).toBe('invalid-pane-command');
  });

  it('packed explicit setup stages its endpoint once and bootstrap reads it after a rebuild', () => {
    const packageRoot = join(packedRoot, 'endpoint-installation'), globalRoot = join(packedRoot, 'endpoint-global'), endpoint = join(packageRoot, 'dist/herdr/pane-endpoint.mjs');
    cpSync(join(packedRoot, 'package'), packageRoot, { recursive: true });
    const digest = createHash('sha256').update(readFileSync(endpoint)).digest('hex');
    const setup = "const [globalRoot, packageRoot] = process.argv.slice(1); const {pathToFileURL} = await import('node:url'); const installed = await import(pathToFileURL(packageRoot + '/dist/herdr/pane-endpoint.mjs').href); const first = await installed.stagePaneEndpointInstallation(globalRoot, packageRoot); const second = await installed.stagePaneEndpointInstallation(globalRoot, packageRoot); process.stdout.write(JSON.stringify([first,second]));";
    const [first, second] = JSON.parse(run(['--input-type=module', '-e', setup, globalRoot, packageRoot], packedRoot));
    const directory = join(globalRoot, 'herdr/endpoints'), staged = join(directory, `pane-endpoint-${digest}.mjs`), registry = join(globalRoot, 'herdr/installation.json');
    expect(first).toContain(staged); expect(second).toEqual([]); expect(readFileSync(staged)).toEqual(readFileSync(endpoint));
    expect(statSync(staged).mode & 0o777).toBe(0o600); expect(statSync(directory).mode & 0o777).toBe(0o700);
    rmSync(join(packageRoot, 'dist'), { recursive: true }); mkdirSync(join(packageRoot, 'dist'));
    const before = readFileSync(registry), reply = spawnSync(process.execPath, ['-e', PANE_ENDPOINT_BOOTSTRAP, digest, '1', JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest })], { cwd: packedRoot, env: { ...env, SPIDER_GLOBAL_ROOT: globalRoot }, encoding: 'utf8' });
    expect(reply.status, reply.stderr).toBe(0); expect(JSON.parse(reply.stdout)).toEqual({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest }); expect(readFileSync(registry)).toEqual(before); expect(existsSync(join(globalRoot, 'herdr/panes'))).toBe(false);
  });

  it('remote-runtime is the only bundle containing the remote main guard', () => {
    const bundles = ['dist/extension.js', 'dist/herdr/cli.mjs', 'dist/herdr/viewer.mjs', 'dist/herdr/feed-reader.mjs', 'dist/herdr/remote-runtime.mjs', 'dist/herdr/viewer-pi.mjs', 'dist/herdr/subagent-supervisor.mjs'];
    // This diagnostic belongs exclusively to C's main block, never its library API.
    const mains = bundles.filter(file => readFileSync(join(packedRoot, 'package', file), 'utf8').includes('A runtime request file is required'));
    expect(mains).toEqual(['dist/herdr/remote-runtime.mjs']);
    expect(bundles.map(file => readFileSync(join(packedRoot, 'package', file), 'utf8').match(/SPIDER_HERDR_RUNTIME_ENTRY=(true|false)/)?.[1])).toEqual(['false', 'false', 'false', 'false', 'true', 'false', 'false']);
    for (const file of bundles) expect(readFileSync(join(packedRoot, 'package', file), 'utf8')).not.toContain('import.meta.spiderHerdrRuntimeEntry');
  });

  it('ships the Apache licence and prominent modified Herdr patch notice', () => {
    expect(files).toEqual(expect.arrayContaining(['licenses/herdr-apache-2.0.txt', 'packages/herdr/assets/look/NOTICE']));
    const licence = readFileSync(join(packedRoot, 'package/licenses/herdr-apache-2.0.txt'));
    expect(createHash('sha256').update(licence).digest('hex')).toBe('c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4');
    expect(readFileSync(join(packedRoot, 'package/packages/herdr/assets/look/NOTICE'), 'utf8')).toContain('modified portions of Herdr');
    expect(readFileSync(join(packedRoot, 'package/NOTICE.md'), 'utf8')).toContain('Herdr 0.1.12 by the Herdr authors');
  });

  it('checks the real packed tarball', () => {
    expect(run(['scripts/assert-bundle.mjs', '--package', tarball])).toContain('tarball');
  });

  it.each(['clean commit', 'different commit', 'dirty build', 'unknown build'])('checks packed build identity: %s', kind => {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const sha = kind === 'different commit' ? '0000000' : kind === 'dirty build' ? `${commit}-dirty` : kind === 'unknown build' ? 'unknown' : commit;
    const artifact = packageWithIdentity(sha);
    const result = spawnSync(process.execPath, ['scripts/assert-bundle.mjs', '--package', artifact, '--commit', commit], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, result.stderr).toBe(kind === 'clean commit' ? 0 : 1);
    if (kind !== 'clean commit') expect(result.stderr).toContain('packed build identity does not match clean commit');
  });

  it.each(['clean commit', 'different commit', 'dirty build', 'missing runtime', 'missing shrinkwrap', 'failed probe', 'changed after probe'])('publish verifies its exact tarball before uploading: %s', kind => {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const artifact = packageWithIdentity(kind === 'different commit' ? '0000000' : kind === 'dirty build' ? `${commit}-dirty` : commit, kind === 'missing runtime', kind !== 'missing shrinkwrap');
    const releaseFiles = execFileSync('tar', ['-tzf', artifact], { encoding: 'utf8' }).trim().split('\n').map(path => path.replace(/^package\//, ''));
    const checkout = mkdtempSync(join(packedRoot, 'publish-'));
    try {
      mkdirSync(join(checkout, 'scripts/release'), { recursive: true });
      writeFileSync(join(checkout, 'scripts/release/probe-registry.sh'), 'npm probe "$2"\n');
      mkdirSync(join(checkout, 'bin'), { recursive: true });
      for (const file of ['assert-bundle.mjs', 'assert-bundle-herdr.mjs', 'build-id.mjs', 'check-package-files.cjs', 'check-roam-bundle.mjs', 'roam-entries.json']) {
        cpSync(join(root, 'scripts', file), join(checkout, 'scripts', file));
      }
      for (const dir of ['packages/superpowers/skills', 'packages/pstack/skills', 'packages/intercom/skills', 'skills/setup-spider', 'packages/superpowers/spider-skills']) cpSync(join(root, dir), join(checkout, dir), { recursive: true });
      const recorder = join(checkout, 'npm-events.jsonl');
      const npmPath = join(checkout, 'bin/npm');
      writeFileSync(npmPath, `#!${process.execPath}\nimport fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
const args = process.argv.slice(2), log = process.env.PACK_RECORD;
const event = (kind, file) => fs.appendFileSync(log, JSON.stringify({ kind, file: path.resolve(file), digest: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }) + '\\n');
if (args[0] === 'pack') {
  const destination = args[args.indexOf('--pack-destination') + 1];
  fs.mkdirSync(destination, { recursive: true });
  const artifact = path.join(destination, 'fixture.tgz'); fs.copyFileSync(process.env.PACK_ARTIFACT, artifact); event('pack', artifact);
  console.log(JSON.stringify({ filename: artifact, files: JSON.parse(process.env.PACK_FILES).map(path => ({ path })) }));
} else if (args[0] === 'probe') {
  event('probe', args[1]);
  if (process.env.FAIL_PROBE === 'true') process.exit(1);
} else if (args[0] === 'publish' && args[2] === '--tag' && args[3] === 'next') event('publish', args[1]);
else { console.error('Expected a checked tarball with the staging tag'); process.exit(1); }\n`);
      chmodSync(npmPath, 0o755);
      symlinkSync('npm', join(checkout, 'bin/pnpm'));
      const pack = join(checkout, '.spider/scratch/packaging');
      const releaseVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
      const runStep = (name: string, cwd: string) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', publishCommands(name)], {
        cwd, env: { ...env, PATH: `${join(checkout, 'bin')}${delimiter}${process.env.PATH}`, PACK_RECORD: recorder,
          PACK_ARTIFACT: artifact, PACK_FILES: JSON.stringify(releaseFiles), SPIDER_RELEASE_VERSION: releaseVersion,
          FAIL_PROBE: String(kind === 'failed probe') }, encoding: 'utf8', timeout: 30_000,
      });
      const prepared = runStep('Pack and probe', checkout);
      const shouldStage = kind === 'clean commit' || kind === 'changed after probe';
      expect(prepared.status, prepared.stderr).toBe(shouldStage ? 0 : 1);
      if (shouldStage) {
        if (kind === 'changed after probe') writeFileSync(join(pack, 'package.tgz'), 'changed bytes', { flag: 'a' });
        const staged = runStep('Publish under next', pack);
        expect(staged.status, staged.stderr).toBe(kind === 'clean commit' ? 0 : 1);
      }
      const events = readFileSync(recorder, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(events.map(event => event.kind)).toEqual(kind === 'clean commit' ? ['pack', 'probe', 'publish']
        : shouldStage || kind === 'failed probe' ? ['pack', 'probe'] : ['pack']);
      for (const event of events) expect(event.digest).toBe(events[0].digest);
      if (kind === 'missing shrinkwrap') expect(prepared.stderr).toContain('missing from tarball: npm-shrinkwrap.json');
    } finally { rmSync(checkout, { recursive: true, force: true }); }
  });

  it('the standalone remote runtime runs without a workspace or dependencies', () => {
    const detached = join(packedRoot, 'remote-runtime.mjs');
    cpSync(join(packedRoot, 'package/dist/herdr/remote-runtime.mjs'), detached);
    expect(() => execFileSync(process.execPath, [detached], { cwd: packedRoot, env, encoding: 'utf8', stdio: 'pipe' })).toThrow(/runtime request/);
    // A data URL has no directory from which Node could resolve workspace or npm imports.
    const code = readFileSync(detached).toString('base64');
    const directory = join(packedRoot, 'standalone-programs');
    const probe = run(['--input-type=module', '-e', `const runtime = await import('data:text/javascript;base64,${code}'); console.log(JSON.stringify(await runtime.installRuntimeDirectory(${JSON.stringify(directory)})));`], packedRoot);
    expect(JSON.parse(probe)).toMatchObject({ directory, mode: 0o700, nodePath: process.execPath });
  });

  it('the shipped runtime preserves its library API without running main on import', () => {
    const artifact = join(packedRoot, 'package/dist/herdr/remote-runtime.mjs');
    const code = readFileSync(artifact).toString('base64');
    const script = `const {pathToFileURL}=await import('node:url');
process.argv[2]='missing-request.json';
const file=await import(pathToFileURL(${JSON.stringify(artifact)}).href);
const data=await import('data:text/javascript;base64,${code}');
console.log(JSON.stringify([Object.keys(file).sort(),Object.keys(data).sort()]));`;
    const expected = [
      'RAW_CHUNK_BYTES', 'RemoteRuntimeError', 'atomicRuntimeFile', 'destinationEnvironment',
      'encodeRuntimePublication', 'installRuntimeDirectory', 'parseRuntimePublication',
      'parseRuntimeRequest', 'probeRuntimeDirectory', 'pruneSettledPrograms', 'readBoundedFile',
      'runRemoteConsole', 'runRemoteRuntime', 'sha256', 'signalHint', 'verifyProgramMarker',
    ].sort();
    expect(JSON.parse(run(['--input-type=module', '-e', script], packedRoot))).toEqual([expected, expected]);
  });

  it.each(['file', 'directory', 'preserved main'])('the shipped remote runtime enters main through a symlinked %s', kind => {
    const executable = join(packedRoot, 'package/dist/herdr/remote-runtime.mjs');
    const link = join(packedRoot, `linked-${kind.replaceAll(' ', '-')}`);
    symlinkSync(kind === 'directory' ? join(packedRoot, 'package/dist/herdr') : executable, link);
    const result = spawnSync(process.execPath, [
      ...(kind === 'preserved main' ? ['--preserve-symlinks-main'] : []),
      kind === 'directory' ? join(link, 'remote-runtime.mjs') : link,
    ], { cwd: packedRoot, env, encoding: 'utf8', timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(127);
    expect(result.stderr).toContain('A runtime request file is required');
  });

  it('the packed remote executable runs a payload and publishes its actual exit receipt', async () => {
    const core = await createHerdrHarness('fake');
    try {
      await core.start();
      const directory = join(core.directories.remote, 'runtime-programs', 'a'.repeat(32));
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const nonce = 'b'.repeat(32), programNonce = 'c'.repeat(32), jobId = 'packaging-job';
      const marker = join(directory, '.spider-program'), payload = join(directory, 'payload.cjs');
      const code = "console.log('packed payload'); console.error('packed diagnostic'); process.exitCode = 23;";
      const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
      writeFileSync(marker, programNonce); writeFileSync(payload, code);
      const request = JSON.stringify({ version: 1, jobId, nonce, programNonce, argv: [process.execPath, payload], cwd: directory, env: {}, files: [{ path: marker, sha256: hash(programNonce) }, { path: payload, sha256: hash(code) }], releaseWindowMs: 10_000 });
      const requestPath = join(directory, 'request.json');
      writeFileSync(requestPath, request); writeFileSync(`${requestPath}.sha256`, hash(request));
      const owner = core.owner!, machine = (await core.hc.machines()).find(machine => machine.id === core.remoteCoreId)!.name;
      const launched = await core.hc.run({ argv: [process.execPath, join(packedRoot, 'package/dist/herdr/remote-runtime.mjs'), requestPath], cwd: packedRoot, on: machine,
        labels: { 'spider.kind': 'exec', 'spider.job': jobId, 'spider.session': owner.sessionId, 'spider.machine': machine, 'spider.owner-core': owner.terminal.coreId, 'spider.owner-terminal': owner.terminal.terminalId },
        background: true, outliveParent: true, noNotify: true });
      const job: JobRecord = { version: 1, id: jobId as JobId, owner, machine, kind: 'exec', phase: { kind: 'waiting-for-pane', address: launched.address },
        viewer: null, remoteDirectory: directory, localDirectory: join(directory, 'local'), detached: false, noticeMode: 'tool', notice: 'pending' };
      await releaseRemoteJob(job, { hc: core.hc, nonce, releaseDeadlineAt: Date.now() + 10_000, clock: Date.now,
        releaseFileWriter: (record, bytes) => core.hc.fileWrite(record.machine, join(record.remoteDirectory, 'release.json'), bytes) });
      await vi.waitFor(async () => expect((await core.hc.get(launched.address)).state).toBe('finished'), { timeout: 15_000 });
      expect((await core.hc.get(launched.address)).exitCode).toBe(23);
      expect(readFileSync(join(directory, 'stdout.log'), 'utf8')).toBe('packed payload\n');
      expect(readFileSync(join(directory, 'stderr.log'), 'utf8')).toBe('packed diagnostic\n');
      expect(JSON.parse(readFileSync(join(directory, 'receipt.json'), 'utf8'))).toMatchObject({ jobId, nonce, requestSha256: hash(request), outcome: 'exited', exitCode: 23 });
    } finally { await core.close(); }
  });

  it.concurrent.for(['missing entry', 'missing asset', 'missing parent icon', 'Node mod API', 'Node mod global', 'external remote import', 'invalid runtime syntax', 'extra runtime', 'frozen built-in mod', 'truncated licence'])('rejects a broken artifact: %s', async (kind, { expect }) => {
    const copy = mkdtempSync(join(scratch, 'broken-'));
    try {
      snapshotPackage(join(packedRoot, 'package'), copy);
      if (kind === 'missing entry') rmSync(join(copy, 'dist/herdr/viewer.mjs'));
      if (kind === 'truncated licence') replacePackageFile(join(copy, 'licenses/herdr-apache-2.0.txt'), 'Apache License\n');
      if (kind === 'missing asset') rmSync(join(copy, 'packages/herdr/assets/shared/feed.js'));
      if (kind === 'missing parent icon') rmSync(join(copy, 'packages/herdr/assets/agents/corner-up-left.svg'), { force: true });
      if (kind === 'Node mod global') replacePackageFile(join(copy, 'packages/herdr/assets/mods/spider/data.js'), 'export const bad = globalThis["process"];\n');
      if (kind === 'invalid runtime syntax') replacePackageFile(join(copy, 'dist/herdr/remote-runtime.mjs'), 'export {\n');
      if (kind === 'frozen built-in mod') {
        mkdirSync(join(copy, 'packages/herdr/assets/mods/agents'), { recursive: true });
        replacePackageFile(join(copy, 'packages/herdr/assets/mods/agents/main.js'), 'export {};\n');
      }
      if (kind === 'Node mod API') replacePackageFile(join(copy, 'packages/herdr/assets/mods/spider/data.js'), 'import fs from "node:fs";\nexport const bad = fs;\n');
      if (kind === 'external remote import') replacePackageFile(join(copy, 'dist/herdr/remote-runtime.mjs'), 'import "@spider/context";\n');
      if (kind === 'extra runtime') replacePackageFile(join(copy, 'dist/herdr/metrics-runtime.mjs'), 'export {};\n');
      await expect(runAsync(['scripts/assert-bundle.mjs', '--root', copy])).rejects.toThrow(new RegExp(kind.startsWith('Node mod') ? 'Node API' : kind === 'external remote import' ? 'non-builtin' : kind === 'missing asset' ? 'feed.js' : kind === 'missing parent icon' ? 'corner-up-left.svg' : 'Herdr'));
    } finally { rmSync(copy, { recursive: true, force: true }); }
  });
});
