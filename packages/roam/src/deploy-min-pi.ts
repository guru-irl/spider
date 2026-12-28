import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { Site } from './deploy-min-site';

type PiRecord = { target: string; candidate: string; bin: string; entry: string;
  original: { id: string; version: string }; replacement: { id: string; version: string } };

export function switchPi(site: Site, revert: boolean): void {
  const { target, candidate, bin, entry, original, replacement } = JSON.parse(readFileSync(join(site.dir, 'pi.json'), 'utf8')) as PiRecord;
  const before = `${target}.before-${site.run}`;
  const id = (path: string) => { const s = lstatSync(path, { bigint: true, throwIfNoEntry: false }); return s ? `${s.dev}:${s.ino}` : null; };
  for (;;) {
    const [active, next, old] = [id(target), id(candidate), id(before)];
    if (active === original.id && next === replacement.id && old === null) {
      if (revert) return;
      renameSync(target, before);
    } else if (active === null && next === replacement.id && old === original.id) {
      renameSync(revert ? before : candidate, target);
    } else if (active === replacement.id && next === null && old === original.id) {
      if (revert) { renameSync(target, candidate); continue; }
      break;
    } else throw Error('Pi exchange has unexpected directory identities; recovery needs attention');
    if (revert) break;
  }
  const expected = revert ? original : replacement;
  const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')) as { name?: string };
  if (pkg.name !== '@earendil-works/pi-coding-agent' || realpathSync(bin) !== realpathSync(join(target, entry)))
    throw Error('Pi exchange has an unexpected package or bin target');
  const version = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 10_000 }).trim();
  if (version !== expected.version) throw Error(`Pi exchange version mismatch: ${version}`);
  console.log(`Pi ${revert ? replacement.version : original.version} -> ${version}`);
}
