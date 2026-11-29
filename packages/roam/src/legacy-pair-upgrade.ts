import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { Db } from "@spider/db-core";
import { parsePublicationFailure } from "./intercom-publication";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import type { LegacyUpgradeInventory } from "./legacy-upgrade";
import { isMachineId } from "./machine-id";
import { readLocalIdentity } from "./runtime";

const LEGACY_JOURNAL_MAX_BYTES = 64 * 1024 * 1024;

const stamp = (stat: BigIntStats): string =>
  [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

class EvidenceChanged extends Error {
  readonly code = "legacy-evidence-changed";
  constructor() { super("Evidence changed during inspection"); }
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

/** Pin and recheck all ancestors around path-based reads; never create or repair them. */
function withPinnedLegacyDirectory<T>(file: string, expected: BigIntStats, observe: () => T): T {
  const root = parse(file).root, parts = file.slice(root.length).split(sep).filter(Boolean);
  if (parts.length > 128) throw new Error("Evidence ancestor limit");
  const anchors: Array<{ path: string; fd: number; info: BigIntStats }> = [];
  try {
    let current = root;
    for (const part of ["", ...parts]) {
      if (part) current = join(current, part);
      const info = lstatSync(current, { bigint: true });
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(current) !== current) throw new Error("Unsafe evidence ancestor");
      const fd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      anchors.push({ path: current, fd, info });
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(info)) throw new EvidenceChanged();
    }
    if (stamp(anchors[anchors.length - 1].info) !== stamp(expected)) throw new EvidenceChanged();
    const verify = () => {
      for (const anchor of anchors) if (stamp(fstatSync(anchor.fd, { bigint: true })) !== stamp(anchor.info) ||
          stamp(lstatSync(anchor.path, { bigint: true })) !== stamp(anchor.info) || realpathSync(anchor.path) !== anchor.path)
        throw new EvidenceChanged();
    };
    if (process.platform === "linux") {
      // Linux can coalesce timestamps within one tick; age the initial stamps
      // before observing so a swap-and-restore cannot retain the same tick.
      const newest = anchors.reduce((latest, { info }) => [latest, info.mtimeNs, info.ctimeNs].reduce((a, b) => a > b ? a : b), 0n);
      const age = Number(BigInt(Date.now()) * 1_000_000n - newest) / 1_000_000;
      if (age < -1000) throw new Error("Evidence timestamp unavailable");
      if (age < 50) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, Math.ceil(50 - age))); verify(); }
    }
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
class MarkerObservation {
  private readonly hash = createHash("sha256");
  private readonly findings = new Set<string>();
  private readonly unknown = new Set<string>();
  private count = 0;

  private record(label: string, value: string): void { this.hash.update(label).update("\0").update(value).update("\n"); }
  private stat(file: string, label: string, contentStable = true): BigIntStats | null {
    try {
      const stat = lstatSync(file, { bigint: true });
      this.record(label, contentStable ? stamp(stat) : [stat.dev, stat.ino, stat.mode, stat.uid].join(":"));
      return stat;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.record(label, "absent");
      return null;
    }
  }
  private directory(file: string, label: string, privateMode: boolean, contentStable = true): BigIntStats | null {
    const stat = this.stat(file, label, contentStable);
    if (!stat) { verifyMissingLegacyDirectory(file); return null; }
    const mode = stat.mode & 0o7777n;
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || realpathSync(file) !== file ||
        process.platform !== "win32" && ((mode & 0o500n) !== 0o500n || (mode & 0o022n) !== 0n || privateMode && (mode & 0o077n) !== 0n)) {
      throw new Error("Unsafe evidence directory");
    }
    return stat;
  }
  private scan(file: string, label: string, privateMode: boolean, pairRoot: boolean, depth = 0, pairNamespace = pairRoot): void {
    if (depth > 8) throw new Error("Evidence nesting limit");
    const before = this.directory(file, label, privateMode);
    if (!before) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(fstatSync(fd, { bigint: true })) !== stamp(before)) throw new Error("Evidence directory changed");
      const queue = pairRoot ? this.stat(join(file, "queue.db"), `${label}/queue.db`) : null;
      if (queue && (!queue.isFile() || queue.isSymbolicLink() || !owned(queue) || queue.nlink !== 1n ||
          process.platform !== "win32" && (queue.mode & 0o022n) !== 0n)) throw new Error("Unsafe pair queue");
      if (queue) this.findings.add("legacy intercom pair state");
      const entries = opendirSync(file, { bufferSize: 1 }), names: string[] = [];
      try {
        let entry;
        while ((entry = entries.readSync()) !== null) {
          if (++this.count > 1024) throw new Error("Evidence entry limit");
          names.push(entry.name);
        }
      } finally { entries.closeSync(); }
      for (const name of names.sort()) {
        const child = join(file, name), childLabel = `${label}/${name}`, current = this.stat(child, childLabel);
        if (!current) throw new Error("Evidence entry disappeared");
        if (pairRoot && name === "queue.db" && (!queue || stamp(queue) !== stamp(current))) throw new Error("Pair queue changed");
        if (pairRoot && ["queue.db-wal", "queue.db-shm", "queue.db-journal"].includes(name) && !queue)
          this.unknown.add("legacy intercom queue sidecar without queue");
        this.findings.add(pairNamespace ? "legacy intercom pair state" : "legacy intercom route ledger");
        if (current.isSymbolicLink() || !owned(current) || process.platform !== "win32" && (current.mode & 0o022n) !== 0n ||
            !(current.isDirectory() || current.isFile() || current.isSocket()) || current.isFile() && current.nlink !== 1n)
          throw new Error("Unsafe evidence entry");
        if (current.isDirectory()) this.scan(child, childLabel, privateMode, false, depth + 1, pairNamespace);
      }
      const after = this.stat(file, `${label}/after`);
      if (!after || stamp(after) !== stamp(before) || stamp(fstatSync(fd, { bigint: true })) !== stamp(before))
        throw new Error("Evidence directory changed");
    } finally { closeSync(fd); }
  }
  root(root: string): void {
    if (!isAbsolute(root) || resolve(root) !== root) { this.unknown.add("legacy intercom root unavailable"); return; }
    try {
      const rootBefore = this.directory(root, "root", false, false);
      if (!rootBefore) return;
      withPinnedLegacyDirectory(root, rootBefore, () => {
        const roam = join(root, "roam"), roamBefore = this.directory(roam, "roam", true, false);
        if (roamBefore) withPinnedLegacyDirectory(roam, roamBefore, () => {
          const configFile = join(roam, "config.json"), before = this.stat(configFile, "config");
          if (before) {
            if (!before.isFile() || before.isSymbolicLink() || !owned(before) || before.nlink !== 1n || before.size > 1_048_576n ||
                process.platform !== "win32" && (before.mode & 0o7777n) !== 0o600n) throw new Error("Unsafe roaming configuration");
            const config = readLocalIdentity(root), after = this.stat(configFile, "config/after");
            if (!after || stamp(after) !== stamp(before)) throw new Error("Roaming configuration changed");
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
        });
      });
    } catch { this.unknown.add("legacy intercom paths or configuration unavailable"); }
    this.routeLedger(root);
  }
  routeLedger(parent: string): void {
    try {
      if (!isAbsolute(parent) || resolve(parent) !== parent) throw new Error("Unsafe route root");
      const before = this.directory(parent, "route-root", false, false);
      if (!before) return;
      withPinnedLegacyDirectory(parent, before, () => this.scan(join(parent, "intercom-routes"), "intercom-routes", false, false));
    } catch { this.unknown.add("legacy intercom route ledger unavailable"); }
  }
  journal(root: string): Db | undefined {
    if (!isAbsolute(root) || resolve(root) !== root) throw new Error("Unsafe journal root");
    const opened: { snapshot?: Db } = {};
    try {
      const rootBefore = this.directory(root, "journal-root", false, false);
      if (!rootBefore) return undefined;
      withPinnedLegacyDirectory(root, rootBefore, () => {
        const roam = join(root, "roam"), roamBefore = this.directory(roam, "journal-directory", true, false);
        if (!roamBefore) return;
        withPinnedLegacyDirectory(roam, roamBefore, () => {
          const file = join(roam, "journal.db"), suffixes = ["", "-wal", "-shm", "-journal"];
          const before = suffixes.map(suffix => this.stat(file + suffix, `journal${suffix}`));
          for (const info of before) if (info && (!info.isFile() || info.isSymbolicLink() || !owned(info) || info.nlink !== 1n ||
              info.size > BigInt(LEGACY_JOURNAL_MAX_BYTES) || process.platform !== "win32" && (info.mode & 0o7777n) !== 0o600n))
            throw new Error("Unsafe journal evidence");
          if (before[3] || !before[0] && before.slice(1).some(Boolean) ||
              (before[0]?.size ?? 0n) + (before[1]?.size ?? 0n) > BigInt(LEGACY_JOURNAL_MAX_BYTES)) throw new Error("Unverifiable journal evidence");
          if (!before[0]) return;
          opened.snapshot = openDiagnosticSnapshot(file);
          if (!opened.snapshot) throw new Error("Journal disappeared");
          for (let index = 0; index < suffixes.length; index++) {
            const previous = before[index], after = this.stat(file + suffixes[index], `journal${suffixes[index]}/after`);
            if ((previous === null) !== (after === null) || previous && after && stamp(previous) !== stamp(after))
              throw new EvidenceChanged();
          }
        });
      });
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
    return { inventory, fingerprint: this.hash.update(JSON.stringify(inventory)).digest("hex") };
  }
}

/** Inspect only ownership, type, presence, and the old config. Never open the pair queue. */
export function inspectLegacyPairUpgrade(root: string): LegacyPairObservation {
  const observation = new MarkerObservation();
  observation.root(root);
  return observation.result();
}

/** Inspect the shared journal without following or modifying its source paths. */
export function openLegacyJournalSnapshot(root: string): Db | undefined {
  return new MarkerObservation().journal(root);
}

/** Old local route ledgers sit beside global, project, repository, and replica stores. */
export function inspectLegacyPairRouteLedger(storeFile: string): LegacyPairObservation {
  const observation = new MarkerObservation();
  observation.routeLedger(dirname(storeFile));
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

/** Classify exact enrollment operations from the caller's existing private journal snapshot. */
export function inspectLegacyPairJournal(db: Db): LegacyPairObservation {
  const hash = createHash("sha256"), findings: string[] = [], unknown: string[] = [];
  const operations = db.prepare("SELECT operation_id,machine_id,expected_epoch,digest,result_json FROM roam_operations WHERE kind='intercom-enrollment' ORDER BY operation_id LIMIT 257").all() as EnrollmentOperation[];
  if (operations.length > 256) unknown.push("legacy intercom enrollment inventory exceeds limit");
  for (const operation of operations.slice(0, 256)) {
    const id = safeId(operation.operation_id), label = `legacy intercom enrollment operation ${id}`;
    try {
      const actions = db.prepare("SELECT seq,action,result_json FROM roam_operation_actions WHERE operation_id=? ORDER BY seq LIMIT 2049").all(operation.operation_id) as EnrollmentAction[];
      if (actions.length > 2048) throw new Error("Enrollment action limit");
      hash.update(JSON.stringify([operation, actions])).update("\n");
      if (enrollmentFinding(operation, actions) === "blocked") findings.push(label);
    } catch { unknown.push(`${label} unavailable`); }
  }
  const inventory: LegacyUpgradeInventory = unknown.length ? { status: "legacy-upgrade-unverified", findings: [...unknown, ...findings] }
    : findings.length ? { status: "legacy-upgrade-blocked", findings } : { status: "legacy-upgrade-ready", findings: [] };
  return { inventory, fingerprint: hash.update(JSON.stringify(inventory)).digest("hex") };
}
