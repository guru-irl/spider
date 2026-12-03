// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { matchesPathPolicy, selectionInfrastructurePaths } from './path-policy.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const explicitGroups = read(new URL('./full-run.json', import.meta.url));
const resources = read(new URL('../test-resources.json', import.meta.url));
const groups = [
  ...explicitGroups,
  { reason: 'Selection infrastructure changed', paths: selectionInfrastructurePaths },
  ...resources.rules.filter(rule => rule.full).map(rule => ({ reason: 'Test toolchain changed', paths: rule.inputs })),
];

export function fullRunRequired(files, labels = []) {
  const reasons = new Set(groups.filter(({ paths }) => files.some(file => matchesPathPolicy(file, paths))).map(({ reason }) => reason));
  if (labels.includes('full-ci')) reasons.add('Label: full-ci');
  return { required: reasons.size > 0, reasons: [...reasons] };
}

function fromPrJson() {
  const { files, labels } = read(0);
  if (!Array.isArray(files) || !files.every(file => typeof file?.path === 'string' && file.path.length)
    || !Array.isArray(labels) || !labels.every(label => typeof label?.name === 'string' && label.name.length)) {
    throw new Error('Expected PR JSON with files[].path and labels[].name');
  }
  return fullRunRequired(files.map(file => file.path), labels.map(label => label.name));
}

function main() {
  const { values: { base, head, file = [], label = [], 'pr-json': prJson } } = parseArgs({ options: {
    base: { type: 'string' }, head: { type: 'string' }, 'pr-json': { type: 'boolean' },
    file: { type: 'string', multiple: true }, label: { type: 'string', multiple: true },
  } });
  if (prJson) {
    if (base !== undefined || head !== undefined || file.length || label.length) throw new Error('Use --pr-json on its own');
    return fromPrJson();
  }
  if (base !== undefined || head !== undefined) {
    if (!base || !head || base.startsWith('-') || head.startsWith('-') || file.length) {
      throw new Error('Use --base and --head together, without --file');
    }
    const names = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', base, head, '--'], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    });
    return fullRunRequired(names.split('\0').filter(Boolean), label);
  }
  if (!file.length && !label.length) throw new Error('Use --base <ref> --head <ref>, repeat --file or --label, or pipe PR JSON to --pr-json');
  if (file.includes('') || label.includes('')) throw new Error('File and label names must not be empty');
  return fullRunRequired(file, label);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(main())); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
