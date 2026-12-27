import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';

const root = process.cwd();
const script = join(root, 'scripts/check-pull-request.mjs');
const goodBody = '## Motivation\nA session was lost.\n\n## Changes\n- Sessions stay open.\n\n## How was this tested\n- Tried reconnecting.\n';

// Each call launches the real command: process startup is the behavior under test.
function run(title: string, body: string | null = goodBody, author = 'User') {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'pr-check-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const event = join(dir, 'event.json');
  writeFileSync(event, JSON.stringify({ pull_request: { title, body, user: { type: author } } }));
  const result = spawnSync(process.execPath, [script], {
    cwd: dir, env: { ...process.env, GITHUB_EVENT_PATH: event }, encoding: 'utf8',
  });
  return { ...result, dir };
}

it.each(['feat', 'fix', 'perf', 'docs', 'refactor', 'test', 'ci', 'build', 'chore', 'revert'])('accepts a %s title', type => {
  expect(run(`${type}: explain the change`).status).toBe(0);
});

it.each(['fix(roam): retain sessions', 'feat(ui)!: change the display', `fix: ${'a'.repeat(67)}`, `fix: ${'🐙'.repeat(67)}`])('accepts a valid title: %s', title => {
  expect(run(title).status).toBe(0);
});

it.each(['Fix(roam): uppercase type', 'update(roam): unknown type', 'fix(): empty scope', 'fix(roam) missing colon', 'fix: ', `fix: ${'a'.repeat(68)}`, 'fix: one\ntwo', 'fix: one\n'])('rejects a malformed title: %s', title => {
  const result = run(title);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/title/i);
  expect(result.stderr).toContain('type(scope):');
});

it.each(['Motivation', 'Changes', 'How was this tested'])('names a missing %s section', section => {
  const result = run('fix: retain sessions', goodBody.replace(`## ${section}`, `## Other ${section}`));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(section);
  expect(result.stderr).not.toContain('A session was lost.');
});

it.each(['Motivation', 'Changes', 'How was this tested'])('rejects an empty %s section', section => {
  const body = goodBody.replace(new RegExp(`(## ${section}\\n)[^#]*`), '$1\n');
  const result = run('fix: retain sessions', body);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(section);
});

it('ignores multiline comments when checking section content', () => {
  const result = run('fix: retain sessions', goodBody.replace('A session was lost.', '<!-- secret\nonly a hint -->'));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Motivation');
  expect(result.stderr).not.toContain('secret');
});

it('does not count an unfinished comment as section text', () => {
  const result = run('fix: retain sessions', goodBody.replace('A session was lost.', '<!-- only a hint'));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Motivation');
});

it('does not count an empty list item as section text', () => {
  const result = run('fix: retain sessions', goodBody.replace('A session was lost.', '- [ ]'));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Motivation');
});

it('keeps headings inside a code block as section content', () => {
  const body = goodBody.replace('A session was lost.', '```\n## Example\n## Changes\n```');
  expect(run('fix: retain sessions', body).status).toBe(0);
});

it.each(['```one line```', '- ```sh\n  npm test\n  ```'])('keeps later sections after a code block: %s', code => {
  const body = goodBody.replace('A session was lost.', code).replace('- Sessions stay open.', '```\nopen\n```');
  expect(run('fix: retain sessions', body).status).toBe(0);
});

it('does not count text before the first heading as a section', () => {
  const result = run('fix: retain sessions', goodBody.replace('## Motivation', 'Motivation'));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Motivation');
});

it('does not count headings inside a code block as sections', () => {
  const result = run('fix: retain sessions', `\`\`\`\n${goodBody}\`\`\`\n`);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Motivation');
});

it('accepts headings separated from their names by tabs', () => {
  expect(run('fix: retain sessions', goodBody.replaceAll('## ', '##\t')).status).toBe(0);
});

it.each([
  ['a list item', '- ```md\nExample\n```'],
  ['a numbered item', '1. ```md\nExample\n```'],
  ['a one-line block', '```npm test```'],
  ['a stray inline comment mark', '`<!--` shows the opening mark'],
  ['a comment mark after a backtick in inline code', '`` ` <!-- opening mark ``'],
  ['a stray comment mark in a block', '```\n<!--\nmarkup example\n```'],
  ['a stray comment mark in a tilde block', '~~~\n<!--\nmarkup example\n~~~'],
])('accepts %s in a filled section', (_name, text) => {
  expect(run('fix: retain sessions', goodBody.replace('A session was lost.', text)).status).toBe(0);
});

it('lists allowed types for an invalid title', () => {
  const result = run('ui: change the display');
  expect(result.status).toBe(1);
  for (const type of ['feat', 'fix', 'perf', 'docs', 'refactor', 'test', 'ci', 'build', 'chore', 'revert']) {
    expect(result.stderr).toContain(type);
  }
});

it('does not give title instructions when only a section is empty', () => {
  const result = run('fix: retain sessions', goodBody.replace('A session was lost.', ''));
  expect(result.status).toBe(1);
  expect(result.stderr).not.toContain('type(scope):');
});

it('accepts a GitHub-generated revert title and description', () => {
  expect(run('Revert "fix(usage): keep locks for unreadable live owners"', 'Reverts guru-irl/spider#952').status).toBe(0);
});

it('accepts a long Dependabot title and its description', () => {
  const title = 'build(deps): bump the npm_and_yarn group across 3 directories with 12 updates';
  expect(run(title, 'Updates dependencies.', 'Bot').status).toBe(0);
});

it('accepts CRLF and an optional notes section', () => {
  const body = `${goodBody}\n## Additional notes\nMore context.\n`.replace(/\n/g, '\r\n');
  expect(run('fix: retain sessions', body).status).toBe(0);
});

it('accepts filled sections in any order', () => {
  const body = '## Changes\nSessions stay open.\n## Motivation\nA session was lost.\n## Additional notes\nNone.\n## How was this tested\nReconnected.\n';
  expect(run('fix: retain sessions', body).status).toBe(0);
});

it.each([['fix: bot update', 'Bot'], ['revert: undo a change', 'User'], ['revert(roam)!: undo a change', 'User']])('allows an empty body for %s', (title, author) => {
  expect(run(title, null, author).status).toBe(0);
});

it('accepts a bot title that does not use the human form', () => {
  expect(run('not a valid title', null, 'Bot').status).toBe(0);
});

it('still checks the title for a human revert without the form', () => {
  const result = run('revert without the form', null);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/title/i);
});

it('treats shell characters as body text without running or printing them', () => {
  const result = run('fix: retain sessions', goodBody.replace('A session was lost.', '$(touch injected) `touch injected` ; & | $HOME'));
  expect(result.status).toBe(0);
  expect(existsSync(join(result.dir, 'injected'))).toBe(false);
  expect(result.stdout + result.stderr).not.toContain('touch injected');
});

it('rejects the unchanged pull request template', () => {
  const body = readFileSync(join(root, '.github/PULL_REQUEST_TEMPLATE.md'), 'utf8');
  const result = run('fix: retain sessions', body);
  expect(result.status).toBe(1);
  for (const section of ['Motivation', 'Changes', 'How was this tested']) expect(result.stderr).toContain(section);
});

it('runs the check for pull request edits without exposing the event to a shell expression', () => {
  const workflow = parse(readFileSync(join(root, '.github/workflows/pull-request.yml'), 'utf8'));
  expect(Object.keys(workflow.on)).toEqual(['pull_request']);
  expect(workflow.on.pull_request.types).toEqual(['opened', 'edited', 'reopened', 'synchronize']);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  const jobs = Object.values(workflow.jobs) as { name: string; 'timeout-minutes': number; steps: { run?: string }[] }[];
  expect(jobs).toHaveLength(1);
  expect(jobs[0].name).toBe('title and description');
  expect(jobs[0]['timeout-minutes']).toBe(2);
  const commands = jobs[0].steps.flatMap(step => step.run ? [step.run] : []);
  expect(commands).toContain('node scripts/check-pull-request.mjs');
  for (const command of commands) expect(command).not.toContain('${{');
});
