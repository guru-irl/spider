import { readFileSync } from 'node:fs';

const { title, body, user } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
const types = ['feat', 'fix', 'perf', 'docs', 'refactor', 'test', 'ci', 'build', 'chore', 'revert'];
const errors = [];
// Dependabot and GitHub's Revert button write their own titles and descriptions.
if (user.type !== 'Bot' && !title.startsWith('Revert "')) {
  const titlePattern = new RegExp(`^(${types.join('|')})(\\([^()\\r\\n]+\\))?!?: \\S(?:.*\\S)?(?![\\s\\S])`, 'u');
  if (!titlePattern.test(title) || [...title].length > 72) {
    errors.push(`Title: write "type(scope): what changes" in at most 72 characters. Types: ${types.join(', ')}.`);
  }
  // Headings inside a code block are content.
  const sections = (body ?? '').replace(/^[ \t]*(?:(?:[-*+]|\d+\.)[ \t]+)?(`{3,}|~{3,})[^`\n]*\n[^]*?^[ \t]*\1/gm, code => code.replace(/^##/gm, '#')).split(/^##[ \t]+/m).slice(1).map(part =>
    part.replace(/(`+[^]*?`+|~{3,}[^]*?~{3,})|<!--[^]*?(?:-->|$)/g, (_match, code) => code ?? '').split(/\r?\n/));
  for (const name of ['Motivation', 'Changes', 'How was this tested']) {
    const filled = sections.some(([heading, ...text]) => heading.trim() === name && /[\p{L}\p{N}]/u.test(text.join('\n')));
    if (!filled && !title.startsWith('revert')) errors.push(`Description: write something under "## ${name}".`);
  }
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
