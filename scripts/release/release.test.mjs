import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const policy = async () => import('./plan.mjs');
const notes = async () => import('./notes.mjs');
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

test('notes preserve highlight wording, group changes, and link to the merged PR when GitHub has one', async () => {
  const { renderNotes, mergedPullNumbers } = await notes();
  const prs = mergedPullNumbers({ c0: { associatedPullRequests: { nodes: [
    { number: 31, state: 'CLOSED', baseRefName: 'main' },
    { number: 15, state: 'MERGED', baseRefName: 'feature' },
    { number: 42, state: 'MERGED', baseRefName: 'main' },
  ] } }, c1: { associatedPullRequests: { nodes: [] } } }, [sha, second]);
  const markdown = renderNotes({ tag: 'v0.10.0', repo, commits: [
    commit('feat(herdr): open a saved pane (#31)', ['Open a saved pane with one key.']),
    commit('fix(roam): restore the active session', [], second),
    commit('perf: reduce startup work', [], third),
    commit('test(herdr): cover saved panes'), commit('docs(roam): document the guard'),
    commit('fix(memory): retain context'), commit('feat(agents): inspect runs'),
    commit('feat(ui): add a compact header'), commit('feat(search): find earlier replies'), commit('fix: keep the current mode'),
  ], prs, roamingGuide: true });
  assert.match(markdown, /^# Spider v0\.10\.0\n\nOpen a saved pane with one key\.\n\n## Highlights/m);
  assert.match(markdown, /## Highlights\n\n- Open a saved pane with one key\./);
  assert.match(markdown, /## Herdr\n\n- Open a saved pane\. \[Commit [a-f]+\]\(https:\/\/github\.com\/example\/spider\/commit\/a{40}\) · \[PR #42\]\(https:\/\/github\.com\/example\/spider\/pull\/42\)/);
  assert.match(markdown, /## Roaming \(preview\)\n\n- Restore the active session\./);
  for (const heading of ['Performance', 'Memory and learning', 'Subagents', 'Interface', 'Search and execution', 'Fixes']) {
    assert.ok(markdown.includes(`## ${heading}\n`));
  }
  assert.match(markdown, /Maintenance: 2 commits\./);
  assert.doesNotMatch(markdown, /Cover saved panes|pull\/31|pull\/15/);
  assert.match(markdown, /pi install npm:@guru-irl\/spider@https:\/\/github\.com\/example\/spider\/releases\/latest\/download\/guru-irl-spider\.tgz/);
  assert.match(markdown, /pi update npm:/);
  assert.match(markdown, /If you use roaming, upgrade every machine together\./);
  assert.match(markdown, /\/blob\/v0\.10\.0\/docs\/guide\/roaming-upgrade\.md/);
});

test('notes escape Markdown and omit emoji, absolute local paths, and host addresses', async () => {
  const { renderNotes } = await notes();
  const markdown = renderNotes({ tag: 'v0.10.0', repo, commits: [
    commit('fix: retain [mode] at /home/sample/private ☀️'),
    commit('feat: read https://private.example/path', ['Use the [local] mode at build-42.internal. 🔧']),
  ] });
  assert.match(markdown, /Retain \\\[mode\\\] at \[omitted\]\./);
  assert.match(markdown, /Use the \\\[local\\\] mode at \[omitted\]\./);
  assert.doesNotMatch(markdown, /private\.example|build-42\.internal|\/home\/sample|☀|🔧/u);
});

test('curated notes at the released commit win over trailers and working tree changes', async (t) => {
  const { cwd, git } = fixture(t);
  const { readCuratedReleaseNotes, buildReleaseNotes } = await notes();
  git('init', '-q');
  git('commit', '--allow-empty', '-m', 'Initial commit');
  const before = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'docs/releases'), { recursive: true });
  const path = join(cwd, 'docs/releases/v0.10.0.md');
  writeFileSync(path, 'A written opening.\n\n- First highlight.\n- Second highlight.\n');
  assert.equal(readCuratedReleaseNotes('v0.10.0', before, cwd), undefined);
  git('add', 'docs/releases/v0.10.0.md');
  git('commit', '-m', 'Add curated notes');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(path, 'Uncommitted opening.\n\n- Uncommitted highlight.\n');
  const curated = readCuratedReleaseNotes('v0.10.0', head, cwd);
  const commits = Array.from({ length: 100 }, (_, i) => commit(`feat(herdr): private subject ${i}`, ['Trailer highlight.'], i.toString(16).padStart(40, 'a')));
  const { full, body } = buildReleaseNotes({ tag: 'v0.10.0', repo, curated, commits }, 8_000);
  for (const markdown of [full, body]) {
    assert.match(markdown, /^# Spider v0\.10\.0\n\nA written opening\.\n\n## Highlights\n\n- First highlight\.\n- Second highlight\./);
    assert.doesNotMatch(markdown.split('## Highlights')[0], /private subject|Trailer highlight|Uncommitted/);
    assert.doesNotMatch(markdown, /Trailer highlight|Uncommitted/);
  }
});

test('trailers supply the opening and all highlights when there is no curated file', async () => {
  const { renderNotes } = await notes();
  const markdown = renderNotes({ tag: 'v0.10.0', repo, commits: [
    commit('feat(herdr): secret first subject', ['First trailer.', 'Second trailer.']),
    commit('fix: secret second subject', ['Third trailer.', 'First trailer.'], second),
  ] });
  assert.match(markdown, /^# Spider v0\.10\.0\n\nFirst trailer\. Second trailer\.\n\n## Highlights\n\n- First trailer\.\n- Second trailer\.\n- Third trailer\.\n- First trailer\./);
  assert.doesNotMatch(markdown.split('## Highlights')[0], /secret/);
});

test('without curated notes or trailers the opening is neutral, not a subject', async () => {
  const { renderNotes } = await notes();
  const markdown = renderNotes({ tag: 'v0.10.0', repo, commits: [
    commit('feat(herdr): secret first subject'), commit('fix: secret second subject', [], second),
  ] });
  assert.match(markdown, /^# Spider v0\.10\.0\n\nThis release has 2 user-facing changes in Herdr and Fixes\.\n/);
  assert.doesNotMatch(markdown.split('\n\n')[1], /secret/);
  const empty = renderNotes({ tag: 'v0.10.0', repo, commits: [] });
  assert.match(empty, /This release has no user-facing changes\./);
});

test('long release notes use a compact body with highlights, counts, asset link, and install section', async () => {
  const { buildReleaseNotes } = await notes();
  const commits = Array.from({ length: 300 }, (_, i) => commit(`fix(herdr): keep the pane online after reconnecting to a session number ${i}`, [], i.toString(16).padStart(40, 'a')));
  const curated = { opening: 'A useful release.', highlights: ['One highlight.', 'Another highlight.'] };
  const { full, body } = buildReleaseNotes({ tag: 'v0.10.0', repo, commits, curated }, 8000);
  assert.ok(Buffer.byteLength(full) > 8000);
  assert.ok(Buffer.byteLength(body) < 8000);
  assert.match(body, /^# Spider v0\.10\.0\n\nA useful release\.\n\n## Highlights\n\n- One highlight\.\n- Another highlight\.\n\n## Changes\n\n- Herdr: 300 changes\n\n\[Download the full release notes\]/);
  assert.match(body, /releases\/download\/v0\.10\.0\/release-notes\.md/);
  assert.match(body, /## Install or update\n/);
  assert.equal(body.slice(body.indexOf('## Install or update')), full.slice(full.indexOf('## Install or update')));
  assert.doesNotMatch(body, /Maintenance:|\[Commit /);
});

test('compact notes remain bounded when there are many long highlights', async () => {
  const { buildReleaseNotes } = await notes();
  const commits = Array.from({ length: 100 }, (_, i) => commit(`fix: private subject ${i}`, [`Highlight ${i} ${'x'.repeat(250)}.`], i.toString(16).padStart(40, 'a')));
  const { full, body } = buildReleaseNotes({ tag: 'v0.10.0', repo, commits }, 8000);
  assert.ok(Buffer.byteLength(full) > 8000);
  assert.ok(Buffer.byteLength(body) <= 8000);
  assert.match(body, /More highlights.*full release notes/i);
  assert.match(body, /## Changes\n/);
  assert.match(body, /## Install or update\n/);
});

test('compact notes remain well below the default release body limit', async () => {
  const { buildReleaseNotes } = await notes();
  const commits = Array.from({ length: 250 }, (_, i) => commit(`fix: private subject ${i}`, [`Highlight ${i} ${'é'.repeat(150)}.`], i.toString(16).padStart(40, 'a')));
  const { full, body } = buildReleaseNotes({ tag: 'v0.10.0', repo, commits });
  assert.ok(Buffer.byteLength(full) > 60_000);
  assert.ok(Buffer.byteLength(body) <= 12_000);
  assert.match(body, /More highlights.*full release notes/i);
});

test('withheld subjects are counted per section without exposing their subjects or trailers', async () => {
  const { buildReleaseNotes } = await notes();
  const commits = [
    commit('fix(roam): Sync soak receipts', ['Soak receipt details.']),
    commit('feat(roam): Provision boxes', [], second),
    commit(`fix(roam): Restore a session ${'x'.repeat(2500)}`, [], third),
  ];
  const { full, body } = buildReleaseNotes({ tag: 'v0.10.0', repo, commits }, 2000);
  assert.match(full, /## Roaming \(preview\)[\s\S]*Restore a session[\s\S]*and 2 internal roaming changes\./);
  assert.doesNotMatch(full, /soak|provision/i);
  assert.doesNotMatch(body, /soak|provision/i);
  assert.match(body, /Roaming \(preview\): 3 changes/);
});

test('pair, hosted subagent, and sync variants are also withheld', async () => {
  const { renderNotes } = await notes();
  const markdown = renderNotes({ tag: 'v0.10.0', repo, commits: [
    commit('fix(roam): Refuse old pair state'),
    commit('fix(roam): Stop hosted subagents', [], second),
    commit('fix(roam): Retry sync operations', [], third),
  ] });
  assert.match(markdown, /and 3 internal roaming changes\./);
  assert.doesNotMatch(markdown, /\bpair\b|\bhosted subagents\b|\bsync\b/i);
});

test('history folds commits confined to plumbing paths but keeps mixed changes', async (t) => {
  const { cwd, git } = fixture(t);
  const { readHistory } = await history();
  const { renderNotes } = await notes();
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
  const markdown = renderNotes({ tag: 'v0.10.0', repo, commits });
  assert.match(markdown, /Mixed visible change/);
  assert.match(markdown, /Moved data/);
  assert.match(markdown, /Empty visible change/);
  assert.match(markdown, /and 7 internal roaming changes\./);
  assert.doesNotMatch(markdown, /Internal update [0-6]/);
});

test('curated text rejects withheld topics, local paths and local hostnames with the offending line', async () => {
  const { renderNotes } = await notes();
  for (const bad of ['SOAK kit', 'provisioning', 'hub', 'mirror', 'sync proof', 'pairing', 'remote subagents',
    'devtunnel', 'codespaces', 'dev boxes', '/Users/example/file', 'host.local']) {
    for (const curated of [
      { opening: `Unsafe ${bad}.`, highlights: ['Safe highlight.'] },
      { opening: 'Safe opening.', highlights: [`Unsafe ${bad}.`] },
    ]) {
      assert.throws(() => renderNotes({ tag: 'v0.10.0', repo, commits: [], curated }), error =>
        error.message.includes(`Unsafe ${bad}.`), bad);
    }
  }
  assert.doesNotThrow(() => renderNotes({ tag: 'v0.10.0', repo, commits: [], curated: {
    opening: 'A soaked dish and a mirrored display.', highlights: ['A hubcap.'],
  } }));
});

test('the final notes reject unshipped model IDs but accept exact shipped defaults', async () => {
  const { renderNotes } = await notes();
  for (const model of ['gpt-6.2-sol', 'claude-unknown', 'gpt-6-terra', 'gpt-6.1-sol-preview', 'private-luna', 'private-terra2']) {
    assert.throws(() => renderNotes({ tag: 'v0.10.0', repo, commits: [commit(`fix: Use ${model}`)] }),
      error => error.message.includes(model), model);
  }
  for (const model of ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-sol', 'claude-opus-5.5']) {
    assert.match(renderNotes({ tag: 'v0.10.0', repo, commits: [commit(`fix: Use ${model}`)] }), new RegExp(model.replaceAll('.', '\\.')));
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
