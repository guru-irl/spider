import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { inspectArchive, manifestInventorySha256, parseStrictJson, readBounded, sha256, sourceInventory, writeDeployManifest } from './deploy-manifest.mjs';
import { assertSameReleaseResolution, releaseShrinkwrap } from './runtime-lock.mjs';

function privateDirectory(path) {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error('unsafe-state-path');
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700)) throw new Error('unsafe-state-path');
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function privateSubdirectory(root, parts) {
  privateDirectory(root);
  let dir = root;
  for (const part of parts) {
    const parent = dir;
    dir = join(dir, part);
    try { mkdirSync(dir, { mode: 0o700 }); syncDirectory(parent); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    privateDirectory(dir);
  }
  return dir;
}

function firstReadiness(root, archiveSha256, verifiedAt, entriesSha256) {
  const directory = privateSubdirectory(root, ['roam', 'deploy', 'releases']), path = join(directory, `${archiveSha256}.json`);
  const record = Buffer.from(JSON.stringify({ version: 1, archiveSha256, readyAt: verifiedAt, entriesSha256 }));
  publishExclusive(path, record);
  const bytes = readBounded(path, 4096);
  let value;
  try {
    value = parseStrictJson(bytes, (_key, item, context) => {
      if (typeof item === 'number' && (!context?.source || !/^(?:0|[1-9][0-9]*)$/.test(context.source))) throw new Error('invalid-number');
      return item;
    });
  } catch { throw new Error('readiness-invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'archiveSha256,entriesSha256,readyAt,version' ||
      value.version !== 1 || value.archiveSha256 !== archiveSha256 || !/^[a-f0-9]{64}$/.test(value.entriesSha256) ||
      !Number.isSafeInteger(value.readyAt) || value.readyAt < 0) throw new Error('readiness-invalid');
  if (value.entriesSha256 !== entriesSha256) throw new Error('readiness-conflict');
  return value.readyAt;
}

export async function sealAssumingVerifiedPackage(tgz, root, verifiedAt, expected = {}) {
  if (!Number.isSafeInteger(verifiedAt) || verifiedAt < 0) throw new Error('invalid-readiness');
  const archive = readBounded(tgz, 256 * 1024 * 1024), archiveSha256 = sha256(archive);
  const staging = mkdtempSync(join(dirname(tgz), '.verify-'));
  try {
    const copy = join(staging, 'package.tgz');
    savePrivate(copy, archive);
    await writeDeployManifest(copy, verifiedAt, expected.sourceRoot);
    const manifest = JSON.parse(readBounded(`${copy}.deploy.json`, 4 * 1024 * 1024).toString('utf8'));
    if (manifest.archiveSha256 !== archiveSha256 || manifest.readyAt !== verifiedAt ||
        !readBounded(tgz, 256 * 1024 * 1024).equals(archive)) throw new Error('input-changed');
    if (expected.lockSha256 !== undefined && manifest.lockSha256 !== expected.lockSha256) throw new Error('lock-mismatch');
    const readyAt = firstReadiness(root, archiveSha256, verifiedAt, manifestInventorySha256(manifest.entries));
    manifest.readyAt = readyAt;
    savePrivate(`${tgz}.deploy.json`, Buffer.from(JSON.stringify(manifest)));
    return { archiveSha256, readyAt };
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

function publishExclusive(file, bytes) {
  const temporary = `${file}.${randomBytes(16).toString('hex')}.new`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    try { linkSync(temporary, file); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { unlinkSync(temporary); }
  syncDirectory(dirname(file));
}

function savePrivate(file, bytes) {
  publishExclusive(file, bytes);
  if (!readBounded(file, Math.max(bytes.length, 4096)).equals(bytes)) throw new Error('package-conflict');
}

export function pinnedSource(source) {
  const git = args => execFileSync('git', args, { cwd: source, encoding: 'utf8', maxBuffer: 1024 * 1024 }).trimEnd();
  if (realpathSync(source) !== source || git(['rev-parse', '--show-toplevel']) !== source) throw new Error('source-invalid');
  const changed = git(['status', '--porcelain=v1', '--untracked-files=all']);
  if (changed.split('\n').filter(Boolean).some(line => !/^ [M] package\.json$/.test(line))) throw new Error('source-dirty');
  const committed = JSON.parse(git(['show', 'HEAD:package.json']));
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  committed.version = manifest.version;
  if (!Array.isArray(committed.files) || !Array.isArray(manifest.files)) throw new Error('source-invalid');
  if (!committed.files.includes('npm-shrinkwrap.json')) committed.files.push('npm-shrinkwrap.json');
  if (!isDeepStrictEqual(committed, manifest)) throw new Error('source-dirty');
  const lock = JSON.parse(readFileSync(join(source, 'package-lock.json'), 'utf8'));
  const shrinkwrapPath = join(source, 'npm-shrinkwrap.json'), stat = lstatSync(shrinkwrapPath);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('source-invalid');
  const shrinkwrap = JSON.parse(readFileSync(shrinkwrapPath, 'utf8'));
  if (shrinkwrap.name !== manifest.name || shrinkwrap.version !== manifest.version) throw new Error('release-package-invalid');
  assertSameReleaseResolution(releaseShrinkwrap(manifest, lock), shrinkwrap);
  return git(['rev-parse', '--short', 'HEAD']);
}

export function checkLegacyTools(files) {
  for (const name of ['scripts/release/legacy-selection-probe.mjs', 'scripts/release/ledger-readiness.mjs', 'scripts/release/legacy-wrapper.mjs', 'dist/roam/legacy-binding.mjs']) {
    const bytes = files.get(name);
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('release-entry-missing');
  }
}

export function checkPackageFiles(source, work, output) {
  for (const dir of ['packages/superpowers/skills', 'packages/pstack/skills', 'packages/intercom/skills', 'skills/setup-spider', 'packages/superpowers/spider-skills']) {
    const target = join(work, dir);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    symlinkSync(join(source, dir), target, 'dir');
  }
  execFileSync(process.execPath, ['-e', 'process.umask(0o077);require(process.argv[1])', join(source, 'scripts/check-package-files.cjs')],
    { cwd: work, input: output, maxBuffer: 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '', REQUIRE_RELEASE_SHRINKWRAP: 'true' } });
}

export function preparePackedFile(file) {
  privateDirectory(dirname(file));
  if (!isAbsolute(file) || resolve(file) !== file || realpathSync(file) !== file) throw new Error('unsafe-input');
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || (typeof process.getuid === 'function' && before.uid !== BigInt(process.getuid()))) throw new Error('unsafe-input');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1n) throw new Error('input-changed');
    fchmodSync(fd, 0o600);
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n || (after.mode & 0o7777n) !== 0o600n ||
        named.dev !== before.dev || named.ino !== before.ino || named.nlink !== 1n || realpathSync(file) !== file) throw new Error('input-changed');
  } finally { closeSync(fd); }
}

export async function packDeploy(root) {
  const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  if (process.cwd() !== source) throw new Error('source-invalid');
  const commit = pinnedSource(source);
  const lockSha256 = sha256(readFileSync(join(source, 'npm-shrinkwrap.json')));
  const parent = privateSubdirectory(root, ['roam', 'deploy', 'packages']);
  const work = mkdtempSync(join(parent, 'pack-'));
  try {
    let output;
    const mask = process.umask(0o077);
    try {
      // npm pack preserves the exact source package.json required by sourceInventory.
      output = execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work],
        { cwd: source, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '', TMPDIR: work,
          npm_config_cache: join(work, 'npm-cache'), npm_config_update_notifier: 'false', npm_config_foreground_scripts: 'false' } });
    } finally { process.umask(mask); }
    const result = JSON.parse(output);
    if (!Array.isArray(result) || result.length !== 1 || typeof result[0].filename !== 'string' ||
        !/^[A-Za-z0-9._-]+\.tgz$/.test(result[0].filename)) throw new Error('package-invalid');
    const tgz = join(work, result[0].filename);
    preparePackedFile(tgz);
    const archive = readBounded(tgz, 256 * 1024 * 1024);
    checkLegacyTools(inspectArchive(archive).files);
    checkPackageFiles(source, work, JSON.stringify(result[0]));
    symlinkSync(join(source, 'node_modules'), join(work, 'node_modules'), 'dir');
    execFileSync(process.execPath, ['-e', 'process.umask(0o077);import(process.argv[1])',
      pathToFileURL(join(source, 'scripts/assert-bundle.mjs')).href, '--package', tgz, '--commit', commit],
      { cwd: work, maxBuffer: 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '' } });
    const verifiedAt = Date.now();
    if (!readBounded(tgz, 256 * 1024 * 1024).equals(archive) || pinnedSource(source) !== commit ||
        sha256(readFileSync(join(source, 'npm-shrinkwrap.json'))) !== lockSha256) throw new Error('input-changed');
    const sealed = await sealAssumingVerifiedPackage(tgz, root, verifiedAt, { lockSha256, sourceRoot: source });
    if (sha256(archive) !== sealed.archiveSha256) throw new Error('input-changed');
    const sealedManifest = readBounded(`${tgz}.deploy.json`, 4 * 1024 * 1024);
    const entries = parseStrictJson(sealedManifest).entries;
    if (!isDeepStrictEqual(sourceInventory(source, inspectArchive(archive).files), entries) || pinnedSource(source) !== commit) throw new Error('input-changed');
    const directory = privateSubdirectory(root, ['roam', 'deploy', 'packages', sealed.archiveSha256]);
    const target = join(directory, 'package.tgz');
    savePrivate(target, archive);
    savePrivate(`${target}.deploy.json`, sealedManifest);
    return { archiveSha256: sealed.archiveSha256, readyAt: sealed.readyAt, tgz: target, manifest: `${target}.deploy.json` };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 0 && (args.length !== 2 || args[0] !== '--state-root')) throw new Error('invalid-arguments');
    const root = args.length ? args[1] : (process.env.SPIDER_GLOBAL_ROOT || join(homedir(), '.pi', 'agent', 'spider'));
    if (!isAbsolute(root) || resolve(root) !== root) throw new Error('unsafe-state-path');
    const result = await packDeploy(root);
    console.log(JSON.stringify({ archiveSha256: result.archiveSha256, readyAt: result.readyAt }));
  } catch (error) {
    const reason = error instanceof Error && /^[a-z-]{1,64}$/.test(error.message) ? error.message : 'refused';
    console.error(`pack-deploy: ${reason}`);
    process.exitCode = 1;
  }
}
