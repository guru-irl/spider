import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import type { Site } from './deploy-min-site';

type PiRecord = { target: string; candidate: string; bin: string; entry: string; source: NonNullable<Site['pi']>;
  original: { id: string; version: string }; replacement: { id: string; version: string } };

const piPackage = posix.join('@earendil-works', 'pi-coding-agent');
const identity = (path: string) => { const s = lstatSync(path, { bigint: true, throwIfNoEntry: false }); return s ? `${s.dev}:${s.ino}` : null; };
const inside = (root: string, path: string) => { const rel = relative(root, path); return !!rel && !rel.startsWith('..') && !isAbsolute(rel); };

function version(root: string, entry: string): string {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: string; version?: string };
  if (pkg.name !== piPackage || !pkg.version) throw Error('Wrong Pi package');
  for (const cli of new Set([entry, 'dist/cli.js', 'dist/bundle/cli.js'])) {
    const path = realpathSync(join(root, cli));
    if (!inside(root, path)) throw Error('Wrong Pi bin target');
    if (cli === entry) try { accessSync(path, constants.X_OK); } catch { throw Error('Pi bin is not executable'); }
    const out = execFileSync(process.execPath, [path, '--version'], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, PI_OFFLINE: '1' } }).trim();
    if (out !== pkg.version) throw Error('Wrong Pi package version');
  }
  return pkg.version;
}

export function stagePi(site: Site, bin: string): void {
  if (!site.pi) return;
  let cli: string;
  try { cli = realpathSync(bin); } catch { throw Error('Unreadable Pi bin target'); }
  const folder = join(sep, 'node_modules', '@earendil-works', 'pi-coding-agent'), at = cli.indexOf(folder + sep);
  if (at < 0) throw Error('Pi bin is not inside an installed package');
  const target = cli.slice(0, at + folder.length), entry = relative(target, cli);
  const original = { id: identity(target)!, version: version(target, entry) };
  let candidate: string;
  if ('previous' in site.pi) {
    const previous = site.pi.previous;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous)) throw Error('Invalid previous Pi run');
    candidate = `${target}.before-${previous}`;
    let receipt: PiRecord;
    try { receipt = JSON.parse(readFileSync(join(site.root, 'roam/deploy', previous, 'pi.json'), 'utf8')) as PiRecord; }
    catch { throw Error('Missing previous Pi receipt'); }
    const inode = (id: string | null) => id?.split(':')[1]; // The device number can change after a restart.
    if (receipt.target !== target || !identity(candidate) || inode(receipt.original.id) !== inode(identity(candidate)) || inode(receipt.replacement.id) !== inode(original.id))
      throw Error('Missing or consumed previous Pi package');
  } else {
    const archive = join(site.dir, 'pi.tgz'), bytes = readFileSync(archive);
    if (createHash('sha256').update(bytes).digest('hex') !== site.pi.sha256) throw Error('Pi archive hash mismatch');
    const names = execFileSync('/usr/bin/tar', ['-tzf', archive], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\n').filter(Boolean);
    if (!names.length || names.some(name => !/^pi-coding-agent(?:\/|$)/.test(name) || name.split('/').includes('..')))
      throw Error('Wrong Pi package archive');
    const space = statfsSync(dirname(target)), size = bytes.readUInt32LE(bytes.length - 4);
    if (Number(space.bavail) * Number(space.bsize) < size + names.length * Number(space.bsize)) throw Error('Not enough room for Pi package');
    const staging = `${target}.stage-${site.run}`;
    mkdirSync(staging, { mode: 0o700 });
    execFileSync('/usr/bin/tar', ['-xzpf', archive, '-C', staging, '--no-same-owner']);
    execFileSync('/bin/chmod', ['-R', 'go-w', staging]);
    candidate = join(staging, 'pi-coding-agent');
  }
  const replacement = { id: identity(candidate)!, version: version(candidate, entry) };
  const receipt: PiRecord = { target, candidate, bin, entry, source: site.pi, original, replacement };
  const temporary = join(site.dir, 'pi.json.tmp');
  writeFileSync(temporary, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  renameSync(temporary, join(site.dir, 'pi.json'));
}

export function switchPi(site: Site, revert: boolean): void {
  const { target, candidate, bin, entry, original, replacement } = JSON.parse(readFileSync(join(site.dir, 'pi.json'), 'utf8')) as PiRecord;
  const before = `${target}.before-${site.run}`;
  let alreadyRestored = false;
  for (;;) {
    const [active, next, old] = [identity(target), identity(candidate), identity(before)];
    if (revert && active !== null && active !== replacement.id && old === null) { // Nothing was moved.
      if (active !== original.id) return; // Someone else replaced Pi after staging.
      alreadyRestored = true; break;
    }
    if (active === original.id && next === replacement.id && old === null) {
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
  if (pkg.name !== piPackage || realpathSync(bin) !== realpathSync(join(target, entry)))
    throw Error('Pi exchange has an unexpected package or bin target');
  let version: string;
  try { version = execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8', timeout: 10_000 }).trim(); }
  catch (error) {
    if (!revert || (error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw error;
    console.warn(`${site.alias}: the original Pi is back, but its version check timed out`); return;
  }
  if (version !== expected.version) throw Error(`Pi exchange version mismatch: ${version}`);
  if (!alreadyRestored) console.log(`${site.alias}: Pi ${revert ? replacement.version : original.version} -> ${version}`);
}

/** Remove a trial's staged package, but only once the original is back. An unfinished undo still needs it. */
export function cleanStagedPi(site: Site): void {
  const { target, original } = JSON.parse(readFileSync(join(site.dir, 'pi.json'), 'utf8')) as PiRecord;
  if (identity(target) !== original.id) throw Error('The original Pi is not back, so the staged package stays');
  rmSync(`${target}.stage-${site.run}`, { recursive: true, force: true });
}
