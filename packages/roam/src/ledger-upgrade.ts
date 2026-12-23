import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTestConfigPath, backupBeforeMigration, migrate, openDb, openDbReadOnly, type Db } from "@spider/db-core";
import { isRoamUuid, parseRoamJson, storeScope } from "@spider/db-core/roam/codec";
import { canonicalScopedJson, readScopedStoreIdentity, scopedFileIdentity } from "@spider/db-core/roam/scoped-prefix";
import { checkedHubCut, evidenceDigest, UnmatchedRepoRowError } from "@spider/db-core/roam/upgrade-evidence";
import { inspectLegacyFile, type LegacyInventory } from "@spider/db-core/roam/upgrade-input";
import { validateRoamLayout } from "@spider/db-core/roam/layout";
import { acknowledgeStore } from "@spider/db-core/roam/upgrade-readback";
import { readAck, readRoot, checkedConversationGeneration, assertCheckedTransaction, assertInventoryTransaction, assertConvertibleInput, committedUpgrade, confirmNativeReadback, installCheckedProof, readUpgrade, saveBinding } from "@spider/db-core/roam/upgrade-state";
import type { CheckedFile, Completion, HomeProof, Sha } from "@spider/db-core/roam/upgrade-contracts";
import type { MachineId, Scope, StoreKey } from "@spider/db-core/roam/types";
import type { FileImpact, InventoryBundle, Manifest, ManifestPart, Resolution, UpgradePlan } from "./ledger-upgrade-contracts";
import { confirmedFiles, confirmUpgrade, verifyHomeEvidence } from "./ledger-upgrade-check";
import { assertPreservedCutover, coldDatabaseDigest, collectOffline, copyCommittedDatabase, cutoverDigest, cutoverFileDigest, EVIDENCE_BUNDLE_LIMIT, EVIDENCE_COMPACT_BUNDLE_LIMIT, inspectBundleFile, UnsupportedConversationMetadataError, VectorExtensionError, type RecoverySource } from "./ledger-upgrade-inventory";
import { checkedPlan, UnsupportedResolutions, type RetiredCopy } from "./ledger-upgrade-replay";
import { readLocalRoamIdentity } from "./local-identity";
import { verifyRepoDisposition } from "../../db-core/src/ledger-v15-upgrade";
import type { Unit } from "./deploy-ledger-order";

class MissingJournalError extends Error {
  constructor() { super("Journal missing before writing"); }
}

type BindingConfig = { machineId: MachineId; hubMachineId: MachineId };
type ReadBindingConfig = (root: string) => BindingConfig | undefined;

/** Preflight before any write. The hub comes from the operator-confirmed machine part. */
export function confirmedLocalBinding(files: readonly CheckedFile[], manifestHub: MachineId | undefined,
  readConfig: ReadBindingConfig = readLocalRoamIdentity): { generation: Sha; hub: MachineId } {
  const first = files[0];
  if (!first || !isRoamUuid(manifestHub) || !isAbsolute(first.globalRoot) || resolve(first.globalRoot) !== first.globalRoot ||
      !/^[0-9a-f]{64}$/.test(first.generation) || !/^[0-9a-f]{64}$/.test(first.release) || !/^[0-9a-f]{64}$/.test(first.manifest)) {
    throw new Error("Missing or invalid confirmed binding evidence");
  }
  const local = readConfig(first.globalRoot);
  if (!local || !isRoamUuid(local.machineId) || !isRoamUuid(local.hubMachineId) || local.hubMachineId !== manifestHub) {
    throw new Error("Confirmed hub does not match local configuration");
  }
  const paths = new Set<string>(), instances = new Set<string>();
  for (const file of files) {
    const source = file.inventory.file;
    if (file.globalRoot !== first.globalRoot || file.machine !== local.machineId ||
        (file.inventory.machine !== null && file.inventory.machine !== local.machineId) ||
        file.generation !== first.generation || file.release !== first.release || file.manifest !== first.manifest ||
        !isAbsolute(source.path) || resolve(source.path) !== source.path || !/^[0-9a-f]{64}$/.test(source.instance) ||
        paths.has(source.path) || instances.has(source.instance)) {
      throw new Error("Confirmed inputs do not describe the local machine");
    }
    paths.add(source.path); instances.add(source.instance);
  }
  return { generation: first.generation, hub: manifestHub };
}

/** Run the same preflight before backups, then call this inside each file transaction. */
export function installConfirmedBinding(db: Db, files: readonly CheckedFile[], manifestHub: MachineId | undefined,
  readConfig: ReadBindingConfig = readLocalRoamIdentity): void {
  if (!db.raw.inTransaction) throw new Error("Confirmed binding requires a transaction");
  const binding = confirmedLocalBinding(files, manifestHub, readConfig);
  const proof = readUpgrade(db), current = scopedFileIdentity(db.raw.name);
  const matches = files.filter(file => file.inventory.file.instance === proof.instance);
  const file = matches[0];
  if ((proof.kind !== "native" && proof.kind !== "upgrade") || matches.length !== 1 || !file ||
      proof.instance !== current.instance || file.inventory.file.path !== current.path ||
      file.inventory.file.dev !== current.dev || file.inventory.file.ino !== current.ino ||
      file.inventory.file.birthtimeNs !== current.birthtimeNs || proof.machine !== file.machine ||
      proof.scope !== file.inventory.scope || proof.release !== file.release || proof.manifest !== file.manifest ||
      proof.inventory !== file.inventory.digest || (file.inventory.stream !== null && proof.stream !== file.inventory.stream) ||
      (file.inventory.storeKey !== null && proof.key !== file.inventory.storeKey)) {
    throw new Error("Confirmed binding does not match the upgraded file");
  }
  const hubCut = proof.kind === "upgrade" && proof.cut && binding.hub !== proof.machine
    ? checkedHubCut(file, binding.hub) : undefined;
  saveBinding(db, hubCut ? { ...binding, hubCut } : binding);
}

function assertAlreadyWal(file: { inventory: LegacyInventory }): void {
  const fd = openSync(file.inventory.file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true }), header = Buffer.alloc(20);
    if (!stat.isFile() || stat.nlink !== 1n || String(stat.dev) !== file.inventory.file.dev ||
        String(stat.ino) !== file.inventory.file.ino) throw new Error("Confirmed input identity changed");
    if (readSync(fd, header, 0, header.length, 0) !== header.length || header[18] !== 2 || header[19] !== 2) {
      throw new Error("Confirmed input is not already in WAL mode");
    }
  } finally { closeSync(fd); }
}

function inspectOfflineLegacy(path: string, scope: Scope, options: Parameters<typeof inspectLegacyFile>[2], format: 1 | 2):
  ReturnType<typeof inspectLegacyFile> {
  return inspectLegacyFile(path, scope, { ...options, format, evidenceBudget: true });
}

/** Reinspect the complete local set before creating a backup or opening for writes. */
export function preflightConfirmedLocal(files: readonly CheckedFile[], manifestHub: MachineId | undefined, format: 1 | 2 = 1): { generation: Sha; hub: MachineId } {
  const binding = confirmedLocalBinding(files, manifestHub);
  for (const file of files) {
    try {
      const current = inspectOfflineLegacy(file.inventory.file.path, file.inventory.scope,
        { nativeProject: file.inventory.nativeProject ?? undefined }, format);
      if (current.kind !== "present" || canonicalScopedJson(current.inventory) !== canonicalScopedJson(file.inventory)) {
        throw new Error("Inventory differs");
      }
    } catch (cause) {
      throw new Error(`Confirmed input changed: ${file.inventory.file.path}`, { cause });
    }
    assertAlreadyWal(file);
  }
  return binding;
}

type PreparedBackup = { file: CheckedFile; path: string; sha256: Sha };

function logicalInventory(inventory: LegacyInventory): string {
  const { version, scope, machine, stream, storeKey, head, schema, tables } = inventory;
  return canonicalScopedJson({ version, scope, machine, stream, storeKey, head, schema, tables });
}

export function backupSha(path: string): Sha {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe backup file");
    const hash = createHash("sha256"), bytes = Buffer.allocUnsafe(128 * 1024);
    for (;;) {
      const n = readSync(fd, bytes, 0, bytes.length, null);
      if (!n) return hash.digest("hex") as Sha;
      hash.update(bytes.subarray(0, n));
    }
  } finally { closeSync(fd); }
}

/** Validate every input first, then make and logically verify every backup. */
export function prepareConfirmedBackups(files: readonly CheckedFile[], manifestHub: MachineId | undefined, format: 1 | 2 = 1): readonly PreparedBackup[] {
  preflightConfirmedLocal(files, manifestHub, format);
  const prepared: PreparedBackup[] = [];
  for (const file of files) {
    const { sha256: _sha256, ...identity } = file.inventory.file;
    if (canonicalScopedJson(scopedFileIdentity(file.inventory.file.path)) !== canonicalScopedJson(identity)) {
      throw new Error("Confirmed input changed before backup");
    }
    // A cold read-only WAL connection leaves sidecars behind on this SQLite
    // build. Use the normal writable lifecycle only without switching modes.
    assertAlreadyWal(file);
    const source = openDb(file.inventory.file.path, { fileMustExist: true });
    let path: string;
    try { path = backupBeforeMigration(source, file.inventory.scope, file.globalRoot, file.inventory.version); }
    finally { source.close(); }
    const current = inspectOfflineLegacy(file.inventory.file.path, file.inventory.scope,
      { nativeProject: file.inventory.nativeProject ?? undefined }, format);
    if (current.kind !== "present" || canonicalScopedJson(current.inventory) !== canonicalScopedJson(file.inventory)) {
      throw new Error("Confirmed input changed during backup");
    }
    prepared.push(verifyPreparedBackup(file, path, undefined, format));
  }
  return prepared;
}

function verifyPreparedBackup(file: CheckedFile, path: string, cutover?: string, format: 1 | 2 = 1): PreparedBackup {
  const backup = inspectOfflineLegacy(path, file.inventory.scope, undefined, format);
  if (backup.kind !== "present" || logicalInventory(backup.inventory) !== logicalInventory(file.inventory)) {
    throw new Error("Confirmed backup does not match the source");
  }
  const sha256 = backupSha(path);
  if (sha256 !== backup.inventory.file.sha256 || cutover && (!file.inventory.storeKey ||
      cutoverFileDigest(path, file.inventory.storeKey) !== cutover || backupSha(path) !== sha256)) {
    throw new Error("Confirmed backup changed after inspection");
  }
  return { file, path, sha256 };
}

const RELEASE_ENTRIES = ["dist/roam/cli-main.mjs", "dist/roam/cli.mjs"] as const;

function releaseFile(file: string, limit: bigint, capture = false): { sha256: string; bytes: Buffer } {
  const link = lstatSync(file, { bigint: true });
  if (!link.isFile() || link.nlink !== 1n || link.size > limit || realpathSync(file) !== file ||
      typeof process.getuid === "function" && link.uid !== BigInt(process.getuid()) ||
      process.platform !== "win32" && (link.mode & 0o022n) !== 0n) throw new Error("Unsafe release entry");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (before.dev !== link.dev || before.ino !== link.ino || before.size !== link.size) throw new Error("Release entry changed");
    const hash = createHash("sha256"), block = Buffer.allocUnsafe(128 * 1024), parts: Buffer[] = [];
    for (;;) {
      const n = readSync(fd, block, 0, block.length, null);
      if (!n) break;
      hash.update(block.subarray(0, n));
      if (capture) parts.push(Buffer.from(block.subarray(0, n)));
    }
    const after = fstatSync(fd, { bigint: true }), current = lstatSync(file, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || current.dev !== before.dev ||
        current.ino !== before.ino || current.nlink !== 1n) throw new Error("Release entry changed");
    return { sha256: hash.digest("hex"), bytes: Buffer.concat(parts) };
  } finally { closeSync(fd); }
}

/** SHA-256 of canonical {version, entries:[{path,sha256}]} in fixed path order. */
export function releaseDigest(packageRoot: string): Sha {
  if (!isAbsolute(packageRoot) || resolve(packageRoot) !== packageRoot || realpathSync(packageRoot) !== packageRoot) {
    throw new Error("Unsafe release root");
  }
  const manifest = releaseFile(join(packageRoot, "package.json"), 1024n * 1024n, true);
  const parsed = parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(manifest.bytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      (parsed as { name?: unknown }).name !== "@guru-irl/spider" || typeof (parsed as { version?: unknown }).version !== "string" ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test((parsed as { version: string }).version)) {
    throw new Error("Invalid release package version");
  }
  const entries = RELEASE_ENTRIES.map(path => ({ path, sha256: releaseFile(join(packageRoot, path), 256n * 1024n * 1024n).sha256 }));
  return createHash("sha256").update(canonicalScopedJson({ version: (parsed as { version: string }).version, entries })).digest("hex") as Sha;
}

export function assertConfirmedRelease(files: readonly CheckedFile[], packageRoot: string): void {
  const actual = releaseDigest(packageRoot);
  if (!files.length || files.some(file => file.release !== actual)) throw new Error("Confirmed release does not match the running package");
}

function runningPackageRoot(): string {
  const entry = fileURLToPath(import.meta.url), root = resolve(dirname(entry), "../..");
  if (entry !== join(root, "dist", "roam", "cli-main.mjs")) throw new Error("Running release entry is unavailable");
  return root;
}

export function coldVersion(path: string): number {
  const name = basename(path);
  if (realpathSync(path) !== path || readdirSync(dirname(path)).some(item => item === `${name}-wal` || item === `${name}-shm` ||
      item === `${name}-journal` || item.startsWith(`${name}-mj`))) throw new Error("Expected a cold source");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(64), stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || readSync(fd, header, 0, 64, 0) !== 64) throw new Error("Unsafe upgrade source");
    return header.readUInt32BE(60);
  } finally { closeSync(fd); }
}

function verifyBackup(file: CheckedFile, sha: Sha, cutover?: string, format: 1 | 2 = 1): string {
  const directory = join(file.globalRoot, "roam", "backups"), { inventory } = file;
  const prefix = `${inventory.scope}-${createHash("sha256").update(inventory.file.path).digest("hex")}-v${inventory.version}`;
  if (realpathSync(directory) !== directory) throw new Error("Unsafe backup directory");
  for (const name of readdirSync(directory)) {
    if (name !== `${prefix}.db` && !(name.startsWith(`${prefix}-`) && name.endsWith(".db"))) continue;
    const path = join(directory, name);
    if (backupSha(path) !== sha) continue;
    const backup = inspectOfflineLegacy(path, inventory.scope, undefined, format);
    if (backup.kind !== "present" || backup.inventory.file.sha256 !== sha ||
        logicalInventory(backup.inventory) !== logicalInventory(inventory)) continue;
    if (!cutover) return path;
    if (inventory.storeKey && cutoverFileDigest(path, inventory.storeKey) === cutover && coldDatabaseDigest(path) === sha) return path;
  }
  throw new Error("Missing or changed confirmed backup");
}

function verifyRetainedTarget(db: Db, file: CheckedFile, backup: string, current: Buffer | string | Db["raw"], backupHash: Sha,
  verifyRepo = false): void {
  const layout = validateRoamLayout(db, file.inventory.scope, "inspect"), key = file.inventory.storeKey;
  if (!layout.captureSafe || layout.needsWrite || layout.triggerDrift.length || !key || storeScope(key) !== file.inventory.scope) {
    throw new Error("Changed committed cutover layout");
  }
  const allowed = new Set([canonicalScopedJson(["store"]), ...file.roots.map(cut => canonicalScopedJson(["root", cut.project, cut.root]))]);
  if (file.plan) allowed.add(canonicalScopedJson(["plan"]));
  if (file.inventory.scope === "repo" && file.homes.length) allowed.add(canonicalScopedJson(["home-readback"]));
  const ackKey = canonicalScopedJson(["ack", key, file.machine]);
  if (file.inventory.scope === "worktree" && file.roots.every(cut => cut.kind === "home")) allowed.add(ackKey);
  const proofs = db.prepare("SELECT k,proof FROM roam_ledger_upgrade").all() as { k: string; proof: string }[];
  if (proofs.some(proof => !allowed.has(proof.k))) throw new Error("Unexpected committed cutover proof");
  const repoProof = proofs.find(proof => proof.k === canonicalScopedJson(["home-readback"]));
  if (verifyRepo) verifyRepoReadback(db, file, backupHash);
  else if (repoProof && repoProof.proof !== canonicalScopedJson({ version: 1,
    backup: backupHash, homes: file.homes })) throw new Error("Changed repository readback");
  const ack = readAck(db, key as StoreKey, file.machine);
  if (ack && (ack.manifest !== file.manifest || ack.generation !== file.generation || ack.receiver.instance !== file.inventory.file.instance ||
      ack.entries.length !== file.roots.length || ack.entries.some(entry => {
        const cut = file.roots.find(candidate => candidate.root === entry.root);
        if (!cut || cut.kind !== "home" || entry.kind !== "verified") return true;
        const root = readRoot(db, cut.project, cut.root);
        return root.kind !== "home" || entry.result !== root.value.result || entry.rows !== root.value.rows;
      }))) throw new Error("Changed committed cutover acknowledgement");
  const windows: { after: number; ids: readonly string[] }[] = [];
  for (const cut of file.roots) {
    if (cut.kind !== "home") continue;
    const root = readRoot(db, cut.project, cut.root);
    if (root.kind !== "home") throw new Error("Missing committed seed");
    windows.push({ after: root.value.after, ids: root.value.ids });
  }
  assertPreservedCutover(backup, current, windows, checkedConversationGeneration(file), file.inventory.scope);
}

// Only the private copy is opened by SQLite. Recheck the cold source after use.
function withBackupSnapshot<T>(path: string, sha256: Sha, read: (copy: string) => T): T {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "spider-backup-")));
  try {
    const copy = join(directory, "backup.db"), snapshot = copyCommittedDatabase(path, copy);
    if (snapshot.sha256 !== sha256) throw new Error("Confirmed backup changed");
    const result = read(copy);
    if (coldDatabaseDigest(path) !== sha256) throw new Error("Confirmed backup changed");
    return result;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function verifyRepoReadback(db: Db, file: CheckedFile, backup: Sha): void {
  if (file.inventory.scope !== "repo") return;
  const actual = db.prepare("SELECT proof FROM roam_ledger_upgrade WHERE k=?").pluck().get('["home-readback"]');
  if (actual === undefined) {
    verifyRepoDisposition(file.inventory, []);
    return;
  }
  if (typeof actual !== "string") throw new Error("Changed repository readback");
  const decoded = parseRoamJson(actual);
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("Changed repository readback");
  const saved = decoded as Record<string, unknown>;
  if (Object.keys(saved).sort().join(",") !== "backup,homes,version" ||
      saved.version !== 1 || saved.backup !== backup || !Array.isArray(saved.homes) || !saved.homes.length ||
      canonicalScopedJson(saved) !== actual) throw new Error("Changed repository readback");
  const available = new Set(file.homes.map(home => canonicalScopedJson(home))), used = new Set<string>();
  for (const home of saved.homes) {
    const encoded = canonicalScopedJson(home);
    if (!available.has(encoded) || used.has(encoded)) throw new Error("Changed repository readback");
    used.add(encoded);
  }
  verifyRepoDisposition(file.inventory, saved.homes as HomeProof[]);
}

/** Never let SQLite open a cold WAL source merely to inspect a possible retry. */
export function verifyCommittedFile(file: CheckedFile, hub: MachineId, exportHomes = false, cutover?: string, format: 1 | 2 = 1,
  verifyRepo = false): { homes: HomeProof[]; backup: { path: string; sha256: Sha } } {
  const path = file.inventory.file.path;
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "spider-upgrade-")));
  try {
    const copy = join(directory, "current.db");
    const snapshot = copyCommittedDatabase(path, copy);
    const header = Buffer.alloc(100), fd = openSync(copy, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { if (readSync(fd, header, 0, header.length, 0) !== header.length) throw new Error("Malformed completed SQLite image"); }
    finally { closeSync(fd); }
    const encodedPageSize = header.readUInt16BE(16), pageSize = encodedPageSize === 1 ? 65536 : encodedPageSize;
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0 || snapshot.size % pageSize !== 0) {
      throw new Error("Malformed completed SQLite image");
    }
    const db = openDbReadOnly(copy);
    if (!db) throw new Error("Missing private upgrade snapshot");
    const homes: HomeProof[] = [];
    let backup: { path: string; sha256: Sha };
    try {
      const sha256 = committedUpgrade(db, file, hub), backupPath = verifyBackup(file, sha256, cutover, format);
      backup = { path: backupPath, sha256 };
      if (verifyRepo) verifyRepoReadback(db, file, sha256);
      if (cutover) withBackupSnapshot(backupPath, sha256, backupCopy => verifyRetainedTarget(db, file, backupCopy, copy, sha256, verifyRepo));
      if (exportHomes) for (const cut of file.roots) {
        if (cut.kind !== "home") continue;
        const root = readRoot(db, cut.project, cut.root), { through: _, digest: _digest, ...pin } = cut.home;
        const ack = readAck(db, pin.key, pin.machine);
        if (root.kind !== "home" || !ack || ack.generation !== file.generation || ack.manifest !== file.manifest ||
            ack.receiver.instance !== pin.instance || ack.receiver.store.stream !== pin.stream ||
            !ack.entries.some(item => item.kind === "verified" && item.root === cut.root && item.rows === root.value.rows &&
              item.result === root.value.result)) throw new Error("Home readback is not verified");
        const manifest = file.manifest;
        homes.push({ kind: "roaming", root, pin, manifest, readback: evidenceDigest({ manifest, pin, root }) });
      }
    } finally { db.close(); }
    if (coldVersion(path) !== 15 || backupSha(path) !== snapshot.sha256) throw new Error("Completed file changed");
    return { homes, backup };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/** A receiver with unpinned expectations must wait for the complete proof exchange. */
export function finishCommittedFile(db: Db, file: CheckedFile): void {
  if (readUpgrade(db).kind === "native") return confirmNativeReadback(db);
  if (file.inventory.scope !== "worktree" || file.roots.some(cut => cut.kind === "waiting")) return;
  const results: Completion[] = file.roots.map(cut => {
    const proof = readRoot(db, cut.project, cut.root);
    if (proof.kind !== "home") throw new Error("Missing home completion");
    return proof.value;
  });
  const ack = acknowledgeStore(db, results, readScopedStoreIdentity(db));
  if (ack.entries.some(entry => entry.kind !== "verified")) throw new Error("Committed home readback held");
}

export function upgradeLocal(files: readonly CheckedFile[], manifestHub?: MachineId, context: readonly RetiredCopy[] = [], format: 1 | 2 = 1,
  checkJournal: () => void = () => {}): void {
  upgradeLocalFiles(files, manifestHub, context, format, checkJournal);
}

/** Select only a complete unit from the independently derived order. */
export function selectLocalUnit(files: readonly CheckedFile[], unit: Unit, ordered: readonly Unit[]): readonly CheckedFile[] {
  const ids = new Set<string>(), seen = new Set<string>();
  let selected: Unit | undefined;
  for (const candidate of ordered) {
    if (!candidate.id || ids.has(candidate.id) || !candidate.files.length ||
        candidate.requires.some(id => !ids.has(id)) || new Set(candidate.requires).size !== candidate.requires.length) {
      throw new Error("Invalid unit order");
    }
    ids.add(candidate.id);
    if (candidate.id === unit.id) selected = candidate;
    for (const path of candidate.files) {
      const key = canonicalScopedJson([candidate.machine, path]);
      if (seen.has(key)) throw new Error("Duplicate unit file");
      seen.add(key);
    }
  }
  if (!selected || canonicalScopedJson(selected) !== canonicalScopedJson(unit) || !files.length ||
      selected.machine !== files[0].machine) throw new Error("Unplanned unit");
  for (const file of files) {
    const candidates = ordered.filter(candidate => candidate.machine === file.machine && candidate.files.includes(file.inventory.file.path));
    if (candidates.length !== 1 || (candidates[0].pass === "repo") !== (file.inventory.scope === "repo")) {
      throw new Error("Unit coverage differs from confirmed local files");
    }
  }
  const chosen = files.filter(file => selected!.files.includes(file.inventory.file.path));
  if (chosen.length !== selected.files.length) throw new Error("Unit contains an unconfirmed file");
  return chosen;
}

/** The order is derived from the sealed manifest, not from caller-selected paths. */
export function upgradeLocalPass(files: readonly CheckedFile[], manifestHub: MachineId, context: readonly RetiredCopy[], format: 1 | 2,
  checkJournal: () => void, unit: Unit, ordered: readonly Unit[]): void {
  const selected = selectLocalUnit(files, unit, ordered);
  for (const file of selected) if (file.inventory.scope === "repo") verifyRepoDisposition(file.inventory, file.homes);
  upgradeLocalFiles(files, manifestHub, context, format, checkJournal, new Set(selected), true);
}

function upgradeLocalFiles(files: readonly CheckedFile[], manifestHub: MachineId | undefined, context: readonly RetiredCopy[], format: 1 | 2,
  checkJournal: () => void, selected?: ReadonlySet<CheckedFile>, verifyRepo = false): void {
  const binding = confirmedLocalBinding(files, manifestHub);
  const targets = new Map<string, string>();
  for (const copy of context) {
    const source = copy.source.inventory, target = copy.target.inventory;
    if (!source || !target || !source.storeKey || !copy.source.cutoverDigest ||
        copy.source.cutoverDigest !== copy.target.cutoverDigest || copy.machine !== files[0].machine ||
        files.filter(file => file.inventory.file.path === copy.target.path && file.inventory.file.instance === target.file.instance).length !== 1 ||
        targets.has(copy.target.path)) throw new Error("Retired context does not match the confirmed targets");
    targets.set(copy.target.path, copy.source.cutoverDigest);
  }
  const pending: CheckedFile[] = [], complete: CheckedFile[] = [];
  for (const file of files) {
    if (coldVersion(file.inventory.file.path) === 15) {
      verifyCommittedFile(file, binding.hub, false, targets.get(file.inventory.file.path), format, verifyRepo);
      complete.push(file);
    } else pending.push(file);
  }
  if (pending.length) preflightConfirmedLocal(pending, manifestHub, format);
  const packageRoot = runningPackageRoot();
  assertConfirmedRelease(files, packageRoot);
  for (const file of files) {
    assertConvertibleInput(file);
    if (file.inventory.storeKey && binding.hub !== file.machine) checkedHubCut(file, binding.hub);
  }
  assertConfirmedRelease(files, packageRoot);
  const handles = new Map<CheckedFile, Db>(), retained = new Map<RetiredCopy, Db>();
  const checkCompletedBackups = () => {
    for (const file of complete) {
      const digest = targets.get(file.inventory.file.path), db = handles.get(file)!;
      if (digest || verifyRepo) {
        const sha256 = committedUpgrade(db, file, binding.hub), backup = verifyBackup(file, sha256, digest, format);
        if (verifyRepo) verifyRepoReadback(db, file, sha256);
        if (digest) withBackupSnapshot(backup, sha256, copy => verifyRetainedTarget(db, file, copy, db.raw, sha256, verifyRepo));
      }
    }
  };
  const checkRetained = () => {
    for (const [copy, db] of retained) {
      const inventory = copy.source.inventory!;
      assertInventoryTransaction(db, inventory, copy.machine, { evidenceBudget: true });
      if (backupSha(inventory.file.path) !== inventory.file.sha256 ||
          cutoverDigest(db.raw, inventory.storeKey!) !== copy.source.cutoverDigest) {
        throw new Error("Retired source changed under its fence");
      }
    }
  };
  try {
    // Lock retained sources as evidence, never as migration or backup targets.
    for (const copy of [...context].sort((a, b) => a.source.path < b.source.path ? -1 : 1)) {
      const inventory = copy.source.inventory!;
      const observed = inspectOfflineLegacy(inventory.file.path, inventory.scope,
        { nativeProject: inventory.nativeProject ?? undefined }, format);
      if (observed.kind !== "present" || canonicalScopedJson(observed.inventory) !== canonicalScopedJson(inventory)) {
        throw new Error("Retired source changed before fencing");
      }
      assertAlreadyWal({ inventory });
      const db = openDb(inventory.file.path, { fileMustExist: true, checkpointOnClose: false, busyTimeoutMs: 0 });
      retained.set(copy, db);
      if (db.pragma("locking_mode=EXCLUSIVE") !== "exclusive") throw new Error("Cannot fence retired source");
      db.exec("BEGIN EXCLUSIVE");
    }
    checkRetained();
    // Retain SQLite's exclusive locks across the last checks and all local commits.
    for (const file of [...files].sort((a, b) => a.inventory.file.path < b.inventory.file.path ? -1 : 1)) {
      assertAlreadyWal(file);
      const db = openDb(file.inventory.file.path, { fileMustExist: true });
      handles.set(file, db);
      if (db.pragma("locking_mode=EXCLUSIVE") !== "exclusive") throw new Error("Cannot fence upgrade input");
      db.raw.transaction(() => {
        if (complete.includes(file)) committedUpgrade(db, file, binding.hub);
        else {
          assertCheckedTransaction(db, file, { evidenceBudget: true });
          if (backupSha(file.inventory.file.path) !== file.inventory.file.sha256) throw new Error("Confirmed database bytes changed");
        }
      }).immediate();
    }
    checkCompletedBackups();
    const backups = pending.filter(file => !selected || selected.has(file)).map(file => {
      checkJournal();
      checkRetained();
      checkCompletedBackups();
      return verifyPreparedBackup(file,
        backupBeforeMigration(handles.get(file)!, file.inventory.scope, file.globalRoot, file.inventory.version),
        targets.get(file.inventory.file.path), format);
    });
    checkCompletedBackups();
    for (const file of complete) {
      if (selected && !selected.has(file)) continue;
      checkJournal();
      checkRetained();
      checkCompletedBackups();
      const db = handles.get(file)!;
      finishCommittedFile(db, file);
    }
    for (const backup of backups) {
      checkJournal();
      checkRetained();
      checkCompletedBackups();
      const file = backup.file, db = handles.get(file)!;
      migrate(db, file.inventory.scope, { machineId: file.machine, globalRoot: file.globalRoot,
        projectKey: file.inventory.nativeProject ?? undefined }, { upgrade: file, evidenceBudget: true, installUpgrade(target, actualBackup) {
          if (backupSha(backup.path) !== backup.sha256 || backupSha(actualBackup) !== backup.sha256) {
            throw new Error("Confirmed backup changed before migration");
          }
          assertConfirmedRelease(files, packageRoot);
          checkJournal();
          checkRetained();
          checkCompletedBackups();
          installCheckedProof(target, file, backup.sha256);
          if (file.inventory.scope === "repo" && file.homes.length) {
            target.prepare("INSERT INTO main.roam_ledger_upgrade(k,proof) VALUES (?,?)").run('["home-readback"]',
              canonicalScopedJson({ version: 1, backup: backup.sha256, homes: file.homes }));
          }
          installConfirmedBinding(target, files, manifestHub);
        } });
      if (committedUpgrade(db, file, binding.hub) !== backup.sha256) throw new Error("Committed backup changed");
      finishCommittedFile(db, file);
      complete.push(file);
    }
    checkRetained();
    checkCompletedBackups();
  } finally {
    try { for (const db of handles.values()) db.close(); }
    finally {
      for (const db of retained.values()) {
        try { if (db.raw.inTransaction) db.exec("ROLLBACK"); } finally { db.close(); }
      }
    }
  }
}

export type UpgradeCliPorts = {
  confirm(bundle: unknown, cohort: string, confirmation: string, homes: readonly unknown[]):
    { files: readonly CheckedFile[]; manifestHub: MachineId };
  apply(files: readonly CheckedFile[], manifestHub: MachineId): void;
  collect?(sources: unknown, cohort: string): unknown;
  inspect?(bundle: unknown): unknown;
  resolve?(bundle: unknown, choice: Resolution): unknown;
};

type UpgradeCliIO = { out(text: string): void; err(text: string): void };

function readPrivateJson(file: string, limit = 16 * 1024 * 1024): unknown {
  if (!isAbsolute(file) || resolve(file) !== file) throw new Error("Expected an absolute evidence path");
  assertTestConfigPath(file);
  const link = lstatSync(file, { bigint: true });
  if (!link.isFile() || link.nlink !== 1n || realpathSync(file) !== file || link.size > BigInt(limit) ||
      typeof process.getuid === "function" && link.uid !== BigInt(process.getuid()) ||
      process.platform !== "win32" && (link.mode & 0o077n) !== 0n) throw new Error("Unsafe evidence file");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (before.dev !== link.dev || before.ino !== link.ino || before.size !== link.size) throw new Error("Evidence file changed");
    const bytes = Buffer.alloc(Number(before.size));
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, used);
      if (!n) throw new Error("Incomplete evidence file");
      used += n;
    }
    const after = fstatSync(fd, { bigint: true }), current = lstatSync(file, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || current.dev !== before.dev ||
        current.ino !== before.ino || current.nlink !== 1n) throw new Error("Evidence file changed");
    return parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally { closeSync(fd); }
}

function writePrivateJson(file: string, value: unknown): string {
  if (!isAbsolute(file) || resolve(file) !== file) throw new Error("Expected an absolute output path");
  assertTestConfigPath(file);
  const directory = dirname(file), parent = lstatSync(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(directory) !== directory ||
      typeof process.getuid === "function" && parent.uid !== process.getuid() ||
      process.platform !== "win32" && (parent.mode & 0o022) !== 0) throw new Error("Unsafe output directory");
  const data = canonicalScopedJson(value), bytes = Buffer.from(`${data}\n`, "utf8");
  if (bytes.length > 16 * 1024 * 1024) throw new Error("Evidence output too large");
  const temporary = join(directory, `.ledger-upgrade-${randomUUID()}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    let used = 0;
    while (used < bytes.length) {
      const n = writeSync(fd, bytes, used, bytes.length - used);
      if (!n) throw new Error("Could not write evidence output");
      used += n;
    }
    fsyncSync(fd);
    linkSync(temporary, file);
  } finally { closeSync(fd); unlinkSync(temporary); }
  return createHash("sha256").update(data).digest("hex");
}

/** Decode using the collector's strict parser, then bind its canonical ordering to these exact bytes. */
function inventoryBundle(path: string) {
  const observed: { format: 1 | 2 } = { format: 1 };
  const inspection = inspectBundleFile(path, { onFormat: value => { observed.format = value; } });
  const bundle = readPrivateJson(path, observed.format === 2 ? EVIDENCE_COMPACT_BUNDLE_LIMIT : EVIDENCE_BUNDLE_LIMIT) as InventoryBundle;
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const refs = (a: unknown, b: unknown) => compare(canonicalScopedJson(a), canonicalScopedJson(b));
  bundle.parts.sort((a, b) => compare(a.sha256, b.sha256));
  bundle.stores.sort(refs); bundle.writers.sort(refs);
  bundle.holders.sort((a, b) => compare(a.key, b.key));
  for (const holder of bundle.holders) holder.parts.sort(compare);
  if (evidenceDigest(bundle) !== inspection.sha256) throw new Error("Inventory changed during verification");
  if ("impacts" in inspection) {
    const impacts = inspection.impacts;
    if (!Array.isArray(impacts) || impacts.some(entry => entry.status !== "candidate" && entry.status !== "context")) {
      throw new Error("Inventory contains a held file or dependency");
    }
  }
  return { bundle, verdicts: inspection.verdicts };
}

export function confirmedManifest(path: string, planPath: string): Manifest {
  const input = inventoryBundle(path), { bundle } = input;
  const supplied = readPrivateJson(planPath) as UpgradePlan;
  const plan = checkedPlan(bundle, releaseDigest(runningPackageRoot()), supplied.limit, supplied.resolutions);
  if (canonicalScopedJson(plan) !== canonicalScopedJson(supplied)) throw new Error("Invalid upgrade plan");
  return { version: 1, cohort: bundle.cohort, parts: bundle.parts.map(part => part.content),
    writers: bundle.writers, stores: bundle.stores, holders: bundle.holders, resolutions: plan.resolutions,
    evidence: { ...input, plan } };
}

function compareSources(local: ManifestPart, current: ManifestPart, recovered: ReadonlySet<string> = new Set()): void {
  const relevantHeaders = (part: ManifestPart) => {
    const placed = new Set<string>(); let unproved = false;
    for (const row of part.catalog?.tables.roam_cursors?.rows ?? []) {
      const prefix = "spider-local:relocate-managed:";
      if (row.peer_machine !== "" || typeof row.peer_stream !== "string" || !row.peer_stream.startsWith(prefix)) continue;
      try {
        const value: unknown = parseRoamJson(row.peer_stream.slice(prefix.length));
        if (!Array.isArray(value) || typeof value[1] !== "object" || !value[1] || typeof value[1].file !== "string") unproved = true;
        else placed.add(value[1].file);
      } catch { unproved = true; }
    }
    return part.headers.filter(header => unproved || placed.has(header.path) || part.sources.transcriptRoots.some(root => {
      const parts = relative(root, header.path).split(sep);
      if (basename(root) === "sessions" && parts.length === 2 &&
          /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_.+\.jsonl$/.test(parts[1])) return true;
      if (parts.length !== 3 || parts[0] !== "subagent-sessions" || !isRoamUuid(parts[1])) return false;
      const suffix = `_${parts[1]}.jsonl`;
      return parts[2] === `${parts[1]}.jsonl` || parts[2].endsWith(suffix) &&
        /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(parts[2].slice(0, -suffix.length));
    }));
  };
  const evidence = ({ transcriptDiscovery: _, ...part }: ManifestPart) => ({ ...part, headers: relevantHeaders(part) });
  if (canonicalScopedJson(evidence(current)) === canonicalScopedJson(evidence(local))) return;
  // An earlier commit replaces a v14 file. Its original inventory, plan and
  // backup are verified separately before making any additional writes.
  const completed = new Set(local.files.filter(file => coldVersion(file.path) === 15).map(file => file.path));
  if (!completed.size) {
    // Preparing all backups precedes the first commit. Accept only that
    // directory addition; every other field still belongs to the manifest.
    const directory = current.machineDirectory;
    const entries = directory.entries?.filter(name => name !== "backups");
    if (directory.kind === "present" && entries && directory.entries?.includes("backups") &&
        canonicalScopedJson(evidence({ ...current, machineDirectory: { ...directory, entries, sha256: evidenceDigest(entries) } })) ===
        canonicalScopedJson(evidence(local))) return;
    throw new Error("Local sources changed");
  }
  const project = (part: ManifestPart) => ({
    configuration: part.configuration, journal: part.journal, headers: relevantHeaders(part), transcriptDefects: part.transcriptDefects,
    directory: part.machineDirectory.entries?.filter(name => name !== "backups"),
    files: part.files.map(file => completed.has(file.path) && !recovered.has(file.path)
      ? { path: file.path, project: file.project, scope: file.scope } : file),
    errors: part.errors, childBindings: part.childBindings,
  });
  if (current.machineDirectory.kind !== "present" || canonicalScopedJson(project(current)) !== canonicalScopedJson(project(local))) {
    throw new Error("Local sources changed during recovery");
  }
}

/** Repeat the origin collection; a hash cannot prove omitted rows by itself. */
export function verifyCollectedSources(local: ManifestPart, scratchRoot: string,
  recovery: ReadonlyMap<string, RecoverySource> = new Map()): void {
  const current = collectOffline(local.sources, { cohort: local.cohort, scratchRoot, recovery, format: local.version });
  if (current.files.some(file => file.errors.some(error => error.code === "cutover-digest-unavailable" &&
      error.detail === "Unable to load sqlite-vec extension"))) throw new VectorExtensionError(undefined);
  compareSources(local, current, new Set(recovery.keys()));
}

// This is an origin-local observation, not a fleet barrier. A trusted controller
// must collect every matching result under a continuous writer fence.
export function preflightPlan(path: string, manifest: Manifest, cohort: string, confirmation: string, homes: readonly HomeProof[],
  globalRoot: string = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider"), verifyRepo: boolean = false): {
    localFiles: CheckedFile[]; localContext: RetiredCopy[]; format: 1 | 2; machine: MachineId; checkJournal: () => void;
    partDigest: string; planDigest: string; releaseDigest: Sha;
  } {
  const { bundle, plan } = manifest.evidence!;
  const { files: checked, context } = confirmUpgrade(manifest, cohort, confirmation, homes);
  const root = globalRoot;
  const config = readLocalRoamIdentity(root);
  const entry = bundle.parts.find(part => part.content.machine === config.machineId), local = entry?.content;
  if (!entry || !local || local.sources.globalRoot !== root || config.hubMachineId !== plan.hub || plan.limit > config.limits.replyBytes) {
    throw new Error("Local configuration differs from the plan");
  }
  const localFiles = checked.filter(file => file.machine === local.machine);
  const localContext = context.filter(copy => copy.machine === local.machine);
  const recovery = new Map<string, RecoverySource>();
  for (const file of localFiles) {
    if (coldVersion(file.inventory.file.path) !== 15) continue;
    const copy = localContext.find(item => item.target.path === file.inventory.file.path);
    if (copy) {
      const source = copy.source.inventory!;
      if (!source.storeKey || !copy.source.cutoverDigest) throw new Error("Missing retired-copy recovery evidence");
      const observed = inspectOfflineLegacy(source.file.path, source.scope, { nativeProject: source.nativeProject ?? undefined }, local.version);
      if (observed.kind !== "present" || canonicalScopedJson(observed.inventory) !== canonicalScopedJson(source) ||
          cutoverFileDigest(source.file.path, source.storeKey) !== copy.source.cutoverDigest) {
        throw new Error("Retired source changed before recovery");
      }
    }
    const { backup } = verifyCommittedFile(file, plan.hub, false, copy?.source.cutoverDigest, local.version, verifyRepo);
    recovery.set(file.inventory.file.path, { inventory: file.inventory, ...backup });
  }
  const checkJournal = () => {
    if (!local.journal) throw new MissingJournalError();
    try {
      if (coldDatabaseDigest(local.journal.path) !== local.journal.sha256) throw new Error("Journal changed before writing");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MissingJournalError();
      throw error;
    }
  };
  checkJournal();
  // Recollect every completed file from its verified v14 backup and recheck its live bytes.
  // Distributed manifests live under the global store. Keep the collector's
  // private snapshot outside that source, just as during initial collection.
  const scratch = path.startsWith(join(root, "roam", "deploy", "runs") + sep) ? realpathSync(tmpdir()) : dirname(path);
  verifyCollectedSources(local, scratch, recovery);
  confirmedLocalBinding(localFiles, plan.hub);
  assertConfirmedRelease(localFiles, runningPackageRoot());
  const pending = localFiles.filter(file => coldVersion(file.inventory.file.path) !== 15);
  if (pending.length) preflightConfirmedLocal(pending, plan.hub, local.version);
  for (const file of localFiles.filter(file => !pending.includes(file))) {
    const cutover = localContext.find(copy => copy.target.path === file.inventory.file.path)?.source.cutoverDigest;
    verifyCommittedFile(file, plan.hub, false, cutover, local.version, verifyRepo);
  }
  checkJournal();
  return { localFiles, localContext, format: local.version, machine: local.machine, checkJournal,
    partDigest: entry.sha256, planDigest: confirmation, releaseDigest: plan.releaseDigest };
}

/** A preflight-confirmed source is either still original or a verified commit. */
export function localFileStatus(file: CheckedFile, hub: MachineId, context: readonly RetiredCopy[], format: 1 | 2): "untouched" | "committed" {
  if (coldVersion(file.inventory.file.path) === 15) {
    const cutover = context.find(copy => copy.target.path === file.inventory.file.path)?.source.cutoverDigest;
    verifyCommittedFile(file, hub, false, cutover, format, true);
    return "committed";
  }
  preflightConfirmedLocal([file], hub, format);
  return "untouched";
}

function applyPlan(path: string, manifest: Manifest, cohort: string, confirmation: string, homes: readonly HomeProof[]) {
  const local = preflightPlan(path, manifest, cohort, confirmation, homes);
  upgradeLocal(local.localFiles, manifest.evidence!.plan.hub, local.localContext, local.format, local.checkJournal);
}

function commandFlags(argv: readonly string[], required: readonly string[], optional: readonly string[] = []): Map<string, string> | undefined {
  if ((argv.length - 1) % 2 !== 0) return;
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    if (![...required, ...optional].includes(argv[i]) || flags.has(argv[i]) || !argv[i + 1] || argv[i + 1].includes("\0")) return;
    flags.set(argv[i], argv[i + 1]);
  }
  return required.every(name => flags.has(name)) ? flags : undefined;
}

/** Dispatches before runtime startup; the confirmation port owns F03 validation. */
export function runLedgerUpgradeCli(argv: readonly string[], io: UpgradeCliIO,
  ports?: UpgradeCliPorts): number {
  const kind = argv[0];
  if (kind === "resolve" && !ports) { io.err(`${new UnsupportedResolutions().message}\n`); return 1; }
  const planFlag = ports ? [] : ["--plan"];
  const flags = kind === "plan" ? commandFlags(argv, ["--manifest", "--limit", "--out"])
    : kind === "apply" || kind === "preflight" ? commandFlags(argv, ["--manifest", "--cohort", "--confirm", ...planFlag], ["--home-proof"])
    : kind === "collect" ? commandFlags(argv, ["--cohort", "--sources", "--out"])
    : kind === "inspect" ? commandFlags(argv, ["--manifest"], ["--plan", "--committed-home", "--out"])
    : kind === "resolve" ? commandFlags(argv, ["--manifest", "--session", "--store", "--root", "--disposition", "--out", ...planFlag], ["--home"])
    : undefined;
  const bad = () => { io.err("Invalid Ledger migration arguments.\n"); return 2; };
  if (!flags) return bad();
  const cohort = flags.get("--cohort"), confirmation = flags.get("--confirm"), disposition = flags.get("--disposition"), home = flags.get("--home");
  if ((cohort !== undefined && !cohort.trim()) ||
      ((kind === "apply" || kind === "preflight") && (!confirmation || !/^[0-9a-f]{64}$/.test(confirmation))) ||
      (kind === "resolve" && (disposition !== "convert" && disposition !== "backup-only" ||
        disposition === "convert" && !isRoamUuid(home) || disposition === "backup-only" && home !== undefined))) return bad();
  try {
    if (kind === "plan") {
      const input = inventoryBundle(flags.get("--manifest")!), { bundle } = input;
      const limit = flags.get("--limit")!;
      if (!/^[1-9][0-9]*$/.test(limit)) return bad();
      const plan = checkedPlan(bundle, releaseDigest(runningPackageRoot()), Number(limit), []);
      const manifest: Manifest = { version: 1, cohort: bundle.cohort, parts: bundle.parts.map(part => part.content),
        writers: bundle.writers, stores: bundle.stores, holders: bundle.holders, resolutions: plan.resolutions,
        evidence: { ...input, plan } };
      confirmedFiles(manifest, bundle.cohort, evidenceDigest(plan), []);
      io.out(`${writePrivateJson(flags.get("--out")!, plan)}\n`);
    } else if (kind === "collect") {
      if (!ports?.collect) throw new Error("Evidence collection is unavailable");
      const part = ports.collect(readPrivateJson(flags.get("--sources")!), cohort!);
      io.out(`${writePrivateJson(flags.get("--out")!, part)}\n`);
    } else if (kind === "inspect") {
      if (flags.size > 1) {
        if (flags.size !== 4) return bad();
        const manifest = confirmedManifest(flags.get("--manifest")!, flags.get("--plan")!);
        const { plan } = manifest.evidence!;
        const files = confirmedFiles(manifest, manifest.cohort, evidenceDigest(plan), []);
        const root = process.env.SPIDER_GLOBAL_ROOT || join(homedir(), ".pi", "agent", "spider");
        const config = readLocalRoamIdentity(root);
        const local = files.find(file => file.inventory.file.path === flags.get("--committed-home") && file.globalRoot === root &&
          file.machine === config.machineId && config.hubMachineId === plan.hub);
        if (!local || coldVersion(local.inventory.file.path) !== 15) throw new Error("Missing committed local home");
        const { homes: proofs } = verifyCommittedFile(local, plan.hub, true, undefined, manifest.evidence!.bundle.parts[0].content.version);
        if (!proofs.length) throw new Error("No committed home");
        verifyHomeEvidence(files, proofs);
        io.out(`${writePrivateJson(flags.get("--out")!, proofs)}\n`);
        return 0;
      }
      if (!ports?.inspect) { io.out(`${JSON.stringify(inspectBundleFile(flags.get("--manifest")!))}\n`); return 0; }
      io.out(`${canonicalScopedJson(ports.inspect(readPrivateJson(flags.get("--manifest")!)))}\n`);
    } else if (kind === "resolve") {
      const session = flags.get("--session")!, store = flags.get("--store")!, root = flags.get("--root")!;
      if (storeScope(store) !== "worktree") throw new Error("Invalid resolution store");
      const choice: Resolution = disposition === "convert" ? { session, store, root, disposition: "convert", home: home! }
        : { session, store, root, disposition: "backup-only" };
      const path = flags.get("--manifest")!;
      if (!ports?.resolve) throw new UnsupportedResolutions();
      io.out(`${writePrivateJson(flags.get("--out")!, ports.resolve(readPrivateJson(path), choice))}\n`);
    } else {
      const proof = flags.get("--home-proof"), homes = proof ? readPrivateJson(proof) : [];
      if (!Array.isArray(homes) || proof && !homes.length) return bad();
      const path = flags.get("--manifest")!;
      if (kind === "preflight") {
        if (ports) throw new Error("Local preflight requires verified sources");
        const result = preflightPlan(path, confirmedManifest(path, flags.get("--plan")!), cohort!, confirmation!, homes as HomeProof[]);
        io.out(`${canonicalScopedJson({ machine: result.machine, partDigest: result.partDigest,
          planDigest: result.planDigest, releaseDigest: result.releaseDigest })}\n`);
        return 0;
      }
      if (ports) {
        const confirmed = ports.confirm(readPrivateJson(path), cohort!, confirmation!, homes);
        confirmedLocalBinding(confirmed.files, confirmed.manifestHub);
        ports.apply(confirmed.files, confirmed.manifestHub);
      } else applyPlan(path, confirmedManifest(path, flags.get("--plan")!), cohort!, confirmation!, homes as HomeProof[]);
      io.out("Local Ledger upgrade applied.\n");
    }
    return 0;
  } catch (error) {
    io.err(error instanceof UnsupportedConversationMetadataError ? "Unsupported conversation metadata layout.\n" :
      error instanceof VectorExtensionError ? "Unable to load sqlite-vec extension.\n" :
      error instanceof UnsupportedResolutions || error instanceof UnmatchedRepoRowError || error instanceof MissingJournalError
        ? `${error.message}\n` : "Ledger migration request refused.\n");
    return 1;
  }
}

/** Read only. A missing store is an impact, never an invitation to create it. */
export function verifyLocalUpgrade(globalDb: Db, manifest: Manifest): FileImpact[] {
  const plan = manifest.evidence?.plan;
  if (!plan) throw new Error("Missing confirmed upgrade plan");
  const global = readUpgrade(globalDb);
  const files = confirmedFiles(manifest, manifest.cohort, evidenceDigest(plan), []).filter(file => file.machine === global.machine);
  const catalog = files.find(file => file.inventory.scope === "global");
  if (!catalog || catalog.inventory.file.path !== globalDb.raw.name || catalog.inventory.file.instance !== global.instance) {
    throw new Error("Unexpected global store");
  }
  const impacts: FileImpact[] = [];
  for (const file of files) {
    const path = file.inventory.file.path;
    let db: Db | undefined;
    try {
      if (scopedFileIdentity(path).instance !== file.inventory.file.instance) throw new Error("Changed file");
      db = file === catalog ? globalDb : openDbReadOnly(path);
      if (!db) throw new Error("Missing file");
      verifyBackup(file, committedUpgrade(db, file, plan.hub), undefined, manifest.evidence!.bundle.parts[0].content.version);
    } catch {
      impacts.push({ machine: file.machine, file: path, root: null, reason: "Upgrade proof or backup unavailable" });
    } finally { if (db && db !== globalDb) db.close(); }
  }
  return impacts;
}
