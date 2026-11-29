import { execFileSync } from 'node:child_process';

const VERSION_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function tagVersion(tag) {
  const match = VERSION_TAG.exec(tag);
  if (!match || !match.slice(1).every(part => Number.isSafeInteger(Number(part)))) {
    throw new Error('Expected a stable version tag in the form vMAJOR.MINOR.PATCH');
  }
  return match[0].slice(1);
}

export function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd();
}

export function previousTag(head, releaseTag, cwd) {
  const upper = releaseTag && tagVersion(releaseTag).split('.').map(Number);
  const tags = git(['tag', '--merged', head, '--sort=-version:refname', '--list', 'v*'], cwd);
  return tags.split('\n').find(tag => {
    if (!VERSION_TAG.test(tag)) return false;
    if (!upper) return true;
    const parts = tagVersion(tag).split('.').map(Number);
    const firstDifference = parts.findIndex((part, i) => part !== upper[i]);
    return firstDifference !== -1 && parts[firstDifference] < upper[firstDifference];
  });
}

const range = (base, head) => base ? `refs/tags/${base}..${head}` : head;

export function readHistory(base, head, cwd) {
  const format = 'tformat:%H%x00%s%x00%(trailers:only,key=Release-note,valueonly,unfold=true,separator=%x1f)%x00%b';
  const fields = git(['-c', 'trailer.release-note.key=Release-note', 'log', '-z', `--format=${format}`, range(base, head), '--'], cwd).split('\0');
  fields.pop();
  const commits = [];
  for (let i = 0; i < fields.length; i += 4) {
    // Git trailer tokens cannot contain spaces, but Conventional Commits
    // accepts both BREAKING CHANGE and BREAKING-CHANGE in the footer.
    const footer = fields[i + 3].trimEnd().split(/\n\s*\n/).at(-1);
    commits.push({
      sha: fields[i], subject: fields[i + 1], trailers: fields[i + 2].split('\x1f').filter(Boolean),
      breaking: /^BREAKING[ -]CHANGE:\s+\S/m.test(footer),
    });
  }
  // Disable rename detection so a move across the boundary includes both paths.
  // For merges, collect paths against every parent before classifying a commit.
  const paths = git(['log', '--root', '-m', '--no-renames', '--name-only', '-z',
    '--format=format:%x00%H%x00', range(base, head), '--'], cwd);
  const bySha = new Map(commits.map(commit => [commit.sha, commit]));
  for (const commit of commits) commit.files = [];
  for (const record of paths.split(/\0{2,}/)) {
    const [sha, ...files] = record.replace(/^\0/, '').split('\0');
    if (!sha) continue;
    const commit = bySha.get(sha);
    if (!commit) throw new Error('Unrecognized commit in changed-file history');
    if (files.length && files[0].startsWith('\n')) files[0] = files[0].slice(1);
    commit.files.push(...files.filter(Boolean));
  }
  return commits;
}

export function addsRoamingGuide(base, head, cwd) {
  const guide = 'docs/guide/roaming-upgrade.md';
  const guard = 'packages/roam/src/legacy-upgrade.ts';
  return Boolean(git(['ls-tree', head, '--', guide], cwd) &&
    git(['log', '--diff-filter=A', '--format=%H', range(base, head), '--', guide, guard], cwd));
}

export function describeCommit(commit) {
  const conventional = /^([a-z][a-z-]*)(?:\(([^)]+)\))?(!)?:\s+(.+)$/i.exec(commit.subject);
  const revert = /^Revert "(.+)"$/.exec(commit.subject);
  const type = conventional?.[1].toLowerCase() ?? (revert ? 'revert' : '');
  const breaking = Boolean(conventional?.[3] || commit.breaking);
  return {
    ...commit,
    type,
    scope: (conventional?.[2] ?? '').toLowerCase(),
    detail: conventional?.[4] ?? (revert ? `Revert ${revert[1]}` : commit.subject),
    breaking,
    userFacing: breaking || ['feat', 'fix', 'perf', 'revert'].includes(type),
  };
}
