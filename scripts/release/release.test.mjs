import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import * as notes from './notes.mjs';

const policy = async () => import('./plan.mjs');
const history = async () => import('./history.mjs');
const stamp = async () => import('./stamp.mjs');
const repo = 'example/spider';
const sha = 'a'.repeat(40);
const second = 'b'.repeat(40);
const third = 'c'.repeat(40);

function fixture(t) {
  const scratch = resolve('.spider/scratch');
  mkdirSync(scratch, { recursive: true });
  const cwd = mkdtempSync(join(scratch, 'release-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Release Fixture', '-c', 'user.email=release@example.invalid',
    '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, encoding: 'utf8' }).trim();
  return { cwd, git };
}

const commit = (subject, trailers = [], oid = sha) => ({ sha: oid, subject, trailers });
const green = { event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'success' };
const plan = ({ planRelease }, commits, opts) => planRelease({ baseTag: 'v0.9.4', head: sha, commits, ci: green, ...opts });

test('cadence allows tagging only when no release is still a draft', t => {
  const { cwd } = fixture(t);
  const output = join(cwd, 'output');
  const summary = join(cwd, 'summary');
  const check = drafts => {
    writeFileSync(output, '');
    writeFileSync(summary, '');
    execFileSync(process.execPath, ['scripts/release/plan.mjs', '--check-drafts'], {
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, DRAFT_IDS: drafts },
    });
    return readFileSync(output, 'utf8').trim();
  };
  assert.equal(check(''), 'ready=true');
  assert.equal(check('123\n456'), 'ready=false');
  assert.match(readFileSync(summary, 'utf8'), /Skipped: .*draft/);
});

test('fixes, performance changes, and reverts bump the patch', async () => {
  const p = await policy();
  for (const subject of ['fix(roam): link status', 'perf: shrink the bundle', 'Revert "change status"']) {
    assert.equal(plan(p, [commit(subject)]).tag, 'v0.9.5');
  }
});

test('features and breaking changes bump the minor', async () => {
  const p = await policy();
  for (const change of [commit('feat: add colors'), commit('refactor!: change the inputs'),
    { ...commit('refactor(api): change the inputs'), breaking: true }]) {
    assert.equal(plan(p, [change]).tag, 'v0.10.0');
  }
});

test('an override changes the bump, not release eligibility', async () => {
  const p = await policy();
  assert.equal(plan(p, [commit('feat: add colors')], { bump: 'patch' }).tag, 'v0.9.5');
  assert.equal(plan(p, [commit('fix: retain state')], { bump: 'minor' }).tag, 'v0.10.0');
  assert.equal(plan(p, [commit('chore: tidy files')], { bump: 'minor' }).skip, 'no user-facing changes');
  assert.throws(() => plan(p, [commit('fix: retain state')], { bump: 'major' }), /bump/i);
});

test('live cadence needs unreleased user changes and successful push CI for the exact main SHA', async () => {
  const p = await policy();
  assert.equal(plan(p, []).skip, 'no commits since v0.9.4');
  assert.equal(plan(p, [commit('test: cover the registry'), commit('docs: fix a typo')]).skip, 'no user-facing changes');
  assert.equal(plan(p, [commit('fix: retain state')]).skip, undefined);
  for (const ci of [null, { ...green, conclusion: 'failure' }, { ...green, status: 'queued' },
    { ...green, event: 'workflow_dispatch' }, { ...green, head_sha: second }, { ...green, head_branch: 'feature' }]) {
    assert.match(plan(p, [commit('fix: retain state')], { ci }).skip, /main push CI/);
  }
  const preview = plan(p, [commit('fix: retain state')], { dryRun: true, ci: null });
  assert.equal(preview.tag, 'v0.9.5');
  assert.match(preview.wouldSkip, /main push CI/);
});

test('Git extracts real trailers, excludes the candidate tag, and finds the added roaming guide', async (t) => {
  const { cwd, git } = fixture(t);
  const { previousTag, readHistory, addsRoamingGuide } = await history();
  git('init', '-q');
  git('commit', '--allow-empty', '-m', 'Initial commit');
  git('tag', 'v0.9.4');
  git('tag', 'v-preview');
  git('commit', '--allow-empty', '-m', 'fix(roam): repair reconnect', '-m',
    'Release-note: This prose is not a trailer.\n\nSee the change below.', '-m',
    'Release-note: Reconnect from the pane\n after a network interruption.\nBREAKING CHANGE: Old peers must upgrade.');
  mkdirSync(join(cwd, 'docs/guide'), { recursive: true });
  writeFileSync(join(cwd, 'docs/guide/roaming-upgrade.md'), 'Upgrade steps.\n');
  git('add', 'docs/guide/roaming-upgrade.md');
  git('commit', '-m', 'docs(roam): add the upgrade guide');
  git('tag', '-a', 'v0.10.0', '-m', 'Release');
  assert.equal(previousTag('HEAD', 'v0.10.0', cwd), 'v0.9.4');
  const changes = readHistory('v0.9.4', 'HEAD', cwd);
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1].trailers, ['Reconnect from the pane after a network interruption.']);
  assert.equal(changes[1].breaking, true);
  assert.equal(addsRoamingGuide('v0.9.4', 'HEAD', cwd), true);
  assert.equal(addsRoamingGuide('v0.10.0', 'HEAD', cwd), false);
  mkdirSync(join(cwd, 'packages/roam/src'), { recursive: true });
  writeFileSync(join(cwd, 'packages/roam/src/legacy-upgrade.ts'), 'export {};\n');
  git('add', 'packages/roam/src/legacy-upgrade.ts');
  git('commit', '-m', 'feat(roam): add the upgrade guard');
  assert.equal(addsRoamingGuide('v0.10.0', 'HEAD', cwd), true);
});

test('drafts direct the editor to the skill and keep every subject and trailer out of the body', () => {
  const { body, evidence } = notes.buildReleaseNotes({ tag: 'v0.10.0', repo, commits: [
    commit('feat(herdr): open a saved pane (#31)', ['Open it, and.', 'None (tests only).', 'Show hosted subagents.']),
    commit('fix(roam): restore the active session', ['none.'], second),
    commit('perf: reduce startup work', [], third),
  ], roamingGuide: true });
  assert.match(body, /\/skill:release-notes/);
  assert.doesNotMatch(body, /\/commit\/|\/pull\//);
  assert.doesNotMatch(body + evidence, /hosted subagents/);
  assert.match(evidence, /open a saved pane/);
  assert.match(evidence, /Release-note: Open it, and\./);
  assert.doesNotMatch(body, /saved pane|open it|none\b|restore the active|reduce startup/i);
  assert.match(body, /pi install npm:@guru-irl\/spider@https:\/\/github\.com\/example\/spider\/releases\/latest\/download\/guru-irl-spider\.tgz/);
  assert.match(body, /pi update npm:/);
  assert.match(body, /If you use roaming, upgrade every machine together\./);
  assert.match(body, /\/blob\/v0\.10\.0\/docs\/guide\/roaming-upgrade\.md/);
  assert.match(evidence, /## New\n\n- .*\/commit\/a{40}/);
  assert.match(evidence, /## Fixed\n\n- .*\/commit\/b{40}/);
  assert.match(evidence, /## Improved\n\n- .*\/commit\/c{40}/);
});

test('evidence groups related commits under one merged main PR and flags breaking changes', () => {
  const prs = notes.mergedPullNumbers({ c0: { associatedPullRequests: { nodes: [
    { number: 31, state: 'CLOSED', baseRefName: 'main' },
    { number: 15, state: 'MERGED', baseRefName: 'feature' },
    { number: 42, state: 'MERGED', baseRefName: 'main' },
  ] } }, c1: { associatedPullRequests: { nodes: [{ number: 42, state: 'MERGED', baseRefName: 'main' }] } } }, [sha, second]);
  const { evidence } = notes.buildReleaseNotes({ tag: 'v0.10.0', repo, commits: [
    commit('fix: restore the session'), commit('feat!: change the format', [], second),
  ], prs });
  assert.match(evidence, /## Breaking changes or upgrade steps\n\n- .*\/pull\/42\).*\/commit\/a{40}.*\/commit\/b{40}/);
  assert.equal(evidence.match(/\/pull\/42/g).length, 1);
  assert.doesNotMatch(evidence, /## Fixed|pull\/31|pull\/15/);
});

test('evidence excludes maintenance, test-only fixes, CI and withheld topics even with trailers', () => {
  const commits = [
    ['test: add checks'], ['docs: edit guide'], ['ci: check package'],
    ['fix: update fixtures', 'src/a.test.ts'], ['fix: change timeout', '.github/workflows/test.yml'],
    ['fix: stop hosted subagents'], ['feat: sync receipts'], ['fix: refuse old pair state'], ['fix: provision boxes'],
  ].map(([subject, file = 'src/a.ts'], i) => ({ ...commit(subject, ['Show this.'], String(i).repeat(40)), files: [file] }));
  const { evidence } = notes.buildReleaseNotes({ tag: 'v0.10.0', repo, commits });
  assert.doesNotMatch(evidence, /\/commit\/|Show this|## /);
});

test('history folds commits confined to plumbing paths but keeps mixed changes', async (t) => {
  const { cwd, git } = fixture(t);
  const { readHistory } = await history();
  const { buildReleaseNotes } = notes;
  git('init', '-q');
  git('commit', '--allow-empty', '-m', 'Initial commit');
  git('tag', 'v0.9.4');
  const files = [
    'packages/roam/src/hub.ts',
    'packages/roam/src/__tests__/sync.test.ts',
    'packages/roam/src/mirrors.ts',
    'packages/roam/src/provision-remote-script.ts',
    'packages/roam/src/relocate/relay-soak.ts',
    'packages/roam/src/legacy-pair-upgrade.ts',
    'packages/subagents/src/roam-origin.ts',
  ];
  for (const [i, file] of files.entries()) {
    mkdirSync(join(cwd, file, '..'), { recursive: true });
    writeFileSync(join(cwd, file), 'content');
    git('add', file);
    git('commit', '-m', `fix(roam): Internal update ${i}`);
  }
  writeFileSync(join(cwd, files[0]), 'changed');
  writeFileSync(join(cwd, 'public.txt'), 'public');
  git('add', files[0], 'public.txt');
  git('commit', '-m', 'fix(roam): Mixed visible change');
  git('mv', files[1], 'moved.txt');
  git('commit', '-m', 'fix(roam): Moved data');
  git('commit', '--allow-empty', '-m', 'fix(roam): Empty visible change');
  const commits = readHistory('v0.9.4', 'HEAD', cwd);
  const { evidence } = buildReleaseNotes({ tag: 'v0.10.0', repo, commits });
  for (const { subject, sha } of commits) {
    assert.equal(evidence.includes(`/commit/${sha}`), !/Internal update|Initial commit/.test(subject), subject);
  }
});

const finalNotes = text => `Spider remembers your session.\n\n## Fixed\n\n- ${text}\n`;

test('final review allows install instructions last and sentences starting with None', () => {
  const install = '\n## Install or update\n\n- Quit Pi before installing.\n';
  const good = finalNotes('None of your settings change.');
  assert.doesNotThrow(() => notes.checkReleaseNotes(good + install));
  const { body } = notes.buildReleaseNotes({ tag: 'v0.10.0', repo, commits: [], roamingGuide: true });
  assert.doesNotThrow(() => notes.checkReleaseNotes(body.replace(/^.+/, 'Spider remembers your session.')));
  assert.throws(() => notes.checkReleaseNotes(good + install + '## Breaking changes or upgrade steps\n- Restart Pi.'));
  assert.throws(() => notes.checkReleaseNotes(finalNotes('N/A.')));
});

test('final review accepts grouped prose and refuses a draft, empty groups, duplicates and placeholders', () => {
  const good = finalNotes('Reconnecting keeps your active session open.');
  assert.doesNotThrow(() => notes.checkReleaseNotes(good + '\n## Breaking changes or upgrade steps\n\n- Restart Pi.\n'));
  for (const bad of [notes.buildReleaseNotes({ tag: 'v0.10.0', repo, commits: [] }).body,
    '', good + '\n## New\n- Another feature.\n', good + '\n## Fixed\n- Another fix.\n',
    good + '\n## New\n', good + '- Reconnecting keeps your active session open.\n',
    good.replace('Fixed', 'Highlights'), good.replace('- Reconnecting', 'Reconnecting'),
    finalNotes('None (tests only).'), finalNotes('none.'),
    finalNotes('Keeps your session, and.'), finalNotes('A change. None (tests only).'), finalNotes('x'.repeat(60_000) + '.')]) {
    assert.throws(() => notes.checkReleaseNotes(bad), bad.slice(0, 100));
  }
});

test('review checks the opening and bullets for withheld topics, paths, hostnames and unshipped models', () => {
  for (const bad of ['SOAK kit', 'provisioning', 'hub', 'mirror', 'sync proof', 'pairing', 'remote subagents',
    'devtunnel', 'codespaces', 'dev boxes', '/Users/example/file', 'host.local',
    'gpt-6.2-sol', 'claude-unknown', 'gpt-6-terra', 'gpt-6.1-sol-preview', 'private-luna', 'private-terra2']) {
    for (const text of [finalNotes(`Unsafe ${bad}.`), finalNotes('Safe.').replace('Spider', bad)]) {
      assert.throws(() => notes.checkReleaseNotes(text), /Unsafe public release text/, bad);
    }
  }
  for (const model of ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-sol', 'claude-opus-5.5']) {
    assert.doesNotThrow(() => notes.checkReleaseNotes(finalNotes(`Use ${model}.`)));
  }
});

test('stamp changes the package version without changing the lockfile', async (t) => {
  const { cwd } = fixture(t);
  const { stampPackage } = await stamp();
  const write = (name, value) => writeFileSync(join(cwd, name), `${JSON.stringify(value, null, 2)}\n`);
  const read = name => JSON.parse(readFileSync(join(cwd, name), 'utf8'));
  write('package.json', { version: '0.1.0', dependencies: { widget: '^1.2.0' } });
  write('package-lock.json', { version: '0.1.0', packages: { '': { version: '0.1.0' }, 'node_modules/widget': { version: '1.2.3' } } });
  assert.throws(() => stampPackage('not-a-tag', cwd), /tag/i);
  stampPackage('v0.2.0', cwd);
  stampPackage('v0.2.0', cwd);
  assert.deepEqual(read('package.json'), { version: '0.2.0', dependencies: { widget: '^1.2.0' } });
  assert.deepEqual(read('package-lock.json'), { version: '0.1.0', packages: { '': { version: '0.1.0' }, 'node_modules/widget': { version: '1.2.3' } } });
});

test('the release shrinkwrap keeps the tested runtime versions and all platform variants', async () => {
  const { releaseShrinkwrap } = await import('./runtime-lock.mjs');
  const manifest = { name: 'extension', version: '2.0.0', dependencies: { widget: '^1.0.0' },
    peerDependencies: { '@earendil-works/pi-tui': '*' }, devDependencies: { helper: '^1.0.0' }, workspaces: ['parts/*'] };
  const runtime = {
    'node_modules/widget': { version: '1.2.0', dependencies: { helper: '^2.0.0' }, optionalDependencies: { 'widget-linux-x64': '1.2.0' } },
    'node_modules/widget/node_modules/helper': { version: '2.3.0' },
    'node_modules/widget-linux-x64': { version: '1.2.0', optional: true, os: ['linux'], cpu: ['x64'] },
  };
  const sourceLock = { version: '1.0.0', lockfileVersion: 3, packages: {
    '': { ...manifest, version: '1.0.0' }, ...runtime,
    'node_modules/helper': { version: '1.0.0', dev: true },
    'node_modules/@earendil-works/pi-tui': { version: '1.5.2', peer: true },
    'node_modules/core': { resolved: 'parts/core', link: true }, 'parts/core': { version: '1.0.0' },
  } };
  const shrinkwrap = releaseShrinkwrap(manifest, sourceLock);
  assert.equal(shrinkwrap.version, '2.0.0');
  assert.deepEqual(shrinkwrap.packages, {
    '': { name: 'extension', version: '2.0.0', dependencies: { widget: '^1.0.0' } }, ...runtime,
  });
});

test('release resolution refuses lockfile drift even when the version and URL match', async () => {
  const { assertSameReleaseResolution } = await import('./runtime-lock.mjs');
  const widget = { version: '1.2.0', resolved: 'https://registry.npmjs.org/widget/-/widget-1.2.0.tgz', integrity: 'sha512-tested' };
  const seed = { packages: { 'node_modules/widget': widget } };
  assert.doesNotThrow(() => assertSameReleaseResolution(seed, structuredClone(seed)));
  assert.throws(() => assertSameReleaseResolution(seed, { packages: {
    'node_modules/widget': { ...widget, integrity: 'sha512-different' },
  } }), /Release dependency resolution differs from CI/);
});

test('the release shrinkwrap refuses a runtime dependency that resolves to a workspace', async () => {
  const { releaseShrinkwrap } = await import('./runtime-lock.mjs');
  const manifest = { name: 'extension', version: '2.0.0', dependencies: { widget: '^1.0.0' } };
  const lock = { lockfileVersion: 3, packages: {
    'node_modules/widget': { version: '1.2.0', dependencies: { core: '*' } },
    'node_modules/core': { resolved: 'parts/core', link: true },
    'parts/core': { version: '1.0.0' },
  } };
  assert.throws(() => releaseShrinkwrap(manifest, lock), /No locked runtime package for node_modules\/widget -> core/);
});

test('registry readback waits for the exact release to advertise a boolean true', async () => {
  const { verifyRegistryShrinkwrap } = await import('./verify-registry-shrinkwrap.mjs');
  const versions = { '1.0.0': { _hasShrinkwrap: true } };
  const replies = [new Response(null, { status: 404 }), Response.json({ versions }),
    Response.json({ versions: { ...versions, '2.0.0': { _hasShrinkwrap: true } } })];
  const reads = [];
  await verifyRegistryShrinkwrap('example', '2.0.0', { pollInterval: 0, request: async (url, options) => {
    reads.push([url, options.headers.Accept]);
    return replies[reads.length - 1];
  } });
  assert.deepEqual(reads, Array(3).fill(['https://registry.npmjs.org/example', 'application/vnd.npm.install-v1+json']));
});

for (const [label, manifest] of [['false', { _hasShrinkwrap: false }], ['missing', {}], ['a string', { _hasShrinkwrap: 'true' }]]) {
  test(`registry readback refuses to promote if the release flag is ${label}`, async () => {
    const { verifyRegistryShrinkwrap } = await import('./verify-registry-shrinkwrap.mjs');
    const controller = new AbortController();
    let reads = 0;
    await assert.rejects(verifyRegistryShrinkwrap('example', '2.0.0', {
      signal: controller.signal, pollInterval: 0, request: async () => {
        if (++reads === 2) controller.abort();
        return Response.json({ versions: { '2.0.0': manifest } });
      },
    }), /Did not move latest.*deprecate/);
    assert.equal(reads, 2);
  });
}

test('registry readback fails closed when the deadline aborts an in-flight request', async () => {
  const { verifyRegistryShrinkwrap } = await import('./verify-registry-shrinkwrap.mjs');
  const controller = new AbortController();
  let reads = 0;
  await assert.rejects(verifyRegistryShrinkwrap('example', '2.0.0', {
    signal: controller.signal, pollInterval: 0, request: async (url, { signal }) => {
      reads++;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        controller.abort(new DOMException('Deadline reached', 'TimeoutError'));
      });
    },
  }), /Did not move latest.*deprecate/);
  assert.equal(reads, 1);
});

test('the installed runtime check catches a different hoisted version and a copied Pi peer', async (t) => {
  const { cwd } = fixture(t);
  const { assertInstalledRuntime } = await import('./runtime-lock.mjs');
  const manifest = { name: 'extension', version: '1.0.0', dependencies: { widget: '^1.0.0' },
    peerDependencies: { '@earendil-works/pi-tui': '*' }, overrides: { widget: '^1.0.0', helper: '^2.0.0' } };
  const lock = { packages: {
    'node_modules/widget': { version: '1.2.0', dependencies: { helper: '^1.0.0' } },
    'node_modules/helper': { version: '2.1.0' },
    'node_modules/dev-tool': { version: '1.0.0', dev: true },
  } };
  const install = (location, packageJson) => {
    const path = join(cwd, 'node_modules', location);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify(packageJson));
  };
  install('extension', manifest);
  install('widget', { version: '1.2.0', dependencies: { helper: '^1.0.0' } });
  install('helper', { version: '1.1.0' });
  assert.throws(() => assertInstalledRuntime(cwd, manifest, lock), /helper.*1\.1\.0.*2\.1\.0/);
  install('helper', { version: '2.1.0' });
  assert.deepEqual(assertInstalledRuntime(cwd, manifest, lock), ['helper@2.1.0', 'widget@1.2.0']);
  install('extension/node_modules/@earendil-works/pi-tui', { version: '1.5.2' });
  assert.throws(() => assertInstalledRuntime(cwd, manifest, lock), /Pi peer @earendil-works\/pi-tui/);
});
