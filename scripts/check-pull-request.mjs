import { readFileSync } from 'node:fs';

let pr;
try {
  pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
  if (!pr || typeof pr.title !== 'string') throw new Error();
} catch {
  console.error('Cannot read the pull request event.');
  process.exit(1);
}

const form = 'Use type(scope): what changes, in plain words (at most 72 characters).';
const titlePattern = /^(feat|fix|perf|docs|refactor|test|ci|build|chore|revert)(\([^()\r\n]+\))?!?: \S(?:.*\S)?$/u;
const errors = [];
if ([...pr.title].length > 72 || !titlePattern.test(pr.title)) errors.push(`Invalid title. ${form}`);

const isRevert = /^revert(?:\([^()\r\n]+\))?!?: /u.test(pr.title);
if (pr.user?.type !== 'Bot' && !isRevert) {
  const body = (typeof pr.body === 'string' ? pr.body : '')
    .replace(/<!--(?:[\s\S]*?-->|[\s\S]*$)/g, '')
    .replace(/\r\n/g, '\n');
  let fence = '';
  const outsideCode = body.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence && marker) { fence = marker; return ' '.repeat(line.length); }
    if (!fence) return line;
    if (marker && marker[0] === fence[0] && marker.length >= fence.length &&
        line.trim() === marker) fence = '';
    return ' '.repeat(line.length);
  }).join('\n');
  const headings = [...outsideCode.matchAll(/^#{1,2}[ \t]+(.+?)[ \t]*$/gm)];
  const names = ['Motivation', 'Changes', 'How was this tested'];
  const positions = names.map(name => headings.findIndex(h => h[0].startsWith('##') && h[1] === name));
  for (const [i, name] of names.entries()) {
    const index = positions[i];
    const heading = headings[index];
    const text = heading && body.slice(heading.index + heading[0].length, headings[index + 1]?.index)
      .replace(/^[ \t]*(?:[-+*]|\d+[.)])(?:[ \t]+\[[ xX]\])?[ \t]*$/gm, '').trim();
    if (!text) errors.push(`Missing or empty section: ## ${name}.`);
  }
  const notes = headings.findIndex(h => h[0].startsWith('##') && h[1] === 'Additional notes');
  if (positions.every(index => index >= 0) &&
      (positions[0] > positions[1] || positions[1] > positions[2] || (notes >= 0 && notes < positions[2]))) {
    errors.push('Put the sections in order: Motivation, Changes, How was this tested, Additional notes.');
  }
  if (errors.length && !errors.some(error => error.includes(form))) errors.push(form);
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('Pull request title and description are valid.');
