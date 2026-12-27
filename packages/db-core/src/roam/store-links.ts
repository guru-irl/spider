import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertTestDbPath, openDbReadOnly, type Db } from "../db";
import { FENCE_MACHINE, FENCE_STREAM, MappingFenceError } from "./apply";
import { storeScope } from "./codec";
import { validUnicode } from "./hlc";
import { catalogPath, mappingRedirect, type RoamCatalogSource } from "./reads";
import { readRoamMachineRole } from "./machine-role";
import { possibleDeviceRenumber, scopedSavedFileIdentity } from "./scoped-prefix";
import { ensureStoreLinkSchema } from "./schema";
import type { MachineId, StoreKey } from "./types";

type WorktreeKey = Extract<StoreKey, `worktree:${string}:${string}`>;
type RepoKey = Extract<StoreKey, `repo:${string}`>;

export interface StoreLink {
  key: StoreKey;
  file: string;
  storage: "native" | "private";
  machineId: MachineId;
  streamId: string;
  dev: string;
  ino: string;
}

export interface FolderAssociation {
  path: string;
  dev: string;
  ino: string;
  gitCommonDir?: string;
  worktreeKey: WorktreeKey;
  repoKey: RepoKey;
}

type FolderStores = Pick<FolderAssociation, "worktreeKey" | "repoKey">;

type FolderRow = Omit<FolderAssociation, "gitCommonDir"> & { gitCommonDir: string | null };
const STORE_LINK = "SELECT store_key AS key,file,storage,machine_id AS machineId,stream_id AS streamId,dev,ino FROM roam_store_links";
const FOLDER = "SELECT path,dev,ino,git_common_dir AS gitCommonDir,worktree_key AS worktreeKey,repo_key AS repoKey FROM roam_folder_associations";

/** Store keys and on-disk locators are local data, not path fragments from a peer. */
const text = (value: unknown): value is string => validUnicode(value) && value.length > 0 && !value.includes("\0");
const decimal = (value: unknown) => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
const canonicalPath = (value: unknown): value is string => text(value) && isAbsolute(value) && resolve(value) === value;
const owned = (stat: { uid: bigint }) => typeof process.getuid !== "function" || stat.uid === BigInt(process.getuid());

// Compare a saved locator only at the same verified canonical path, not two
// fresh observations or identities from different paths.
export function matchesSavedInodeAtSamePath(saved: { dev: string; ino: string }, current: { dev: string | bigint; ino: string | bigint },
  platform: string = process.platform): boolean {
  return saved.ino === String(current.ino) && (platform === "darwin" || saved.dev === String(current.dev));
}

function matchesSavedFolder(saved: { dev: string; ino: string }, current: { dev: string | bigint; ino: string | bigint }): boolean {
  return matchesSavedInodeAtSamePath(saved, current) || process.platform === "linux" && saved.ino === String(current.ino) &&
    possibleDeviceRenumber(saved.dev, String(current.dev));
}

export function containsPath(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

export function withStoreLinkFence<T>(catalog: Db, run: () => T): T {
  // The legacy mapping intent, store fence and redirect publication use this
  // same catalog writer lock. Hold it over selection and writable opens, too.
  return catalog.raw.transaction(run).immediate();
}

export function hasStoreLinkSchema(catalog: Db): boolean {
  const count = catalog.prepare(`SELECT count(*) FROM sqlite_master WHERE type='table'
    AND name IN ('roam_store_links','roam_folder_associations')`).pluck().get();
  if (count === 0) return false; // pre-link catalogs, including older writable stores
  if (count !== 2) throw new Error("Incomplete roaming store link catalog");
  return true;
}

export function hasFolderAssociations(catalog: Db): boolean {
  return hasStoreLinkSchema(catalog) && !!catalog.prepare("SELECT 1 FROM roam_folder_associations LIMIT 1").get();
}

function assertStoreLink(link: StoreLink): void {
  if (!text(link.key) || storeScope(link.key) === "global" || !canonicalPath(link.file) ||
      (link.storage !== "native" && link.storage !== "private") || !text(link.machineId) || !text(link.streamId) ||
      !decimal(link.dev) || !decimal(link.ino) || link.ino === "0") throw new Error("Invalid roaming store link");
}

export function listStoreLinks(catalog: RoamCatalogSource): readonly StoreLink[] {
  if (!("raw" in catalog)) return catalog.links ?? [];
  if (!hasStoreLinkSchema(catalog)) return [];
  return catalog.prepare(`${STORE_LINK} ORDER BY store_key`).all() as StoreLink[];
}

export function readStoreLink(catalog: RoamCatalogSource, key: StoreKey): StoreLink | undefined {
  const link = "raw" in catalog
    ? hasStoreLinkSchema(catalog) ? catalog.prepare(`${STORE_LINK} WHERE store_key=?`).get(key) as StoreLink | undefined : undefined
    : catalog.links?.find(row => row.key === key);
  if (link) assertStoreLink(link);
  return link;
}

export class StoreProofError extends Error {}

export class NativeStoreFenceError extends StoreProofError {
  constructor(file: string) {
    super(`Cannot open fenced native store on a box: ${file}. Use the linked private store.`);
  }
}

function catalogMachine(catalog: RoamCatalogSource): MachineId {
  const machine = "raw" in catalog ? catalog.prepare("SELECT machine_id FROM roam_meta WHERE id=1 AND (store_key IS NULL OR store_key='global')").pluck().get() : catalog.machine;
  if (!text(machine)) throw new Error("Invalid roaming catalog machine identity");
  return machine;
}

function privateRoamRoot(catalog: RoamCatalogSource): string { return join(realpathSync(dirname(catalogPath(catalog))), "roam"); }
function keyHash(key: StoreKey): string { return createHash("sha256").update(key).digest("hex"); }
export function privateStateRoot(catalog: Db, key: WorktreeKey): string {
  return join(privateRoamRoot(catalog), "state", keyHash(key));
}

/** Anchor ownership checks at the canonical global root of a private state directory. */
export function privateStateAnchor(project: { stateRoot: string }): string {
  return dirname(dirname(dirname(project.stateRoot)));
}

export function isPrivateStorePath(catalog: RoamCatalogSource, file: string): boolean {
  return containsPath(join(privateRoamRoot(catalog), "stores"), file);
}

function requireStoreFile(catalog: RoamCatalogSource, link: StoreLink) {
  const { file, key, storage } = link;
  assertTestDbPath(file);
  const parent = dirname(file);
  const directory = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!directory?.isDirectory() || !owned(directory) || !stat?.isFile() || !owned(stat) ||
      realpathSync(parent) !== parent || stat.ino === 0n ||
      (!matchesSavedInodeAtSamePath(link, stat) && !(process.platform === "linux" && link.ino === String(stat.ino) &&
        possibleDeviceRenumber(link.dev, String(stat.dev)))) ||
      (storage === "private" ? file !== join(privateRoamRoot(catalog), "stores", `${keyHash(key)}.db`)
        : isPrivateStorePath(catalog, file))) throw new StoreProofError(`Store link does not match the local file: ${key}`);
  const requireSafeMode = (path: string, mode: bigint) => {
    if ((mode & 0o022n) !== 0n) throw new Error(`Cannot use linked store ${key}: ${path} is writable by other users. Restrict its permissions and retry.`);
  };
  requireSafeMode(parent, directory.mode);
  requireSafeMode(file, stat.mode);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
    if (sidecar && (!sidecar.isFile() || !owned(sidecar))) throw new Error(`Store link has an unsafe SQLite sidecar: ${key}`);
    if (sidecar) requireSafeMode(file + suffix, sidecar.mode);
  }
  return stat;
}

/** Check the recorded pathname before and after opening without a raw fd close.
 * These checks do not identify the inode SQLite actually opened. */
export function openLinkedStore(catalog: RoamCatalogSource, link: StoreLink, open: (file: string) => Db | undefined): Db {
  assertStoreLink(link);
  const before = requireStoreFile(catalog, link);
  const redirect = mappingRedirect(catalog, link.key);
  if (redirect && redirect !== link.file) throw new MappingFenceError(link.key);
  let db: Db | undefined;
  try {
    db = open(link.file);
    if (!db) throw new StoreProofError(`Store link file is missing: ${link.key}`);
    const after = requireStoreFile(catalog, link);
    if (before.dev !== after.dev || before.ino !== after.ino)
      throw new StoreProofError(`Store link does not match the local file: ${link.key}`);
    if (process.platform === "linux" && link.dev !== String(before.dev)) {
      const proof = scopedSavedFileIdentity(db, link.file);
      // The proof and link may have been saved after different renumbers.
      if (!proof || proof.birthtimeNs === null) {
        throw new StoreProofError(`Store link does not match the local file: ${link.key}`);
      }
    }
    const meta = db.prepare(`SELECT store_key,machine_id,stream_id,
      EXISTS (SELECT 1 FROM roam_cursors WHERE peer_machine=? AND peer_stream=?) AS fenced
      FROM roam_meta WHERE id=1`).get(FENCE_MACHINE, FENCE_STREAM) as
      { store_key: unknown; machine_id: unknown; stream_id: unknown; fenced: 0 | 1 } | undefined;
    if (!meta || meta.store_key !== link.key || meta.machine_id !== link.machineId || meta.stream_id !== link.streamId ||
        catalogMachine(catalog) !== link.machineId) throw new StoreProofError(`Store link has different key, machine, or stream: ${link.key}`);
    if (meta.fenced) throw new MappingFenceError(link.key);
    return db;
  } catch (error) { db?.close(); throw error; }
}

export function verifyStoreLink(catalog: RoamCatalogSource, key: StoreKey, options: { busyTimeoutMs?: number } = {}): StoreLink {
  const link = readStoreLink(catalog, key);
  if (!link) throw new StoreProofError(`Missing store link: ${key}`);
  openLinkedStore(catalog, link, file => openDbReadOnly(file, options)).close();
  return link;
}

export function linkVerifiedStore(catalog: Db, link: StoreLink): void {
  assertStoreLink(link);
  withStoreLinkFence(catalog, () => {
    if (link.storage === "native" && readRoamMachineRole(catalog, dirname(catalog.raw.name)) === "box")
      throw new Error("A box cannot publish a native store link");
    openLinkedStore(catalog, link, openDbReadOnly).close();
    if (!hasStoreLinkSchema(catalog)) ensureStoreLinkSchema(catalog);
    const prior = readStoreLink(catalog, link.key);
    if (prior) {
      if (prior.file === link.file && prior.storage === link.storage && prior.machineId === link.machineId &&
          prior.streamId === link.streamId) {
        if (prior.dev === link.dev && prior.ino === link.ino || process.platform === "darwin" && matchesSavedInodeAtSamePath(prior, link)) return;
        if (process.platform === "linux" && prior.ino === link.ino && possibleDeviceRenumber(prior.dev, link.dev)) {
          openLinkedStore(catalog, prior, openDbReadOnly).close();
          return;
        }
      }
      throw new Error(`Store link conflict: ${link.key} already has a different locator`);
    }
    if (catalog.prepare("SELECT 1 FROM roam_store_links WHERE file=? OR (dev=? AND ino=?)").get(link.file, link.dev, link.ino))
      throw new Error(`Store link conflict: file is already linked to another key`);
    catalog.prepare("INSERT INTO roam_store_links(store_key,file,storage,machine_id,stream_id,dev,ino) VALUES (?,?,?,?,?,?,?)")
      .run(link.key, link.file, link.storage, link.machineId, link.streamId, link.dev, link.ino);
  });
}

function assertFolderStores(worktreeKey: unknown, repoKey: unknown): asserts worktreeKey is WorktreeKey {
  if (!text(worktreeKey) || !text(repoKey) || storeScope(worktreeKey) !== "worktree" || storeScope(repoKey) !== "repo" ||
      worktreeKey.slice("worktree:".length, worktreeKey.lastIndexOf(":")) !== repoKey.slice("repo:".length))
    throw new Error("Invalid folder association store keys");
}

function decodeFolder({ gitCommonDir, ...row }: FolderRow): FolderAssociation {
  assertFolderStores(row.worktreeKey, row.repoKey);
  if (!canonicalPath(row.path) || !decimal(row.dev) || !decimal(row.ino) || row.ino === "0" || (gitCommonDir !== null && !canonicalPath(gitCommonDir)))
    throw new Error("Invalid folder association");
  return gitCommonDir === null ? row : { ...row, gitCommonDir };
}

export function verifyAssociatedFolder(folder: FolderAssociation): void {
  const stat = lstatSync(folder.path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || !owned(stat) || stat.ino === 0n || realpathSync(folder.path) !== folder.path ||
      !matchesSavedFolder(folder, stat))
    throw new StoreProofError(`Folder association no longer matches ${folder.path}`);
}

/** Publish a caller-proved local folder, separately from any creation record. */
export function associateFolder(catalog: Db, association: FolderAssociation): void {
  const folder = decodeFolder({ ...association, gitCommonDir: association.gitCommonDir ?? null });
  const { path, dev, ino, worktreeKey, repoKey } = folder;
  withStoreLinkFence(catalog, () => {
    verifyAssociatedFolder(folder);
    const worktree = verifyStoreLink(catalog, worktreeKey), repo = verifyStoreLink(catalog, repoKey);
    if (worktree.storage !== repo.storage) throw new Error("Folder association has mixed storage");
    const row = catalog.prepare(`${FOLDER} WHERE path=?`).get(path) as FolderRow | undefined;
    if (row && (row.worktreeKey !== worktreeKey || row.repoKey !== repoKey)) throw new Error(`Folder association conflicts at ${path}`);
    // A folder recreated and proved by the caller may have a new identity.
    const common = folder.gitCommonDir ?? (row && matchesSavedFolder(row, folder) ? row.gitCommonDir : null);
    if (common !== null && (realpathSync(common) !== common || !lstatSync(common).isDirectory() ||
        catalog.prepare("SELECT 1 FROM roam_folder_associations WHERE git_common_dir=? AND repo_key<>?").get(common, repoKey)))
      throw new Error(`Folder association has a conflicting Git common directory: ${common}`);
    catalog.prepare(`INSERT INTO roam_folder_associations(path,dev,ino,git_common_dir,worktree_key,repo_key) VALUES (?,?,?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET dev=excluded.dev,ino=excluded.ino,git_common_dir=excluded.git_common_dir
      WHERE dev<>excluded.dev OR ino<>excluded.ino OR git_common_dir IS NOT excluded.git_common_dir`)
      .run(path, dev, ino, common, worktreeKey, repoKey);
  });
}

export function readFolderAssociation(catalog: Db, cwd: string, gitCommonDir?: string): FolderAssociation | undefined {
  return findFolderAssociation(catalog, cwd, gitCommonDir)?.folder;
}

export function findFolderAssociation(catalog: Db, cwd: string, gitCommonDir?: string):
  { folder: FolderAssociation; fromCommon: boolean } | undefined {
  if (!hasFolderAssociations(catalog)) return undefined;
  const exact = catalog.prepare(`${FOLDER} WHERE path=?`);
  const nearest = (path: string): FolderAssociation | undefined => {
    for (let at = path; ; at = dirname(at)) {
      const row = exact.get(at) as FolderRow | undefined;
      if (row) return decodeFolder(row);
      if (dirname(at) === at) return undefined;
    }
  };
  const absolute = resolve(cwd);
  const direct = nearest(absolute);
  // Keep the lexical match for a replaced folder. An alias cannot make the
  // resolver forget the proof expected for a path previously associated here.
  if (direct) return { folder: direct, fromCommon: false };
  let canonical: string | undefined;
  try { canonical = realpathSync(absolute); } catch { /* Missing/unavailable cwd still has its lexical match. */ }
  const aliased = canonical && canonical !== absolute ? nearest(canonical) : undefined;
  if (aliased) return { folder: aliased, fromCommon: false };
  if (!gitCommonDir) return undefined;
  const rows = catalog.prepare(`${FOLDER} WHERE git_common_dir=? ORDER BY path`).all(gitCommonDir) as FolderRow[];
  if (rows.some(row => row.repoKey !== rows[0].repoKey)) throw new Error(`Conflicting folder associations for ${gitCommonDir}`);
  // After cloning into an arrival directory, its common directory may not yet
  // be recorded. Its canonical location still proves which repo link applies.
  const folder = rows.length ? decodeFolder(rows[0]) : nearest(gitCommonDir);
  return folder && { folder, fromCommon: true };
}

export type LinkedStorePlacement = FolderStores & { kind: "linked"; cwd: string };

export function readLocalStorePlacement(catalog: Db, sessionId: string): LinkedStorePlacement | undefined {
  const table = catalog.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roam_cursors'").get();
  if (!table) return undefined;
  // Only decode the requested session. An unconverted or malformed neighbor
  // does not change this session's authority to resolve its own stores.
  const start = `spider-local:relocate-managed:[${JSON.stringify(sessionId)}`;
  const rows = catalog.prepare("SELECT peer_stream FROM roam_cursors WHERE peer_machine='' AND peer_stream>=? AND peer_stream<? LIMIT 2")
    .pluck().all(`${start},`, `${start}-`) as string[];
  if (!rows.length) return undefined;
  if (rows.length !== 1) throw new Error("Conflicting local store placements");
  let placement: Record<string, unknown> | null;
  try { [, placement] = JSON.parse(rows[0].slice("spider-local:relocate-managed:".length)) as [string, Record<string, unknown> | null]; }
  catch { throw new Error("legacy-record-unconverted: unreadable local store placement"); }
  if (placement?.version !== 1) throw new Error("legacy-record-unconverted: local store placement");
  if (placement.sessionId !== sessionId || placement.machineId !== catalogMachine(catalog) || !canonicalPath(placement.cwd) ||
      !Array.isArray(placement.stores) || placement.stores.length !== 2) throw new Error("Invalid local store placement");
  const [worktreeKey, repoKey] = placement.stores;
  assertFolderStores(worktreeKey, repoKey);
  return { kind: "linked", cwd: placement.cwd, worktreeKey, repoKey: repoKey as RepoKey };
}
