import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tagVersion } from './history.mjs';

export function stampPackage(tag, cwd = process.cwd()) {
  const version = tagVersion(tag);
  const manifestPath = join(cwd, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.version === version) return;
  manifest.version = version;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [operation, tag] = process.argv.slice(2);
  if (operation === 'version') console.log(tagVersion(tag));
  else if (operation === 'apply') stampPackage(tag);
  else throw new Error('Usage: stamp.mjs <version|apply> <tag>');
}
