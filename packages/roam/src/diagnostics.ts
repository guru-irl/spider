import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { hostingWarningDiagnostic, readHostingWarnings, validHostingWarnings } from "./hosting-warning";
import { parseSourceCleanup } from "./move";
import { verifiedHistoricalProvision } from "./journal";
import { SCHEMA_VERSION, validateRoamLayout, type Db } from "@spider/db-core";
import type { Home, Scope } from "@spider/db-core/roam/types";
import { localEntries, readLocal } from "@spider/db-core/roam/local-state";
import type { PresenceBuild, PresenceRecord } from "@spider/herdr/sessions/presence";
import { parseBuildId } from "../../../scripts/build-id.mjs";
import type { ProcessProbe } from "@spider/herdr/sessions/lease";
import type { Diagnostic, Peer, RoamConfig, SessionRowFleetMember, SessionRowFleetParticipant,
  SessionRowFleetProcessIdentity, SessionRowFleetRound, SessionRowReleaseDigest } from "./contracts";
import { isSessionRowFleetProcessIdentity, parseSessionRowFleetManifest, parseSessionRowFleetMember,
  SESSION_ROW_FLEET_PROCESS_LIMIT, SESSION_ROW_RELEASE_CONTROL_BYTES, sessionRowReleaseDigest } from "./session-row-activation";

export const LEGACY_MOVE_UPGRADE_ADVICE = "See the pre-cut release procedure in docs/guide/roaming-upgrade.md#settle-old-work-only-after-approval.";

export interface DiagnosticStore {
  key: string; scope: Scope; db: Db;
  /** The project catalog lists this file, but no roaming link or map selects it. */
  registrationOnly?: boolean;
}
export interface DiagnosticMachine { machineId: string; label: string; peer: Peer | null }
type ConsumerMachine = DiagnosticMachine & { role: RoamConfig["role"] };
export interface UsageWorker { pid: number; processIdentity: string | null; serverBuild: string | null }
export interface LoadedConsumer { machine: string; kind: "pi" | "usage"; pid: number; build: string; roamSchema: number | null }
export interface DiagnosticPorts {
  targetBuild: PresenceBuild | null;
  listPresence(machine: DiagnosticMachine): Promise<readonly PresenceRecord[]>;
  probeProcess(machine: DiagnosticMachine, pid: number): Promise<ProcessProbe>;
  usageWorker(machine: DiagnosticMachine): Promise<UsageWorker | null>;
  probeUsage(machine: DiagnosticMachine, pid: number): Promise<ProcessProbe>;
  bundledSqlite(machine: DiagnosticMachine): Promise<string>;
  sqliteCli(machine: DiagnosticMachine): Promise<string | null>;
  listExecutables(machine: DiagnosticMachine): Promise<readonly { label: string; file: string }[]>;
  executable(machine: DiagnosticMachine, file: string): Promise<boolean>;
  stores(): Promise<readonly DiagnosticStore[]>;
}

function safeText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 512);
}

/** Inspect the stored trigger definitions without recording or repairing drift. */
export function inspectStore(store: DiagnosticStore, enabled: boolean): Diagnostic[] {
  const { db, scope } = store;
  const label = safeText(store.key);
  const severity = enabled ? "block" : "warning";
  const version = Number(db.pragma("user_version"));
  if (version !== SCHEMA_VERSION) return [{ severity: version > SCHEMA_VERSION ? "block" : store.registrationOnly ? "warning" : severity,
    reason: `${label}: core schema ${version} is ${version > SCHEMA_VERSION ? "newer than" : "older than"} this build's schema ${SCHEMA_VERSION}.`, repairCommand: null }];
  const meta = db.prepare("SELECT capture_enabled, roamable, problem FROM roam_meta WHERE id = 1").get() as
    { capture_enabled: number; roamable: number; problem: string | null };
  const layout = validateRoamLayout(db, scope, "inspect");
  const result: Diagnostic[] = [];
  if (meta.roamable !== 1) {
    const duplicate = /^Duplicate todo sequence for row IDs ([0-9,]+)(?:;|$)/.exec(meta.problem ?? "");
    const why = duplicate ? `Duplicate todo sequence for row IDs ${duplicate[1]}`
      : /^replica identity requires review(?:;|$)/i.test(meta.problem ?? "") ? "replica identity requires review"
      : /^Roaming trigger layout drift:/.test(meta.problem ?? "") ? "capture trigger layout drift"
      : meta.problem ? "the recorded store problem needs private review" : "no reason was recorded";
    result.push({ severity, reason: `${enabled ? "Store" : "Information: store"} ${label} is not roamable: ${why}${enabled ? "" : " (roaming is disabled)"}.`, repairCommand: null });
  }
  if (layout.triggerDrift.length) {
    const names = layout.triggerDrift.map(name => name.length <= 128 && /^[a-zA-Z0-9_]+$/.test(name) ? name : "[invalid name]").join(", ");
    result.push({ severity, reason: `${label}: Roaming trigger layout drift: ${names}; capture ${meta.capture_enabled === 0 ? "disabled" : "unsafe (still enabled; doctor did not change it)"}`,
      repairCommand: null });
  } else if (layout.diagnostic && meta.roamable === 1) {
    result.push({ severity, reason: `${label}: roaming capture is unsafe; inspect the stored problem.`, repairCommand: null });
  }
  if (scope === "worktree") {
    const late = db.prepare(`SELECT c.writer_session, c.writer_epoch, c.seq FROM roam_changes c
      JOIN roam_sessions s ON s.session_id = c.writer_session
      JOIN roam_meta m ON m.id = 1
      WHERE s.state IN ('frozen','retired') AND s.freeze_seq IS NOT NULL AND c.seq > s.freeze_seq
        AND c.origin_machine = m.machine_id AND c.origin_stream = m.stream_id AND c.writer_epoch IS NOT NULL
      ORDER BY c.seq`).all() as { writer_session: string; writer_epoch: number; seq: number }[];
    for (const row of late) result.push({ severity: "block", reason: `${label}: late local writer for session ${safeText(row.writer_session)} at epoch ${row.writer_epoch} after the freeze barrier at sequence ${row.seq}.`,
      repairCommand: null, writerEpoch: row.writer_epoch });
  } else {
    const table = scope === "global" ? "global_memory" : "memory";
    const memories = db.prepare(`SELECT uuid, content FROM ${table} WHERE machine_id IS NULL AND status = 'active'`).all() as { uuid: string; content: string }[];
    const localPath = /(?:^|[\s"'(`])(?:\/(?:home|Users|opt|var|mnt)\/|~\/|[a-zA-Z]:[\\/])/;
    for (const row of memories) if (localPath.test(row.content)) result.push({ severity: "warning",
      reason: `${label}: memory ${safeText(row.uuid)} may be machine-specific; review its tag before enabling roaming.`, repairCommand: null });
  }
  return result;
}

function localMachine(config: RoamConfig): ConsumerMachine {
  return { machineId: config.machineId, label: "local machine", peer: null, role: config.role };
}
function enrolledMachines(config: RoamConfig): ConsumerMachine[] {
  return [localMachine(config), ...config.peers.map((peer): ConsumerMachine => ({
    machineId: peer.machineId, label: peer.alias, peer, role: peer.machineId === config.hubMachineId ? "hub" : "box",
  }))];
}
function knownBuild(build: PresenceBuild | null | undefined): build is PresenceBuild {
  if (!build || typeof build.sha !== "string" || typeof build.builtAt !== "string" || typeof build.version !== "string" ||
      typeof build.dirty !== "boolean" || build.sha.length > 40 || build.builtAt.length > 24 || build.version.length > 100) return false;
  const parsed = parseBuildId(`SPIDER_BUILD_ID=${build.sha}${build.dirty ? "-dirty" : ""}@${build.builtAt} v${build.version}`);
  return !!parsed && parsed.sha !== "unknown" && parsed.sha === build.sha && parsed.builtAt === build.builtAt &&
    parsed.version === build.version && parsed.dirty === build.dirty;
}
function sameBuild(actual: PresenceBuild | undefined, target: PresenceBuild): boolean {
  return knownBuild(actual) && actual.sha === target.sha && actual.builtAt === target.builtAt &&
    actual.version === target.version && actual.dirty === target.dirty;
}
function buildLabel(build: PresenceBuild | undefined): string {
  if (!knownBuild(build)) return "unmarked";
  return `${build.sha}${build.dirty ? "-dirty" : ""}@${build.builtAt} v${build.version}`;
}
function usageBuildLabel(value: string | null): string {
  if (typeof value !== "string" || value.length > 100) return "unmarked";
  const parsed = parseBuildId(`SPIDER_BUILD_ID=${value} v0.0.0`);
  return parsed && parsed.sha !== "unknown" && !parsed.dirty && `${parsed.sha}@${parsed.builtAt}` === value ? value : "unmarked";
}
function verifiedProbe(value: unknown): ProcessProbe {
  if (!value || typeof value !== "object") return { kind: "unknown" };
  const probe = value as { kind?: unknown; startIdentity?: unknown };
  if (probe.kind === "absent") return { kind: "absent" };
  if (probe.kind === "live" && typeof probe.startIdentity === "string" && probe.startIdentity.trim()) {
    return { kind: "live", startIdentity: probe.startIdentity };
  }
  return { kind: "unknown" };
}
function sqliteAtLeast(value: string | null, minor: number): boolean {
  if (typeof value !== "string") return false;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(value.trim());
  if (!match) return false;
  const [major, versionMinor, patch] = match.slice(1).map(Number);
  return [major, versionMinor, patch].every(Number.isSafeInteger) && (major > 3 || major === 3 && versionMinor >= minor);
}

async function inspectMachine(machine: ConsumerMachine, ports: DiagnosticPorts, requireCapture: boolean, consumers?: LoadedConsumer[]): Promise<Diagnostic[]> {
  const found: Diagnostic[] = [];
  const issue = (reason: string, repairCommand: string | null = null) => found.push({
    reason: `${machine.label}: ${reason}`, severity: requireCapture ? "block" : "warning", repairCommand,
  });
  const target = ports.targetBuild;
  const verifyRelease = "Verify the active Spider release before restarting.";
  const verifiedTarget = knownBuild(target) && !target.dirty;
  const box = machine.role === "box";
  const reloadCommand = box ? null : "/reload";
  if (!verifiedTarget) issue(`Cannot verify the target release build. ${box ? verifyRelease : "Reload after installing a release."}`, reloadCommand);
  let records: readonly PresenceRecord[] | undefined;
  try {
    records = await ports.listPresence(machine);
    if (!Array.isArray(records)) throw new Error("invalid presence");
  } catch { issue("Cannot read the process presence inventory. Run spider roam doctor.", "spider roam doctor"); }
  for (const record of records ?? []) {
    if (!record || typeof record !== "object") { issue("Cannot verify a process presence record. Run spider roam doctor.", "spider roam doctor"); continue; }
    if (record.kind === "child") continue;
    if (record.kind !== "top-level" || !Number.isSafeInteger(record.pid) || record.pid <= 0 || typeof record.startIdentity !== "string" || !record.startIdentity.trim()) {
      issue("Cannot verify a process presence record. Run spider roam doctor.", "spider roam doctor");
      continue;
    }
    let current: ProcessProbe;
    try { current = verifiedProbe(await ports.probeProcess(machine, record.pid)); }
    catch { current = { kind: "unknown" }; }
    if (current.kind === "absent" || current.kind === "live" && current.startIdentity !== record.startIdentity) continue;
    if (current.kind !== "live") { issue(`PID ${record.pid} has uncertain liveness. Run spider roam doctor.`, "spider roam doctor"); continue; }
    const schema = record.capabilities?.roamSchema;
    consumers?.push({ machine: machine.label, kind: "pi", pid: record.pid, build: buildLabel(record.build),
      roamSchema: typeof schema === "number" && Number.isSafeInteger(schema) ? schema : null });
    if (!knownBuild(target) || !sameBuild(record.build, target) || schema !== SCHEMA_VERSION) {
      const advice = box ? verifiedTarget ? "Restart Pi to load the active Spider release." : verifyRelease : "Reload it.";
      issue(`PID ${record.pid} loaded build ${buildLabel(record.build)} without the required release or roaming schema ${SCHEMA_VERSION}. ${advice}`, reloadCommand);
    }
  }
  try {
    const worker = await ports.usageWorker(machine);
    if (worker) {
      if (!Number.isSafeInteger(worker.pid) || worker.pid <= 0) throw new Error("invalid worker");
      let current: ProcessProbe;
      try { current = verifiedProbe(await ports.probeUsage(machine, worker.pid)); }
      catch { current = { kind: "unknown" }; }
      if (current.kind === "unknown" || current.kind === "live" && (typeof worker.processIdentity !== "string" || !worker.processIdentity.trim())) {
        const advice = box ? "Verify the usage dashboard process before restarting." : "Reload it.";
        issue(`Usage worker PID ${worker.pid} has uncertain identity. ${advice}`, reloadCommand);
      } else if (current.kind === "live" && current.startIdentity === worker.processIdentity) {
        consumers?.push({ machine: machine.label, kind: "usage", pid: worker.pid,
          build: usageBuildLabel(worker.serverBuild), roamSchema: null });
        if (!knownBuild(target) || worker.serverBuild !== `${target.sha}@${target.builtAt}`) {
          const advice = box ? verifiedTarget ? "Restart the usage dashboard process to load the active Spider release." : verifyRelease : "Reload it.";
          issue(`Usage worker PID ${worker.pid} has an older or unmarked build. ${advice}`, reloadCommand);
        }
      }
    }
  } catch { issue("Cannot inspect the usage worker. Run spider roam doctor.", "spider roam doctor"); }
  let bundled: string | null = null;
  try { bundled = await ports.bundledSqlite(machine); } catch { /* Unavailable is incompatible. */ }
  if (!sqliteAtLeast(bundled, 42)) issue("Bundled SQLite must be at least 3.42 for roaming capture.");
  try {
    for (const executable of await ports.listExecutables(machine)) {
      let exists = false;
      try { exists = await ports.executable(machine, executable.file); } catch { /* An unknown path is not verified. */ }
      if (!exists) issue(`${executable.label} executable is missing or inaccessible.`);
    }
  } catch { issue("Cannot inspect service executable paths."); }
  return found;
}

export function localCaptureRequired(config: Pick<RoamConfig, "enabled" | "role">): boolean {
  return config.role === "box" || config.enabled;
}

/** Report local compatibility and store health without repairing any data. */
export async function doctorLocal(config: RoamConfig, ports: DiagnosticPorts, consumers?: LoadedConsumer[]): Promise<readonly Diagnostic[]> {
  const required = localCaptureRequired(config);
  const diagnostics = await inspectMachine(localMachine(config), ports, required, consumers);
  let stores: readonly DiagnosticStore[];
  try { stores = await ports.stores(); }
  catch { return [...diagnostics, { severity: required ? "block" : "warning", reason: "Cannot inspect the local store inventory.", repairCommand: null }]; }
  for (const store of stores) {
    try { diagnostics.push(...inspectStore(store, required)); }
    catch { diagnostics.push({ severity: required ? "block" : "warning", reason: `${safeText(store.key)}: cannot inspect the store layout.`, repairCommand: null }); }
  }
  return diagnostics;
}

export interface PeerObservation {
  machineId: string; observedAt: number; connected: boolean | null; lastSyncAt: number | null;
  cursors: readonly { storeKey: string; stream: string; through: number }[]; failure?: string | null;
}
export interface StatusPorts {
  globalDb: Db | null; stores: readonly DiagnosticStore[]; journalDb: Db | null;
  now: number; observations: readonly PeerObservation[]; inventoryComplete?: boolean; journalAvailable?: boolean;
}
export interface RoamStatus {
  enabled: boolean; cached: true; available: boolean; complete: boolean; homes: Home[]; homeConflicts: string[];
  sessions: readonly import("./relocate/session-stop-types").SessionStatus[];
  conversationFeeds: readonly import("./conversation-feed-status").ConversationCoverage[];
  stores: Array<{ key: string; stream: string; head: number; changes: number; logBytes: number | null; versionBytes: number | null; tombstones: number;
    cursors: Array<{ machineId: string; stream: string; through: number }> }>;
  peers: Array<{ machineId: string; alias: string; connected: boolean | null; lastSyncAt: number | null;
    observationAgeMs: number | null; backlog: number | null; failure: string | null }>;
  warnings: Array<{ machineId: string; kind: string }>;
  suspensions: Array<{ machineId: string; sessionId: string; epoch: number }>;
  incompleteOperations: Array<{ id: string; machineId: string; kind: string; expectedEpoch: number | null }> | null;
  sourceCleanups: Array<{ sessionId: string; sourceMachine: string; sourceCleanup: Extract<import('./contracts').SourceCleanup, { status: 'pending' }> }> | null;
  diagnostics: Diagnostic[];
}

/** Read cached observations and committed rows. Unknown peer positions stay unknown. */
export function readStatus(config: RoamConfig, ports: StatusPorts): RoamStatus {
  const homeRows = ports.globalDb ? ports.globalDb.prepare("SELECT session_id,machine_id,epoch,move_id,updated_at FROM session_homes ORDER BY session_id").all() as
    { session_id: string; machine_id: string; epoch: number; move_id: string | null; updated_at: number }[] : [];
  const homes = homeRows.filter(row => row.machine_id !== "")
    .map(row => ({ sessionId: row.session_id, machineId: row.machine_id, epoch: row.epoch, moveId: row.move_id, updatedAt: row.updated_at }));
  const homeConflicts = homeRows.filter(row => row.machine_id === "").map(row => row.session_id);
  const stores = ports.stores.map(store => {
    const meta = store.db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").get() as { stream_id: string };
    const log = store.db.prepare("SELECT count(*) AS changes,coalesce(max(seq),0) AS head FROM roam_changes").get() as { changes: number; head: number };
    let logBytes: number | null = null, versionBytes: number | null = null;
    try {
      logBytes = (store.db.prepare("SELECT coalesce(sum(pgsize),0) AS bytes FROM dbstat WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name='roam_changes')").get() as { bytes: number }).bytes;
      versionBytes = (store.db.prepare("SELECT coalesce(sum(pgsize),0) AS bytes FROM dbstat WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name='roam_versions')").get() as { bytes: number }).bytes;
    } catch { /* Some SQLite builds omit dbstat. */ }
    const tombstones = (store.db.prepare("SELECT count(*) AS count FROM roam_versions WHERE deleted=1").get() as { count: number }).count;
    const cursors = (store.db.prepare("SELECT peer_machine,peer_stream,last_seq FROM roam_cursors WHERE peer_machine != '' ORDER BY peer_machine,peer_stream").all() as
      { peer_machine: string; peer_stream: string; last_seq: number }[]).map(row => ({ machineId: row.peer_machine, stream: row.peer_stream, through: row.last_seq }));
    return { key: store.key, stream: meta.stream_id, head: log.head, changes: log.changes, logBytes, versionBytes, tombstones, cursors };
  });
  const warnings: RoamStatus["warnings"] = [], suspensions: RoamStatus["suspensions"] = [];
  const peers = config.peers.map(peer => {
    const state = ports.globalDb ? readLocal<{ unreachable: { clearing: boolean } | null; suspensions: Array<{ clearing: boolean; sessionId: string; epoch: number }> }>(ports.globalDb, "hub-peer", peer.machineId) : undefined;
    if (state?.unreachable && !state.unreachable.clearing) warnings.push({ machineId: peer.machineId, kind: "unreachable" });
    for (const alert of state?.suspensions ?? []) if (!alert.clearing) suspensions.push({ machineId: peer.machineId, sessionId: alert.sessionId, epoch: alert.epoch });
    const observation = ports.observations.find(row => row.machineId === peer.machineId);
    let backlog: number | null = observation && ports.inventoryComplete !== false ? 0 : null;
    if (observation && backlog !== null) for (const store of stores) {
      const cursor = observation.cursors.find(row => row.storeKey === store.key && row.stream === store.stream);
      if (!cursor || !Number.isSafeInteger(cursor.through) || cursor.through < 0 || cursor.through > store.head) { backlog = null; break; }
      backlog! += store.head - cursor.through;
    }
    const observationAgeMs = observation && Number.isSafeInteger(observation.observedAt) && observation.observedAt <= ports.now
      ? ports.now - observation.observedAt : null;
    return { machineId: peer.machineId, alias: peer.alias, connected: observation?.connected ?? null,
      lastSyncAt: observation?.lastSyncAt ?? null, observationAgeMs, backlog, failure: observation?.failure ?? null };
  });
  const diagnostics: Diagnostic[] = [];
  if (ports.globalDb) try {
    for (const warning of readHostingWarnings(ports.globalDb)) diagnostics.push(hostingWarningDiagnostic(warning.sessionId, warning));
    for (const peer of config.peers) {
      const warnings = readLocal<unknown>(ports.globalDb, "peer-hosting-warnings", peer.machineId);
      if (warnings === undefined) continue;
      if (!validHostingWarnings(warnings)) throw new Error("Invalid peer hosting warnings");
      for (const warning of warnings) {
        const diagnostic = hostingWarningDiagnostic(warning.sessionId, warning);
        diagnostics.push({ ...diagnostic, reason: `${peer.alias}: ${diagnostic.reason}` });
      }
    }
    if (localEntries(ports.globalDb, "catalog-diagnostic").length) diagnostics.push({ severity: "warning", reason: "Session catalog pending: invalid location stores.", repairCommand: null });
    for (const { key, value } of localEntries<{ reason?: unknown }>(ports.globalDb, "recovery-diagnostic")) {
      const reason = typeof value?.reason === "string" && /^[a-z][a-z0-9:-]{0,80}$/.test(value.reason) ? value.reason : "recovery-unavailable";
      const operation = /^[A-Za-z0-9._-]{1,256}$/.test(key) ? `${key}: ` : "";
      diagnostics.push({ severity: "warning", reason: `Move recovery pending: ${operation}${reason}. ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: null });
    }
  } catch { diagnostics.push({ severity: "warning", reason: `Move recovery diagnostics are unavailable. ${LEGACY_MOVE_UPGRADE_ADVICE}`, repairCommand: null }); }
  let sourceCleanups: RoamStatus['sourceCleanups'] = ports.journalAvailable === false ? null : [];
  let incompleteOperations: RoamStatus["incompleteOperations"] = ports.journalAvailable === false ? null : [];
  if (ports.journalDb) try {
    incompleteOperations = (ports.journalDb.prepare(
      "SELECT operation_id,machine_id,kind,expected_epoch FROM roam_operations WHERE result_json IS NULL ORDER BY operation_id",
    ).all() as { operation_id: string; machine_id: string; kind: string; expected_epoch: number | null }[])
      .filter(row => row.kind !== "provision-cli" || !verifiedHistoricalProvision(ports.journalDb!, row.operation_id))
      .map(row => ({ id: row.operation_id, machineId: row.machine_id, kind: row.kind, expectedEpoch: row.expected_epoch }));
  } catch { incompleteOperations = null; }
  if (ports.journalDb) try {
    const seen = new Set<string>();
    for (const item of ports.journalDb.prepare(`SELECT a.result_json FROM roam_operation_actions a JOIN roam_operations o ON o.operation_id=a.operation_id
      WHERE o.kind='move' AND o.result_json IS NULL AND a.action='move-source-cleanup-pending' ORDER BY a.seq DESC`).all() as { result_json: string }[]) {
      try {
        const row = JSON.parse(item.result_json), sourceCleanup = parseSourceCleanup(row.sourceCleanup);
        if (typeof row.sessionId !== 'string' || typeof row.sourceMachine !== 'string') throw new Error('Invalid source cleanup identity');
        if (sourceCleanup.status === 'pending' && !seen.has(row.sessionId)) {
          seen.add(row.sessionId); sourceCleanups?.push({ sessionId: row.sessionId, sourceMachine: row.sourceMachine, sourceCleanup });
        }
      } catch {
        if (!diagnostics.length) diagnostics.push({ severity: "warning", reason: "Source cleanup evidence is invalid.", repairCommand: null });
      }
    }
  } catch { sourceCleanups = null; }
  const available = ports.globalDb !== null;
  return { enabled: config.enabled, cached: true, available, complete: available && ports.inventoryComplete !== false && incompleteOperations !== null && sourceCleanups !== null && diagnostics.length === 0,
    homes, homeConflicts, sessions: [], conversationFeeds: [], stores, peers, warnings, suspensions, incompleteOperations, sourceCleanups, diagnostics };
}

type RegisteredKind = Extract<SessionRowFleetProcessIdentity["kind"], "top-level-pi" | "child" | "usage">;
type CensusRegistration = SessionRowFleetProcessIdentity & { kind: RegisteredKind; probe: ProcessProbe };
interface SessionRowConsumerCensus {
  complete: boolean;
  /** Digest of the independent process and holder enumeration, not the registration list. */
  digest: string;
  processes: readonly SessionRowFleetProcessIdentity[];
  holders: readonly SessionRowFleetProcessIdentity[];
  registrations: readonly CensusRegistration[];
}
export interface SessionRowFleetObservation {
  /** C5 member from verified install and loaded-artifact evidence. This is not an ordinary `observe consumers` reply. */
  member: unknown;
  /** Independently checked enrollment/Core route and current kernel boot identity. */
  routeDigest: string | null;
  routeGeneration: string | null;
  bootIdentity: string;
  census: SessionRowConsumerCensus;
  /** Synchronous invalidation check for known process, route, boot and admission changes. No IO to a peer. */
  isCurrent(): boolean;
}
export interface SessionRowFleetProbe {
  roundId: string;
  manifestDigest: SessionRowReleaseDigest;
  timeoutMs: number;
  maxBytes: number;
  signal: AbortSignal;
}
export interface SessionRowFleetPorts {
  mode: "session-row-release";
  manifest: unknown;
  /** From private controller admission, never from the operation asserting it. */
  approvedManifestDigest: string;
  now(): number;
  readConfig(): RoamConfig;
  observe(machine: DiagnosticMachine, probe: SessionRowFleetProbe): Promise<(SessionRowFleetObservation & { peer: Peer | null }) | null>;
}
export interface SessionRowFleetProof {
  readonly round: SessionRowFleetRound;
  assertCurrent(): void;
  peer(machineId: string): Peer;
}
export class SessionRowFleetHeld extends Error {
  readonly code = "unsupported-consumer";
  constructor(check: string, machineId?: string) {
    super(`unsupported-consumer: ${check}${machineId ? ` (${machineId})` : ""}`);
  }
}

function registeredKind(kind: SessionRowFleetProcessIdentity["kind"]): boolean {
  return kind === "top-level-pi" || kind === "child" || kind === "usage";
}

/** Reconcile two independent enumerations with current registrations. Absence in a list is not proof of exit. */
function reconcileCensus(census: SessionRowConsumerCensus): Map<number, SessionRowFleetProcessIdentity> | null {
  if (census.complete !== true || ![census.processes, census.holders, census.registrations]
    .every(rows => Array.isArray(rows) && rows.length <= SESSION_ROW_FLEET_PROCESS_LIMIT)) return null;
  const required = new Map<number, SessionRowFleetProcessIdentity>();
  for (const rows of [census.processes, census.holders]) {
    const seen = new Set<number>();
    for (const row of rows) {
      if (!isSessionRowFleetProcessIdentity(row) || seen.has(row.pid)) return null;
      seen.add(row.pid);
      const previous = required.get(row.pid);
      if (previous && (previous.kind !== row.kind || previous.startIdentity !== row.startIdentity)) return null;
      required.set(row.pid, row);
    }
  }
  if (required.size > SESSION_ROW_FLEET_PROCESS_LIMIT) return null;
  const unmatched = new Set([...required.values()].filter(row => registeredKind(row.kind)).map(row => row.pid));
  const seen = new Set<number>();
  for (const { probe, ...record } of census.registrations) {
    if (!isSessionRowFleetProcessIdentity(record) || !registeredKind(record.kind) || seen.has(record.pid)) return null;
    seen.add(record.pid);
    const observed = required.get(record.pid), current = verifiedProbe(probe);
    if (current.kind === "unknown") return null;
    if (current.kind === "absent") {
      if (observed) return null;
      continue;
    }
    if (!isSessionRowFleetProcessIdentity({ ...record, startIdentity: current.startIdentity }) ||
        observed && observed.startIdentity !== current.startIdentity) return null;
    if (current.startIdentity !== record.startIdentity) continue; // A verified PID reuse proves the old process exited.
    if (observed?.kind !== record.kind) return null;
    unmatched.delete(record.pid);
  }
  return unmatched.size ? null : required;
}

function verifiedFleetMember(observation: SessionRowFleetObservation, expected: SessionRowFleetParticipant): SessionRowFleetMember | null {
  const member = parseSessionRowFleetMember(observation.member);
  if (!member || member.machineId !== expected.machineId || member.role !== expected.role ||
      member.routeDigest !== expected.routeDigest || member.routeDigest !== observation.routeDigest ||
      member.routeGeneration !== observation.routeGeneration || (member.routeGeneration === null) !== (member.role === "hub") ||
      member.bootIdentity !== observation.bootIdentity || member.archiveSha256 !== expected.archiveSha256 || member.cliSha256 !== expected.cliSha256 ||
      member.censusDigest !== observation.census.digest) return null;
  const required = reconcileCensus(observation.census);
  if (!required || member.processes.length !== required.size) return null;
  let hubs = 0, supervisors = 0;
  const pids = new Set<number>();
  for (const process of member.processes) {
    const current = required.get(process.pid);
    if (!current || pids.has(process.pid) || current.kind !== process.kind || current.startIdentity !== process.startIdentity ||
        !isDeepStrictEqual(process.build, expected.build) || process.artifactSha256 !== expected.loadedArtifacts[process.kind]) return null;
    pids.add(process.pid);
    if (process.kind === "hub") hubs++;
    if (process.kind === "supervisor") supervisors++;
  }
  return (member.role === "hub" ? hubs === 1 : hubs === 0 && supervisors > 0) ? member : null;
}

async function proveSessionRowFleet(config: RoamConfig, ports: SessionRowFleetPorts): Promise<SessionRowFleetProof> {
  const pinned = structuredClone(config);
  const machines = new Map(enrolledMachines(pinned).map(machine => [machine.machineId, machine]));
  const manifest = parseSessionRowFleetManifest(ports.manifest);
  if (!manifest || manifest.undoEvidenceManifestDigest === null || pinned.role !== "hub" || !pinned.enabled ||
      pinned.hubMachineId !== pinned.machineId || manifest.hubMachineId !== pinned.machineId ||
      machines.size !== manifest.participants.length || pinned.peers.length + 1 !== machines.size ||
      new Set(manifest.participants.map(entry => entry.machineId)).size !== machines.size ||
      manifest.participants.some(entry => machines.get(entry.machineId)?.role !== entry.role ||
        (entry.routeDigest === null) !== (entry.machineId === pinned.machineId))) throw new SessionRowFleetHeld("fleet-roster-unproved");
  const manifestDigest = sessionRowReleaseDigest("manifest", manifest);
  if (manifestDigest !== ports.approvedManifestDigest) throw new SessionRowFleetHeld("manifest-not-approved");

  const timeoutMs = Math.min(30_000, pinned.limits.controlMs);
  const maxBytes = Math.min(SESSION_ROW_RELEASE_CONTROL_BYTES, pinned.limits.replyBytes);
  const startedAt = ports.now();
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isFinite(startedAt) || startedAt < 0) throw new SessionRowFleetHeld("fleet-budget-unproved");
  const roundId = randomUUID();
  const controller = new AbortController();
  const probe = { roundId, manifestDigest, maxBytes, timeoutMs, signal: controller.signal };
  const age = () => ports.now() - startedAt;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new SessionRowFleetHeld("fleet-observation-deadline")); controller.abort(); }, timeoutMs);
  });
  try {
    const observations = await Promise.race([timeout, Promise.all(manifest.participants.map(async entry => {
      const machine = machines.get(entry.machineId)!;
      try {
        const observation = await ports.observe(machine, probe);
        if (observation && isDeepStrictEqual(observation.peer, machine.peer)) {
          const member = verifiedFleetMember(observation, entry);
          if (member && Buffer.byteLength(JSON.stringify(member)) <= maxBytes) return { member, observation };
        }
      } catch { /* Do not return probe errors, locators or remote text. */ }
      throw new SessionRowFleetHeld("fleet-member-unproved", entry.machineId);
    }))]);
    const elapsed = age();
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= timeoutMs) throw new SessionRowFleetHeld("fleet-observation-deadline");
    function assertCurrent() {
      try {
        const current = isDeepStrictEqual(ports.readConfig(), pinned) && observations.every(({ observation }) => observation.isCurrent() === true);
        const elapsed = age();
        if (current && Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 60_000) return;
      } catch { /* Unknown current state is a hold, not a reusable pass. */ }
      throw new SessionRowFleetHeld("fleet-proof-stale");
    }
    assertCurrent();
    const round: SessionRowFleetRound = { roundId, manifestDigest, members: observations.map(({ member }) => member) };
    const peers = new Map(observations.map(({ member, observation }) => [member.machineId, observation.peer]));
    return { round, assertCurrent, peer(machineId) {
      assertCurrent();
      const peer = peers.get(machineId);
      if (!peer) throw new SessionRowFleetHeld("fleet-peer-unproved");
      return peer;
    } };
  } catch (error) {
    controller.abort();
    throw error;
  } finally { clearTimeout(timer); }
}

/** Legacy enable stays presence-based. A release round requires independent, exact fleet evidence. */
export function assertCompatibleConsumers(config: RoamConfig, ports: SessionRowFleetPorts): Promise<SessionRowFleetProof>;
export function assertCompatibleConsumers(config: RoamConfig, ports: DiagnosticPorts): Promise<void>;
export async function assertCompatibleConsumers(config: RoamConfig, ports: DiagnosticPorts | SessionRowFleetPorts): Promise<void | SessionRowFleetProof> {
  if ("mode" in ports) return proveSessionRowFleet(config, ports);
  for (const machine of enrolledMachines(config)) {
    const diagnostics = await inspectMachine(machine, ports, true);
    if (diagnostics.length) throw new Error(diagnostics.map(item => item.reason).join(" "));
  }
}
