import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, opendirSync, readSync, realpathSync, rmSync, writeSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { assertTestDbPath, type Db } from "@spider/db-core";
import { parsePublicationFailure } from "./intercom-publication";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import type { LegacyUpgradeInventory } from "./legacy-upgrade";
import { isMachineId } from "./machine-id";
import { LEGACY_PAIR_SIDECAR_CHANGES, type LegacyPairFailureDetail } from "./provision-contracts";
import { readLocalIdentity } from "./runtime";

export const LEGACY_JOURNAL_MAX_BYTES: number = 4096 * 1024 * 1024;
export const LEGACY_JOURNAL_SIDECAR_MAX_BYTES: number = 64 * 1024 * 1024;

/** Local diagnostics keep using a private snapshot rather than opening the live journal. */
export function openLegacyJournalSnapshot(root: string): Db | undefined {
  return new MarkerObservation().journalSnapshot(root);
}

const MAX_EVIDENCE_ENTRIES = 1024;
const MAX_MAILBOX_PROOF_BYTES = 1024;
const MAX_DECODED_EVIDENCE_BYTES = 8 * 1024 * 1024;
const SQLITE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
type InventoryDbRole = keyof typeof LEGACY_PAIR_SIDECAR_CHANGES;
type OpenInventoryDb = (file: string, privateCopy: boolean) => DatabaseSync;
type JournalProbeLimits = { operations: number; actions: number; decodedBytes: number; milliseconds: number };
const JOURNAL_PROBE_LIMITS: JournalProbeLimits = { operations: 256, actions: 2048, decodedBytes: MAX_DECODED_EVIDENCE_BYTES, milliseconds: 1000 };
type EvidenceDatabase = Pick<Db, "prepare"> | Pick<DatabaseSync, "prepare">;
type MailboxSnapshot = { file: string; db: EvidenceDatabase; verdictOnly: boolean };
type MirrorRow = { id: number; from_session: string | null; to_session: string | null; kind: string | null; body: string | null;
  created_at: number; delivered_at?: number | null; read_at?: number | null };
const mirrorText = ["from_session", "to_session", "kind", "body"] as const;
const textBytesSql = (columns: readonly string[]) => columns.map(column => `coalesce(octet_length(${column}),0)`).join("+");

const directoryIdentity = (stat: BigIntStats): string =>
  [stat.dev, stat.ino, stat.mode & 0o170000n, stat.uid].join(":");
const stamp = (stat: BigIntStats): string =>
  [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const sqliteFileBinding = (stat: BigIntStats | null): string | null => stat &&
  [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink].join(":");

function statIfPresent(file: string): BigIntStats | null {
  try { return lstatSync(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

function readEntryNames(file: string, limit: number): string[] {
  const directory = opendirSync(file, { bufferSize: 1 }), names: string[] = [];
  try {
    let entry;
    while ((entry = directory.readSync()) !== null) {
      if (names.length >= limit) throw new Error("Evidence entry limit");
      names.push(entry.name);
    }
  } finally { directory.closeSync(); }
  return names.sort();
}

class EvidenceChanged extends Error {
  readonly code = "legacy-evidence-changed";
  constructor() { super("Evidence changed during inspection"); }
}

const inventoryHoldStatus = (detail: LegacyPairFailureDetail) => `legacy-upgrade-unverified-${detail}` as const;

class InventoryHold extends Error {
  readonly status: ReturnType<typeof inventoryHoldStatus>;
  constructor(detail: LegacyPairFailureDetail) {
    super(detail);
    this.status = inventoryHoldStatus(detail);
  }
}

/** An ENOENT is absence only after proving the nearest existing ancestor is safe. */
function verifyMissingLegacyDirectory(file: string): void {
  let missing = file, parent = dirname(file), depth = 0;
  for (;;) {
    if (++depth > 128) throw new Error("Evidence ancestor limit");
    let info: BigIntStats;
    try { info = lstatSync(parent, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === dirname(parent)) throw error;
      missing = parent; parent = dirname(parent); continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(parent) !== parent) throw new Error("Unsafe evidence ancestor");
    withPinnedLegacyDirectory(parent, info, () => {
      try { lstatSync(missing); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      throw new EvidenceChanged();
    });
    return;
  }
}

/**
 * Pin directory identity around path-based reads. An unrelated child can change
 * the directory's metadata without replacing it. This guards concurrent
 * legitimate processes, such as an old agent moving its own files. It does not
 * defend against a hostile local user swapping and restoring an ancestor
 * outside Spider's control between checks.
 */
function withPinnedLegacyDirectory<T>(file: string, expected: BigIntStats, observe: () => T): T {
  const root = parse(file).root, parts = file.slice(root.length).split(sep).filter(Boolean);
  if (parts.length > 128) throw new Error("Evidence ancestor limit");
  const anchors: Array<{ path: string; fd: number; identity: string }> = [];
  try {
    let current = root;
    for (const part of ["", ...parts]) {
      if (part) current = join(current, part);
      const info = lstatSync(current, { bigint: true });
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(current) !== current) throw new Error("Unsafe evidence ancestor");
      const fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      anchors.push({ path: current, fd, identity: directoryIdentity(info) });
    }
    if (anchors[anchors.length - 1].identity !== directoryIdentity(expected)) throw new EvidenceChanged();
    const verify = () => {
      for (const { path, fd, identity } of anchors) if (directoryIdentity(fstatSync(fd, { bigint: true })) !== identity ||
          directoryIdentity(lstatSync(path, { bigint: true })) !== identity || realpathSync(path) !== path)
        throw new EvidenceChanged();
    };
    verify();
    const result = observe(); verify(); return result;
  } finally { for (const anchor of anchors.reverse()) closeSync(anchor.fd); }
}

/** The fingerprint lets the full inventory detect changes between its two passes. */
export interface LegacyPairObservation {
  inventory: LegacyUpgradeInventory;
  fingerprint: string;
}

const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const safeId = (value: unknown): string => typeof value === "string" ? value.replace(/[^A-Za-z0-9._:-]/g, "?").slice(0, 128) : "unknown";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const owned = (stat: BigIntStats): boolean => typeof process.getuid !== "function" || stat.uid === BigInt(process.getuid());
const safeSqliteFile = (stat: BigIntStats, privateMode = true): boolean => stat.isFile() && !stat.isSymbolicLink() && owned(stat) && stat.nlink === 1n &&
  (process.platform === "win32" || (privateMode ? (stat.mode & 0o7777n) === 0o600n : (stat.mode & 0o022n) === 0n));

function copyIdleInventoryMain(file: string, copy: string, main: BigIntStats, changed: LegacyPairFailureDetail): void {
  const source = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(fstatSync(source, { bigint: true })) !== stamp(main)) throw new InventoryHold(changed);
    const destination = openSync(copy, "wx", 0o600);
    try {
      const bytes = Buffer.alloc(1024 * 1024);
      for (let left = main.size; left > 0n;) {
        const count = readSync(source, bytes, 0, Math.min(bytes.length, Number(left)), null);
        if (count === 0) throw new InventoryHold(changed);
        for (let offset = 0; offset < count;) offset += writeSync(destination, bytes, offset, count - offset);
        left -= BigInt(count);
      }
    } finally { closeSync(destination); }
  } finally { closeSync(source); }
}

/** Only the fresh bootstrap process uses this reader. SQLite owns all fds for a live WAL read. */
function readInventoryWal<T>(file: string, role: InventoryDbRole, open: OpenInventoryDb, read: (db: DatabaseSync) => T,
  expected?: { dev: string; ino: string; storage: "private" | "native" }): { data: T; binding: string; recheck: () => void } | undefined {
  const before = SQLITE_SUFFIXES.map(suffix => statIfPresent(file + suffix));
  const [main, wal, shm, rollback] = before;
  const privateMode = role === "journal" || expected?.storage === "private";
  if (before.some(info => info && !safeSqliteFile(info, privateMode)) || rollback || !main && (wal || shm)) throw new Error("Unsafe SQLite evidence");
  if (expected && (!main || String(main.dev) !== expected.dev || String(main.ino) !== expected.ino)) throw new EvidenceChanged();
  if (!main) return undefined;
  assertTestDbPath(file);
  if (!!wal !== !!shm) throw new InventoryHold(role === "journal" ? "journal-sidecars-absent" : "store-sidecars-absent");
  const parent = dirname(file), directory = lstatSync(parent, { bigint: true });
  if (!directory.isDirectory() || !owned(directory) || (directory.mode & 0o022n) !== 0n) throw new Error("Unsafe SQLite directory");
  const parentBinding = directoryIdentity(directory), files = before.map(sqliteFileBinding);
  const checkParent = () => {
    const current = lstatSync(parent, { bigint: true });
    if (current.mode !== directory.mode || directoryIdentity(current) !== parentBinding || realpathSync(parent) !== parent) throw new EvidenceChanged();
  };
  const observe = (probeFile: string, recheck: () => void, privateCopy = false) => {
    const db = open(probeFile, privateCopy);
    try {
      if (db.location() !== probeFile) throw new EvidenceChanged();
      recheck();
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal" || db.prepare("PRAGMA encoding").get()?.encoding !== "UTF-8")
        throw new Error("Unexpected SQLite mode or encoding");
      const data = read(db);
      recheck(); // A live transaction still holds its SQLite read locks here.
      db.exec("ROLLBACK");
      return data;
    } finally { db.close(); }
  };
  if (!wal || !shm) {
    const changed = role === "journal" ? "journal-changed-during-probe" : "catalog-store-changed-during-probe";
    const mainStamp = stamp(main);
    const recheck = () => {
      const current = statIfPresent(file);
      if (!current || stamp(current) !== mainStamp || SQLITE_SUFFIXES.slice(1).some(suffix => statIfPresent(file + suffix))) throw new InventoryHold(changed);
      checkParent();
    };
    // A read-only SQLite open can still create WAL and SHM files. Let it do so
    // only for the private copy, and discard that proof if the source changed.
    return withPinnedLegacyDirectory(parent, directory, () => {
      recheck();
      const tempRoot = realpathSync(tmpdir());
      if (tempRoot === parent || tempRoot.startsWith(parent + sep)) throw new Error("Unsafe SQLite scratch directory");
      const scratch = mkdtempSync(join(tempRoot, "spider-roam-inventory-"));
      try {
        const copy = join(scratch, "snapshot.db");
        copyIdleInventoryMain(file, copy, main, changed);
        recheck();
        const data = observe(copy, recheck, true);
        return { data, binding: JSON.stringify([parentBinding, directory.mode.toString(), mainStamp]), recheck };
      } finally {
        try { recheck(); } finally { rmSync(scratch, { recursive: true, force: true }); }
      }
    });
  }
  let openingStarted = false;
  const recheck = () => {
    const [nextMain, nextWal, nextShm, nextRollback] = SQLITE_SUFFIXES.map(suffix => statIfPresent(file + suffix));
    // A writer can extend either file on the same inode. Only a smaller size
    // indicates a truncation. Do not use WAL or SHM timestamps for stability.
    if (!nextWal || !nextShm || sqliteFileBinding(nextWal) !== files[1] || sqliteFileBinding(nextShm) !== files[2] ||
        nextWal.size < wal.size || nextShm.size < shm.size) {
      const replacedOrEmptied = (old: BigIntStats, next: BigIntStats | null, possiblyReused = false) =>
        next?.size === 0n && safeSqliteFile(next, privateMode) && (next.dev !== old.dev || next.ino !== old.ino || old.size !== 0n || possiblyReused);
      // SQLite can recreate an empty WAL under the old inode number, but this
      // read-only SHM connection cannot recreate a lost SHM. Name the empty
      // WAL seen after the loss rather than claiming which process made it.
      const emptyWal = replacedOrEmptied(wal, nextWal, openingStarted && !nextShm);
      const emptyShm = replacedOrEmptied(shm, nextShm);
      throw new InventoryHold(LEGACY_PAIR_SIDECAR_CHANGES[role][emptyWal ? (emptyShm ? "both" : "wal") : (emptyShm ? "shm" : "none")]);
    }
    if (sqliteFileBinding(nextMain) !== files[0] || nextRollback) throw new EvidenceChanged();
    checkParent();
  };
  return withPinnedLegacyDirectory(parent, directory, () => {
    recheck();
    try {
      openingStarted = true;
      const data = observe(file, recheck);
      const binding = JSON.stringify([parentBinding, directory.mode.toString(), ...files.slice(0, role === "journal" ? 1 : 3)]);
      return { data, binding, recheck };
    } finally {
      recheck();
      // Never remove even an empty sidecar. The next holder may be using it.
    }
  });
}

class MarkerObservation {
  private readonly hash = createHash("sha256");
  private readonly findings = new Set<string>();
  private readonly unknown = new Set<string>();
  private readonly evidence = new Map<string, string | null>();
  private readonly directoryEntries = new Map<string, string[]>();
  private count = 0;
  private mailboxBytes = 0;
  private readonly mailbox = { attached: 0, detached: 0 };

  private record(label: string, value: string): void { this.hash.update(label).update("\0").update(value).update("\n"); }
  private stat(file: string, label: string, kind: "evidence" | "ancestor" = "evidence", fingerprint = true): BigIntStats | null {
    const stat = statIfPresent(file);
    const value = stat ? (kind === "ancestor" ? directoryIdentity(stat) : stamp(stat)) : null;
    if (kind === "evidence") {
      const before = this.evidence.get(file);
      if (before !== undefined && before !== value) throw new EvidenceChanged();
      this.evidence.set(file, value);
    }
    if (fingerprint) this.record(label, value ?? "absent");
    return stat;
  }
  private withStableEvidence(observe: () => void): void {
    try {
      observe();
      for (const [file, before] of this.evidence) {
        const after = statIfPresent(file);
        if ((after ? stamp(after) : null) !== before) throw new EvidenceChanged();
        const names = this.directoryEntries.get(file);
        if (!names) continue;
        const afterNames = readEntryNames(file, names.length);
        if (names.length !== afterNames.length || names.some((name, i) => name !== afterNames[i])) throw new EvidenceChanged();
      }
    } finally {
      this.evidence.clear();
      this.directoryEntries.clear();
    }
  }
  private directory(file: string, label: string, privateMode: boolean, kind: "evidence" | "ancestor" = "evidence", fingerprint = true): BigIntStats | null {
    const stat = this.stat(file, label, kind, fingerprint);
    if (!stat) { verifyMissingLegacyDirectory(file); return null; }
    const mode = stat.mode & 0o7777n;
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || realpathSync(file) !== file ||
        process.platform !== "win32" && ((mode & 0o500n) !== 0o500n || (mode & 0o022n) !== 0n || privateMode && (mode & 0o077n) !== 0n)) {
      throw new Error("Unsafe evidence directory");
    }
    return stat;
  }
  private localProof(file: string, name: string, stat: BigIntStats, snapshot: MailboxSnapshot): boolean {
    const match = /^([1-9][0-9]{0,15})-([a-f0-9]{64})\.json$/.exec(name);
    const id = Number(match?.[1]);
    if (!match || !Number.isSafeInteger(id) || !stat.isFile() || (stat.mode & 0o7777n) !== 0o600n || stat.size > BigInt(MAX_MAILBOX_PROOF_BYTES)) return false;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(Number(stat.size));
    try {
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(stat)) throw new EvidenceChanged();
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0) throw new EvidenceChanged();
        offset += count;
      }
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(stat)) throw new EvidenceChanged();
    } finally { closeSync(fd); }
    let proof: unknown;
    try { proof = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return false; }
    if (!object(proof) || Object.keys(proof).length !== 2 || !Object.hasOwn(proof, "messageId") || proof.kind !== "local" ||
        typeof proof.messageId !== "string" || proof.messageId.length === 0 || proof.messageId.length > 256) return false;
    if (snapshot.verdictOnly) {
      const size = snapshot.db.prepare(`SELECT ${textBytesSql([...mirrorText, "created_at"])} AS bytes FROM message_mirror WHERE id=?`).get(id) as { bytes: number } | undefined;
      // Local sends can leave a receipt after their mirror row is removed.
      // Match the local inventory: validate the receipt, but exclude it from
      // the legacy projection when there is no row to compare.
      if (!size) return true;
      if (!Number.isSafeInteger(size.bytes) || size.bytes < 0) throw new Error("Invalid mailbox proof size");
      this.mailboxBytes += size.bytes + bytes.length;
      if (this.mailboxBytes > MAX_DECODED_EVIDENCE_BYTES) throw new Error("Mailbox evidence byte limit");
    }
    const flags = snapshot.verdictOnly ? "" : ",delivered_at,read_at";
    const row = snapshot.db.prepare(`SELECT id,from_session,to_session,kind,body,created_at${flags} FROM message_mirror WHERE id=?`).get(id) as MirrorRow | undefined;
    if (snapshot.verdictOnly && (!row || row.id !== id || !Number.isSafeInteger(row.created_at) ||
        mirrorText.some(column => row[column] !== null && typeof row[column] !== "string"))) return false;
    // Match MessageStore's original source path and payload, not the snapshot filename.
    const digest = row && createHash("sha256").update(JSON.stringify([snapshot.file, row.id, row.from_session, row.to_session, row.kind, row.body, row.created_at])).digest("hex");
    const classification = !row ? "detached" : digest === match[2] ? "attached" : "mismatch";
    if (snapshot.verdictOnly) return classification === "attached";
    this.record("local-mailbox", JSON.stringify([classification, createHash("sha256").update(bytes).digest("hex"), digest, row?.delivered_at, row?.read_at]));
    if (classification === "mismatch") return false;
    this.mailbox[classification]++;
    return true;
  }
  private scan(file: string, label: string, privateMode: boolean, pairRoot: boolean, depth = 0, pairNamespace = pairRoot, mailbox?: MailboxSnapshot): void {
    if (depth > 8) throw new Error("Evidence nesting limit");
    // Pin all files for this pass. Only unproved routes affect the bootstrap's
    // fingerprint across passes, since ordinary local mail can come and go.
    const fingerprint = !mailbox?.verdictOnly;
    const before = this.directory(file, label, privateMode, "evidence", fingerprint);
    if (!before) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new Error("Evidence directory changed");
      const queue = pairRoot ? this.stat(join(file, "queue.db"), `${label}/queue.db`) : null;
      if (queue && (!queue.isFile() || queue.isSymbolicLink() || !owned(queue) || queue.nlink !== 1n ||
          process.platform !== "win32" && (queue.mode & 0o022n) !== 0n)) throw new Error("Unsafe pair queue");
      if (queue) this.findings.add("legacy intercom pair state");
      const names = readEntryNames(file, MAX_EVIDENCE_ENTRIES - this.count);
      this.count += names.length;
      this.directoryEntries.set(file, names);
      for (const name of names) {
        const child = join(file, name), childLabel = `${label}/${name}`, current = this.stat(child, childLabel, "evidence", fingerprint);
        if (!current) throw new Error("Evidence entry disappeared");
        if (pairRoot && ["queue.db-wal", "queue.db-shm", "queue.db-journal"].includes(name) && !queue)
          this.unknown.add("legacy intercom queue sidecar without queue");
        const finding = pairNamespace ? "legacy intercom pair state" : "legacy intercom route ledger";
        if (current.isSymbolicLink() || !owned(current) || process.platform !== "win32" && (current.mode & 0o022n) !== 0n ||
            !(current.isDirectory() || current.isFile() || current.isSocket()) || current.isFile() && current.nlink !== 1n) {
          this.findings.add(finding);
          throw new Error("Unsafe evidence entry");
        }
        if (mailbox && (before.mode & 0o7777n) === 0o700n && this.localProof(child, name, current, mailbox)) continue;
        if (!fingerprint) this.record(childLabel, stamp(current));
        this.findings.add(finding);
        if (current.isDirectory()) this.scan(child, childLabel, privateMode, false, depth + 1, pairNamespace);
      }
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new EvidenceChanged();
    } finally { closeSync(fd); }
  }
  root(root: string, skipGlobalLedger: boolean): void {
    if (!isAbsolute(root) || resolve(root) !== root) { this.unknown.add("legacy intercom root unavailable"); return; }
    try {
      const rootBefore = this.directory(root, "root", false, "ancestor");
      if (!rootBefore) return;
      withPinnedLegacyDirectory(root, rootBefore, () => {
        const roam = join(root, "roam"), roamBefore = this.directory(roam, "roam", true, "ancestor");
        if (roamBefore) withPinnedLegacyDirectory(roam, roamBefore, () => this.withStableEvidence(() => {
          const configFile = join(roam, "config.json"), before = this.stat(configFile, "config");
          if (before) {
            if (!before.isFile() || before.isSymbolicLink() || !owned(before) || before.nlink !== 1n || before.size > 1_048_576n ||
                process.platform !== "win32" && (before.mode & 0o7777n) !== 0o600n) throw new Error("Unsafe roaming configuration");
            const config = readLocalIdentity(root);
            if (config.intercom.enabled || config.intercom.routes.length > 0 || config.intercom.mode === "peers" || config.intercom.connector)
              this.findings.add("legacy intercom configuration");
            this.record("intercom-config", JSON.stringify([config.intercom.enabled, config.intercom.mode, config.intercom.routes.length, !!config.intercom.connector]));
          }
          this.scan(join(roam, "intercom"), "intercom", true, true);
          const socket = this.stat(join(roam, "move.sock"), "move.sock");
          if (socket) {
            if (!socket.isSocket() || socket.isSymbolicLink() || !owned(socket) ||
                process.platform !== "win32" && (socket.mode & 0o7777n) !== 0o600n) throw new Error("Unsafe pair socket");
            this.findings.add("legacy intercom move socket");
          }
        }));
      });
    } catch { this.unknown.add("legacy intercom paths or configuration unavailable"); }
    if (!skipGlobalLedger) this.routeLedger(root);
  }
  /** Inspect host resources left outside the roaming root, without changing either file. */
  host(home: string): void {
    try {
      if (!isAbsolute(home) || resolve(home) !== home) throw new Error("Unsafe home");
      const homeBefore = this.directory(home, "host-home", false, "ancestor");
      if (!homeBefore) throw new Error("Missing home");
      withPinnedLegacyDirectory(home, homeBefore, () => this.withStableEvidence(() => {
        const units = join(home, ".config", "systemd", "user"), unitBefore = this.directory(units, "host-units", false);
        if (unitBefore) withPinnedLegacyDirectory(units, unitBefore, () => {
          const names = readEntryNames(units, MAX_EVIDENCE_ENTRIES);
          this.directoryEntries.set(units, names);
          for (const name of names) if (/^spider-pair-[A-Za-z0-9][A-Za-z0-9._-]{0,127}-(?:host|connect)\.service$/.test(name)) {
            if (!this.stat(join(units, name), "host-pair-unit")) throw new EvidenceChanged();
            this.findings.add("legacy intercom pair unit");
          }
        });
        const ssh = join(home, ".ssh"), sshBefore = this.directory(ssh, "host-ssh", false);
        if (sshBefore) withPinnedLegacyDirectory(ssh, sshBefore, () => {
          const file = join(ssh, "authorized_keys"), before = this.stat(file, "host-authorized-keys");
          if (!before) return;
          if (!before.isFile() || before.isSymbolicLink() || !owned(before) || before.nlink !== 1n || before.size > 1_048_576n ||
              process.platform !== "win32" && (before.mode & 0o022n) !== 0n) throw new Error("Unsafe authorized keys");
          const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new EvidenceChanged();
            const bytes = Buffer.alloc(Number(before.size) + 1);
            try {
              const length = readSync(fd, bytes, 0, bytes.length, 0);
              if (length !== Number(before.size) || stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new EvidenceChanged();
              const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
              if (/(?:^|[\t ])spider-intercom:[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?=[\t \r\n]|$)/m.test(text))
                this.findings.add("legacy intercom pair authorization");
            } finally { bytes.fill(0); }
          } finally { closeSync(fd); }
        });
      }));
    } catch { this.unknown.add("legacy intercom host resources unavailable"); }
  }
  routeLedger(parent: string, mailbox?: MailboxSnapshot): void {
    try {
      if (!isAbsolute(parent) || resolve(parent) !== parent) throw new Error("Unsafe route root");
      const ledger = join(parent, "intercom-routes");
      if (!statIfPresent(ledger)) {
        // There is no ledger to read. Pin the path to prove absence without checking its parent mode.
        this.stat(parent, "route-root", "ancestor");
        verifyMissingLegacyDirectory(ledger);
        if (!mailbox?.verdictOnly) this.record("intercom-routes", "absent");
        return;
      }
      const before = this.directory(parent, "route-root", false, "ancestor");
      if (!before) return;
      withPinnedLegacyDirectory(parent, before, () => this.withStableEvidence(() => {
        this.scan(ledger, "intercom-routes", false, false, 0, false, mailbox);
      }));
    } catch { this.unknown.add("legacy intercom route ledger unavailable"); }
  }
  private inJournalDirectory<T>(root: string, observe: (roam: string) => T): T | undefined {
    if (!isAbsolute(root) || resolve(root) !== root) throw new Error("Unsafe journal root");
    const rootBefore = this.directory(root, "journal-root", false, "ancestor");
    if (!rootBefore) return undefined;
    return withPinnedLegacyDirectory(root, rootBefore, () => {
      const roam = join(root, "roam"), before = this.directory(roam, "journal-directory", true, "ancestor");
      return before ? withPinnedLegacyDirectory(roam, before, () => observe(roam)) : undefined;
    });
  }
  journal(root: string, open: OpenInventoryDb, overrides?: Partial<JournalProbeLimits>): LegacyPairObservation | undefined {
    const limits = { ...JOURNAL_PROBE_LIMITS, ...overrides }, deadline = performance.now() + limits.milliseconds;
    const checkTime = () => { if (performance.now() >= deadline) throw new Error("Journal proof deadline"); };
    const proof = this.inJournalDirectory(root, roam => {
      checkTime();
      return readInventoryWal(join(roam, "journal.db"), "journal", open,
        db => inspectLegacyPairJournal(db, { limits, checkTime }));
    });
    checkTime();
    if (!proof) return undefined;
    this.record("journal-binding", proof.binding);
    this.record("journal-projection", proof.data.fingerprint);
    return { inventory: proof.data.inventory, fingerprint: this.hash.digest("hex") };
  }
  journalSnapshot(root: string): Db | undefined {
    const opened: { snapshot?: Db } = {};
    try {
      this.inJournalDirectory(root, roam => this.withStableEvidence(() => {
        const file = join(roam, "journal.db");
        const before = SQLITE_SUFFIXES.map(suffix => this.stat(file + suffix, `journal${suffix}`));
        for (const info of before) if (info && !safeSqliteFile(info)) throw new Error("Unsafe journal evidence");
        if (before[3] || !before[0] && before.slice(1).some(Boolean)) throw new Error("Unverifiable journal evidence");
        if (before.slice(1).some(info => info && info.size > BigInt(LEGACY_JOURNAL_SIDECAR_MAX_BYTES)))
          throw Object.assign(new Error("Legacy journal sidecar exceeds size limit"), { code: "legacy-journal-sidecar-size-limit" });
        if ((before[0]?.size ?? 0n) + (before[1]?.size ?? 0n) > BigInt(LEGACY_JOURNAL_MAX_BYTES))
          throw Object.assign(new Error("Legacy journal snapshot exceeds size limit"), { code: "legacy-journal-size-limit" });
        if (!before[0]) return;
        opened.snapshot = openDiagnosticSnapshot(file);
        if (!opened.snapshot) throw new Error("Journal disappeared");
      }));
      return opened.snapshot;
    } catch (error) {
      opened.snapshot?.close();
      if ((error as NodeJS.ErrnoException).code === "diagnostic-snapshot-changing") throw new EvidenceChanged();
      throw error;
    }
  }
  result(): LegacyPairObservation {
    const findings = [...this.findings], unknown = [...this.unknown];
    const inventory: LegacyUpgradeInventory = unknown.length ? { status: "legacy-upgrade-unverified", findings: [...unknown, ...findings] }
      : findings.length ? { status: "legacy-upgrade-blocked", findings } : { status: "legacy-upgrade-ready", findings: [] };
    if (this.mailbox.attached || this.mailbox.detached) inventory.localMailbox = this.mailbox;
    return { inventory, fingerprint: this.hash.update(JSON.stringify(inventory)).digest("hex") };
  }
}

/** Inspect only ownership, type, presence, and the old config. Never open the pair queue. */
export function inspectLegacyPairUpgrade(root: string, options?: { skipGlobalLedger?: true; home?: string }): LegacyPairObservation {
  const observation = new MarkerObservation();
  observation.root(root, options?.skipGlobalLedger === true);
  if (options?.home !== undefined) observation.host(options.home);
  return observation.result();
}

/** Classify pair units reported by the user service manager without starting or changing them. */
export function inspectLegacyPairServices(run: (args: readonly string[]) => { status: number | null; stdout: string; stderr: string; error?: unknown; signal?: string | null }): LegacyUpgradeInventory["status"] {
  try {
    for (const command of ["list-units", "list-unit-files"]) {
      const args = ["--user", command, ...(command === "list-units" ? ["--all"] : []), "--plain", "--no-legend", "--no-pager", "spider-pair-*.service"];
      const child = run(args);
      if (child.error || child.signal || typeof child.stdout !== "string" || child.stderr !== "" ||
          !(child.status === 0 || command === "list-unit-files" && child.status === 1 && child.stdout === ""))
        return "legacy-upgrade-unverified";
      const lines = child.stdout.split("\n").map(line => line.trim()).filter(Boolean);
      if (lines.some(line => !/^(?:[●*]\s+)?spider-pair-[^\s]+\.service(?:\s|$)/.test(line))) return "legacy-upgrade-unverified";
      if (lines.length) return "legacy-upgrade-blocked";
    }
    return "legacy-upgrade-ready";
  } catch { return "legacy-upgrade-unverified"; }
}

/** Only the standalone bootstrap process may take this read transaction. */
export function inspectBootstrapLegacyPairJournal(root: string, open: OpenInventoryDb, limits?: Partial<JournalProbeLimits>): LegacyPairObservation | undefined {
  return new MarkerObservation().journal(root, open, limits);
}

/** Only the verified global DB can prove local mailbox receipts. */
export function inspectLegacyPairRouteLedger(storeFile: string, globalDb?: EvidenceDatabase, options?: { verdictOnly: true }): LegacyPairObservation {
  const observation = new MarkerObservation();
  const mailbox = globalDb && basename(storeFile) === "spider.db" && resolve(storeFile) === storeFile
    ? { file: storeFile, db: globalDb, verdictOnly: options?.verdictOnly === true } : undefined;
  observation.routeLedger(dirname(storeFile), mailbox);
  return observation.result();
}

type EnrollmentOperation = { operation_id: unknown; machine_id: unknown; expected_epoch: unknown; digest: unknown; result_json: unknown };
type EnrollmentAction = { seq: unknown; action: unknown; result_json: unknown };
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || Buffer.byteLength(value) > 1_048_576) throw new Error("Invalid journal JSON");
  const parsed: unknown = JSON.parse(value);
  if (!object(parsed)) throw new Error("Invalid journal object");
  return parsed;
}
function pairApproval(value: Record<string, unknown>, machineId: string): { graph: string; pairs: readonly string[]; machines: readonly string[]; shape: string } {
  if (value.approved !== true || !digest(value.graphDigest) || !text(value.actor, 4096) || !Number.isSafeInteger(value.at) || Number(value.at) < 0 ||
      !Array.isArray(value.pairs) || !value.pairs.length || value.pairs.length > 64 || !object(value.fences)) throw new Error("Invalid pair approval");
  const pairs: string[] = [], machines = new Set<string>(), edges = new Set<string>();
  for (const raw of value.pairs) {
    if (!object(raw) || !identifier(raw.pairId) || !identifier(raw.edgeEpoch) || !object(raw.source) || !object(raw.target) || !object(raw.connector) ||
        !isMachineId(raw.source.machineId) || !isMachineId(raw.target.machineId) || raw.source.machineId >= raw.target.machineId ||
        raw.source.machineId === machineId || raw.target.machineId === machineId ||
        !text(raw.source.alias, 255) || raw.source.alias.trim() !== raw.source.alias || !text(raw.target.alias, 255) || raw.target.alias.trim() !== raw.target.alias ||
        !identifier(raw.connector.tunnelId) || !identifier(raw.connector.session) || !Number.isSafeInteger(raw.connector.remotePort) ||
        Number(raw.connector.remotePort) < 1 || Number(raw.connector.remotePort) > 65535) throw new Error("Invalid approved pair");
    const edge = `${raw.source.machineId}/${raw.target.machineId}`;
    if (pairs.includes(raw.pairId) || edges.has(edge)) throw new Error("Duplicate approved pair");
    pairs.push(raw.pairId); edges.add(edge); machines.add(raw.source.machineId); machines.add(raw.target.machineId);
  }
  if (Object.keys(value.fences).length !== pairs.length || pairs.some(id => !Object.hasOwn(value.fences as object, id) ||
      !((value.fences as Record<string, unknown>)[id] === null || identifier((value.fences as Record<string, unknown>)[id]))))
    throw new Error("Invalid approval fences");
  return { graph: value.graphDigest, pairs, machines: [...machines], shape: JSON.stringify(value.pairs) };
}
function enrollmentFinding(operation: EnrollmentOperation, actions: readonly EnrollmentAction[]): "ready" | "blocked" {
  if (!identifier(operation.operation_id) || !isMachineId(operation.machine_id) || operation.expected_epoch !== null || !digest(operation.digest) ||
      !(operation.result_json === null || typeof operation.result_json === "string")) throw new Error("Invalid enrollment operation");
  let approval: ReturnType<typeof pairApproval> | undefined, done: string | null = null;
  const cancelled = new Set<string>(), effects = new Set<string>();
  for (const action of actions) {
    if (!Number.isSafeInteger(action.seq) || Number(action.seq) < 1 || typeof action.action !== "string") throw new Error("Invalid enrollment action");
    const result = parseJson(action.result_json);
    if (done !== null) throw new Error("Action after enrollment completion");
    if (action.action === "intercom-peer-consent") {
      const next = pairApproval(result, operation.machine_id);
      if (approval && (approval.graph !== next.graph || approval.shape !== next.shape)) throw new Error("Conflicting pair approvals");
      const expected = createHash("sha256").update(JSON.stringify({ args: { graphDigest: next.graph }, expectedEpoch: null,
        kind: "intercom-enrollment", machineId: operation.machine_id })).digest("hex");
      if (operation.digest !== expected) throw new Error("Mismatched pair approval");
      approval = next;
      continue;
    }
    if (action.action === "done") { done = action.result_json as string; continue; }
    if (!approval) throw new Error("Enrollment effect without approval");
    if (action.action === "intercom-core" || action.action === "intercom-outage") {
      if (!isMachineId(result.machineId) || !approval.machines.includes(result.machineId) ||
          (action.action === "intercom-core" ? !text(result.coreId, 4096) : typeof result.down !== "boolean")) throw new Error("Invalid pair machine evidence");
      continue;
    }
    if (!identifier(result.pairId) || !approval.pairs.includes(result.pairId)) throw new Error("Invalid pair action");
    if (action.action === "intercom-enrollment-cancelled") {
      if (result.graphDigest !== approval.graph) throw new Error("Mismatched pair cancellation");
      cancelled.add(result.pairId);
    } else if (action.action === "intercom-setup") {
      if (typeof result.stage !== "string" || !["registered", "connector", "key", "known-host", "authorized", "fence-approved", "machine", "published", "verified"].includes(result.stage))
        throw new Error("Invalid pair setup");
      if (result.stage !== "registered") effects.add(result.pairId);
    } else if (action.action === "intercom-ssh-host") {
      effects.add(result.pairId); // Binding can have succeeded after the SSH observation was recorded.
    } else if (action.action === "intercom-publication") {
      const failure = result.publication === null ? null : parsePublicationFailure(result.publication);
      if (result.publication !== null && !failure) throw new Error("Invalid pair publication");
      if (failure) effects.add(result.pairId);
    } else throw new Error("Unknown enrollment action");
  }
  if ((operation.result_json === null) !== (done === null) || done !== null && done !== operation.result_json) throw new Error("Inconsistent enrollment receipt");
  if (!approval) {
    if (done !== null && parseJson(done).cancelled !== true) throw new Error("Unapproved enrollment receipt");
    return "ready";
  }
  if ([...cancelled].some(id => effects.has(id))) throw new Error("Cancellation with pair effects");
  if (done !== null) {
    const result = parseJson(done), value = result.value;
    if (result.code !== 0 || result.reason !== "intercom-enrolled" || result.operationId !== operation.operation_id ||
        result.home !== null || result.epoch !== null || result.repairCommand !== null || !object(value) || !Array.isArray(value.pairs) ||
        value.pairs.length !== approval.pairs.length || new Set(value.pairs).size !== approval.pairs.length ||
        value.pairs.some(id => typeof id !== "string" || !approval!.pairs.includes(id)) || cancelled.size) throw new Error("Invalid enrollment receipt");
    return "ready";
  }
  return approval.pairs.every(id => cancelled.has(id)) ? "ready" : "blocked";
}

const operationsSql = "FROM roam_operations WHERE kind='intercom-enrollment' ORDER BY operation_id";
const actionsSql = "WHERE operation_id=? ORDER BY seq";
const operationColumns = ["operation_id", "machine_id", "expected_epoch", "digest", "result_json"];
const actionColumns = ["seq", "action", "result_json"];
type JournalProbe = { limits: JournalProbeLimits; checkTime: () => void };

/** In the bootstrap transaction, bound the projection before decoding any payload. */
function boundedEnrollmentProjection(db: EvidenceDatabase, { limits, checkTime }: JournalProbe) {
  checkTime();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('roam_operations','roam_operation_actions')").all().length !== 2)
    throw new Error("Invalid journal layout");
  // N has an operation ID index, but no index on kind. Cap work on that scan
  // separately from the selected enrollment rows. No unrelated payloads are read.
  if (db.prepare("SELECT 1 FROM roam_operations LIMIT 1 OFFSET 131072").get()) throw new Error("Journal scan limit");
  let bytesRemaining = limits.decodedBytes, actionsRemaining = limits.actions;
  function rows<T>(from: string, columns: readonly string[], limit: number, ...args: string[]): T[] {
    checkTime();
    const sizes = db.prepare(`SELECT ${textBytesSql(columns)} AS bytes ${from} LIMIT ?`).all(...args, limit + 1) as { bytes: number }[];
    if (sizes.length > limit) throw new Error("Journal row limit");
    for (const { bytes } of sizes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > bytesRemaining) throw new Error("Journal evidence byte limit");
      bytesRemaining -= bytes;
    }
    checkTime();
    return sizes.length ? db.prepare(`SELECT ${columns} ${from} LIMIT ?`).all(...args, sizes.length) as T[] : [];
  }
  return {
    operations: () => rows<EnrollmentOperation>(operationsSql, operationColumns, limits.operations),
    actions: (id: string) => {
      const actions = rows<EnrollmentAction>(`FROM roam_operation_actions INDEXED BY roam_operation_actions_id ${actionsSql}`,
        actionColumns, actionsRemaining, id);
      actionsRemaining -= actions.length;
      return actions;
    },
  };
}

/** Classify the caller's one SQLite view of enrollment operations and actions. */
export function inspectLegacyPairJournal(db: EvidenceDatabase, probe?: JournalProbe): LegacyPairObservation {
  const hash = createHash("sha256"), findings: string[] = [], unknown: string[] = [];
  const read = probe ? boundedEnrollmentProjection(db, probe) : {
    operations: () => db.prepare(`SELECT ${operationColumns} ${operationsSql} LIMIT 257`).all() as EnrollmentOperation[],
    actions: (id: string) => db.prepare(`SELECT ${actionColumns} FROM roam_operation_actions ${actionsSql} LIMIT 2049`).all(id) as EnrollmentAction[],
  };
  const operations = read.operations();
  if (operations.length > 256) unknown.push("legacy intercom enrollment inventory exceeds limit");
  for (const operation of operations.slice(0, 256)) {
    const id = safeId(operation.operation_id), label = `legacy intercom enrollment operation ${id}`;
    try {
      if (!identifier(operation.operation_id)) throw new Error("Invalid enrollment operation");
      const actions = read.actions(operation.operation_id);
      if (actions.length > 2048) throw new Error("Enrollment action limit");
      hash.update(JSON.stringify([operation, actions])).update("\n");
      if (enrollmentFinding(operation, actions) === "blocked") findings.push(label);
    } catch (error) {
      if (probe) throw error;
      unknown.push(`${label} unavailable`);
    }
  }
  const inventory: LegacyUpgradeInventory = unknown.length ? { status: "legacy-upgrade-unverified", findings: [...unknown, ...findings] }
    : findings.length ? { status: "legacy-upgrade-blocked", findings } : { status: "legacy-upgrade-ready", findings: [] };
  return { inventory, fingerprint: hash.update(JSON.stringify(inventory)).digest("hex") };
}
