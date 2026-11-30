// SPDX-License-Identifier: MIT
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';

const helper = new URL('../test-bundle-cache.mjs', import.meta.url);

test('the shared temporary cache parent must be private and not a symlink', async () => {
  const { privateCacheBase } = await import(helper.href);
  assert.equal(typeof privateCacheBase, 'function');
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const base = await privateCacheBase(root);
    await chmod(base, 0o777);
    await assert.rejects(privateCacheBase(root), /private/);
    await chmod(base, 0o700); await rm(base, { recursive: true });
    const target = join(root, 'target'); await mkdir(target, { mode: 0o700 });
    await symlink(target, base);
    await assert.rejects(privateCacheBase(root), /private/);
    const writable = join(root, 'writable'); await mkdir(writable); await chmod(writable, 0o777);
    await assert.rejects(privateCacheBase(writable), /private or sticky/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('local run cleanup removes only the local run cache', async () => {
  const { cleanupLocalTestBundles, testBundleOptions } = await import('../test-bundle-fixtures.mjs');
  const savedRun = process.env.SPIDER_HERDR_TEST_RUN_ID, savedCi = process.env.GITHUB_RUN_ID;
  try {
    delete process.env.GITHUB_RUN_ID;
    process.env.SPIDER_HERDR_TEST_RUN_ID = randomUUID();
    const options = await testBundleOptions('cleanup');
    await mkdir(options.cacheRoot, { recursive: true });
    await writeFile(join(options.cacheRoot, 'sentinel'), 'local');
    await cleanupLocalTestBundles();
    assert.equal(existsSync(options.cacheRoot), false);
    process.env.GITHUB_RUN_ID = randomUUID();
    const ci = await testBundleOptions('cleanup');
    await mkdir(ci.cacheRoot, { recursive: true });
    try {
      await cleanupLocalTestBundles();
      assert.equal(existsSync(ci.cacheRoot), true);
    } finally { await rm(ci.cacheRoot, { recursive: true, force: true }); }
  } finally {
    if (savedRun === undefined) delete process.env.SPIDER_HERDR_TEST_RUN_ID; else process.env.SPIDER_HERDR_TEST_RUN_ID = savedRun;
    if (savedCi === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = savedCi;
  }
});

test('teardown removes owned fixtures even when bundle cleanup fails', async () => {
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-teardown-test-'));
  try {
    const setup = new URL('../../vitest.herdr-global-setup.ts', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
      import { existsSync } from 'node:fs';
      import { join } from 'node:path';
      const { setup, teardown } = await import(${JSON.stringify(setup)});
      delete process.env.GITHUB_RUN_ID;
      setup({ config: { watch: false } });
      const badTemp = join(process.cwd(), 'bad-temp');
      await mkdir(badTemp); await chmod(badTemp, 0o777);
      process.env.TMPDIR = badTemp;
      const owned = join(process.cwd(), '.spider/scratch/h/owned');
      await mkdir(owned, { recursive: true });
      await writeFile(join(owned, 'test-owner.json'), JSON.stringify({
        runId: process.env.SPIDER_HERDR_TEST_RUN_ID, mode: 'fake', binary: join(owned, 'hc')
      }));
      let failure;
      try { await teardown(); } catch (error) { failure = error; }
      assert.equal(existsSync(owned), false, 'owned fixture should be removed');
      assert.match(String(failure), /Herdr test teardown failed:.*private or sticky/);
      await rm(join(process.cwd(), '.spider/scratch/h'), { recursive: true });
      await assert.rejects(teardown(), /Herdr test teardown failed:.*private or sticky/);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, stdio: 'pipe' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('separate recorder directories do not reuse each other’s fixture side effects', async () => {
  const { cacheFixture, testBundleOptions } = await import('../test-bundle-fixtures.mjs');
  const savedRun = process.env.SPIDER_HERDR_TEST_RUN_ID, savedCi = process.env.GITHUB_RUN_ID, savedMap = process.env.SPIDER_SELECTION_DIR;
  let cacheRoot;
  try {
    delete process.env.GITHUB_RUN_ID;
    process.env.SPIDER_HERDR_TEST_RUN_ID = randomUUID();
    let builds = 0;
    const request = async map => {
      process.env.SPIDER_SELECTION_DIR = map;
      const options = await testBundleOptions('map-probe'); cacheRoot = options.cacheRoot;
      return cacheFixture({ ...options, build: async out => { builds++; await writeFile(join(out, 'bundle'), 'complete'); } });
    };
    await request('/record-one'); await request('/record-two'); await request('/record-two');
    assert.equal(builds, 2);
  } finally {
    if (cacheRoot) await rm(cacheRoot, { recursive: true, force: true });
    if (savedRun === undefined) delete process.env.SPIDER_HERDR_TEST_RUN_ID; else process.env.SPIDER_HERDR_TEST_RUN_ID = savedRun;
    if (savedCi === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = savedCi;
    if (savedMap === undefined) delete process.env.SPIDER_SELECTION_DIR; else process.env.SPIDER_SELECTION_DIR = savedMap;
  }
});

test('local bundle stamping does not load the test cache dependency', () => {
  const stamps = new URL('../test-bundle-stamps.mjs', import.meta.url).href;
  const script = `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'better-sqlite3') throw new Error('test cache dependency loaded');
      return next(specifier, context);
    } });
    await import(${JSON.stringify(stamps)});
  `;
  const local = { ...process.env }; delete local.GITHUB_RUN_ID;
  assert.doesNotThrow(() => execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: local, stdio: 'pipe' }));
  assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...local, GITHUB_RUN_ID: 'ci-probe' }, stdio: 'pipe', encoding: 'utf8'
  }), /test cache dependency loaded/);
});

test('the test-environment fingerprint is available before workers start', async () => {
  const { cleanupLocalTestBundles, primeTestBundleFingerprint } = await import('../test-bundle-fixtures.mjs');
  assert.equal(typeof primeTestBundleFingerprint, 'function');
  const savedRun = process.env.SPIDER_HERDR_TEST_RUN_ID, savedCi = process.env.GITHUB_RUN_ID;
  try {
    delete process.env.GITHUB_RUN_ID;
    process.env.SPIDER_HERDR_TEST_RUN_ID = randomUUID();
    await primeTestBundleFingerprint();
    const fixture = new URL('../test-bundle-fixtures.mjs', import.meta.url).href;
    const script = `const h = await import(${JSON.stringify(fixture)}), { writeFile } = await import('node:fs/promises'), { join } = await import('node:path');
      await h.cacheFixture({ ...await h.testBundleOptions('usage-ssr', 'probe'), build: out => writeFile(join(out, 'bundle'), 'complete') });`;
    const env = { ...process.env, PATH: '/no-such-git', NODE_ENV: process.env.NODE_ENV || 'test', TEST: 'true', VITEST: 'true' };
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, stdio: 'pipe' });
  } finally {
    try { await cleanupLocalTestBundles(); }
    finally {
      if (savedRun === undefined) delete process.env.SPIDER_HERDR_TEST_RUN_ID; else process.env.SPIDER_HERDR_TEST_RUN_ID = savedRun;
      if (savedCi === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = savedCi;
    }
  }
});

test('an unchanged input returns the first completed build', async () => {
  assert.ok(existsSync(helper), 'the test-bundle cache helper exists');
  const { cachedBuild } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    let builds = 0;
    const build = async dir => { builds++; await writeFile(join(dir, 'bundle.mjs'), 'first'); };
    const options = { cacheRoot: root, key: 'a'.repeat(64), build };
    const one = await cachedBuild(options);
    const two = await cachedBuild(options);
    assert.equal(await readFile(join(one, 'bundle.mjs'), 'utf8'), 'first');
    assert.equal(await readFile(join(two, 'bundle.mjs'), 'utf8'), 'first');
    assert.equal(builds, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('concurrent processes publish one complete build', async () => {
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const script = `
      import { cachedBuild } from ${JSON.stringify(helper.href)};
      import { appendFile, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      const root = process.argv[1];
      const result = await cachedBuild({ cacheRoot: root, key: 'b'.repeat(64), build: async dir => {
        await appendFile(join(root, 'builds'), 'build\\n');
        await new Promise(resolve => setTimeout(resolve, 150));
        await writeFile(join(dir, 'bundle.mjs'), 'complete');
      }});
      console.log(await (await import('node:fs/promises')).readFile(join(result, 'bundle.mjs'), 'utf8'));
    `;
    const children = Array.from({ length: 4 }, () => spawn(process.execPath, ['--input-type=module', '-e', script, root], { stdio: ['ignore', 'pipe', 'pipe'] }));
    const results = await Promise.all(children.map(async child => {
      let out = '', err = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
      const [code] = await once(child, 'close');
      return { code, out, err };
    }));
    for (const result of results) assert.deepEqual(result, { code: 0, out: 'complete\n', err: '' });
    assert.equal(await readFile(join(root, 'builds'), 'utf8'), 'build\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('changing input bytes changes the key even when size and timestamps match', async () => {
  const { hashInputs } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const path = join(root, 'source.ts');
    await writeFile(path, 'one');
    await utimes(path, 1, 1);
    const first = await hashInputs(root, ['source.ts'], 'mode-a');
    await writeFile(path, 'two');
    await utimes(path, 1, 1);
    const second = await hashInputs(root, ['source.ts'], 'mode-a');
    assert.notEqual(first, second);
    assert.notEqual(second, await hashInputs(root, ['source.ts'], 'mode-b'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the workspace fingerprint includes index, dirty, untracked and lockfile bytes', async () => {
  const { workspaceFingerprint } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'entry.ts'), 'one');
    await writeFile(join(root, 'package-lock.json'), 'lock-a');
    git('add', 'src', 'package-lock.json');
    const fingerprint = () => workspaceFingerprint(root, ['src', 'package-lock.json'], 'fixture');
    const first = await fingerprint();
    assert.equal(first, await fingerprint());
    await writeFile(join(root, 'src', 'entry.ts'), 'two');
    const dirty = await fingerprint();
    assert.notEqual(dirty, first);
    git('add', 'src/entry.ts');
    const staged = await fingerprint();
    assert.notEqual(staged, dirty);
    await writeFile(join(root, 'src', 'new.ts'), 'new');
    const untracked = await fingerprint();
    assert.notEqual(untracked, staged);
    await writeFile(join(root, 'package-lock.json'), 'lock-b');
    assert.notEqual(await fingerprint(), untracked);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the lockfile bytes are read even when Git ignores worktree changes', async () => {
  const { workspaceFingerprint } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q'); await writeFile(join(root, 'package-lock.json'), 'lock-a'); git('add', 'package-lock.json');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    git('update-index', '--assume-unchanged', 'package-lock.json');
    const before = await workspaceFingerprint(root, ['package-lock.json'], 'fixture');
    await writeFile(join(root, 'package-lock.json'), 'lock-b');
    assert.notEqual(await workspaceFingerprint(root, ['package-lock.json'], 'fixture'), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a later test run fingerprints its own workspace state', async () => {
  const { runFingerprint } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'entry.ts'), 'one');
    git('add', 'src');
    const common = { root, paths: ['src'], cacheRoot: join(root, 'cache'), extra: 'fixture' };
    const first = await runFingerprint({ ...common, run: 'one' });
    assert.equal(first, await runFingerprint({ ...common, run: 'one' }));
    await writeFile(join(root, 'src', 'entry.ts'), 'two');
    assert.notEqual(await runFingerprint({ ...common, run: 'two' }), first);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('watch reruns rebuild after a source edit instead of reusing prepared output', async () => {
  const { cacheFixture, stampFixture } = await import('../test-bundle-fixtures.mjs');
  const setup = new URL('../../vitest.herdr-global-setup.ts', import.meta.url).href;
  const fixture = new URL('../test-bundle-fixtures.mjs', import.meta.url).href;
  const probe = `const { setup } = await import(${JSON.stringify(setup)});
    setup({ config: { watch: true } });
    const { testBundleOptions } = await import(${JSON.stringify(fixture)});
    console.log(JSON.stringify((await testBundleOptions('roam')).watch));`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' }).trim(), 'true');
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-watch-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    await mkdir(join(root, 'src'));
    const source = join(root, 'src', 'entry.ts');
    await writeFile(source, 'one');
    git('add', 'src');
    const output = join(root, 'prepared'); await mkdir(output);
    await writeFile(join(output, 'bundle'), 'one');
    const options = { root, paths: ['src'], run: 'watch-run', extra: 'mode', kind: 'fixture', watch: true,
      cacheRoot: join(root, 'cache'), prebuilt: output, stamp: join(root, 'stamp.json') };
    await stampFixture(options);
    let builds = 0;
    const request = () => cacheFixture({ ...options, build: async out => {
      builds++; await writeFile(join(out, 'bundle'), await readFile(source));
    } });
    assert.equal(await readFile(join(await request(), 'bundle'), 'utf8'), 'one');
    assert.equal(builds, 0);
    await writeFile(source, 'two');
    assert.equal(await readFile(join(await request(), 'bundle'), 'utf8'), 'two');
    assert.equal(await readFile(join(await request(), 'bundle'), 'utf8'), 'two');
    assert.equal(builds, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('prebuilt output is reused only while its stamp and bytes match', async () => {
  const { writeBuildStamp, stampedBuild } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const output = join(root, 'dist'), stamp = join(root, 'stamp.json');
    await mkdir(output);
    await writeFile(join(output, 'bundle.mjs'), 'original');
    await writeBuildStamp(stamp, output, 'key-a');
    assert.equal(await stampedBuild(stamp, output, 'key-a'), output);
    assert.equal(await stampedBuild(stamp, output, 'key-b'), undefined);
    await writeFile(join(output, 'bundle.mjs'), 'changed');
    assert.equal(await stampedBuild(stamp, output, 'key-a'), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a stamped prepared artifact is copied into an isolated cache entry', async () => {
  const { cacheFixture, stampFixture } = await import('../test-bundle-fixtures.mjs');
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'entry.ts'), 'source');
    git('add', 'src');
    const output = join(root, 'prepared'); await mkdir(output);
    await writeFile(join(output, 'bundle'), 'prepared');
    const common = { root, paths: ['src'], run: 'one', extra: 'mode', kind: 'fixture', cacheRoot: join(root, 'cache'), prebuilt: output, stamp: join(root, 'stamp.json') };
    await stampFixture(common);
    let builds = 0;
    const result = await cacheFixture({ ...common, build: async out => { builds++; await writeFile(join(out, 'bundle'), 'rebuilt'); } });
    assert.equal(await readFile(join(result, 'bundle'), 'utf8'), 'prepared');
    assert.equal(builds, 0);
    assert.notEqual(result, output);
    await writeFile(join(result, 'bundle'), 'mutated copy');
    assert.equal(await readFile(join(output, 'bundle'), 'utf8'), 'prepared');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the optional build log counts a cache miss once', async () => {
  const { cacheFixture } = await import('../test-bundle-fixtures.mjs');
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  const previous = process.env.SPIDER_TEST_BUNDLE_LOG, previousScope = process.env.SPIDER_TEST_BUNDLE_SCOPE;
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q'); await mkdir(join(root, 'src')); await writeFile(join(root, 'src', 'entry.ts'), 'source'); git('add', 'src');
    process.env.SPIDER_TEST_BUNDLE_LOG = join(root, 'builds.jsonl');
    process.env.SPIDER_TEST_BUNDLE_SCOPE = 'verification';
    const options = { root, paths: ['src'], run: 'one', extra: 'mode', kind: 'fixture', cacheRoot: join(root, 'cache'),
      build: out => writeFile(join(out, 'bundle'), 'complete') };
    await cacheFixture(options); await cacheFixture(options);
    assert.ok(existsSync(process.env.SPIDER_TEST_BUNDLE_LOG), 'the build log is written');
    const rows = (await readFile(process.env.SPIDER_TEST_BUNDLE_LOG, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => [row.kind, row.action, row.scope]), [['fixture', 'build', 'verification']]);
  } finally {
    if (previous === undefined) delete process.env.SPIDER_TEST_BUNDLE_LOG; else process.env.SPIDER_TEST_BUNDLE_LOG = previous;
    if (previousScope === undefined) delete process.env.SPIDER_TEST_BUNDLE_SCOPE; else process.env.SPIDER_TEST_BUNDLE_SCOPE = previousScope;
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed build leaves no cache entry and the next request can build', async () => {
  const { cachedBuild } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const options = { cacheRoot: root, key: 'c'.repeat(64) };
    await assert.rejects(cachedBuild({ ...options, build: async dir => {
      await writeFile(join(dir, 'bundle'), 'partial'); throw new Error('build failed');
    } }), /build failed/);
    const out = await cachedBuild({ ...options, build: dir => writeFile(join(dir, 'bundle'), 'complete') });
    assert.equal(await readFile(join(out, 'bundle'), 'utf8'), 'complete');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a dead lock reaper cannot strand future builds', async () => {
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const finished = spawn(process.execPath, ['-e', '']);
    const deadPid = finished.pid;
    await once(finished, 'close');
    const lock = join(root, `${'e'.repeat(64)}.lock`);
    await mkdir(join(lock, 'reap'), { recursive: true });
    await writeFile(join(lock, 'owner'), String(deadPid));
    await writeFile(join(lock, 'reap', 'owner'), String(deadPid));
    const script = `
      import { cachedBuild } from ${JSON.stringify(helper.href)};
      import { writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      const out = await cachedBuild({ cacheRoot: process.argv[1], key: 'e'.repeat(64), build: dir => writeFile(join(dir, 'bundle'), 'complete') });
      console.log(out);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, root], { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
    const [code] = await once(child, 'close');
    clearTimeout(timer);
    assert.equal(code, 0, 'a dead reaper must not block recovery');
    assert.equal(await readFile(join(root, 'e'.repeat(64), 'bundle'), 'utf8'), 'complete');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a reused process ID does not keep a stale owner alive', async () => {
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const lock = join(root, `${'f'.repeat(64)}.lock`);
    await mkdir(lock);
    await writeFile(join(lock, 'owner'), JSON.stringify({ pid: process.pid, start: 'different-process' }));
    const script = `
      import { cachedBuild } from ${JSON.stringify(helper.href)};
      import { writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      await cachedBuild({ cacheRoot: process.argv[1], key: 'f'.repeat(64), build: dir => writeFile(join(dir, 'bundle'), 'complete') });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, root], { stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
    const [code] = await once(child, 'close');
    clearTimeout(timer);
    assert.equal(code, 0, 'a reused PID must not strand the lock');
    assert.equal(await readFile(join(root, 'f'.repeat(64), 'bundle'), 'utf8'), 'complete');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a request recovers a dead build owner', async () => {
  const { cachedBuild } = await import(helper.href);
  const parent = resolve('.spider/scratch');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'bundle-cache-test-'));
  try {
    const script = `
      import { cachedBuild } from ${JSON.stringify(helper.href)};
      await cachedBuild({ cacheRoot: process.argv[1], key: 'd'.repeat(64), build: async () => {
        console.log('locked'); await new Promise(() => {});
      }});
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, root], { stdio: ['ignore', 'pipe', 'pipe'] });
    await once(child.stdout, 'data');
    child.kill('SIGKILL');
    await once(child, 'close');
    const out = await cachedBuild({ cacheRoot: root, key: 'd'.repeat(64), build: dir => writeFile(join(dir, 'bundle'), 'complete') });
    assert.equal(await readFile(join(out, 'bundle'), 'utf8'), 'complete');
  } finally { await rm(root, { recursive: true, force: true }); }
});
