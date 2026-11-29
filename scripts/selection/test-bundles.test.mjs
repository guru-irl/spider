// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { bundleDigest } from './bundle-keys.mjs';
import { buildSelectionMap } from './map.mjs';
import { reduce } from './reduce.mjs';
import { selectTests } from './select.mjs';

const builders = new Map([
  ['vite', new Set(['build', 'createBuilder'])],
  ['rolldown', new Set(['rolldown', 'build', 'watch'])],
  ['esbuild', new Set(['build', 'buildSync', 'context'])],
]);

function rawBuilderImports(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const problems = [];
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const api = builders.get(specifier.text);
        const clause = ts.isImportDeclaration(node) ? node.importClause : node.exportClause;
        if (api && !clause?.isTypeOnly) {
          const bindings = ts.isImportDeclaration(node) ? clause?.namedBindings : clause;
          const named = bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings));
          const defaultImport = ts.isImportDeclaration(node) && node.importClause?.name;
          if (defaultImport || (!named && (clause || ts.isExportDeclaration(node))) ||
            (named && bindings.elements.some(element => !element.isTypeOnly && api.has((element.propertyName ?? element.name).text)))) {
            problems.push(specifier);
          }
        }
      }
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const specifier = node.arguments[0];
      if (specifier && ts.isStringLiteralLike(specifier) && builders.has(specifier.text)) problems.push(specifier);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return problems.map(node => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} (${node.text})`);
}

test('direct bundler imports reject aliases, namespace imports, re-exports, and runtime imports', () => {
  const source = `import { build as bundle } from 'vite';
import { createServer, type build } from 'vite';
import type * as Esbuild from 'esbuild';
export * from 'rolldown';
import * as esbuild from 'esbuild';
const { build } = await import('vite');
const { rolldown } = require('rolldown');`;
  assert.deepEqual(rawBuilderImports('fixture.ts', source), [
    'fixture.ts:1 (vite)', 'fixture.ts:4 (rolldown)', 'fixture.ts:5 (esbuild)',
    'fixture.ts:6 (vite)', 'fixture.ts:7 (rolldown)',
  ]);
});

test('publishes pre-tree-shake inputs, direct reads, and renamed executable bytes from real recording', async t => {
  const root = mkdtempSync(join(tmpdir(), 'selection-bundle-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const raw = join(root, 'raw'), maps = join(root, 'maps');
  const bundleTools = name => fileURLToPath(new URL(name, import.meta.url));
  const run = (script, env = {}) => {
    const args = ['--input-type=module', '-e', script];
    const fixture = { NODE_OPTIONS: '', SPIDER_SELECTION_DIR: '', SPIDER_SELECTION_TEST: '',
      SPIDER_SELECTION_SAVED_NODE_OPTIONS: '', ...env };
    const options = { cwd: root, encoding: 'utf8' };
    if (process.env.SPIDER_SELECTION_DIR) {
      // Set the synthetic context after the enclosing recorder wraps this
      // launch. The child still uses the real hook for its own journal.
      return execFileSync('env', [...Object.entries(fixture).map(([key, value]) => `${key}=${value}`),
        process.execPath, ...args], options);
    }
    return execFileSync(process.execPath, args, { ...options, env: { ...process.env, ...fixture } });
  };
  const entry = 'packages/one/src/main.mjs', testFile = 'packages/one/src/build.test.ts';
  const aliasTest = 'packages/herdr/src/__tests__/herdr-viewer-warning.test.ts';
  const inventoryTest = 'packages/one/src/inventory.test.ts';
  const removed = 'packages/one/src/shaken.js';
  for (const [file, text] of Object.entries({
    [entry]: 'import { unused } from "./shaken.js"; export const marker = "main";',
    [removed]: 'export const unused = "unreachable text";',
    'packages/one/src/other.mjs': 'export const marker = "other";',
    'vite.config.mjs': 'import "./build-options.mjs"; export default {};',
    'build-options.mjs': 'export const onlyConfig = 1;',
  })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  run(`
    const { build } = await import(${JSON.stringify(import.meta.resolve('vite'))});
    const { archiveMaps, sourcemap } = await import(${JSON.stringify(new URL('./build-maps.mjs', import.meta.url).href)});
    for (const name of ['main', 'other']) {
      const staged = name === 'other';
      await build({ logLevel: 'silent', plugins: archiveMaps(staged ? 'intercom' : ''), build: {
        outDir: staged ? 'dist/.intercom-build-synthetic' : 'dist',
        emptyOutDir: false, ssr: 'packages/one/src/' + name + '.mjs', sourcemap,
        rollupOptions: { output: { entryFileNames: name + '.mjs', codeSplitting: false } },
      } });
    }
    const { mkdirSync, renameSync } = await import('node:fs');
    mkdirSync('dist/intercom');
    renameSync('dist/.intercom-build-synthetic/other.mjs', 'dist/intercom/other.mjs');
    `, { SPIDER_BUILD_SOURCEMAP: '1', SPIDER_SELECTION_MAPS: maps, SPIDER_SELECTION_DIR: '' });
  assert.ok(!readFileSync(join(root, 'dist/main.mjs'), 'utf8').includes('unreachable text'));
  assert.ok(existsSync(join(maps, 'main.mjs.artifact.json')), 'the build must archive artifact identity and inputs');
  assert.ok(existsSync(join(maps, 'intercom/other.mjs.artifact.json')), 'staged builds must retain their shipped artifact identity');
  mkdirSync(raw);
  const keys = execFileSync(process.execPath, [bundleTools('./bundle-keys.mjs')], { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } }).trim();
  const recorded = {
    NODE_OPTIONS: `--require=${JSON.stringify(bundleTools('./cov-hook.cjs'))}`,
    SPIDER_SELECTION_DIR: raw, SPIDER_SELECTION_ROOT: root, SPIDER_SELECTION_BUNDLE_KEYS: keys,
    SPIDER_SELECTION_TEST: '',
  };
  run(`
    globalThis[Symbol.for('spider.selection.tag')](${JSON.stringify(testFile)});
    const fs = await import('node:fs');
    fs.readFileSync('dist/main.mjs');
    fs.mkdirSync('.spider/scratch', { recursive: true });
    fs.copyFileSync('dist/intercom/other.mjs', '.spider/scratch/renamed.mjs');`, recorded);
  run(`
    globalThis[Symbol.for('spider.selection.tag')](${JSON.stringify(aliasTest)});
    await import('./.spider/scratch/renamed.mjs');`, recorded);
  run(`
    globalThis[Symbol.for('spider.selection.tag')](${JSON.stringify(inventoryTest)});
    const fs = await import('node:fs');
    fs.readdirSync('dist');`, recorded);
  const inventory = [testFile, aliasTest, inventoryTest];
  const reportFile = join(root, 'report.json'), output = join(root, 'shard.json');
  writeFileSync(reportFile, JSON.stringify({ testResults: inventory.map(file => (
    { name: resolve(root, file), status: 'passed', startTime: 0, endTime: 1 })) }));
  writeFileSync(output, JSON.stringify(reduce({ root, rawDir: raw, mapsDir: maps, reportFile })));
  execFileSync(process.execPath, [bundleTools('./bundle-observations.mjs'), raw, maps, output],
    { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  const { map, problems } = buildSelectionMap({ shards: [JSON.parse(readFileSync(output, 'utf8'))],
    expectedFiles: inventory, commit: 'a'.repeat(40), runId: '4', createdAt: new Date().toISOString() });
  assert.deepEqual(problems, []);
  const artifacts = map.bundleRouting.artifacts;
  const main = artifacts.find(artifact => artifact.path === 'dist/main.mjs');
  assert.equal(main.entry, entry);
  assert.ok(main.inputs.includes(removed));
  assert.ok(main.inputs.includes('build-options.mjs'));
  const { ambiguous, hashes } = map.bundleRouting.tests[testFile];
  assert.equal(ambiguous, false);
  assert.deepEqual(hashes, artifacts.map(artifact => artifact.sha256).sort());
  assert.deepEqual(map.bundleRouting.tests[aliasTest], {
    ambiguous: false, hashes: [artifacts.find(artifact => artifact.path === 'dist/intercom/other.mjs').sha256],
  });
  assert.deepEqual(map.bundleRouting.tests[inventoryTest], { ambiguous: true, hashes });

  const blob = 'b'.repeat(40);
  const options = { head: 'c'.repeat(40), inventory, map, changes: [{ file: removed, status: 'M' }],
    bundleContracts: new Map([[aliasTest, { outputs: ['dist/intercom/other.mjs'], blobs: { [aliasTest]: blob } }]]),
    bundleBlobs: () => new Map([[aliasTest, blob]]), artifactDigest: file => bundleDigest(root, file),
  };
  const unchanged = await selectTests(options);
  assert.deepEqual(Object.keys(unchanged.selected), [testFile, inventoryTest]);
  const other = join(root, 'dist/intercom/other.mjs');
  writeFileSync(other, 'export const marker = "new";');
  const changed = await selectTests(options);
  assert.deepEqual(Object.keys(changed.selected), [aliasTest, testFile, inventoryTest]);
  rmSync(other);
  symlinkSync('../../.spider/scratch/renamed.mjs', other);
  const relocated = await selectTests(options);
  assert.deepEqual(Object.keys(relocated.selected), [aliasTest, testFile, inventoryTest]);
});

test('npm-prepared fixtures match Vitest builds and reuse their stamps', t => {
  const scratch = resolve('.spider/scratch'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'selection-env-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const runId = randomUUID(), log = join(root, 'builds.jsonl');
  const npmEnv = { ...process.env };
  let npmOutput;
  try { npmOutput = execFileSync('npm', ['run', 'env', '--silent'], { encoding: 'utf8' }); }
  catch { throw new Error('Could not inspect npm lifecycle environment'); }
  for (const line of npmOutput.split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) { const key = line.slice(0, index); if (key.startsWith('npm_') || key === 'PATH') npmEnv[key] = line.slice(index + 1); }
  }
  const common = { GITHUB_RUN_ID: '', SPIDER_HERDR_TEST_RUN_ID: runId, SPIDER_TEST_BUNDLE_LOG: log,
    SPIDER_SELECTION_DIR: '', SPIDER_BUILD_SOURCEMAP: '', SPIDER_SELECTION_MAPS: '' };
  const clean = env => { for (const key of ['NODE_ENV', 'TEST', 'VITEST']) delete env[key]; return Object.assign(env, common); };
  const prepare = clean(npmEnv), vitest = Object.assign(clean({ ...process.env }), { NODE_ENV: 'test', TEST: 'true', VITEST: 'true' });
  const helper = new URL('../test-bundle-fixtures.mjs', import.meta.url).href;
  const execute = (script, env) => execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: resolve('.'), env, stdio: 'pipe' });
  const tree = dir => {
    const result = [];
    function visit(path, name = '') {
      for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const file = join(path, entry.name), relative = name ? `${name}/${entry.name}` : entry.name;
        if (entry.isDirectory()) visit(file, relative);
        else result.push([relative, statSync(file).mode & 0o777, createHash('sha256').update(readFileSync(file)).digest('hex')]);
      }
    }
    visit(dir); return result;
  };
  try {
    for (const [kind, builder, method] of [['roam', '../build-roam.mjs', 'buildRoamEntries'], ['intercom', '../build-intercom.mjs', 'buildIntercom']]) {
      const built = join(root, 'prepare', kind), compared = join(root, 'vitest', kind);
      const build = new URL(builder, import.meta.url).href;
      const prepareEnv = { ...prepare, npm_lifecycle_event: `build:${kind}`, npm_lifecycle_script: `node scripts/build-${kind}.mjs` };
      execute(`const b = await import(${JSON.stringify(build)}), h = await import(${JSON.stringify(helper)});
        await b[${JSON.stringify(method)}](${JSON.stringify(built)});
        await h.stampFixture({ ...await h.testBundleOptions(${JSON.stringify(kind)}), prebuilt: ${JSON.stringify(built)} });`, prepareEnv);
      execute(`const b = await import(${JSON.stringify(build)}), h = await import(${JSON.stringify(helper)});
        await b[${JSON.stringify(method)}](${JSON.stringify(compared)});
        await h.cacheFixture({ ...await h.testBundleOptions(${JSON.stringify(kind)}), prebuilt: ${JSON.stringify(built)},
          build: () => { throw new Error('prepared artifact was not reused'); } });`, vitest);
      assert.deepEqual(tree(compared), tree(built), `${kind} output differs between build environments`);
    }
    const preparedRuntime = join(root, 'prepare/runtime'), comparedRuntime = join(root, 'vitest/runtime');
    const preparedFile = join(preparedRuntime, 'remote-runtime.mjs'), comparedFile = join(comparedRuntime, 'remote-runtime.mjs');
    mkdirSync(comparedRuntime, { recursive: true });
    const herdrPrepare = { ...prepare, npm_lifecycle_event: 'build:herdr', npm_lifecycle_script: 'node scripts/build-herdr.mjs' };
    execute(`const { build } = await import('vite'), h = await import(${JSON.stringify(helper)});
      await build({ configFile: ${JSON.stringify(resolve('vite.herdr.config.mjs'))}, mode: 'remote-runtime',
        build: { outDir: ${JSON.stringify(preparedRuntime)}, emptyOutDir: false } });
      await h.stampFixture({ ...await h.testBundleOptions('runtime'), prebuilt: ${JSON.stringify(preparedFile)} });`, herdrPrepare);
    execute(`const { build } = await import('vite'), { writeFile } = await import('node:fs/promises'), h = await import(${JSON.stringify(helper)});
      const built = await build({ configFile: ${JSON.stringify(resolve('vite.herdr.config.mjs'))}, mode: 'remote-runtime',
        logLevel: 'error', build: { write: false, emptyOutDir: false } });
      const entry = (Array.isArray(built) ? built : [built]).flatMap(result => result.output).find(chunk => chunk.type === 'chunk' && chunk.isEntry);
      if (!entry) throw new Error('Runtime build returned no entry');
      await writeFile(${JSON.stringify(comparedFile)}, entry.code);
      await h.cacheFixture({ ...await h.testBundleOptions('runtime'), prebuilt: ${JSON.stringify(preparedFile)},
        build: () => { throw new Error('prepared runtime was not reused'); } });`, vitest);
    assert.deepEqual(tree(comparedRuntime), tree(preparedRuntime), 'runtime output differs between build environments');
    const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => [event.kind, event.action]), [['roam', 'prebuilt'], ['intercom', 'prebuilt'], ['runtime', 'prebuilt']]);
  } finally {
    execute(`const { cleanupLocalTestBundles } = await import(${JSON.stringify(helper)}); await cleanupLocalTestBundles();`, vitest);
  }
});

test('a shared roam fixture keeps source maps available to the recorder', t => {
  const scratch = resolve('.spider/scratch'); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'selection-cache-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const raw = join(root, 'raw'), log = join(root, 'builds.jsonl');
  const fixture = { NODE_OPTIONS: '', GITHUB_RUN_ID: '', SPIDER_HERDR_TEST_RUN_ID: randomUUID(),
    SPIDER_SELECTION_DIR: raw, SPIDER_SELECTION_TEST: '', SPIDER_TEST_BUNDLE_LOG: log };
  const helper = new URL('../test-bundle-fixtures.mjs', import.meta.url).href;
  const run = script => execFileSync('env', [...Object.entries(fixture).map(([key, value]) => `${key}=${value}`),
    process.execPath, '--input-type=module', '-e', script], { cwd: resolve('.'), stdio: 'pipe' });
  try {
    for (const dir of ['one', 'two']) run(`const { buildRoamFixture } = await import(${JSON.stringify(helper)}); await buildRoamFixture(${JSON.stringify(join(root, dir))});`);
    const first = readFileSync(join(root, 'one/cli.mjs')), second = readFileSync(join(root, 'two/cli.mjs'));
    assert.deepEqual(first, second);
    const hash = createHash('sha256').update(second).digest('hex');
    const archived = JSON.parse(readFileSync(join(raw, 'fixture-maps', `${hash}.json`), 'utf8'));
    const base = pathToFileURL(dirname(archived.compiled) + '/');
    const sourceRoot = archived.map.sourceRoot ? new URL(archived.map.sourceRoot.replace(/\/?$/, '/'), base) : base;
    const sources = archived.map.sources.map(source => fileURLToPath(new URL(source, sourceRoot)));
    assert.ok(sources.includes(resolve('packages/roam/src/cli-entry.ts')));
    const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => [event.kind, event.action]), [['roam', 'build']]);
  } finally {
    run(`const { cleanupLocalTestBundles } = await import(${JSON.stringify(helper)}); await cleanupLocalTestBundles();`);
  }
});

test('all test code and fixtures use recorder-aware bundle helpers', () => {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'packages', 'scripts'], { encoding: 'utf8' })
    .split('\0').filter(file => file !== 'scripts/test-fixture-build.ts'
      && /(?:\/(?:__tests__|e2e)\/|\.(?:test|spec|testutil)\.|^scripts\/test-)/.test(file) && /\.[cm]?[jt]sx?$/.test(file));
  const problems = [];
  for (const file of new Set(files)) {
    const source = readFileSync(file, 'utf8');
    if ([...builders.keys()].some(name => source.includes(name))) problems.push(...rawBuilderImports(file, source));
  }
  assert.deepEqual(problems, [], 'Import the builder from scripts/test-fixture-build.ts so its inputs enter the selection map');
});
