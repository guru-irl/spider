// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { PANE_ENDPOINT_BOOTSTRAP, PANE_SETUP_REPAIR } from '../../../herdr/src/panes/bootstrap.js';
export { PANE_ENDPOINT_BOOTSTRAP };
import { realpath, lstat, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import { basename, dirname, join, isAbsolute, relative, resolve, sep } from 'node:path';
import { privateDirectory, readPrivateJson, syncStateDirectory, writePrivateJson, withProcessLock } from '../../../herdr/src/sessions/registry.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { atomicWrite, jsonFields, snapshot } from '../../../herdr/src/setup/backup.js';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import type { InstallFile } from '../../../herdr/src/setup/installer.js';
import { PANE_PACKAGE_HEADER_LIMIT, PANE_PACKAGE_LIMIT, PANE_PACKAGE_MARKER, parsePanePackageHeader } from './pane-package.js';

export const PANE_INSTALLATION_REFUSALS = ['pane-installation-missing', 'pane-installation-unsafe', 'pane-endpoint-build-mismatch', 'pane-endpoint-protocol-mismatch', 'pane-endpoint-stale'] as const;
export class PaneInstallationPermissionsError extends HerdrError {
  readonly repair: string;
  constructor(paths: readonly string[]) {
    super('pane-installation-unsafe', 'Endpoint package permissions allow other users to write');
    this.repair = 'chmod go-w ' + paths.map(path => "'" + path.replaceAll("'", "'\"'\"'") + "'").join(' ');
  }
}
export class PaneInstallationCorruptError extends HerdrError {
  readonly repair: string;
  constructor(path: string) {
    const repair = `Remove ${JSON.stringify(path)} and rerun spider herdr setup.`;
    super('pane-endpoint-build-mismatch', `Staged endpoint has an incorrect digest. ${repair}`);
    this.repair = repair;
  }
}
export type ManagedPaneEndpoint = { package: string; file: 'dist/herdr/pane-endpoint.mjs'; digest: string; protocol: 1 };
export type PaneSourceRegistryTxn = { current: ManagedPaneEndpoint | null; previous: ManagedPaneEndpoint | null; packageRoot: string; setEndpoint(next: ManagedPaneEndpoint): Promise<void> };
const digestPattern = /^[a-f0-9]{64}$/;
const endpointFile = (digest: string) => `endpoints/pane-endpoint-${digest}.mjs`;
const sourceEndpoint = (root: string) => join(root, 'dist/herdr/pane-endpoint.mjs');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const registryLimit = 16384;
const registryLockKey = 'pane-installation';
interface Installation {
  version: 1;
  packageRoot: string;
  endpoint?: { package?: unknown; file?: unknown; digest?: unknown; protocol?: unknown };
  previousEndpoint?: unknown;
  previousDigest?: unknown;
}
const unsafeRegistry = () => new HerdrError('pane-installation-unsafe', 'Installation registry must be private, owned, and valid');
const missingInstallation = () => new HerdrError('pane-installation-missing', `Installed endpoint is missing. ${PANE_SETUP_REPAIR}`);
const isMissing = (error: unknown) => error instanceof HerdrError && error.code === 'pane-installation-missing';

async function owned(path: string, directory: boolean, mode?: number): Promise<void> {
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingInstallation(); throw error; }
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) || await realpath(path) !== path || process.platform !== 'win32' && info.uid !== process.getuid?.()) throw new HerdrError('pane-installation-unsafe', 'Endpoint installation is not safely owned');
  if (process.platform !== 'win32') {
    if (mode !== undefined && (info.mode & 0o7777) !== mode) throw new HerdrError('pane-installation-unsafe', 'Endpoint installation must be private');
    if (mode === undefined && (info.mode & 0o022)) throw new PaneInstallationPermissionsError([path]);
  }
}
async function inspectPackage(root: string, allowMissingBuild = false): Promise<void> {
  const writable: string[] = [];
  for (const [path, directory] of [[root, true], [join(root, 'dist'), true], [join(root, 'dist/herdr'), true], [sourceEndpoint(root), false]] as const) {
    try { await owned(path, directory); }
    catch (error) {
      if (error instanceof PaneInstallationPermissionsError) writable.push(path);
      else if (!allowMissingBuild || path === root || !isMissing(error)) throw error;
    }
  }
  if (writable.length) throw new PaneInstallationPermissionsError(writable);
}
async function ensureStateDirectory(path: string, mode?: number): Promise<void> {
  try { await privateDirectory(path); await owned(path, true, mode); }
  catch { throw new HerdrError('pane-installation-unsafe', 'Installation state directory is not safely owned'); }
}
function isPrivatePaneFile(info: Stats): boolean {
  return info.isFile() && info.nlink === 1 && (process.platform === 'win32' || info.uid === process.getuid?.() && (info.mode & 0o7777) === 0o600);
}
function checkRegistryFile(info: Stats): void {
  if (!isPrivatePaneFile(info) || info.size > registryLimit) throw unsafeRegistry();
}
function parseInstallation(value: unknown): Installation {
  const entry = value as Installation | null;
  if (entry?.version === 1 && typeof entry.packageRoot === 'string' && isAbsolute(entry.packageRoot)) return entry;
  throw unsafeRegistry();
}
async function readInstallation(registry: string): Promise<Installation | null> {
  try { checkRegistryFile(await lstat(registry)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    return parseInstallation(await readPrivateJson(registry, async handle => checkRegistryFile(await handle.stat()), registryLimit));
  } catch { throw unsafeRegistry(); }
}
export function parseManagedPaneEndpoint(value: unknown): ManagedPaneEndpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unsafeRegistry();
  const ref = value as Record<string, unknown>;
  if (!['package', 'file', 'digest', 'protocol'].every(key => Object.hasOwn(ref, key)) ||
    typeof ref.package !== 'string' || ref.package.length !== 73 || !/^packages\/[a-f0-9]{64}$/.test(ref.package) ||
    ref.file !== 'dist/herdr/pane-endpoint.mjs' || typeof ref.digest !== 'string' || ref.digest.length !== 64 || !digestPattern.test(ref.digest) || ref.protocol !== 1) throw unsafeRegistry();
  return { package: ref.package, file: ref.file, digest: ref.digest, protocol: 1 };
}
function managedRefs(entry: Installation): { current: ManagedPaneEndpoint | null; previous: ManagedPaneEndpoint | null } {
  const raw: unknown = entry.endpoint;
  if (raw === undefined) {
    if (Object.hasOwn(entry, 'endpoint') || Object.hasOwn(entry, 'previousEndpoint')) throw unsafeRegistry();
    return { current: null, previous: null };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw unsafeRegistry();
  if (!Object.hasOwn(raw, 'package')) {
    if (Object.hasOwn(entry, 'previousEndpoint')) throw unsafeRegistry();
    const legacy = raw as { file?: unknown; digest?: unknown; protocol?: unknown };
    if (typeof legacy.digest !== 'string' || legacy.digest.length !== 64 || !digestPattern.test(legacy.digest) || legacy.file !== endpointFile(legacy.digest) || legacy.protocol !== 1) throw unsafeRegistry();
    return { current: null, previous: null };
  }
  const current = parseManagedPaneEndpoint(raw);
  const previous = Object.hasOwn(entry, 'previousEndpoint') ? parseManagedPaneEndpoint(entry.previousEndpoint) : null;
  if (previous?.package === current.package) throw unsafeRegistry();
  return { current, previous };
}
function hasManagedEndpoint(entry: Installation | null): boolean {
  if (!entry) return false;
  // Legacy setup may repair older legacy formats. A managed field never falls back.
  const raw: unknown = entry.endpoint;
  return !!((raw && typeof raw === 'object' && Object.hasOwn(raw, 'package')) || Object.hasOwn(entry, 'previousEndpoint')) && !!managedRefs(entry).current;
}
function refuseManaged(entry: Installation | null): void {
  if (hasManagedEndpoint(entry)) throw new HerdrError('pane-installation-managed', 'Managed by a Mac pane package.');
}
/** Caller verifies package contents; this transaction serializes admission only. */
export async function withPaneSourceRegistry<T>(globalRoot: string, work: (tx: PaneSourceRegistryTxn) => Promise<T>): Promise<T> {
  if (!isAbsolute(globalRoot)) throw unsafeRegistry();
  const root = join(globalRoot, 'herdr'), registry = join(root, 'installation.json');
  await owned(root, true);
  return withProcessLock(root, registryLockKey, async () => {
    const entry = await readInstallation(registry);
    if (!entry) throw missingInstallation();
    const { current, previous } = managedRefs(entry);
    let used = false, active = true, pending: Promise<void> | undefined;
    try {
      return await work({ current: current && { ...current }, previous: previous && { ...previous }, packageRoot: entry.packageRoot,
        setEndpoint(value: ManagedPaneEndpoint) {
          if (!active || used) return Promise.reject(unsafeRegistry());
          used = true;
          pending = (async () => {
            const next = parseManagedPaneEndpoint(value);
            if (current?.package === next.package && current.digest !== next.digest) throw unsafeRegistry();
            const prior = current?.package === next.package ? previous : current;
            const updated = { ...entry, endpoint: next, previousEndpoint: prior ?? undefined };
            delete updated.previousDigest;
            await writePrivateJson(registry, updated, undefined, registryLimit);
          })();
          void pending.catch(() => {});
          return pending;
        },
      });
    } finally { active = false; await pending; }
  });
}
/** Publishers take the package lock first; stage takes the registry lock itself. */
export async function withPanePackageLock<T>(globalRoot: string, kind: 'publish' | 'registry', work: (packageRoot: string | null) => Promise<T>): Promise<T> {
  const root = join(globalRoot, 'herdr');
  await ensureStateDirectory(root);
  if (kind === 'publish') return withProcessLock(root, 'pane-package-publish', () => work(null));
  return withProcessLock(root, registryLockKey, async () => work((await readInstallation(join(root, 'installation.json')))?.packageRoot ?? null));
}
function recordedDigest(entry: Installation | null): string | undefined {
  const digest = entry?.endpoint?.digest;
  return typeof digest === 'string' && digestPattern.test(digest) && entry?.endpoint?.file === endpointFile(digest) ? digest : undefined;
}
function nextInstallation(current: Installation | null, packageRoot: string, digest: string) {
  const admitted = recordedDigest(current);
  const previous = admitted === digest ? current?.previousDigest : admitted;
  const previousDigest = typeof previous === 'string' && digestPattern.test(previous) && previous !== digest ? previous : undefined;
  return { version: 1, packageRoot, endpoint: { file: endpointFile(digest), digest, protocol: 1 }, previousDigest };
}

export async function recordPaneInstallation(globalRoot: string, packageRoot: string, onUnsafe?: (error: HerdrError) => void): Promise<void> {
  try {
    const canonical = await realpath(packageRoot); await owned(canonical, true);
    const root = join(globalRoot, 'herdr');
    await ensureStateDirectory(root);
    await withProcessLock(root, registryLockKey, async () => {
      const registry = join(root, 'installation.json'), current = await readInstallation(registry);
      if (!current) await writePrivateJson(registry, { version: 1, packageRoot: canonical });
      else if (current.packageRoot !== canonical) throw new HerdrError('pane-installation-unsafe', 'Installation registry does not belong to this installation');
    });
  } catch (error) { if (onUnsafe && error instanceof HerdrError && error.code === 'pane-installation-unsafe') onUnsafe(error); else throw error; }
}
/** Read-only checkpoint planning; endpoint admission still happens during explicit setup. */
export async function planPaneEndpointInstallation(globalRoot: string, packageRoot: string): Promise<{ paths: readonly string[]; changed: boolean; files: readonly InstallFile[] }> {
  const registry = join(globalRoot, 'herdr/installation.json');
  await readInstallation(registry);
  const canonical = await realpath(packageRoot);
  await inspectPackage(canonical);
  const registryBefore = await snapshot(registry), current = await readInstallation(registry);
  if (hasManagedEndpoint(current)) {
    const physicalGlobal = await realpath(globalRoot);
    if (contains(pushedStore(physicalGlobal), canonical)) throw unsafeRegistry();
    const next = { ...current, packageRoot: canonical };
    return { paths: [registry], changed: JSON.stringify(current) !== JSON.stringify(next), files: [
      { path: registry, bytes: Buffer.from(JSON.stringify(next)), expected: registryBefore.hash, mode: 0o600 },
    ] };
  }
  const bytes = await readFile(sourceEndpoint(canonical)), digest = sha256(bytes);
  const staged = join(globalRoot, 'herdr', endpointFile(digest));
  const stagedBefore = await snapshot(staged), next = nextInstallation(current, canonical, digest);
  return { paths: [staged, registry], changed: stagedBefore.hash !== digest || JSON.stringify(current) !== JSON.stringify(next), files: [
    { path: staged, bytes, expected: stagedBefore.hash, mode: 0o600 },
    { path: registry, bytes: Buffer.from(JSON.stringify(next)), expected: registryBefore.hash, mode: 0o600 },
  ] };
}
const pushedStore = (root: string) => resolve(root, 'herdr/packages');
const unsafePushedPackage = () => new HerdrError('pane-installation-unsafe', 'Pushed endpoint package is incomplete or unsafe');
function contains(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`);
}

/** The root and package paths must already be canonical, as checked by bootstrap. */
export function isPushedPanePackage(root: string, packageRoot: string): boolean {
  const key = basename(packageRoot);
  return digestPattern.test(key) && packageRoot === join(pushedStore(root), key);
}

async function readPrivatePaneFile(path: string, error: () => HerdrError, checkSize: (size: number) => void): Promise<{ bytes: Buffer; mode: number }> {
  if (!constants.O_NOFOLLOW || process.getuid?.() === undefined) throw error();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!isPrivatePaneFile(info)) throw error();
    checkSize(info.size);
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const current = await lstat(path);
    if (offset !== info.size || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size ||
        current.ctimeMs !== info.ctimeMs || current.mtimeMs !== info.mtimeMs || current.mode !== info.mode || current.nlink !== 1) throw error();
    return { bytes: bytes.subarray(0, offset), mode: current.mode & 0o7777 };
  } finally { await handle.close(); }
}

async function readPushedFile(path: string, limit: number, expectedSize?: number): Promise<Buffer> {
  const { bytes } = await readPrivatePaneFile(path, unsafePushedPackage, size => {
    if (size > limit || (expectedSize !== undefined && size !== expectedSize)) throw unsafePushedPackage();
  });
  return bytes;
}

function parsePushedMarker(marker: Buffer, key: string): ReturnType<typeof parsePanePackageHeader> {
  const header = parsePanePackageHeader(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(marker)));
  if (header.packageKey !== key || 4 + marker.length + header.files.reduce((total, file) => total + file.size, 0) > PANE_PACKAGE_LIMIT) throw unsafePushedPackage();
  return header;
}

async function readPushedPaneEndpoint(globalRoot: string, suppliedRoot: string, canonicalRoot: string): Promise<Buffer | undefined> {
  const lexical = pushedStore(globalRoot);
  const lexicalMatch = contains(lexical, resolve(suppliedRoot));
  try {
    const physical = await realpath(lexical).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!physical || !contains(physical, canonicalRoot)) {
      if (lexicalMatch) throw unsafePushedPackage();
      return undefined;
    }
    const key = relative(physical, canonicalRoot);
    if (!digestPattern.test(key) || !(await lstat(lexical)).isDirectory()) throw unsafePushedPackage();
    await owned(physical, true);
    for (const dir of [canonicalRoot, join(canonicalRoot, 'dist'), join(canonicalRoot, 'dist/herdr')]) await owned(dir, true, 0o700);
    const marker = await readPushedFile(join(canonicalRoot, PANE_PACKAGE_MARKER), PANE_PACKAGE_HEADER_LIMIT);
    const header = parsePushedMarker(marker, key);
    const verify = async (path: string) => {
      const file = header.files.find(file => file.path === path)!;
      const bytes = await readPushedFile(join(canonicalRoot, path), file.size, file.size);
      if (sha256(bytes) !== file.sha256) throw unsafePushedPackage();
      return bytes;
    };
    await verify('package.json');
    return await verify('dist/herdr/pane-endpoint.mjs');
  } catch { throw unsafePushedPackage(); }
}

export interface PaneRegistrySnapshot {
  root: string;
  registrySha256: string;
  endpointEntriesSha256: string;
  artifactsSha256: string;
  verifiedPushedRoot: boolean;
}
export interface PaneRegistryProof {
  before: PaneRegistrySnapshot | null;
  after: PaneRegistrySnapshot | null;
}
export interface PaneRegistryPort {
  readTopLevelRoot(): Promise<PaneRegistrySnapshot | null>;
  switchTopLevelRoot(input: { expected: PaneRegistrySnapshot | null; nextRoot: string | null }): Promise<PaneRegistryProof>;
}

type RegistryRefusal = 'changed' | 'unsafe' | 'unproved' | 'busy' | 'pending';
class PaneRegistryError extends HerdrError {
  constructor(reason: RegistryRefusal) {
    const code = `pane-registry-${reason}`;
    super(code, code);
  }
}
const registryPortUnsafe = () => new PaneRegistryError('unsafe');
const registryUnproved = () => new PaneRegistryError('unproved');
const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

function checkPaneRegistryPath(path: string): void {
  if (typeof path !== 'string' || path.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(path) ||
      !isAbsolute(path) || resolve(path) !== path || Buffer.from(path).toString('utf8') !== path) throw registryPortUnsafe();
}

async function checkPaneRegistryDirectory(path: string, optional = false, mode?: number, ancestor = false): Promise<void> {
  const info = await lstat(path).catch(error => {
    if (errno(error) === 'ENOENT' && optional) return null;
    throw error;
  });
  if (!info) return;
  const uid = process.getuid?.();
  if (uid === undefined || !info.isDirectory() || (info.uid !== uid && !(ancestor && info.uid === 0)) ||
      (mode === undefined ? (info.mode & 0o7022) !== 0 : (info.mode & 0o7777) !== mode)) throw registryPortUnsafe();
}

async function checkPaneRegistryRoot(path: string): Promise<void> {
  checkPaneRegistryPath(path);
  const ancestors: string[] = [];
  for (let parent = dirname(path); parent !== path; parent = dirname(parent)) {
    ancestors.push(parent);
    if (dirname(parent) === parent) break;
  }
  for (const parent of ancestors.reverse()) await checkPaneRegistryDirectory(parent, false, undefined, true);
  await checkPaneRegistryDirectory(path);
  if (await realpath(path) !== path) throw registryPortUnsafe();
}

type ArtifactTuple = [path: string, sha256: string, mode: number];
async function provePaneRegistryArtifacts(globalRoot: string, entry: Installation): Promise<{ artifactsSha256: string; verifiedPushedRoot: boolean }> {
  const { current, previous } = managedRefs(entry);
  if (Object.hasOwn(entry, 'previousDigest') && (typeof entry.previousDigest !== 'string' ||
      entry.previousDigest.length !== 64 || !digestPattern.test(entry.previousDigest))) throw registryPortUnsafe();
  const herdr = join(globalRoot, 'herdr');
  const tuples = new Map<string, ArtifactTuple>();
  const readArtifact = async (path: string, limit: number, expected?: { digest: string; size?: number }): Promise<Buffer> => {
    const { bytes, mode } = await readPrivatePaneFile(join(herdr, path), registryPortUnsafe, size => {
      if (size > limit || (expected?.size !== undefined && size !== expected.size)) throw registryUnproved();
    });
    const digest = sha256(bytes);
    if (expected && digest !== expected.digest) throw registryUnproved();
    tuples.set(path, [path, digest, mode]);
    return bytes;
  };
  const verifiedPushedRoot = isPushedPanePackage(globalRoot, entry.packageRoot);
  if (contains(pushedStore(globalRoot), entry.packageRoot) && !verifiedPushedRoot) throw registryPortUnsafe();
  if (!verifiedPushedRoot) await checkPaneRegistryRoot(entry.packageRoot);

  // Proof is file data only. Do not resolve dependencies, import endpoints, or repair artifacts.
  try {
    const legacy = recordedDigest(entry);
    const retained = typeof entry.previousDigest === 'string' ? entry.previousDigest : undefined;
    if (legacy || retained) {
      await checkPaneRegistryDirectory(join(herdr, 'endpoints'), false, 0o700);
      for (const digest of new Set([legacy, retained])) {
        if (digest !== undefined) await readArtifact(endpointFile(digest), PANE_PACKAGE_LIMIT, { digest });
      }
    }
    const packages = new Map<string, ManagedPaneEndpoint | null>();
    if (verifiedPushedRoot) packages.set(`packages/${basename(entry.packageRoot)}`, null);
    for (const ref of [current, previous]) if (ref) packages.set(ref.package, ref);
    if (packages.size) await checkPaneRegistryDirectory(join(herdr, 'packages'));
    for (const [path, ref] of packages) {
      for (const subdir of ['', 'dist', 'dist/herdr']) await checkPaneRegistryDirectory(join(herdr, path, subdir), false, 0o700);
      if (await realpath(join(herdr, path)) !== join(herdr, path)) throw registryPortUnsafe();
      const marker = await readArtifact(`${path}/${PANE_PACKAGE_MARKER}`, PANE_PACKAGE_HEADER_LIMIT);
      let header;
      try { header = parsePushedMarker(marker, basename(path)); }
      catch { throw registryUnproved(); }
      for (const file of header.files) {
        if (file.path === ref?.file && file.sha256 !== ref.digest) throw registryUnproved();
        await readArtifact(`${path}/${file.path}`, file.size, { digest: file.sha256, size: file.size });
      }
    }
  } catch (error) {
    if (errno(error) === 'ENOENT') throw registryUnproved();
    throw error;
  }
  const sorted = [...tuples.values()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { artifactsSha256: sha256(Buffer.from(JSON.stringify(sorted))), verifiedPushedRoot };
}

async function provePaneRegistry(globalRoot: string, registry: string) {
  const info = await lstat(registry).catch(error => {
    if (errno(error) === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  checkRegistryFile(info);
  const { bytes } = await readPrivatePaneFile(registry, registryPortUnsafe, size => { if (size > registryLimit) throw registryPortUnsafe(); });
  // Keeping a BOM, if present, makes JSON.parse reject it instead of losing a byte prefix.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const entry = parseInstallation(JSON.parse(text));
  const fields = jsonFields(text, text.search(/\S/));
  if (new Set(fields.map(field => field.name)).size !== fields.length) throw registryPortUnsafe();
  const root = fields.find(field => field.name === 'packageRoot');
  if (!root || text[root.valueStart] !== '"') throw registryPortUnsafe();
  checkPaneRegistryPath(entry.packageRoot);
  const replaceRoot = (token: string) => Buffer.from(text.slice(0, root.valueStart) + token + text.slice(root.valueEnd));
  const snapshot: PaneRegistrySnapshot = {
    root: entry.packageRoot,
    registrySha256: sha256(bytes),
    endpointEntriesSha256: sha256(replaceRoot('null')),
    ...await provePaneRegistryArtifacts(globalRoot, entry),
  };
  return { snapshot, replaceRoot };
}

function samePaneRegistry(a: PaneRegistrySnapshot | null, b: PaneRegistrySnapshot | null): boolean {
  if (!a || !b) return a === b;
  return a.root === b.root && a.registrySha256 === b.registrySha256 && a.endpointEntriesSha256 === b.endpointEntriesSha256 &&
    a.artifactsSha256 === b.artifactsSha256 && a.verifiedPushedRoot === b.verifiedPushedRoot;
}

/** Bind the port without touching the state tree. Both operations join the existing publisher lock. */
export async function createPaneRegistryPort(globalRoot: string): Promise<PaneRegistryPort> {
  checkPaneRegistryPath(globalRoot);
  const herdr = join(globalRoot, 'herdr'), registry = join(herdr, 'installation.json');
  const locked = async <T>(work: (record: Awaited<ReturnType<typeof provePaneRegistry>>, publish: () => void) => Promise<T>): Promise<T> => {
    try {
      await checkPaneRegistryRoot(globalRoot);
      await checkPaneRegistryDirectory(herdr, true);
    } catch { throw registryPortUnsafe(); }
    let entered = false, publicationPossible = false;
    try {
      await checkPaneRegistryDirectory(join(herdr, 'locks'), true);
      await checkPaneRegistryDirectory(join(herdr, 'locks', sha256(Buffer.from(registryLockKey))), true);
      return await withProcessLock(herdr, registryLockKey, async () => {
        entered = true;
        await checkPaneRegistryRoot(globalRoot);
        await checkPaneRegistryDirectory(herdr);
        return work(await provePaneRegistry(globalRoot, registry), () => { publicationPossible = true; });
      });
    } catch (error) {
      if (error instanceof PaneRegistryError) throw error;
      if (publicationPossible) throw new PaneRegistryError('pending');
      throw new PaneRegistryError(entered ? 'unsafe' : 'busy');
    }
  };
  return {
    readTopLevelRoot: () => locked(async record => record?.snapshot ?? null),
    switchTopLevelRoot: ({ expected, nextRoot }) => locked(async (record, publish) => {
      const before = record?.snapshot ?? null;
      if (!samePaneRegistry(before, expected)) throw new PaneRegistryError('changed');
      if (!record) {
        if (nextRoot !== null) throw new PaneRegistryError('changed');
        return { before: null, after: null };
      }
      if (nextRoot === record.snapshot.root) return { before, after: before };
      if (nextRoot === null || record.snapshot.verifiedPushedRoot) throw registryPortUnsafe();
      await checkPaneRegistryRoot(nextRoot);
      if (contains(pushedStore(globalRoot), nextRoot)) throw registryPortUnsafe();
      const bytes = record.replaceRoot(JSON.stringify(nextRoot));
      if (bytes.length > registryLimit) throw registryPortUnsafe();
      publish();
      try {
        await atomicWrite(registry, bytes, 0o600, record.snapshot.registrySha256, true, true, herdr);
      } catch (error) {
        if (error instanceof HerdrError && error.code === 'concurrent-settings-edit') throw new PaneRegistryError('changed');
        throw new PaneRegistryError('pending');
      }
      try {
        const after = (await provePaneRegistry(globalRoot, registry))?.snapshot ?? null;
        if (!samePaneRegistry(after, { ...record.snapshot, root: nextRoot, registrySha256: sha256(bytes) })) throw new PaneRegistryError('pending');
        return { before, after };
      } catch { throw new PaneRegistryError('pending'); }
    }),
  };
}

/** Resolve a pushed alias again under the lock, in case pruning retired it. */
async function canonicalStagePackage(globalRoot: string, packageRoot: string): Promise<string> {
  try { return await realpath(packageRoot); }
  catch (error) {
    if (contains(pushedStore(globalRoot), resolve(packageRoot))) throw unsafePushedPackage();
    throw error;
  }
}

/** Explicit setup or package publication only. Runtime requests and diagnostics never call this. */
export async function stagePaneEndpointInstallation(globalRoot: string, packageRoot: string): Promise<string[]> {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 19) throw new HerdrError('pane-node-unavailable', 'Endpoint setup requires a supported Node executable');
  if (!isAbsolute(globalRoot) || !isAbsolute(packageRoot)) throw new HerdrError('pane-installation-unsafe', 'Installation paths must be absolute');
  const candidate = await canonicalStagePackage(globalRoot, packageRoot);
  const physicalGlobal = await realpath(globalRoot).catch(() => globalRoot);
  // Pushed callers can spell the global root through an ancestor alias. Use
  // the real state path for their lock without relaxing local setup checks.
  const pushedCandidate = contains(pushedStore(globalRoot), resolve(packageRoot)) || contains(pushedStore(physicalGlobal), candidate);
  if (!pushedCandidate) await inspectPackage(candidate);
  const stateRoot = pushedCandidate ? physicalGlobal : globalRoot;
  const root = join(stateRoot, 'herdr'), registry = join(root, 'installation.json'), directory = join(root, 'endpoints');
  await ensureStateDirectory(root);
  return withProcessLock(root, registryLockKey, async () => {
    const current = await readInstallation(registry);
    const canonical = await canonicalStagePackage(globalRoot, packageRoot), source = sourceEndpoint(canonical);
    if (hasManagedEndpoint(current)) {
      if (pushedCandidate || contains(pushedStore(physicalGlobal), canonical)) throw unsafeRegistry();
      if (candidate !== canonical) await inspectPackage(canonical);
      if (current!.packageRoot === canonical) return [];
      await writePrivateJson(registry, { ...current, packageRoot: canonical }, undefined, registryLimit);
      return [registry];
    }
    const pushed = await readPushedPaneEndpoint(globalRoot, packageRoot, canonical);
    if (!pushed && (pushedCandidate || candidate !== canonical)) await inspectPackage(canonical);
    const bytes = pushed ?? await readFile(source), digest = sha256(bytes), staged = join(root, endpointFile(digest));
    const next = nextInstallation(current, canonical, digest), writes: string[] = [];
    await ensureStateDirectory(directory, 0o700);
    let exists = true;
    try { await owned(staged, false, 0o600); } catch (error) { if (!isMissing(error)) throw error; exists = false; }
    if (exists && sha256(await readFile(staged)) !== digest) {
      try { await rename(staged, `${staged}.quarantine-${randomUUID()}`); }
      catch { throw new PaneInstallationCorruptError(staged); }
      await syncStateDirectory(directory);
      exists = false;
    }
    // All publishers hold this lock. Rename a synced private temp only when this digest is absent.
    if (!exists) { await atomicWrite(staged, bytes, 0o600, undefined, true); writes.push(staged); }
    await owned(staged, false, 0o600);
    const sourceAfter = pushed ? await readPushedFile(source, pushed.length, pushed.length) : await readFile(source);
    if (sha256(await readFile(staged)) !== digest || sha256(sourceAfter) !== digest) throw new HerdrError('pane-endpoint-build-mismatch', 'Endpoint changed during staging');
    const installed = await import(pathToFileURL(staged).href) as { createProductionPaneEndpointPorts(digest: string, env: NodeJS.ProcessEnv, root: string): { protocol: number; buildDigest: string; dispose?(): Promise<void> } };
    if (typeof installed.createProductionPaneEndpointPorts !== 'function') throw new HerdrError('pane-endpoint-protocol-mismatch', 'Endpoint protocol export is missing');
    const admitted = installed.createProductionPaneEndpointPorts(digest, { ...process.env, SPIDER_GLOBAL_ROOT: stateRoot }, canonical);
    try {
      if (admitted.protocol !== 1) throw new HerdrError('pane-endpoint-protocol-mismatch', 'Endpoint protocol differs');
      if (admitted.buildDigest !== digest) throw new HerdrError('pane-endpoint-build-mismatch', 'Endpoint build differs');
    } finally { await admitted.dispose?.(); }
    if (JSON.stringify(current) !== JSON.stringify(next)) { await writePrivateJson(registry, next); writes.push(registry); }
    // The registry keeps the prior digest across no-op runs and interrupted pruning.
    const keep = new Set([digest, next.previousDigest]);
    let pruned = false;
    for (const file of await readdir(directory, { withFileTypes: true })) {
      const match = /^pane-endpoint-([a-f0-9]{64})\.mjs$/.exec(file.name);
      if (!file.isFile() || !match || keep.has(match[1])) continue;
      await unlink(join(directory, file.name)); pruned = true;
    }
    if (pruned) await syncStateDirectory(directory);
    return writes;
  });
}
async function inspectStagedDigest(root: string, digest: string): Promise<void> {
  const directory = join(root, 'endpoints'), staged = join(root, endpointFile(digest));
  try { await owned(directory, true, 0o700); await owned(staged, false, 0o600); }
  catch (error) { if (isMissing(error)) return; throw error; }
  if (sha256(await readFile(staged)) !== digest) throw new PaneInstallationCorruptError(staged);
}
/** Read-only admission probe, using the same installed endpoint path as runtime calls. */
export async function probeLocalPaneEndpoint(globalRoot: string, packageRoot: string): Promise<void> {
  const root = join(globalRoot, 'herdr');
  await owned(root, true);
  const current = await readInstallation(join(root, 'installation.json'));
  refuseManaged(current);
  let canonical: string;
  try { canonical = await realpath(packageRoot); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missingInstallation(); throw error; }
  await inspectPackage(canonical, true);
  const build = await readFile(sourceEndpoint(canonical)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  const buildDigest = build && sha256(build);
  if (buildDigest) await inspectStagedDigest(root, buildDigest);
  if (!current?.endpoint) throw missingInstallation();
  const digest = recordedDigest(current);
  if (current.packageRoot !== canonical || !digest) throw new HerdrError('pane-endpoint-build-mismatch', `Endpoint registration differs. ${PANE_SETUP_REPAIR}`);
  if (digest !== buildDigest) await inspectStagedDigest(root, digest);
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', PANE_ENDPOINT_BOOTSTRAP, digest, '1', JSON.stringify({ version: 1, op: 'handshake', protocol: 1, buildDigest: digest })], { env: { ...process.env, SPIDER_GLOBAL_ROOT: globalRoot }, timeout: 5000, maxBuffer: 1024 * 1024 });
    const reply = JSON.parse(stdout);
    if (reply.version !== 1 || reply.op !== 'handshake' || reply.protocol !== 1) throw new HerdrError('pane-endpoint-protocol-mismatch', 'Endpoint protocol differs');
    if (reply.buildDigest !== digest) throw new HerdrError('pane-endpoint-build-mismatch', `Endpoint build differs. ${PANE_SETUP_REPAIR}`);
  } catch (error) {
    if (error instanceof HerdrError) throw error;
    let code: unknown; try { code = JSON.parse(String((error as { stderr?: unknown }).stderr ?? '').trim()).code; } catch { /* Unknown probe errors carry no source text into diagnostics. */ }
    if (PANE_INSTALLATION_REFUSALS.includes(code as never)) throw new HerdrError(String(code), `Installed endpoint admission refused. ${PANE_SETUP_REPAIR}`);
    throw new HerdrError('pane-endpoint-inspection-unavailable', 'Endpoint admission could not be inspected');
  }
  if (buildDigest && buildDigest !== digest) throw new HerdrError('pane-endpoint-stale', 'Pane endpoint differs from the installed build');
}
