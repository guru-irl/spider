import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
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
const withheld = JSON.parse(readFileSync(new URL('./withheld-topics.json', import.meta.url), 'utf8'))
  .map(pattern => new RegExp(pattern, 'i'));
const hasWithheldTopic = text => withheld.some(pattern => pattern.test(text));
const withheldPaths = JSON.parse(readFileSync(new URL('./withheld-paths.json', import.meta.url), 'utf8'));
const onlyWithheldPaths = files => files?.length > 0 && files.every(file => withheldPaths.some(pattern => matchesGlob(file, pattern)));

// The catalog is the source of the shipped model preferences. Fail closed if
// its declaration stops being a literal object of literal string arrays.
function shippedModelIds() {
  const path = new URL('../../packages/models/src/catalog.ts', import.meta.url);
  const source = ts.createSourceFile('catalog.ts', readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const declarations = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => statement.declarationList.declarations)
    .filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'TIER_PREFERENCE');
  const initializer = declarations[0]?.initializer;
  if (declarations.length !== 1 || !initializer || !ts.isObjectLiteralExpression(initializer) || !initializer.properties.length) {
    throw new Error('Cannot read shipped model preferences');
  }
  const ids = new Set();
  for (const property of initializer.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isArrayLiteralExpression(property.initializer) || !property.initializer.elements.length) {
      throw new Error('Cannot read shipped model preferences');
    }
    for (const element of property.initializer.elements) {
      if (!ts.isStringLiteral(element)) throw new Error('Cannot read shipped model preferences');
      ids.add(element.text.split('/').at(-1).toLowerCase());
    }
  }
  return ids;
}

function checkPublicText(text) {
  const allowedModels = shippedModelIds();
  for (const line of text.split(/\r?\n/)) {
    const tokens = line.match(/[a-z0-9][a-z0-9._-]*/gi) ?? [];
    const unsafeModel = tokens.map(token => token.replace(/\.+$/, '').toLowerCase()).some(token =>
      (/gpt-6\./.test(token) || /claude-/.test(token) || /-(?:terra|sol|luna)/.test(token)) && !allowedModels.has(token));
    if (hasWithheldTopic(line) || /\/Users\//i.test(line) || /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local\b/i.test(line) || unsafeModel) {
      throw new Error(`Unsafe public release text: ${line}`);
    }
  }
}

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
  const withheldCounts = new Map([...AREAS.keys()].map(area => [area, 0]));
  let maintenanceCount = 0;
  for (const raw of commits) {
    const commit = describeCommit(raw);
    if (hasWithheldTopic(commit.subject) || onlyWithheldPaths(commit.files)) {
      if (!commit.breaking && maintenance.has(commit.type)) maintenanceCount++;
      else if (commit.userFacing) {
        const area = commit.type === 'perf' ? 'Performance' : scopes.get(commit.scope) ?? 'Fixes';
        withheldCounts.set(area, withheldCounts.get(area) + 1);
      }
      continue;
    }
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
    groups.get(area).push({ ...commit, text });
  }
  return { groups, highlights, maintenanceCount, withheldCounts };
}

export function readCuratedReleaseNotes(tag, head, cwd) {
  tagVersion(tag);
  const path = `docs/releases/${tag}.md`;
  if (!git(['ls-tree', head, '--', path], cwd)) return undefined;
  const text = git(['show', `${head}:${path}`], cwd).trim();
  const parts = text.split(/\r?\n\s*\r?\n/);
  const opening = parts[0]?.split(/\r?\n/).join(' ').trim();
  const bullets = parts.slice(1).join('\n').split(/\r?\n/).filter(line => line.trim());
  if (!opening || opening.startsWith('#') || !bullets.length || bullets.some(line => !/^-\s+\S/.test(line))) {
    throw new Error(`${path} must contain an opening paragraph followed by highlight bullets`);
  }
  return { opening, highlights: bullets.map(line => line.replace(/^-\s+/, '')) };
}

function paragraph(groups, highlights, curated, withheldCounts) {
  if (curated) return curated.opening;
  if (highlights.length) return highlights.slice(0, 2).join(' ');
  const areas = [...groups].filter(([area, changes]) => changes.length || withheldCounts.get(area)).map(([area]) => area);
  const count = [...groups].reduce((total, [area, changes]) => total + changes.length + withheldCounts.get(area), 0);
  if (!count) return 'This release has no user-facing changes.';
  const names = areas.length === 1 ? areas[0] : `${areas.slice(0, -1).join(', ')} and ${areas.at(-1)}`;
  return `This release has ${count} user-facing ${count === 1 ? 'change' : 'changes'} in ${names}.`;
}

function render({ tag, repo, commits, prs = new Map(), roamingGuide = false, curated }, compact = false, highlightLimit = Infinity) {
  const root = `https://github.com/${repo}`;
  const release = `${root}/releases/download/${tag}`;
  const source = `npm:@guru-irl/spider@${root}/releases/latest/download/${ASSET}`;
  if (curated) checkPublicText([curated.opening, ...curated.highlights].join('\n'));
  const data = noteData(commits);
  const { groups, maintenanceCount, withheldCounts } = data;
  const highlights = curated?.highlights ?? data.highlights;
  const lines = [`# Spider ${tag}`, '', paragraph(groups, highlights, curated, withheldCounts), ''];
  if (highlights.length || compact) {
    lines.push('## Highlights', '', ...highlights.slice(0, highlightLimit).map(text => `- ${text}`));
    if (highlights.length > highlightLimit) lines.push('- More highlights are in the full release notes.');
    if (!highlights.length) lines.push('- No highlights provided.');
    lines.push('');
  }
  if (compact) lines.push('## Changes', '');
  for (const [area, changes] of groups) {
    const hidden = withheldCounts.get(area);
    const count = changes.length + hidden;
    if (!count) continue;
    if (compact) {
      lines.push(`- ${area}: ${count} ${count === 1 ? 'change' : 'changes'}`);
      continue;
    }
    lines.push(`## ${area}`, '');
    for (const { sha, text } of changes) {
      const links = [`[Commit ${sha.slice(0, 8)}](${root}/commit/${sha})`];
      const pr = prs.get(sha);
      if (pr) links.push(`[PR #${pr}](${root}/pull/${pr})`);
      lines.push(`- ${text} ${links.join(' · ')}`);
    }
    if (hidden) lines.push(`- and ${hidden} internal roaming ${hidden === 1 ? 'change' : 'changes'}.`);
    lines.push('');
  }
  if (compact) lines.push('', `[Download the full release notes](${release}/${NOTES_ASSET}).`, '');
  if (!compact && maintenanceCount) lines.push(`Maintenance: ${maintenanceCount} ${maintenanceCount === 1 ? 'commit' : 'commits'}.`, '');
  lines.push('## Install or update', '', 'Quit Pi before installing or updating Spider.', '',
    'On Linux x64, prefix the install and update commands with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` to skip the CUDA download.', '',
    'To install the latest release:', '',
    '```sh', `pi install ${source}`, '```', '', 'If you already installed from the latest-release URL, update with:', '',
    '```sh', `pi update ${source}`, '```', '',
    `To pin this release, install \`npm:@guru-irl/spider@${release}/guru-irl-spider-${tagVersion(tag)}.tgz\` instead.`, '',
    'Verify either tarball against `SHA256SUMS`.', '', 'If you use roaming, upgrade every machine together.');
  if (roamingGuide) lines.push('', `[Read the roaming upgrade guide](${root}/blob/${tag}/docs/guide/roaming-upgrade.md) before upgrading.`);
  const text = `${lines.join('\n')}\n`;
  checkPublicText(text);
  return text;
}

export const renderNotes = options => render(options);

export function buildReleaseNotes(options, bodyLimit = 60_000) {
  const full = renderNotes(options);
  if (Buffer.byteLength(full) <= bodyLimit) return { full, body: full };
  const highlights = options.curated?.highlights ?? noteData(options.commits).highlights;
  const compactLimit = Math.min(bodyLimit, 12_000);
  let body = render(options, true, highlights.length);
  if (Buffer.byteLength(body) <= compactLimit) return { full, body };
  body = render(options, true, 0);
  if (Buffer.byteLength(body) > compactLimit) throw new Error('Release summary exceeds the body size limit');
  let low = 0;
  let high = highlights.length - 1;
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    const candidate = render(options, true, count);
    if (Buffer.byteLength(candidate) <= compactLimit) {
      low = count;
      body = candidate;
    } else high = count - 1;
  }
  return { full, body };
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
  const curated = readCuratedReleaseNotes(tag, head);
  const { full, body } = buildReleaseNotes({ tag, repo, commits, prs, curated, roamingGuide: addsRoamingGuide(base, head) });
  writeFileSync(fullPath, full);
  if (bodyPath) writeFileSync(bodyPath, body);
  console.log(`Release notes: ${commits.length} commits since ${base ?? 'the start of the repository'}, ${prs.size} linked to merged PRs.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
