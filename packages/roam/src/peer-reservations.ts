import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import type { Operation, Peer, RoamConfig } from "./contracts";
import { migratePeerReservationTables, readPeerReservationDatabase, readProvisionHistory, recordPeerRemovalDone, withPeerReservationDatabase,
  type ProvisionHistory } from "./journal";
import { isMachineId } from "./machine-id";
import { isProvisionFailureReason, provisionReservationAbandoned, type CoreFence } from "./provision-contracts";
import { MAX_RESERVATION_BYTES, parseProvisionCore, parseEnrollmentPaths, parseEnrollmentReservation, readPrivateProvisionJson,
  readLegacyReservationBytes, validEnrollmentAlias, validProvisionOperationId, type EnrollmentPaths, type EnrollmentReservation } from "./provision-input";
import { isV0Alias, parseV0RouteFile, V0_ROUTE_MAX_BYTES } from "./relocate/intercom-routes";
import { isRevoked, revokeMachine } from "./revocation";
import { readLocalIdentity } from "./runtime";

export type { CoreFence } from "./provision-contracts";
export type { EnrollmentPaths, EnrollmentReservation } from "./provision-input";
export interface FreshEnrollmentRequest {
  alias: string;
  paths: EnrollmentPaths;
  core: CoreFence;
  operationId?: string;
  /** Observed before the lock, for configured aliases that have no pinned reservation. */
  configuredCores?: readonly { alias: string; machineId: MachineId; coreId: string }[];
}
export interface ProvisionAttemptBinding {
  alias: string;
  machineId: MachineId;
  mode: "ordinary" | "enroll" | "rebind";
  operationId: string;
  installOperationId: string;
}
export class ConfiguredPeerCoreError extends Error {
  constructor(readonly alias: string, readonly problem: "machine-not-found" | "machine-ambiguous" | "unverified" | "already-assigned") {
    super(problem === "unverified" ? "provision-core-unverified" : problem === "already-assigned" ? "provision-enrollment-conflict"
      : "provision-configured-peer-unavailable");
  }
}

export interface PeerReservations {
  get(alias: string): EnrollmentReservation | null;
  list(): readonly EnrollmentReservation[];
  // Mutators require the caller to hold roam-configuration. No remote work under that lock.
  importLegacy(): void;
  reserve(request: FreshEnrollmentRequest): EnrollmentReservation;
  bindAttempt(binding: ProvisionAttemptBinding): void;
  recordConsent(expected: EnrollmentReservation, record: () => void): void;
  claimState(expected: EnrollmentReservation): "confirmed" | "unconfirmed" | "not started";
  /** After consent, the caller must also hold the alias's provision lock. */
  abandon(alias: string): string;
  /** Once both hub slots are absent, release the alias and finish together. */
  finishRemoval(operation: Operation): void;
}

type ReservationRow = { alias_key: string; machine_id: string; operation_id: string; reservation_json: string };
const conflict = () => new Error("provision-enrollment-conflict");
const idConflict = () => new Error("provision-operation-arguments-changed");
const invalid = () => new Error("provision-reservation-invalid");
const sha256 = /^[a-f0-9]{64}$/;
const aliasKey = (alias: string) => alias.toLowerCase();
const installId = (id: string) => `${id}-install`;

function hubConfig(root: string): RoamConfig {
  const config = readLocalIdentity(root);
  if (config.role !== "hub") throw new Error("provision-requires-hub");
  return config;
}
function directRoutes(root: string, hub: RoamConfig): readonly Peer[] {
  const value = readPrivateProvisionJson(join(root, "roam", "intercom-v0.json"), V0_ROUTE_MAX_BYTES);
  if (value === undefined || hub.intercom.enabled) throw new Error("provision-peer-state-conflict");
  const routes = parseV0RouteFile(value, hub);
  if (routes.version !== 1) throw new Error("provision-route-version-unsupported");
  return routes.sendTo;
}
function matchesSlot(peer: Pick<Peer, "alias" | "machineId">, alias: string, machineId?: string): boolean {
  return aliasKey(peer.alias) === aliasKey(alias) || peer.machineId === machineId;
}
function matchingSlot(peers: readonly Peer[], saved: EnrollmentReservation): Peer | undefined {
  const slots = peers.filter(peer => matchesSlot(peer, saved.alias, saved.machineId));
  if (slots.length > 1 || slots.some(peer => peer.alias !== saved.alias || peer.machineId !== saved.machineId)) throw conflict();
  return slots[0];
}
export function assertEnrollmentAlias(alias: string): void {
  const key = aliasKey(alias);
  if (key === "mac" || key === "all" || isMachineId(key)) throw conflict();
}
function readRow(row: ReservationRow, hub: RoamConfig): EnrollmentReservation {
  if (Buffer.byteLength(row.reservation_json) > MAX_RESERVATION_BYTES) throw invalid();
  const saved = parseEnrollmentReservation(JSON.parse(row.reservation_json));
  if (row.alias_key !== aliasKey(saved.alias) || row.machine_id !== saved.machineId || row.operation_id !== saved.operationId ||
      saved.hubMachineId !== hub.machineId) throw invalid();
  return saved;
}
function getRow(db: Db, hub: RoamConfig, alias: string): EnrollmentReservation | null {
  const row = db.prepare("SELECT * FROM roam_peer_reservations WHERE alias_key=?").get(aliasKey(alias)) as ReservationRow | undefined;
  return row ? readRow(row, hub) : null;
}
function listRows(db: Db, hub: RoamConfig): EnrollmentReservation[] {
  return (db.prepare("SELECT * FROM roam_peer_reservations ORDER BY alias_key").all() as ReservationRow[]).map(row => readRow(row, hub));
}
function insertReservation(db: Db, saved: EnrollmentReservation): void {
  const value = JSON.stringify(saved);
  if (Buffer.byteLength(value) > MAX_RESERVATION_BYTES) throw invalid();
  db.prepare("INSERT INTO roam_peer_reservations(alias_key,machine_id,operation_id,reservation_json) VALUES(?,?,?,?)")
    .run(aliasKey(saved.alias), saved.machineId, saved.operationId, value);
}
function enrollmentBinding(saved: EnrollmentReservation): ProvisionAttemptBinding {
  return { alias: saved.alias, machineId: saved.machineId, mode: "enroll", operationId: saved.operationId, installOperationId: installId(saved.operationId) };
}
function sameOperation(row: ProvisionHistory | null, kind: string, machineId: string): boolean {
  return row?.kind === kind && row.machineId === machineId && row.expectedEpoch === null;
}
function onlyAction(history: ProvisionHistory | null, action: string) {
  const results = history?.actions.filter(row => row.action === action).map(row => row.result) ?? [];
  return results.length && results.every(row => isDeepStrictEqual(row, results[0])) ? results[0] : null;
}
function matchingConsent(history: ProvisionHistory | null, binding: ProvisionAttemptBinding) {
  const consent = onlyAction(history, "human-consent");
  return consent && consent.operationId === binding.operationId && consent.machineId === binding.machineId && consent.target === binding.alias &&
    (consent.consent === "destination-auth" || binding.mode === "ordinary" && consent.consent === "copilot-auth") &&
    typeof consent.releaseHash === "string" && sha256.test(consent.releaseHash) ? consent : null;
}
function matchingApproval(history: ProvisionHistory | null, binding: ProvisionAttemptBinding): boolean {
  const approval = onlyAction(history, "provision-consent");
  return !!approval && approval.approved === true && approval.machineId === binding.machineId && approval.target === binding.alias &&
    typeof approval.requestDigest === "string" && sha256.test(approval.requestDigest);
}
function matchingClaim(history: ProvisionHistory | null, binding: ProvisionAttemptBinding): boolean {
  const claim = onlyAction(history, "provision-identity-claimed");
  return !!claim && Object.keys(claim).length === 1 && claim.machineId === binding.machineId;
}
function managedReleaseHash(cli: string, npmPrefix: string): string | undefined {
  const prefix = `${posix.join(npmPrefix, "spider-releases")}/`;
  if (!cli.startsWith(prefix)) return undefined;
  return /^([a-f0-9]{64})\/node_modules\/@guru-irl\/spider\/dist\/roam\/cli\.mjs$/.exec(cli.slice(prefix.length))?.[1];
}

/** A legacy ordinary upgrade could update the config launcher without updating the route. */
export function matchesReservedPeerRoute(saved: EnrollmentReservation, peer: Peer | null, route: Peer | null): boolean {
  if (!peer || !route || peer.alias !== saved.alias || peer.machineId !== saved.machineId) return false;
  if (isDeepStrictEqual(peer, route)) return true;
  const { npmPrefix } = saved.paths;
  return isDeepStrictEqual(peer, { ...route, cli: peer.cli }) &&
    !!managedReleaseHash(peer.cli, npmPrefix) && !!managedReleaseHash(route.cli, npmPrefix);
}

function checkLegacyProjection(db: Db, root: string, hub: RoamConfig, saved: EnrollmentReservation): void {
  const configured = matchingSlot(hub.peers, saved), routed = matchingSlot(directRoutes(root, hub), saved);
  if (!configured) { if (routed) throw conflict(); return; }
  const { paths } = saved;
  const releaseHash = managedReleaseHash(configured.cli, paths.npmPrefix);
  if (configured.node !== paths.node || configured.core !== paths.core || configured.globalRoot !== paths.globalRoot ||
      configured.agentDir !== paths.agentDir || configured.coreUnit !== paths.coreUnit || configured.pi !== posix.join(paths.npmPrefix, "bin", "pi") ||
      !releaseHash) throw conflict();
  if (routed) { if (!matchesReservedPeerRoute(saved, configured, routed)) throw conflict(); return; }

  // Old enrollment wrote config first. It could not reach that step before claim.
  const binding = enrollmentBinding(saved);
  const outer = readProvisionHistory(db, binding.operationId), child = readProvisionHistory(db, binding.installOperationId);
  if (!sameOperation(outer, "provision-cli", saved.machineId) || !sameOperation(child, "provision", saved.machineId) ||
      matchingConsent(outer, binding)?.releaseHash !== releaseHash || !matchingApproval(child, binding) || !matchingClaim(child, binding)) throw conflict();
}
function privateStagingDirectory(path: string): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || stat.uid !== process.getuid?.()) throw invalid();
  return true;
}
function stageExists(root: string, id: string): boolean {
  const base = join(root, "roam", "provision-source");
  return privateStagingDirectory(base) && privateStagingDirectory(join(base, id));
}
function ownsAttempt(db: Db, binding: ProvisionAttemptBinding): boolean {
  const { operationId, installOperationId } = binding;
  const owners = db.prepare(`SELECT alias,machine_id AS machineId,operation_id AS operationId,
    install_operation_id AS installOperationId,mode FROM roam_provision_attempts
    WHERE operation_id IN (?,?) OR install_operation_id IN (?,?)`)
    .all(operationId, installOperationId, operationId, installOperationId);
  if (owners.length > 1 || owners.length === 1 && !isDeepStrictEqual(owners[0], binding)) throw idConflict();
  return owners.length === 1;
}
function bind(db: Db, root: string, binding: ProvisionAttemptBinding, source: "new" | "legacy" | "reserved" = "new"): void {
  const { alias, machineId, operationId, installOperationId, mode } = binding;
  const owned = ownsAttempt(db, binding);
  if (source === "reserved" && !owned) throw idConflict();

  // An old provision can own its child ID before the child begins or the old
  // outer ID before begin writes anything. Check those preimages as well.
  const parent = operationId.endsWith("-install") ? operationId.slice(0, -"-install".length) : null;
  if (parent && (db.prepare("SELECT 1 FROM roam_operations WHERE operation_id=? AND kind='provision-cli'").get(parent) || stageExists(root, parent)) ||
      stageExists(root, installOperationId)) throw idConflict();
  const outer = readProvisionHistory(db, operationId), child = readProvisionHistory(db, installOperationId);
  if (outer && !sameOperation(outer, "provision-cli", machineId) || child && !sameOperation(child, "provision", machineId) ||
      outer?.actions.some(row => row.action === "human-consent") && !matchingConsent(outer, binding) ||
      child?.actions.some(row => row.action === "provision-consent") && !matchingApproval(child, binding) ||
      child?.actions.some(row => row.action === "provision-identity-claimed") && (mode !== "enroll" || !matchingClaim(child, binding))) throw idConflict();
  const staged = stageExists(root, operationId);
  if (owned) return;
  // The legacy reservation file can prove ownership before begin. Ordinary
  // legacy attempts have no such file, so require exact saved consent instead.
  if (source !== "legacy" && (outer || child || staged) && (mode !== "ordinary" || !matchingConsent(outer, binding) || child && !matchingApproval(child, binding)))
    throw idConflict();
  db.prepare("INSERT INTO roam_provision_attempts(operation_id,install_operation_id,alias,machine_id,mode) VALUES(?,?,?,?,?)")
    .run(operationId, installOperationId, alias, machineId, mode);
}
function assertAvailableCore(db: Db, hub: RoamConfig, routes: readonly Peer[], core: CoreFence,
    configuredCores: FreshEnrollmentRequest["configuredCores"]): void {
  const reservations = listRows(db, hub);
  const assigned = reservations.find(row => row.core.remote === core.remote);
  if (assigned) throw new ConfiguredPeerCoreError(assigned.alias, "already-assigned");
  for (const peer of [...hub.peers, ...routes]) {
    if (isRevoked(db, peer.machineId)) continue;
    const matching = reservations.filter(row => matchesSlot(row, peer.alias, peer.machineId));
    if (matching.length) {
      if (matching.length !== 1 || matching[0].alias !== peer.alias || matching[0].machineId !== peer.machineId) throw conflict();
      continue;
    }
    const observed = configuredCores?.filter(row => matchesSlot(row, peer.alias, peer.machineId));
    if (observed?.length !== 1 || observed[0].alias !== peer.alias || observed[0].machineId !== peer.machineId ||
        !parseProvisionCore({ local: core.local, remote: observed[0].coreId })) throw new ConfiguredPeerCoreError(peer.alias, "unverified");
    if (observed[0].coreId === core.remote) throw new ConfiguredPeerCoreError(peer.alias, "already-assigned");
  }
}
function hasTable(db: Db, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}
function inspectLegacy(db: Db, root: string, hub: RoamConfig) {
  let bytes: Buffer | undefined;
  try { bytes = readLegacyReservationBytes(root); } catch { throw invalid(); }
  const digest = bytes === undefined ? null : createHash("sha256").update(bytes).digest("hex");
  const receipt = hasTable(db, "roam_peer_reservation_import") ?
    db.prepare("SELECT hub_machine_id,legacy_digest FROM roam_peer_reservation_import WHERE id=1").get() as
      { hub_machine_id: string; legacy_digest: string | null } | undefined : undefined;
  if (receipt) {
    if (receipt.hub_machine_id !== hub.machineId) throw conflict();
    if (bytes !== undefined && receipt.legacy_digest !== digest) throw new Error("provision-reservation-import-conflict");
    return null;
  }
  if (bytes === undefined) return { digest, saved: null };
  let saved: EnrollmentReservation;
  try { saved = parseEnrollmentReservation(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { throw invalid(); }
  if (saved.hubMachineId !== hub.machineId) throw conflict();
  assertEnrollmentAlias(saved.alias);
  checkLegacyProjection(db, root, hub, saved);
  return { digest, saved };
}

/** A never-imported legacy binding can be removed, but a retired one cannot reappear. */
export function readRemovalReservation(db: Db, root: string, hub: RoamConfig, alias: string): EnrollmentReservation | null {
  const legacy = inspectLegacy(db, root, hub)?.saved;
  const saved = hasTable(db, "roam_peer_reservations") ? getRow(db, hub, alias) : null;
  return saved ?? (legacy && aliasKey(legacy.alias) === aliasKey(alias) ? legacy : null);
}

export function isProvisionAttemptId(db: Db, id: string): boolean {
  return hasTable(db, "roam_provision_attempts") && !!db.prepare("SELECT 1 FROM roam_provision_attempts WHERE operation_id=? OR install_operation_id=?").get(id, id);
}

function importLegacy(db: Db, root: string, hub: RoamConfig): void {
  const pending = inspectLegacy(db, root, hub);
  if (!pending) return;
  const { digest, saved } = pending;
  if (saved) {
    const collisions = listRows(db, hub).filter(row => matchesSlot(row, saved.alias, saved.machineId) ||
      row.operationId === saved.operationId || row.core.remote === saved.core.remote);
    if (collisions.some(row => !isDeepStrictEqual(row, saved))) throw conflict();
    bind(db, root, enrollmentBinding(saved), "legacy");
    if (!collisions.length) insertReservation(db, saved);
  }
  db.prepare("INSERT INTO roam_peer_reservation_import(id,hub_machine_id,legacy_digest) VALUES(1,?,?)").run(hub.machineId, digest);
}

type AbandonEvidence = { claim: "unclaimed"; outerPending: boolean; childPending: boolean } | { claim: "claimed" };
function abandonEvidence(db: Db, root: string, hub: RoamConfig, saved: EnrollmentReservation): AbandonEvidence {
  const refusal = () => new Error("provision-abandon-refused");
  if ([...hub.peers, ...directRoutes(root, hub)].some(peer => matchesSlot(peer, saved.alias, saved.machineId))) throw refusal();
  const binding = enrollmentBinding(saved);
  if (!ownsAttempt(db, binding)) throw idConflict();
  const outer = readProvisionHistory(db, binding.operationId), child = readProvisionHistory(db, binding.installOperationId);
  if (outer && !sameOperation(outer, "provision-cli", saved.machineId) || child && !sameOperation(child, "provision", saved.machineId)) throw refusal();
  // Only these actions precede a failed release. An unknown action, including
  // publication intent, is not proof that the reservation can be removed.
  if (outer?.actions.some(row => !["provision-look-pinned", "human-consent", "provision-terminal-request", "done"].includes(row.action)) ||
      child?.actions.some(row => !["provision-consent", "provision-identity-claimed", "done"].includes(row.action))) throw refusal();
  const outerResult = outer?.result, childResult = child?.result;
  if (outerResult && (outerResult.code !== 1 || outerResult.operationId !== binding.operationId ||
      outerResult.installOperationId !== binding.installOperationId || !isProvisionFailureReason(outerResult.reason)) ||
      childResult && (childResult.code !== 1 || childResult.operationId !== binding.installOperationId || childResult.value !== null ||
      childResult.home !== null || childResult.epoch !== null || childResult.repairCommand !== null || !isProvisionFailureReason(childResult.reason))) throw refusal();
  const beforeConsent = !outer?.actions.some(row => row.action === "human-consent") &&
    !child?.actions.some(row => row.action === "provision-consent" || row.action === "provision-identity-claimed");
  const preEffect = (reason: unknown) => reason === "consent-refused" || reason === "legacy-pair-present";
  if (beforeConsent && (!outerResult || preEffect(outerResult.reason)) && (!childResult || preEffect(childResult.reason))) {
    return { claim: "unclaimed", outerPending: outer?.result === null, childPending: child?.result === null };
  }
  if (outerResult && childResult && outerResult.reason === childResult.reason && !preEffect(outerResult.reason) &&
      matchingConsent(outer, binding) && matchingApproval(child, binding) && matchingClaim(child, binding)) return { claim: "claimed" };
  throw refusal();
}
function finishUnclaimedAttempt(db: Db, saved: EnrollmentReservation, evidence: Extract<AbandonEvidence, { claim: "unclaimed" }>): void {
  const operationId = saved.operationId, installOperationId = installId(operationId), reason = provisionReservationAbandoned;
  const done = (id: string, result: string) => {
    const updated = db.prepare("UPDATE roam_operations SET result_json=?,completed_at=? WHERE operation_id=? AND result_json IS NULL AND completed_at IS NULL")
      .run(result, Date.now(), id);
    if (updated.changes !== 1) throw invalid();
    db.prepare("INSERT INTO roam_operation_actions(operation_id,action,result_json) VALUES (?,'done',?)").run(id, result);
  };
  if (evidence.outerPending) done(operationId, JSON.stringify({ code: 1, installOperationId, operationId, reason }));
  if (evidence.childPending) done(installOperationId, JSON.stringify({ code: 1, epoch: null, home: null,
    operationId: installOperationId, reason, repairCommand: null, value: null }));
}
function removeReservation(db: Db, saved: EnrollmentReservation): string {
  const deleted = db.prepare("DELETE FROM roam_peer_reservations WHERE alias_key=? AND machine_id=? AND operation_id=?")
    .run(aliasKey(saved.alias), saved.machineId, saved.operationId);
  if (deleted.changes !== 1) throw conflict();
  return saved.operationId;
}

export function openPeerReservations(root: string): PeerReservations {
  const file = join(root, "roam", "journal.db");
  const read = <T>(fallback: T, lookup: (db: Db, hub: RoamConfig) => T): T =>
    readPeerReservationDatabase(file, db => hasTable(db, "roam_peer_reservations") ? lookup(db, hubConfig(root)) : fallback) ?? fallback;
  const transaction = <T>(db: Db, hub: RoamConfig, write: () => T): T => db.raw.transaction(() => {
    migratePeerReservationTables(db);
    importLegacy(db, root, hub);
    return write();
  }).immediate();
  const update = <T>(write: (db: Db, hub: RoamConfig) => T): T => {
    const hub = hubConfig(root);
    return withPeerReservationDatabase(file, db => transaction(db, hub, () => write(db, hub)));
  };
  return {
    get(alias) { return read(null, (db, hub) => getRow(db, hub, alias)); },
    list() { return read<readonly EnrollmentReservation[]>([], listRows); },
    importLegacy() { update(() => {}); },
    reserve(request) {
      const { alias, operationId } = request, paths = parseEnrollmentPaths(request.paths), core = parseProvisionCore(request.core);
      if (!validEnrollmentAlias(alias) || !paths || !core || operationId !== undefined && !validProvisionOperationId(operationId)) {
        throw new Error("invalid-provision-arguments");
      }
      assertEnrollmentAlias(alias);
      return update((db, hub) => {
        if (!hub.enabled) throw new Error("provision-enroll-requires-enabled-hub");
        const existing = getRow(db, hub, alias), routes = directRoutes(root, hub);
        if (existing) {
          if (existing.alias !== alias || operationId !== undefined && operationId !== existing.operationId || !isDeepStrictEqual(existing.paths, paths)) throw conflict();
          if (!isDeepStrictEqual(existing.core, core)) throw new Error("provision-core-changed");
          if (isRevoked(db, existing.machineId)) throw new Error("machine-revoked");
          matchingSlot(hub.peers, existing); matchingSlot(routes, existing);
          bind(db, root, enrollmentBinding(existing), "reserved");
          return existing;
        }
        if ([...hub.peers, ...routes].some(peer => matchesSlot(peer, alias))) throw conflict();
        assertAvailableCore(db, hub, routes, core, request.configuredCores);
        const saved: EnrollmentReservation = { version: 1, hubMachineId: hub.machineId, machineId: randomUUID(), alias, core, paths,
          operationId: operationId ?? randomUUID() };
        bind(db, root, enrollmentBinding(saved));
        insertReservation(db, saved);
        return saved;
      });
    },
    bindAttempt(binding) {
      if (!validProvisionOperationId(binding.operationId) || binding.installOperationId !== installId(binding.operationId) ||
          !isV0Alias(binding.alias) || !isMachineId(binding.machineId) || (binding.mode !== "ordinary" && binding.mode !== "enroll")) {
        throw new Error("invalid-provision-arguments");
      }
      update((db, hub) => {
        if (isRevoked(db, binding.machineId)) throw new Error("machine-revoked");
        if (binding.mode === "enroll") {
          const saved = getRow(db, hub, binding.alias);
          if (!saved || !isDeepStrictEqual(enrollmentBinding(saved), binding)) throw conflict();
          bind(db, root, binding, "reserved");
          return;
        }
        const matches = hub.peers.filter(peer => matchesSlot(peer, binding.alias, binding.machineId));
        if (matches.length !== 1 || matches[0].alias !== binding.alias || matches[0].machineId !== binding.machineId) throw conflict();
        bind(db, root, binding);
      });
    },
    recordConsent(expected, record) {
      update((db, hub) => {
        const current = getRow(db, hub, expected.alias);
        if (!isDeepStrictEqual(current, expected)) throw conflict();
        if (!ownsAttempt(db, enrollmentBinding(expected))) throw idConflict();
        if (isRevoked(db, expected.machineId)) throw new Error("machine-revoked");
      });
      // Do not call journal.record through a second connection while holding a SQLite write transaction.
      record();
    },
    claimState(expected) {
      const state = read<ReturnType<PeerReservations["claimState"]> | null>(null, (db, hub) => {
        const binding = enrollmentBinding(expected);
        if (!isDeepStrictEqual(getRow(db, hub, binding.alias), expected) || !ownsAttempt(db, binding)) throw conflict();
        const outer = readProvisionHistory(db, binding.operationId), child = readProvisionHistory(db, binding.installOperationId);
        if (outer && !sameOperation(outer, "provision-cli", expected.machineId) || child && !sameOperation(child, "provision", expected.machineId)) throw invalid();
        if (matchingClaim(child, binding) || child?.result?.code === 0) return "confirmed";
        return outer?.actions.some(row => row.action === "human-consent") || child?.actions.some(row => row.action === "provision-consent")
          ? "unconfirmed" : "not started";
      });
      if (!state) throw invalid();
      return state;
    },
    finishRemoval(operation) {
      const { alias } = operation.args, { machineId, id } = operation;
      if (!validEnrollmentAlias(alias)) throw invalid();
      update((db, hub) => {
        const saved = getRow(db, hub, alias);
        if (!saved || saved.alias !== alias || saved.machineId !== machineId ||
            !isRevoked(db, machineId) || [...hub.peers, ...directRoutes(root, hub)].some(peer => matchesSlot(peer, alias, machineId)))
          throw conflict();
        removeReservation(db, saved);
        recordPeerRemovalDone(db, operation, { operationId: id, alias, machineId });
      });
    },
    abandon(alias) {
      const hub = hubConfig(root);
      return withPeerReservationDatabase(file, db => {
        const outcome = transaction(db, hub, () => {
          const saved = getRow(db, hub, alias);
          if (!saved) throw new Error("provision-reservation-missing");
          if (saved.alias !== alias) throw conflict();
          const evidence = abandonEvidence(db, root, hub, saved);
          if (evidence.claim === "claimed" && !isRevoked(db, saved.machineId)) return { fence: saved };
          if (evidence.claim === "unclaimed") finishUnclaimedAttempt(db, saved, evidence);
          return { removed: removeReservation(db, saved) };
        });
        if (outcome.removed !== undefined) return outcome.removed;
        const saved = outcome.fence;
        // If deletion is interrupted, the UUID stays fenced and a retry can
        // remove the still-exact reservation. The configuration lock spans both writes.
        revokeMachine(db, saved.machineId);
        return db.raw.transaction(() => removeReservation(db, saved)).immediate();
      });
    },
  };
}
