import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openDb, SCHEMA_VERSION } from "@spider/db-core";
import { DESCRIPTORS } from "@spider/db-core/roam/descriptors";
import { LEDGER_DESCRIPTORS } from "@spider/db-core/roam/ledger-descriptors";
import { validateRoamLayout } from "@spider/db-core/roam/layout";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import { localEntries, readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { publishFreshLink, readBoxLanding, type BoxLanding } from "@spider/db-core/roam/repo-map";
import { associateFolder, containsPath, matchesSavedInodeAtSamePath, openLinkedStore, readFolderAssociation, readStoreLink, verifyStoreLink, withStoreLinkFence } from "@spider/db-core/roam/store-links";
import { assertStoreMayCreate, assertUnusedLocalKey, readPlan, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { assertPeerAdmitted } from "../ledger-upgrade-sync";
import { admitBoxBirth, isJoinedPair, type BirthGrant } from "../unplanned-join";
import type { StoreKey } from "@spider/db-core/roam/types";
import { linkedBoxLanding, parseBoxOrigin, sameOrigin, type BoxOrigin, type LandingOptions } from "./box-origin";
import { fields, parseFolderIdentity } from "./journal";
import { foldName, MoveRefusal, parseLogicalPath, type FolderIdentity } from "./logical-path";
import type { RelocateAdapterOptions } from "./types";

type LandingIntent = { candidate: BoxOrigin; root: string; cwd: string; parent: FolderIdentity; nonce: string;
  files: BoxLanding["files"]; directories: FolderIdentity[] };
const refuse = (code: string, message: string) => new MoveRefusal(code, message);
const changed = (path: string) => refuse("store-link-conflict", `The landing reservation for ${path} changed or could not be verified.`);

function safeDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw refuse("destination-parent-missing", `The parent folder ${path} is missing on the Mac.`);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path ||
      typeof process.getuid !== "function" || stat.uid !== process.getuid() || (stat.mode & 0o2022) !== 0)
    throw refuse("destination-parent-foreign", `The parent folder ${path} is not safe to use on the Mac.`);
}
function identity(path: string): FolderIdentity {
  safeDirectory(path);
  const stat = lstatSync(path, { bigint: true });
  if (stat.ino === 0n) throw changed(path);
  return { path, dev: String(stat.dev), ino: String(stat.ino) };
}
function checkIdentity(folder: FolderIdentity): void {
  const actual = identity(folder.path);
  if (!matchesSavedInodeAtSamePath(folder, actual)) throw changed(folder.path);
}
function checkReservedIdentity(folder: FolderIdentity): void {
  checkIdentity(folder);
  if ((lstatSync(folder.path).mode & 0o7777) !== 0o700) throw changed(folder.path);
}

/** Check spelling by bytes, including names a case-insensitive filesystem might alias. */
function leafPresent(parent: string, name: string): boolean {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const target = join(parent, name); let present = false;
  for (const raw of readdirSync(parent, { encoding: "buffer" })) {
    let entry: string;
    try { entry = decoder.decode(raw); } catch { throw refuse("destination-name-unsafe", `The entries beside ${target} cannot be checked safely.`); }
    if (entry === name) present = true;
    else if (foldName(entry) === foldName(name))
      throw refuse("destination-folder-similar", `The folder ${target} is too similar to the existing entry ${JSON.stringify(entry)}.`);
  }
  return present;
}

function assertUnregistered(path: string, options: LandingOptions): void {
  const associations = options.globalDb.prepare("SELECT path FROM roam_folder_associations").all() as { path: string }[];
  const projects = options.globalDb.prepare("SELECT real_path AS path FROM projects").all() as { path: string }[];
  if ([...associations, ...projects].some(row => containsPath(path, row.path) || containsPath(row.path, path)))
    throw refuse("store-link-conflict", `The folder ${path} has an existing or stale project registration.`);
}

function choices(candidate: BoxOrigin, options: LandingOptions) {
  const birth = candidate.birth;
  if (!birth) throw refuse("source-binding-unproved", "The box folder has no fresh landing proof.");
  const project = parseLogicalPath(birth.project), logical = candidate.placement.logicalPath!;
  if (!project.every((part, index) => logical[index] === part) || logical.slice(project.length).some(part => part === ".git" || part === ".spider"))
    throw refuse("source-binding-unproved", "The box project is not a safe prefix of its working folder.");
  const home = homedir(); safeDirectory(home);
  let parent = home;
  for (const part of project.slice(0, -1)) {
    if (lstatSync(join(parent, ".git"), { throwIfNoEntry: false }))
      throw refuse("store-link-conflict", `The parent folder ${parent} is already part of a project.`);
    if (!leafPresent(parent, part)) throw refuse("destination-parent-missing", `The parent folder ${join(parent, part)} is missing on the Mac.`);
    parent = join(parent, part); safeDirectory(parent);
  }
  if (readFolderAssociation(options.globalDb, parent) || lstatSync(join(parent, ".git"), { throwIfNoEntry: false }))
    throw refuse("store-link-conflict", `The parent folder ${parent} is already part of a project.`);
  const name = project[project.length - 1], primary = join(parent, name);
  const digest = createHash("sha256").update(JSON.stringify(candidate.placement.stores)).digest("hex").slice(0, 8);
  const longName = `${basename(primary)}-roam-${digest}`;
  const alternate = join(parent, longName);
  return { parent, primary, alternate, suffix: logical.slice(project.length) };
}
function checkAlternate(path: string): void {
  if (Buffer.byteLength(basename(path)) > 255) throw refuse("destination-name-unsafe", `The alternate folder name is too long: ${path}`);
}

function savedIntent(candidate: BoxOrigin, options: LandingOptions, select: ReturnType<typeof choices>): LandingIntent | undefined {
  const raw = readLocal<unknown>(options.globalDb, "box-landing-intent", candidate.placement.stores[0]);
  if (raw === undefined) return undefined;
  const row = fields(raw, "candidate", "root", "cwd", "parent", "nonce", "files", "directories");
  const prior = parseBoxOrigin(row.candidate, candidate.placement.sessionId, candidate.placement.machineId);
  const parent = parseFolderIdentity(row.parent), files = fields(row.files, "worktree", "repo");
  if (!sameOrigin(prior, candidate) || !isRoamUuid(row.nonce) || parent.path !== select.parent ||
      typeof row.root !== "string" || row.root !== select.primary && row.root !== select.alternate ||
      row.cwd !== join(row.root, ...select.suffix) || files.worktree !== join(row.root, ".spider", "project.db") ||
      files.repo !== null && files.repo !== join(row.root, ".spider", "repo.db") || !Array.isArray(row.directories))
    throw changed(select.primary);
  checkIdentity(parent);
  for (const [index, rawDir] of row.directories.entries()) {
    const dir = parseFolderIdentity(rawDir);
    if (index >= select.suffix.length || dir.path !== join(row.root, ...select.suffix.slice(0, index + 1))) throw changed(row.root);
  }
  return row as LandingIntent;
}

function savedLanding(candidate: BoxOrigin, options: LandingOptions, intent: LandingIntent): BoxLanding | undefined {
  const row = readBoxLanding(options.globalDb, candidate.placement.stores[0]);
  if (row === undefined) return undefined;
  const { folder, stores, files } = row;
  if (row.machine !== candidate.placement.machineId || row.session !== candidate.placement.sessionId || row.nonce !== intent.nonce ||
      !isDeepStrictEqual(stores, candidate.placement.stores) || folder.path !== intent.root || !isDeepStrictEqual(files, intent.files)) throw changed(intent.root);
  checkReservedIdentity(folder);
  if (row.state === null) {
    if (lstatSync(join(intent.root, ".spider"), { throwIfNoEntry: false })) throw changed(join(intent.root, ".spider"));
  } else {
    const state = parseFolderIdentity(row.state);
    if (state.path !== join(intent.root, ".spider")) throw changed(intent.root);
    checkReservedIdentity(state);
  }
  for (const dir of intent.directories) checkReservedIdentity(dir);
  return row;
}

/** Predict a fresh box landing without claiming a path, opening a store, or writing to the catalog. */
export function planBoxLanding(candidate: BoxOrigin, options: LandingOptions): { cwd: string; root: string; create: boolean } {
  if (!candidate.birth) return linkedBoxLanding(candidate, options);
  const select = choices(candidate, options), intent = savedIntent(candidate, options, select);
  if (intent) {
    const landing = savedLanding(candidate, options, intent);
    if (landing) return { root: intent.root, cwd: intent.cwd, create: false };
    if (!leafPresent(select.parent, basename(intent.root))) return { root: intent.root, cwd: intent.cwd, create: true };
    // A crash before recording the inode cannot confer ownership of the leaf.
    if (intent.root !== select.primary) throw changed(intent.root);
    checkAlternate(select.alternate);
    if (leafPresent(select.parent, basename(select.alternate))) throw changed(select.alternate);
    assertUnregistered(select.alternate, options);
    return { root: select.alternate, cwd: join(select.alternate, ...select.suffix), create: true };
  }
  if (readLocal(options.globalDb, "box-landing", candidate.placement.stores[0]) !== undefined) throw changed(select.primary);
  let root = select.primary;
  if (leafPresent(select.parent, basename(root))) {
    root = select.alternate;
    checkAlternate(root);
    if (leafPresent(select.parent, basename(root))) throw refuse("destination-folder-exists", `The alternate folder ${root} already exists on the Mac.`);
  }
  assertUnregistered(root, options);
  return { root, cwd: join(root, ...select.suffix), create: true };
}

// The child inherits an opened working directory. It verifies that directory's
// identity and creates only one relative name, so a renamed parent is not followed.
const mkdirScript = `
const fs = require('node:fs');
const [name, dev, ino] = process.argv.slice(1);
const p = fs.statSync('.', { bigint: true });
if (String(p.dev) !== dev || String(p.ino) !== ino) throw Error('parent changed');
fs.mkdirSync(name, { mode: 0o700 });
const s = fs.lstatSync(name, { bigint: true });
if (!s.isDirectory() || s.isSymbolicLink() || s.ino === 0n || s.uid !== BigInt(process.getuid()) ||
    (s.mode & 0o7777n) !== 0o700n || fs.readdirSync(name).length) throw Error('created folder changed');
process.stdout.write(JSON.stringify({ dev: String(s.dev), ino: String(s.ino) }));`;
function mkdirPinned(parent: FolderIdentity, name: string): FolderIdentity {
  checkIdentity(parent);
  if (leafPresent(parent.path, name)) throw changed(join(parent.path, name));
  const current = lstatSync(parent.path, { bigint: true });
  if (!matchesSavedInodeAtSamePath(parent, current)) throw changed(parent.path);
  let made: { dev: string; ino: string };
  try { made = JSON.parse(execFileSync(process.execPath, ["-e", mkdirScript, name, String(current.dev), String(current.ino)],
    { cwd: parent.path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })); }
  catch { throw changed(join(parent.path, name)); }
  checkIdentity(parent);
  const folder = identity(join(parent.path, name));
  if (folder.dev !== made.dev || folder.ino !== made.ino || !leafPresent(parent.path, name)) throw changed(folder.path);
  return folder;
}

function checkStores(candidate: BoxOrigin, options: RelocateAdapterOptions, intent?: LandingIntent, scanRegistered = true): void {
  const { globalDb, config } = options, source = candidate.placement.machineId, [worktree, repo] = candidate.placement.stores;
  if (config.role !== "hub" || config.machineId !== config.hubMachineId || !config.enabled ||
      !config.peers.some(peer => peer.machineId === source)) throw changed("source machine");
  assertPeerAdmitted(globalDb, source);
  const plan = readPlan(globalDb);
  for (const key of [worktree, repo] as const) {
    const link = readStoreLink(globalDb, key), grant = key === worktree ? candidate.birth!.worktree : candidate.birth!.repo;
    const file = key === worktree ? intent?.files.worktree : intent?.files.repo;
    if (link) {
      verifyStoreLink(globalDb, key);
      if (link.storage !== "native") throw changed(link.file);
      if (file) { if (link.file !== file) throw changed(link.file); continue; }
      if (key === worktree) throw changed(link.file);
      const pin = plan.holders.find(pin => pin.machine === source && pin.key === key);
      const pair = readLocal<{ receiver?: { stream: string; instance: string } }>(globalDb, "unplanned-pair", JSON.stringify([source, key]));
      if (grant && (pin ? pin.stream !== grant.stream || pin.instance !== grant.instance
        : !isJoinedPair(globalDb, source, key, link.streamId) || pair?.receiver?.stream !== grant.stream || pair.receiver.instance !== grant.instance)) throw changed(link.file);
      if (!grant && !pin && !isJoinedPair(globalDb, source, key, link.streamId)) throw changed(link.file);
    } else {
      if (intent && key === repo && intent.files.repo === null || !grant || plan.holders.some(pin => pin.key === key)) throw changed(key);
      const prior = ["unplanned-pair", "unplanned-join-operation", "box-birth-admission"].some(kind =>
        localEntries(globalDb, kind).some(row => {
          const name: unknown = JSON.parse(row.key);
          if (!Array.isArray(name) || name.length !== 2 || name.some(value => typeof value !== "string")) throw changed(key);
          return name[1] === key;
        }));
      const pending = localEntries<{ pending?: Record<string, { key?: string }> }>(globalDb, "sync-peer").some(({ value }) =>
        !value?.pending || typeof value.pending !== "object" || Array.isArray(value.pending) ||
        Object.entries(value.pending).some(([name, item]) => name === `push:${key}` || name === `pull:${key}` || item?.key === key));
      if (prior || pending) throw changed(key);
      assertStoreMayCreate(globalDb, key);
      if (scanRegistered) assertUnusedLocalKey(globalDb, key);
    }
  }
}

/** Check the proposed reservation and source stores without creating anything. */
export function assertBoxLandingAvailable(candidate: BoxOrigin, options: RelocateAdapterOptions, scanRegistered = true): void {
  planBoxLanding(candidate, options);
  checkStores(candidate, options, savedIntent(candidate, options, choices(candidate, options)), scanRegistered);
}

/** Reserve only proved fresh directories, then publish the exact requested native files. */
export function reserveBoxLanding(candidate: BoxOrigin, options: RelocateAdapterOptions): void {
  const { globalDb } = options, key = candidate.placement.stores[0], select = choices(candidate, options);
  let intent = savedIntent(candidate, options, select);
  checkStores(candidate, options, intent);
  if (!intent) {
    const chosen = planBoxLanding(candidate, options), parent = identity(select.parent), repo = readStoreLink(globalDb, candidate.placement.stores[1]);
    intent = { candidate, root: chosen.root, cwd: chosen.cwd, parent, nonce: randomUUID(),
      files: { worktree: join(chosen.root, ".spider", "project.db"), repo: repo ? null : join(chosen.root, ".spider", "repo.db") }, directories: [] };
    const next = intent;
    withStoreLinkFence(globalDb, () => {
      if (readLocal(globalDb, "box-landing-intent", key) !== undefined || !isDeepStrictEqual(planBoxLanding(candidate, options), chosen)) throw changed(chosen.root);
      checkStores(candidate, options); writeLocal(globalDb, "box-landing-intent", key, next);
    });
  }
  const chosen = planBoxLanding(candidate, options);
  if (chosen.root !== intent.root) {
    if (readLocal(globalDb, "box-landing", key) !== undefined || intent.directories.length ||
        readStoreLink(globalDb, key) || intent.files.repo !== null && readStoreLink(globalDb, candidate.placement.stores[1])) throw changed(intent.root);
    const old = intent;
    intent = { ...old, root: chosen.root, cwd: chosen.cwd, files: { worktree: join(chosen.root, ".spider", "project.db"),
      repo: old.files.repo === null ? null : join(chosen.root, ".spider", "repo.db") } };
    const next = intent;
    withStoreLinkFence(globalDb, () => {
      if (!isDeepStrictEqual(readLocal(globalDb, "box-landing-intent", key), old)) throw changed(old.root);
      writeLocal(globalDb, "box-landing-intent", key, next);
    });
  }
  let landing = savedLanding(candidate, options, intent);
  if (!landing) {
    const folder = mkdirPinned(intent.parent, basename(intent.root));
    landing = { machine: candidate.placement.machineId, session: candidate.placement.sessionId, nonce: intent.nonce,
      stores: [...candidate.placement.stores], folder, state: null, files: intent.files };
    const next = landing, current = intent;
    withStoreLinkFence(globalDb, () => {
      if (!isDeepStrictEqual(readLocal(globalDb, "box-landing-intent", key), current) || readLocal(globalDb, "box-landing", key) !== undefined) throw changed(current.root);
      checkIdentity(folder); writeLocal(globalDb, "box-landing", key, next);
    });
  }
  if (!landing.state) {
    const state = mkdirPinned(landing.folder, ".spider"), old = landing;
    landing = { ...old, state }; const next = landing;
    withStoreLinkFence(globalDb, () => {
      if (!isDeepStrictEqual(readLocal(globalDb, "box-landing", key), old)) throw changed(old.folder.path);
      checkIdentity(old.folder); checkIdentity(state); writeLocal(globalDb, "box-landing", key, next);
    });
  }
  let active: LandingIntent = intent;
  for (let index = active.directories.length; index < select.suffix.length; index++) {
    const parent = index === 0 ? landing.folder : active.directories[index - 1];
    const dir = mkdirPinned(parent, select.suffix[index]), old: LandingIntent = active;
    active = { ...old, directories: [...old.directories, dir] }; const next = active;
    withStoreLinkFence(globalDb, () => {
      if (!isDeepStrictEqual(readLocal(globalDb, "box-landing-intent", key), old)) throw changed(old.root);
      checkIdentity(dir); writeLocal(globalDb, "box-landing-intent", key, next);
    });
  }
  const confirmed = savedLanding(candidate, options, active);
  if (!confirmed?.state) throw changed(active.root);
  withStoreLinkFence(globalDb, () => {
    if (!isDeepStrictEqual(readLocal(globalDb, "box-landing-intent", key), active) ||
        !isDeepStrictEqual(savedLanding(candidate, options, active), confirmed)) throw changed(active.root);
    checkStores(candidate, options, active);
    if (confirmed.files.repo) publishFreshLink(globalDb, candidate.placement.stores[1], confirmed.files.repo, "native", confirmed.nonce);
    const link = publishFreshLink(globalDb, key, confirmed.files.worktree, "native", confirmed.nonce);
    const work = openLinkedStore(globalDb, link, file => openDb(file, { fileMustExist: true }));
    try {
      work.raw.transaction(() => {
        const meta = work.prepare("SELECT machine_id,store_key,capture_enabled,importing FROM roam_meta WHERE id=1").get() as
          { machine_id: string; store_key: string; capture_enabled: number; importing: number };
        if (readUpgrade(work).kind !== "fresh" || Number(work.pragma("user_version")) !== SCHEMA_VERSION ||
            meta.machine_id !== options.config.machineId || meta.store_key !== key || meta.importing !== 0 ||
            ![0, 1].includes(meta.capture_enabled) || !validateRoamLayout(work, "worktree", "inspect").captureSafe) throw changed(active.root);
        if (meta.capture_enabled === 0) {
          const tables = new Set(["roam_changes", ...Object.values(DESCRIPTORS).map(value => value.table),
            ...Object.values(LEDGER_DESCRIPTORS).map(value => value.table)]);
          for (const table of tables) if (work.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
              work.prepare(`SELECT 1 FROM \"${table}\" LIMIT 1`).get()) throw changed(active.root);
          work.prepare("UPDATE roam_meta SET capture_enabled=1 WHERE id=1").run();
        }
      }).immediate();
    } finally { work.close(); }
    associateFolder(globalDb, { ...confirmed.folder, worktreeKey: key, repoKey: candidate.placement.stores[1] });
    const admit = (store: StoreKey, grant: BirthGrant) => {
      const recordKey = JSON.stringify([candidate.placement.machineId, store]);
      const saved = readLocal<{ id?: unknown }>(globalDb, "unplanned-join-operation", recordKey);
      if (saved !== undefined && (typeof saved.id !== "string" || !/^v0-[A-Za-z0-9._-]{1,120}$/.test(saved.id))) throw changed(store);
      admitBoxBirth(globalDb, candidate.placement.machineId, store, grant, saved?.id as string ?? `v0-${randomUUID()}`);
    };
    if (confirmed.files.repo) {
      if (!candidate.birth?.repo) throw changed(candidate.placement.stores[1]);
      admit(candidate.placement.stores[1], candidate.birth.repo);
    }
    admit(key, candidate.birth!.worktree);
  });
}
