import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join, relative, sep } from "node:path";
import { migrate, openDb, openDbReadOnly, readRoamMachineRole, type Db } from "@spider/db-core";
import { MappingFenceError, PEER_ORIGIN_CONFLICT, applyBatch, applyBulkBatch } from "@spider/db-core/roam/apply";
import { catalogReplica, replicaPath } from "@spider/db-core/roam/catalog";
import { isRoamUuid, storeScope, validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { createExportPolicy } from "@spider/db-core/roam/event-policy";
import { storeArtifactKind, type StoreBatchArtifact } from "./bulk-format";
import { bulkApplyLease, exportStoreBatch, receiveBulk } from "./bulk-transfer";
import { localEntries, writeLocal } from "@spider/db-core/roam/local-state";
import { openRoamPathReadOnly, openRoamStoreReadOnly, roamStorePath } from "@spider/db-core/roam/reads";
import { listStoreLinks, openLinkedStore, readStoreLink, withStoreLinkFence, type StoreLink } from "@spider/db-core/roam/store-links";
import { enforcePrivateSqliteMode, reserveSqliteFile } from "@spider/db-core/roam/sqlite-file";
import type { ApplyReceipt, BatchArtifact, ReplicationHome, StoreBarrier, StoreKey } from "@spider/db-core/roam/types";
import type {
  AgentPorts, RoamConfig, SessionRowReleaseArgs, SessionRowReleaseCommit, SessionRowReleaseHold,
  SessionRowReleaseHome, SessionRowReleasePin, SessionRowReleasePort, SessionRowReleaseResult, StorePort,
} from "./contracts";
import {
  matchesSessionRowReleasePredecessor, parseSessionRowReleaseResult, sameSessionRowReleaseStore, sessionRowReleaseDeadline,
  sessionRowReleaseHold, sessionRowReleaseWorkBinding, UnadmittedSessionRowRelease,
} from "./session-row-activation";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import { listStoreKeys, StoreInventoryError } from "./store-inventory";
import { acquireBulkArtifactLease, acquireTransferLease, defaultStagingRoot, openStaging, openOutgoingStaging, privateDirectory, readPrivate } from "./staging";

type PrepareArgs = Omit<SessionRowReleaseArgs, "target" | "request"> & {
  target: SessionRowReleasePin;
  request: Extract<SessionRowReleaseArgs["request"], { action: "prepare-store" }>;
};

/** Called by the admitted layout writer with the exact linked handle and its catalog and owner guard. */
export function prepareSessionRowStore(db: Db, args: PrepareArgs, guard: () => void,
  limits: { lockBudgetMs: number; ownerBusyWaitMs: number },
  prepareStore: (db: Db, args: PrepareArgs, guard: () => void, options: { lockBudgetMs: number }) => unknown): SessionRowReleaseResult {
  const { lockBudgetMs, ownerBusyWaitMs } = limits;
  if (!Number.isSafeInteger(lockBudgetMs) || lockBudgetMs < 1 || !Number.isSafeInteger(ownerBusyWaitMs) || ownerBusyWaitMs < 2)
    return sessionRowReleaseHold(args, "resource-hold");
  guard();
  const result = parseSessionRowReleaseResult(prepareStore(db, args, guard, {
    lockBudgetMs: Math.min(lockBudgetMs, ownerBusyWaitMs - 1, 29_999),
  }), args);
  if (!result) throw new Error("Release prepare proof did not match");
  return result;
}

export interface SessionRowReleaseStorePorts {
  /** Trusted admission, never reconstructed from operation fields. */
  readAdmission(request: SessionRowReleaseArgs): Promise<{
    authenticatedCaller: string | null; sessionRowReleaseV1: 1 | null; manifestDigest: string; releaseId: string;
    freshAuthority: boolean; compatible: boolean; requestDigests: ReadonlySet<string>;
  } | null>;
  /** Resolve an enrolled link read-only. Never call the ordinary openStore adapter here. */
  readPin(key: SessionRowReleasePin["storeKey"]): Promise<SessionRowReleasePin | null>;
  readHome(sessionId: string): Promise<SessionRowReleaseHome | null>;
  /** Read back a proved effect and its immutable work binding, or refuse if they cannot be verified. */
  readStep(pin: SessionRowReleasePin, request: SessionRowReleaseArgs, index: number): Promise<{
    receipt: SessionRowReleaseCommit; workBinding: ReturnType<typeof sessionRowReleaseWorkBinding>;
  } | null>;
  /** The effect owner rechecks the pin, deadline and authority in its transaction and returns read-back proof. */
  execute(request: SessionRowReleaseArgs, pin: SessionRowReleasePin, remainingMs: () => number): Promise<SessionRowReleaseResult>;
}

// Standalone from createStorePort: a dry run or a refused release operation must not migrate,
// register, open a writer, or reserve an ordinary replication journal entry.
export function createSessionRowReleaseStorePort(config: RoamConfig, ports: SessionRowReleaseStorePorts): SessionRowReleasePort {
  async function prove(args: SessionRowReleaseArgs, remaining: () => number): Promise<SessionRowReleasePin | SessionRowReleaseHold> {
    remaining();
    const admission = await ports.readAdmission(args);
    if (!admission || !config.enabled || config.machineId !== args.target.machineId ||
        args.hubMachineId !== config.hubMachineId || admission.authenticatedCaller !== config.hubMachineId ||
        (config.role === "hub") !== (config.machineId === config.hubMachineId) ||
        admission.sessionRowReleaseV1 !== 1 || admission.manifestDigest !== args.manifestDigest ||
        admission.releaseId !== args.releaseId || !admission.requestDigests.has(args.requestDigest)) throw new UnadmittedSessionRowRelease();
    if (!admission.compatible) return sessionRowReleaseHold(args, "unsupported-consumer");
    if (!admission.freshAuthority) return sessionRowReleaseHold(args, "authority-stale");
    remaining();
    const pin = await ports.readPin(args.target.storeKey);
    if (!pin || !sameSessionRowReleaseStore(args.target, pin)) return sessionRowReleaseHold(args, "store-changed");
    const { request } = args;
    const home = request.action === "seed-store" ? request.home
      : "basis" in request && request.basis.scope.kind === "session" ? request.basis.scope.home : null;
    if (home) {
      remaining();
      if (!isDeepStrictEqual(home, await ports.readHome(home.sessionId))) return sessionRowReleaseHold(args, "home-changed");
    }
    return pin;
  }
  return async args => {
    const remaining = sessionRowReleaseDeadline(config.limits.controlMs);
    const pin = await prove(args, remaining);
    if ("status" in pin) return pin;
    const { request } = args;
    let saved: SessionRowReleaseCommit | undefined;
    let predecessor: Extract<SessionRowReleaseCommit, { status: "progress" }> | undefined;
    if ("step" in request) {
      const binding = sessionRowReleaseWorkBinding(args);
      remaining();
      const step = await ports.readStep(pin, args, request.step.index);
      if (step && (step.receipt.requestDigest !== args.requestDigest || !isDeepStrictEqual(step.workBinding, binding)))
        return sessionRowReleaseHold(args, "step-conflict");
      saved = step?.receipt;
      if (!saved && request.step.index > 0) {
        remaining();
        const previous = await ports.readStep(pin, args, request.step.index - 1);
        if (!previous || !isDeepStrictEqual(previous.workBinding, binding) || !matchesSessionRowReleasePredecessor(previous.receipt, args))
          return sessionRowReleaseHold(args, "step-conflict");
        predecessor = previous.receipt;
      }
    }
    const current = await prove(args, remaining);
    if ("status" in current) return current;
    if (!sameSessionRowReleaseStore(pin, current)) return sessionRowReleaseHold(args, "store-changed");
    if (!saved) remaining();
    const result = parseSessionRowReleaseResult(saved ?? await ports.execute(args, current, remaining), args);
    if (!result || ("instanceDigest" in result.target && !sameSessionRowReleaseStore(current, result.target))) {
      throw new Error("Release store proof did not match");
    }
    if (predecessor && result.status === "complete" && "boundary" in result && result.boundary?.committedRows === 0 &&
        (result.boundary.family !== predecessor.boundary.family || result.boundary.through !== predecessor.boundary.through)) {
      throw new Error("Empty release step changed the committed boundary");
    }
    return result;
  };
}

export function batchReceipt(db: Db, batch: BatchArtifact): ApplyReceipt | null {
  const h = batch.header;
  const row = db.prepare("SELECT peer_stream,after_seq,through_seq,sha256 FROM roam_receipts WHERE peer_machine=? AND batch_id=?")
    .get(h.senderMachine, h.batchId) as { peer_stream: string; after_seq: number; through_seq: number; sha256: string } | undefined;
  if (!row) return null;
  const cursor = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(h.senderMachine, h.senderStream) as { last_seq: number } | undefined;
  if (row.peer_stream !== h.senderStream || row.after_seq !== h.after || row.through_seq !== h.through || row.sha256 !== batch.sha256 || !cursor || cursor.last_seq < h.through)
    throw new Error("Conflicting or uncommitted batch receipt");
  return { batchId: h.batchId, stream: h.senderStream, through: h.through, sha256: batch.sha256, applyMs: null };
}
/** Replication uses the committed owner for both legacy and managed homes. */
export function replicationHome(openGlobalDb: () => Db, sessionId: string): ReplicationHome {
  try {
    const row = openGlobalDb().prepare("SELECT machine_id, epoch, move_id, updated_at FROM session_homes WHERE session_id=?")
      .get(sessionId) as { machine_id: string; epoch: number; move_id: string | null; updated_at: number } | undefined;
    if (!row) return null;
    if (row.machine_id === "") return "conflict";
    if (!isRoamUuid(row.machine_id)) return "unknown";
    return { sessionId, machineId: row.machine_id, epoch: row.epoch, moveId: row.move_id, updatedAt: row.updated_at };
  } catch (cause) {
    // An unavailable read is not an authorization decision. Roll back so the peer can retry.
    throw Object.assign(new Error("Roaming home lookup failed", { cause }), { retryable: true });
  }
}

export interface StoreAdapter extends StorePort {
  openStore: AgentPorts["openStore"];
  receipt(key: StoreKey, artifact: BatchArtifact): ApplyReceipt | null;
  head(key: StoreKey): StoreBarrier;
  recoverCatalog(): void;
  origins(): ReadonlyMap<string, ReadonlySet<string>>;
  batchDirectories(): string[];
  close(): void;
}
export function createStorePort(config: RoamConfig, globalDb: Db, options: { allowUnassignedGlobal?: boolean; unmappedWorktree?: StoreKey; stagingRoot?: string; blockedStores?: readonly StoreKey[] } = {}): StoreAdapter {
  if (Number(globalDb.pragma("user_version")) !== 14) throw new Error("Unsupported global store schema");
  const identity = globalDb.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get() as { machine_id: string; store_key: string | null };
  if (identity.machine_id !== config.machineId || !(identity.store_key === "global" || options.allowUnassignedGlobal && identity.store_key === null))
    throw new Error("Global store identity does not match configuration");
  const handles = new Map<string, Db>();
  const linkedHandles = new Map<StoreKey, { link: StoreLink; db: Db }>();
  let registryFingerprint: string | undefined;
  const registeredStores = new Map<StoreKey, string>();
  function registeredStore(key: StoreKey): string | undefined {
    const registered = globalDb.prepare("SELECT db_path,git_common_dir FROM projects ORDER BY project_key").all() as { db_path: string; git_common_dir: string | null }[];
    const fingerprint = JSON.stringify(registered);
    if (fingerprint !== registryFingerprint) {
      registeredStores.clear();
      for (const row of registered) for (const file of [row.db_path, ...(row.git_common_dir ? [join(row.git_common_dir, "spider", "repo.db")] : [])]) {
        if (!existsSync(file)) continue;
        let candidate: Db | undefined;
        try {
          const stat = lstatSync(file), parent = lstatSync(dirname(file));
          if (!stat.isFile() || stat.isSymbolicLink() || !parent.isDirectory() || parent.isSymbolicLink() || realpathSync(file) !== file ||
              typeof process.getuid === "function" && (stat.uid !== process.getuid() || parent.uid !== process.getuid())) throw new Error("Unsafe registered store");
          candidate = openDbReadOnly(file);
          if (!candidate || Number(candidate.pragma("user_version")) !== 14) continue;
          const meta = candidate.prepare("SELECT store_key,machine_id FROM roam_meta WHERE id=1").get() as { store_key: StoreKey | null; machine_id: string };
          if (meta.store_key !== null && meta.machine_id === config.machineId) {
            storeScope(meta.store_key); registeredStores.set(meta.store_key, file);
          }
          writeLocal(globalDb, "store-problem", file, undefined);
        } catch (error) {
          writeLocal(globalDb, "store-problem", file, { reason: error instanceof Error ? error.message : "Unreadable registered store" });
        } finally { candidate?.close(); }
      }
      registryFingerprint = fingerprint;
    }
    return registeredStores.get(key);
  }
  const effects = createReplicaEffects(key => catalogReplica(globalDb, key, openStore(key).db));
  const policy = createExportPolicy((_file, machineId) => ({ machineId, reference: "unavailable" }));
  function openStore(key: StoreKey) {
    const scope = storeScope(key);
    if (key === "global") return { db: globalDb, effects, policy };
    const { db, link, reused } = withStoreLinkFence(globalDb, () => {
      const link = readStoreLink(globalDb, key);
      if (!link && options.blockedStores?.includes(key)) throw new Error("legacy-record-unconverted: store mapping");
      if (!link) return { db: openLegacyStore(key, scope), link: null, reused: false };
      if (link.storage === "native" && readRoamMachineRole(globalDb, dirname(globalDb.raw.name)) === "box") throw new Error("A box cannot open a native store link for replication");
      const legacy = handles.get(link.file);
      if (legacy) { handles.delete(link.file); legacy.close(); }
      const cached = linkedHandles.get(key);
      let use = cached?.db.raw.open && cached.link.file === link.file && cached.link.dev === link.dev && cached.link.ino === link.ino
        ? cached.db : undefined;
      if (cached && !use) { if (cached.db.raw.open) cached.db.close(); linkedHandles.delete(key); }
      const reused = use;
      try {
        use = openLinkedStore(globalDb, link, file => reused ?? openDb(file, { fileMustExist: true, checkpointOnClose: false, maxCoreSchemaVersion: 14 }));
        return { db: use, link, reused: reused !== undefined };
      } catch (error) {
        if (use?.raw.open) use.close();
        linkedHandles.delete(key);
        throw error;
      }
    });
    if (link && !reused) {
      try {
        // Match Pi's open order: prove the link under the catalog fence, then
        // migrate the worktree without blocking other catalog writers.
        if (scope === "worktree") migrate(db, scope, { machineId: config.machineId, globalRoot: dirname(globalDb.raw.name) });
        linkedHandles.set(key, { link, db });
      } catch (error) { db.close(); throw error; }
    }
    if (config.enabled && config.role === "hub" && scope !== "worktree" &&
        (db.prepare("SELECT capture_enabled FROM roam_meta WHERE id=1").get() as { capture_enabled: number }).capture_enabled === 0) enableMemoryCapture(db, key);
    return { db, effects, policy };
  }
  function openLegacyStore(key: StoreKey, scope: ReturnType<typeof storeScope>): Db {
    let file: string | undefined;
    const mapped = openRoamStoreReadOnly(globalDb, key);
    if (mapped) { file = mapped.raw.name; mapped.close(); }
    if (!file) file = registeredStore(key);
    // An empty repository has no replicated rows to create its database first.
    if (!file && scope === "repo" && globalDb.prepare("SELECT 1 FROM roam_repo_maps WHERE repo_key=?").get(key.slice(5))) file = roamStorePath(globalDb, key);
    if (!file) {
      if (config.role !== "hub" && !(scope === "worktree" && key === options.unmappedWorktree)) throw new Error("Store has no local mapping");
      file = replicaPath(globalDb, key);
      privateDirectory(dirname(file));
    }
    privateDirectory(dirname(file));
    for (const suffix of ["-wal", "-shm"]) if (existsSync(file + suffix) && lstatSync(file + suffix).isSymbolicLink()) throw new Error("Unsafe store sidecar");
    const policy = { canonical: true, unsafe: () => new Error("Unsafe store destination") };
    enforcePrivateSqliteMode(file, reserveSqliteFile(file, policy), policy);
    let db = handles.get(file);
    if (!db) {
      db = openDb(file);
      try {
        migrate(db, scope, { machineId: config.machineId, globalRoot: dirname(globalDb.raw.name) });
        const meta = db.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get() as { machine_id: string; store_key: string | null };
        if (meta.machine_id !== config.machineId || meta.store_key !== null && meta.store_key !== key) throw new Error("Store identity does not match");
        if (meta.store_key === null) db.prepare("UPDATE roam_meta SET store_key=? WHERE id=1").run(key);
        handles.set(file, db);
      } catch (error) { db.close(); throw error; }
    }
    return db;
  }
  function cleanReceipt(artifact: StoreBatchArtifact, staging: ReturnType<typeof openStaging>): void {
    const manifest = staging.manifestFor(`pull-${artifact.header.batchId}`);
    if (manifest.kind !== storeArtifactKind(artifact.bulk) || manifest.sha256 !== artifact.sha256 || manifest.byteLength !== artifact.byteLength)
      throw new Error("Conflicting staged artifact");
    staging.release(manifest.id, `pull-${artifact.header.batchId}`);
    staging.removeAfterReceipt(manifest, { artifactId: manifest.id, sha256: manifest.sha256 },
      () => batchReceipt(openStore(artifact.header.storeKey).db, artifact) !== null);
  }
  function catalogCommitted(key: StoreKey, db: Db): void {
    try { catalogReplica(globalDb, key, db); }
    catch { /* Catalog recovery retries this committed store. */ }
  }
  function retryCleanup(artifact: StoreBatchArtifact, root: string, movePriority: boolean): void {
    let release: (() => void) | null = null;
    try {
      if (!existsSync(join(root, "incoming", artifact.header.senderMachine, "quota.db"))) return;
      release = artifact.bulk ? acquireBulkArtifactLease(root, artifact.header.batchId)
        : acquireTransferLease(root, artifact.header.senderMachine, config.limits.peerConcurrency, movePriority);
      if (!release) return;
      const staging = openStaging(root, artifact.header.senderMachine, config.limits);
      try { cleanReceipt(artifact, staging); } finally { staging.close(); }
    } catch { /* Cleanup cannot change a committed receipt. */ }
    finally { try { release?.(); } catch { /* Retain cleanup evidence for the next retry. */ } }
  }
  const adapter: StoreAdapter = {
    openStore,
    receipt(key, artifact) { return batchReceipt(openStore(key).db, artifact); },
    head(key) {
      const row = openStore(key).db.prepare("SELECT stream_id AS stream,(SELECT coalesce(max(seq),0) FROM roam_changes) AS through FROM roam_meta WHERE id=1")
        .get() as { stream: string; through: number };
      if (!isRoamUuid(row.stream) || !Number.isSafeInteger(row.through) || row.through < 0) throw new Error("Invalid store head");
      return { storeKey: key, ...row };
    },
    list() {
      registryFingerprint = undefined;
      return listStoreKeys(globalDb, { onProblem: (file, error) => writeLocal(globalDb, "store-problem", file,
        { reason: error instanceof StoreInventoryError ? `${error.code}:${error.scope}:${error.check}` : "store-uninspectable:replica:inspect-failed" }) });
    },
    cursor(key, machine, stream) {
      if (!machine) return 0;
      const row = openStore(key).db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?").get(machine, stream) as { last_seq: number } | undefined;
      if (row && (!Number.isSafeInteger(row.last_seq) || row.last_seq < 0)) throw new Error("Invalid committed cursor");
      return row?.last_seq ?? 0;
    },
    async accept(key, artifact, beforeApply, movePriority = false) {
      beforeApply?.();
      if (artifact.header.storeKey !== key || artifact.header.count === 0) throw new Error("Invalid nonempty import");
      // Sync matches the export header to the enrolled peer before accepting it.
      const sender = artifact.header.senderMachine;
      const fromHub = sender === config.hubMachineId;
      const peerToHub = config.role === "hub";
      if (peerToHub === fromHub) throw new Error("Unexpected roaming batch sender");
      const root = options.stagingRoot ?? defaultStagingRoot();
      const already = batchReceipt(openStore(key).db, artifact);
      const staged = relative(join(root, "incoming", artifact.header.senderMachine, "artifacts"), artifact.file);
      const isStaged = !staged.startsWith(`..${sep}`) && !staged.startsWith("/") && staged.split(sep).length === 3;
      if (already) {
        catalogCommitted(key, openStore(key).db);
        if (isStaged) retryCleanup(artifact, root, movePriority);
        return already;
      }
      const release = !isStaged ? null : artifact.bulk ? acquireBulkArtifactLease(root, artifact.header.batchId)
        : acquireTransferLease(root, sender, config.limits.peerConcurrency, movePriority);
      if (isStaged && !release) throw Object.assign(new Error("Peer import is busy"), { retryable: true });
      let staging: ReturnType<typeof openStaging> | null = null;
      let validFile: string | undefined;
      try {
        staging = isStaged ? openStaging(root, artifact.header.senderMachine, config.limits) : null;
        const manifest = staging?.manifestFor(`pull-${artifact.header.batchId}`);
        let committed: ApplyReceipt | null = null;
        let db = openStore(key).db;
        committed = batchReceipt(db, artifact);
        if (!committed) {
          const attempt = `validate-${artifact.header.batchId}`;
          const stagedSource = staging && manifest ? { staging, manifest, attempt } : undefined;
          if (stagedSource) {
            if (stagedSource.manifest.kind !== storeArtifactKind(artifact.bulk) || stagedSource.manifest.sha256 !== artifact.sha256 ||
                stagedSource.manifest.byteLength !== artifact.byteLength) throw new Error("Conflicting staged artifact");
            try { stagedSource.staging.cancelValidationCopy(stagedSource.manifest, attempt, () => true, artifact.bulk?.rawBytes); }
            catch (error) { if (!(error instanceof Error) || error.message !== "Validation reservation is missing") throw error; }
          }
          const apply = async (run: (options: Parameters<typeof applyBatch>[2]) => ApplyReceipt | Promise<ApplyReceipt>) => {
            for (let retry = 0;; retry++) {
              db = openStore(key).db;
              try { return await run({ hubMachine: config.hubMachineId, effects, now: Date.now(), sessionHome: id => replicationHome(() => globalDb, id) }); }
              catch (error) { if (!(error instanceof MappingFenceError) || retry >= 1) throw error; }
            }
          };
          if (artifact.bulk) {
            committed = await receiveBulk({ ...artifact, bulk: artifact.bulk }, config.limits,
              raw => apply(settings => applyBulkBatch(db, artifact, raw, { ...settings, maxRows: config.limits.bulkApplyRows, beforeApply,
                ...(isStaged && { withWindow: bulkApplyLease(root, sender, config.limits, movePriority) }) })),
              stagedSource ?? { file: artifact.file });
          } else {
            let reserved = false;
            try {
              const input = staging && manifest ? staging.reserveValidationCopy(manifest, attempt) : artifact.file;
              reserved = !!staging;
              const valid = await validateBatch({ ...artifact, file: input }, { storeKey: key, senderMachine: sender,
                senderStream: artifact.header.senderStream, now: Date.now(), peerToHub });
              const file = staging && manifest ? staging.promoteValidationCopy(manifest, attempt, valid.file) : valid.file;
              validFile = file;
              reserved = false;
              committed = await apply(settings => { beforeApply?.(); return applyBatch(db, { ...valid, file }, settings); });
            } catch (error) { if (reserved && staging && manifest) staging.cancelValidationCopy(manifest, attempt, () => true); throw error; }
          }
        }
        catalogCommitted(key, db);
        if (staging && manifest) {
          try { cleanReceipt(artifact, staging); }
          catch { /* The apply is committed. Retry cleanup on receipt replay. */ }
        }
        return committed;
      } finally {
        if (!staging && validFile && existsSync(validFile)) unlinkSync(validFile);
        staging?.close(); release?.();
      }
    },
    async export(key, after, targetBytes, batchId, bulkBytes) {
      const batch = await exportStoreBatch(openStore(key).db, { after, targetBytes, batchId, bulkBytes }, policy, config.limits);
      if (!batch.bulk && batch.byteLength > config.limits.hardBatchBytes && batch.header.count > 0) {
        const line = readPrivate(batch.file, batch.byteLength).toString("utf8").split("\n")[1];
        const row = JSON.parse(line) as { entity: string; rowKey: string };
        unlinkSync(batch.file);
        if (batch.header.count === 1) throw new Error(`Roaming row ${row.entity}/${row.rowKey} exceeds the configured batch limit`);
        throw new Error("Export exceeds the configured batch limit");
      }
      if (batch.header.count === 0) unlinkSync(batch.file);
      return batch;
    },
    recoverCatalog() {
      for (const key of listStoreKeys(globalDb)) {
        if (!key.startsWith("worktree:")) continue;
        let db: Db | undefined;
        try {
          db = openRoamStoreReadOnly(globalDb, key);
          if (!db || Number(db.pragma("user_version")) !== 14) continue;
          const meta = db.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get() as { machine_id: string; store_key: string | null } | undefined;
          if (meta?.machine_id === config.machineId && meta.store_key === key) catalogReplica(globalDb, key, db);
        } catch { /* Retry unavailable stores at the next scan. */ }
        finally { db?.close(); }
      }
    },
    origins() {
      const result = new Map<string, Set<string>>();
      const note = (id: string, origin: string) => {
        let origins = result.get(id);
        if (!origins) result.set(id, origins = new Set());
        origins.add(origin);
      };
      const localSessions = new Set<string>(), inspected = new Set<string>();
      const inspectLocal = (db: Db) => {
        for (const { id } of db.prepare("SELECT id FROM sessions WHERE origin_machine=?").iterate(config.machineId) as Iterable<{ id: string }>)
          localSessions.add(id);
        inspected.add(db.raw.name);
      };
      for (const key of listStoreKeys(globalDb).filter(key => key.startsWith("worktree:"))) {
        const db = openStore(key).db;
        inspectLocal(db);
        for (const row of db.prepare("SELECT row_key,body_json FROM roam_changes WHERE entity='sessions' AND op='put'").iterate() as Iterable<{ row_key: string; body_json: string }>) {
          const body = JSON.parse(row.body_json) as { origin_machine: string };
          note(row.row_key, body.origin_machine);
        }
        for (const { value } of localEntries<{ id: string; origin: string }>(db, PEER_ORIGIN_CONFLICT)) note(value.id, value.origin);
      }
      if (config.role === "hub" && result.size > 0) {
        // A registered local session may not have a key or a seed yet. A peer
        // copy must not decide its home while that local seed is absent.
        const links = listStoreLinks(globalDb);
        const linkedPaths = new Set(links.map(link => link.file));
        const linkedKeys = new Set<string>(links.map(link => link.key));
        for (const { db_path } of globalDb.prepare("SELECT db_path FROM projects").all() as { db_path: string }[]) {
          if (inspected.has(db_path) || linkedPaths.has(db_path)) continue;
          let db: Db | undefined;
          try {
            db = openRoamPathReadOnly(db_path);
            if (db && Number(db.pragma("user_version")) === 14) {
              const meta = db.prepare("SELECT store_key AS key FROM roam_meta WHERE machine_id=?").get(config.machineId) as { key: string | null } | undefined;
              if (meta && (meta.key === null || !linkedKeys.has(meta.key))) inspectLocal(db);
            }
          } catch { /* Inventory handles unavailable registrations. */ }
          finally { db?.close(); }
        }
        for (const [id, origins] of result) {
          if (origins.has(config.machineId)) result.set(id, new Set([config.machineId]));
          else if (localSessions.has(id)) result.delete(id);
        }
      }
      return result;
    },
    batchDirectories() {
      const directories = new Set([dirname(globalDb.raw.name), dirname(replicaPath(globalDb, "global")), ...[...handles.keys()].map(dirname)]);
      for (const key of listStoreKeys(globalDb)) {
        if (key === "global") continue;
        let mapped: Db | undefined;
        try {
          const registered = readStoreLink(globalDb, key) ? undefined : registeredStore(key);
          if (registered) directories.add(dirname(registered));
          mapped = openRoamStoreReadOnly(globalDb, key);
          if (mapped) directories.add(dirname(mapped.raw.name));
        } catch (error) { writeLocal(globalDb, "store-problem", key, { reason: error instanceof Error ? error.message : "Unreadable snapshot directory" }); }
        finally { mapped?.close(); }
      }
      return [...directories].map(dir => join(dir, ".roam-batches"));
    },
    close() {
      for (const db of handles.values()) db.close();
      for (const { db } of linkedHandles.values()) db.close();
      handles.clear(); linkedHandles.clear();
    },
  };
  return adapter;
}

/** A complete reference check must succeed before any file is deleted. */
export function sweepBatchFiles(directories: readonly string[], options: { now: number; maxAgeMs: number;
  referenced(file: string): boolean; active(file: string): boolean }): string[] {
  if (!Number.isSafeInteger(options.now) || options.now < 0 || !Number.isSafeInteger(options.maxAgeMs) || options.maxAgeMs < 1)
    throw new Error("Invalid snapshot sweep age");
  const remove: string[] = [];
  for (const directory of new Set(directories)) {
    if (!existsSync(directory)) continue;
    const parent = lstatSync(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(directory) !== directory ||
        typeof process.getuid === "function" && parent.uid !== process.getuid()) throw new Error("Unsafe batch directory");
    for (const name of readdirSync(directory)) {
      if (!/^[a-f0-9-]{36}\.ndjson(?:\.gz)?$/.test(name)) continue;
      const file = join(directory, name), stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || typeof process.getuid === "function" && stat.uid !== process.getuid()) continue;
      if (stat.mtimeMs > options.now - options.maxAgeMs) continue;
      const referenced = options.referenced(file), active = options.active(file);
      if (typeof referenced !== "boolean" || typeof active !== "boolean") throw new Error("Snapshot references are unavailable");
      if (!referenced && !active) remove.push(file);
    }
  }
  for (const file of remove) unlinkSync(file);
  return remove;
}

export function removeOutgoing(root: string, id: string, config: RoamConfig, verified: () => boolean): void {
  if (!verified()) throw new Error("Durable receipt is missing");
  const outgoing = openOutgoingStaging(root, config.limits, false);
  try { outgoing.remove(id); }
  finally { outgoing.close(); }
}
