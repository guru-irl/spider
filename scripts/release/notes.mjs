import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { addsRoamingGuide, describeCommit, git, previousTag, readHistory, tagVersion } from './history.mjs';

const draftMarker = 'Draft only.';
const upgrade = 'Breaking changes or upgrade steps';
const sections = ['New', 'Improved', 'Fixed', upgrade, 'Install or update'];
const ASSET = 'guru-irl-spider.tgz';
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

// Review only the editor's text, never infer public prose from Git metadata.
export function checkReleaseNotes(text) {
  checkPublicText(text);
  if (Buffer.byteLength(text) > 60_000) throw new Error('Shorten the release notes to fit the release page');
  const [summary, ...lines] = text.trim().split(/\r?\n/).filter(line => line.trim());
  if (!summary || /^[#-]/.test(summary)) throw new Error('Start with one summary line');
  if (summary.startsWith(draftMarker)) throw new Error('Replace the draft instructions with a summary');
  const seen = new Set();
  const placeholder = /(?:^|[.!?]\s+)(?:none|n\/a)\s*(?:\(|[.!?](?:\s|$))/;
  function checkSentence(sentence) {
    const key = sentence.trim().toLowerCase();
    if (!/[.!?]$/.test(key) || placeholder.test(key) || /\b(?:and|or|but)\.$/.test(key)) {
      throw new Error(`Write a complete sentence: ${sentence}`);
    }
    if (seen.has(key)) throw new Error(`Duplicate release text: ${sentence}`);
    seen.add(key);
  }
  checkSentence(summary);
  let previous = -1;
  let bullets = 0;
  for (const line of lines) {
    if (line.startsWith('## ')) {
      const index = sections.indexOf(line.slice(3));
      if (index <= previous || (previous >= 0 && !bullets)) throw new Error(`Empty or unexpected section near ${line}`);
      previous = index;
      bullets = 0;
    } else {
      if (previous < 0 || !line.startsWith('- ')) throw new Error('Expected section headings and bullets after the summary');
      checkSentence(line.slice(2));
      bullets++;
    }
  }
  if (!bullets) throw new Error('Include at least one bullet in each section');
}

const maintenancePath = /(^|\/)(?:__tests__|tests?|e2e|fixtures|\.github\/workflows)\/|\.(?:test|spec)\.[^/]+$|\.md$/i;

function candidates(commits) {
  return commits.map(describeCommit).filter(commit => commit.userFacing && !hasWithheldTopic(commit.subject) &&
    !onlyWithheldPaths(commit.files) && !(commit.files?.length && commit.files.every(file => maintenancePath.test(file))));
}

function renderEvidence(root, commits, prs) {
  const entries = new Map();
  for (const commit of candidates(commits)) {
    const { sha, type, breaking } = commit;
    const pr = prs.get(sha);
    const key = pr ?? sha;
    const entry = entries.get(key) ?? { links: pr ? [`[PR #${pr}](${root}/pull/${pr})`] : [] };
    const trailers = (commit.trailers ?? []).filter(text => !hasWithheldTopic(text)).map(text => `Release-note: ${text}`);
    entry.links.push(`[${sha.slice(0, 8)}](${root}/commit/${sha}) ${[commit.subject, ...trailers].join(' / ')}`);
    const section = breaking ? upgrade : type === 'feat' ? 'New' : type === 'perf' ? 'Improved' : 'Fixed';
    // A follow-up fix must not hide a new feature or a breaking change in the same PR.
    if (!entry.section || section === upgrade || (entry.section !== upgrade && section === 'New')) entry.section = section;
    entries.set(key, entry);
  }
  const lines = ['# Evidence for /skill:release-notes', '', 'Check these leads against the full range. Do not publish this file.', ''];
  for (const section of sections) {
    const group = [...entries.values()].filter(entry => entry.section === section);
    if (group.length) lines.push(`## ${section}`, '', ...group.map(entry => `- ${entry.links.join(' ')}`), '');
  }
  return lines.join('\n');
}

export function buildReleaseNotes({ tag, repo, commits, prs = new Map(), roamingGuide = false }) {
  const root = `https://github.com/${repo}`;
  const release = `${root}/releases/download/${tag}`;
  const source = `npm:@guru-irl/spider@${root}/releases/latest/download/${ASSET}`;
  const lines = [`${draftMarker} Run /skill:release-notes for ${tag} before publishing. See evidence.md in the prepared-release artifact.`, ''];
  if (roamingGuide) lines.push(`## ${upgrade}`, '', `- [Read the roaming upgrade guide](${root}/blob/${tag}/docs/guide/roaming-upgrade.md) before upgrading.`, '');
  lines.push('## Install or update', '', '- Quit Pi before installing or updating Spider. If you use roaming, upgrade every machine together.',
    '- On Linux x64, prefix any install or update command with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.',
    `- To install the latest release, run \`pi install ${source}\`.`,
    `- If you installed from the latest-release URL, run \`pi update ${source}\`.`,
    `- To pin ${tag}, run \`pi install npm:@guru-irl/spider@${release}/guru-irl-spider-${tagVersion(tag)}.tgz\`.`,
    '- Verify either tarball against `SHA256SUMS`.');
  const text = `${lines.join('\n')}\n`;
  checkPublicText(text);
  return { body: text, evidence: renderEvidence(root, commits, prs) };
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
  const shas = candidates(commits).map(commit => commit.sha);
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
  const [tag, ref, evidencePath, bodyPath] = process.argv.slice(2);
  if (tag === '--check' && ref) {
    checkReleaseNotes(readFileSync(ref, 'utf8'));
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY;
  if (!ref || !evidencePath || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error('Usage: GITHUB_REPOSITORY=OWNER/REPO node scripts/release/notes.mjs TAG COMMIT EVIDENCE.md [BODY.md]');
  }
  const head = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const base = previousTag(head, tag);
  const commits = readHistory(base, head);
  const prs = associatedPullRequests(repo, commits);
  const { evidence, body } = buildReleaseNotes({ tag, repo, commits, prs, roamingGuide: addsRoamingGuide(base, head) });
  writeFileSync(evidencePath, evidence);
  if (bodyPath) writeFileSync(bodyPath, body);
  console.log(`Release notes: ${commits.length} commits since ${base ?? 'the start of the repository'}, ${prs.size} linked to merged PRs.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
