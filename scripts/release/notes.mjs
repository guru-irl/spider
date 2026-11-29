import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { addsRoamingGuide, describeCommit, git, previousTag, readHistory, tagVersion } from './history.mjs';

const AREAS = new Map([
  ['Herdr', ['herdr']],
  ['Roaming (preview)', ['roam', 'roaming', 'hub', 'federation']],
  ['Subagents', ['subagents', 'subagent', 'agents', 'intercom']],
  ['Memory and learning', ['memory', 'organism', 'learning', 'skills', 'pstack', 'db', 'db-core']],
  ['Interface', ['ui', 'tui', 'dashboard', 'usage', 'themes', 'input-band', 'copy-buttons', 'chrome', 'host']],
  ['Search and execution', ['search', 'index', 'context', 'exec', 'execution', 'fetch', 'loop', 'schedule', 'tool', 'tools']],
  ['Fixes', []],
  ['Performance', []],
]);
const scopes = new Map([...AREAS].flatMap(([area, aliases]) => aliases.map(scope => [scope, area])));
const maintenance = new Set(['test', 'ci', 'chore', 'docs']);
const ASSET = 'guru-irl-spider.tgz';
const NOTES_ASSET = 'release-notes.md';

function clean(text) {
  return text.replace(/(?:\s*\(#\d+\))+$/, '')
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d\ufe0f\u20e3]/gu, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>()]+|\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '\x07')
    .replace(/(?<![\w/])(?:(?:~|[a-z]:)?(?:[\\/][\w.~%-]+){2,}|[\\/](?:home|Users|tmp|private|var|mnt|opt)\b)/gi, '\x07')
    .replace(/\b(?:[a-z0-9-]+\.)+(?:internal|local|lan|corp|example|invalid|test)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/gi, '\x07')
    .replace(/[\x00-\x06\x08-\x1f\s]+/g, ' ')
    .trim();
}

function sentence(text, fromSubject = false) {
  let value = clean(text);
  if (!value) return '';
  if (fromSubject) value = value[0].toUpperCase() + value.slice(1);
  if (!/[.!?]$/.test(value)) value += '.';
  return value.replace(/[\\`*_\[\]<>@]/g, '\\$&').replaceAll('\x07', '[omitted]');
}

function noteData(commits) {
  const groups = new Map([...AREAS.keys()].map(area => [area, []]));
  const highlights = [];
  let maintenanceCount = 0;
  for (const raw of commits) {
    const commit = describeCommit(raw);
    for (const trailer of commit.trailers) {
      const text = sentence(trailer);
      if (text) highlights.push(text);
    }
    if (!commit.breaking && maintenance.has(commit.type)) {
      maintenanceCount++;
      continue;
    }
    if (!commit.userFacing) continue;
    const area = commit.type === 'perf' ? 'Performance' : scopes.get(commit.scope) ?? 'Fixes';
    const text = sentence(commit.detail, true) || 'See the commit for details.';
    groups.get(area).push({ ...commit, text, summary: sentence(commit.trailers[0] ?? commit.detail, !commit.trailers.length) || text });
  }
  return { groups, highlights: [...new Set(highlights)], maintenanceCount };
}

function paragraph(groups, highlights) {
  const all = [...groups.values()].flat();
  const breaking = all.filter(commit => commit.breaking);
  const featureGroups = [...groups.values()]
    .map(changes => changes.filter(commit => commit.type === 'feat'))
    .filter(changes => changes.length)
    .sort((a, b) => b.length - a.length);
  const examples = featureGroups.map(changes => changes[0].summary);
  const highlightsOrFeatures = [...new Set([...highlights, ...breaking.map(commit => commit.summary), ...examples, ...all.map(commit => commit.summary)])];
  const first = highlightsOrFeatures[0] ?? 'This release has no user-facing changes.';
  const second = highlightsOrFeatures[1] ?? (all.length ? 'See the change below for the commit and any linked pull request.' : 'See the install instructions below.');
  return `${first} ${second}`;
}

function render({ tag, repo, commits, prs = new Map(), roamingGuide = false }, compact = false) {
  const root = `https://github.com/${repo}`;
  const release = `${root}/releases/download/${tag}`;
  const source = `npm:@guru-irl/spider@${root}/releases/latest/download/${ASSET}`;
  const { groups, highlights, maintenanceCount } = noteData(commits);
  const lines = [`# Spider ${tag}`, '', paragraph(groups, highlights), ''];
  if (highlights.length) {
    lines.push('## Highlights', '', ...(compact ? highlights.slice(0, 5) : highlights).map(text => `- ${text}`), '');
  }
  if (compact) lines.push('## Changes', '');
  for (const [area, changes] of groups) {
    if (!changes.length) continue;
    if (compact) {
      lines.push(`- ${area}: ${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`);
      continue;
    }
    lines.push(`## ${area}`, '');
    for (const { sha, text } of changes) {
      const links = [`[Commit ${sha.slice(0, 8)}](${root}/commit/${sha})`];
      const pr = prs.get(sha);
      if (pr) links.push(`[PR #${pr}](${root}/pull/${pr})`);
      lines.push(`- ${text} ${links.join(' · ')}`);
    }
    lines.push('');
  }
  if (compact) lines.push('', `[Download the full release notes](${release}/${NOTES_ASSET}).`, '');
  if (maintenanceCount) lines.push(`Maintenance: ${maintenanceCount} ${maintenanceCount === 1 ? 'commit' : 'commits'}.`, '');
  lines.push('## Install or update', '', 'Quit Pi before installing or updating Spider.', '',
    'On Linux x64, prefix the install and update commands with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` to skip the CUDA download.', '',
    'To install the latest release:', '',
    '```sh', `pi install ${source}`, '```', '', 'If you already installed from the latest-release URL, update with:', '',
    '```sh', `pi update ${source}`, '```', '',
    `To pin this release, install \`npm:@guru-irl/spider@${release}/guru-irl-spider-${tagVersion(tag)}.tgz\` instead.`, '',
    'Verify either tarball against `SHA256SUMS`.', '', 'If you use roaming, upgrade every machine together.');
  if (roamingGuide) lines.push('', `[Read the roaming upgrade guide](${root}/blob/${tag}/docs/guide/roaming-upgrade.md) before upgrading.`);
  return `${lines.join('\n')}\n`;
}

export const renderNotes = options => render(options);

export function buildReleaseNotes(options, bodyLimit = 60_000) {
  const full = renderNotes(options);
  return { full, body: Buffer.byteLength(full) <= bodyLimit ? full : render(options, true) };
}

export function mergedPullNumbers(objects, shas) {
  const result = new Map();
  for (const [i, sha] of shas.entries()) {
    const pr = objects[`c${i}`]?.associatedPullRequests.nodes.find(pr => pr.state === 'MERGED' && pr.baseRefName === 'main');
    if (pr) result.set(sha, pr.number);
  }
  return result;
}

function associatedPullRequests(repo, commits) {
  const [owner, name] = repo.split('/');
  const shas = commits.filter(commit => describeCommit(commit).userFacing).map(commit => commit.sha);
  const prs = new Map();
  // Batch commit objects in the same GraphQL query. Bound each request so a
  // large first release cannot time out or exceed GitHub's query limits.
  for (let i = 0; i < shas.length; i += 50) {
    const batch = shas.slice(i, i + 50);
    const fields = batch.map((sha, index) => `c${index}: object(oid: "${sha}") { ... on Commit { associatedPullRequests(first: 10) { nodes { number state baseRefName } } } }`);
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join('\n')} } }`;
    const response = execFileSync('gh', ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`], { encoding: 'utf8' });
    const objects = JSON.parse(response).data.repository;
    for (const [sha, pr] of mergedPullNumbers(objects, batch)) prs.set(sha, pr);
  }
  return prs;
}

function run() {
  const [tag, ref, fullPath, bodyPath] = process.argv.slice(2);
  const repo = process.env.GITHUB_REPOSITORY;
  if (!ref || !fullPath || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('Usage: GITHUB_REPOSITORY=OWNER/REPO node scripts/release/notes.mjs TAG COMMIT FULL.md [BODY.md]');
  }
  const head = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const base = previousTag(head, tag);
  const commits = readHistory(base, head);
  const prs = associatedPullRequests(repo, commits);
  const { full, body } = buildReleaseNotes({ tag, repo, commits, prs, roamingGuide: addsRoamingGuide(base, head) });
  writeFileSync(fullPath, full);
  if (bodyPath) writeFileSync(bodyPath, body);
  console.log(`Release notes: ${commits.length} commits since ${base ?? 'the start of the repository'}, ${prs.size} linked to merged PRs.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
