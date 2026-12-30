import { checkPrefixReady, HistoryRequired, proofFrameBytes, receiveProof, sealedThrough } from "./ledger-upgrade-sync";
import { receiveUnplannedJoin } from "./unplanned-receive";
import { RegisteredStoreRefusal } from "@spider/db-core/roam/upgrade-state";
import { SCHEMA_VERSION, openDbReadOnly } from "@spider/db-core";
import { BULK_REJECTED_CAUSE, causeCode } from "./cause-codes";
import { InvalidBulkPayload } from "@spider/db-core/roam/bulk-codec";
import { moveFailureCause, moveFailureDetail } from "./move-failure";
import { moveOperationStep } from "./cause-codes";
import { syncHandshake } from "./revocation";
import { inspectSession, verifyFrozenSession } from "./session-file";
import { exportMirrorRange, type MirrorPrefix } from "./mirrors";
import { requestSupervisorRetirement } from "./participant-supervisor";
import { ReadinessParseError } from "@spider/db-core/roam/readiness";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { applyBatch, applyBulkBatch, MappingFenceError } from "@spider/db-core/roam/apply";
import { assertBatchHeader, batchRecord, HARD_BATCH_BYTES, parseRoamJson, storeScope, validateBatch } from "@spider/db-core/roam/codec";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { bulkOffer, bulkStagingCap, isStoreArtifactKind, parseBulkEncoding, storeArtifactKind, type BulkEncoding, type StoreBatchArtifact } from "./bulk-format";
import { bulkApplyLease, exportStoreBatch, receiveBulk } from "./bulk-transfer";
import { enqueueMemoryReplay } from "@spider/db-core/roam/export";
import { enableMemoryCapture } from "@spider/db-core/roam/seed";
import type { ApplyReceipt, BatchHeader, JsonObject, StoreKey } from "@spider/db-core/roam/types";
import type { AgentPorts, ArtifactManifest, Limits, Operation, Outcome } from "./contracts";
import { ARTIFACT_PEER_SLOT_BUSY, createManifestPages, handleArtifactRequest, stageArtifact } from "./artifacts";
import { isMachineId } from "./machine-id";
import { readOnlyOperation, releaseJournalArtifact, type ArtifactJournal } from "./journal";
import { listStoreKeys } from "./store-inventory";
import { listStoreLinks } from "@spider/db-core/roam/store-links";
import { readLocal } from "@spider/db-core/roam/local-state";
import { recheckWorktree } from "./recheck";
import { removeOutgoing, replicationHome } from "./stores";
import { acquireBulkArtifactLease, acquireTransferLease, artifactId, defaultStagingRoot, hash, manifestDigest, MissingStagedArtifactError, openOutgoingStaging, openStaging, readPrivate, sourceChunk, StagingFullError, verifyStagedFile } from "./staging";
import type { StagingStore } from "./staging";

type ImportRequest = { kind: "import"; key: StoreKey; sourceMachine: string; transferId: string;
  artifact: string; sha256: string; header: BatchHeader; bulk?: BulkEncoding };
type ExportRequest = { kind: "export"; key: StoreKey; after: number; targetBytes: number; batchId: string; relayRefs?: true; bulkBytes?: number; memoryReplayBefore?: number };
type AssembleRequest = { kind: "assemble"; sourceMachine: string; transferId: string; artifact: string; sha256: string };
type Request = { kind: "release-export"; exportId: string; sha256: string } | { kind: "stores"; links?: Record<string, string> } | { kind: "inventory"; key: StoreKey } | { kind: "enable-capture"; key: StoreKey } | { kind: "recheck-store"; key: StoreKey } | ImportRequest | ExportRequest | AssembleRequest
  | { kind: "split"; artifact: string; digest: string; head: string; pageBytes: number; index: number }
  | { kind: "cursor"; key: StoreKey; sourceMachine: string; stream: string }
  | { kind: "receipt"; key: StoreKey; sourceMachine: string; batchId: string };
type Store = ReturnType<AgentPorts["openStore"]>;
type ReceiptRow = { peer_stream: string; after_seq: number; through_seq: number; sha256: string };
class PendingOperation extends Error {}

function outcome(code: 0 | 1 | 2 | 3, reason: string, operationId: string, value: JsonObject | null = null): Outcome<JsonObject> {
  return { code, reason, operationId, home: null, epoch: null, repairCommand: null, value };
}
function storeKey(value: unknown): StoreKey {
  storeScope(value);
  return value as StoreKey;
}
function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function fields(args: JsonObject, names: readonly string[]): void {
  if (Object.keys(args).length !== names.length || names.some(name => !(name in args))) throw new Error("Invalid agent arguments");
}
function enrolledSource(machine: unknown, ports: AgentPorts): machine is string {
  return isMachineId(machine) && machine !== ports.config.machineId &&
    (ports.config.role === "box" ? machine === ports.config.hubMachineId : ports.config.peers.some(peer => peer.machineId === machine));
}
function parseRequest(operation: Operation, ports: AgentPorts): Request {
  if (!operation || typeof operation !== "object" || !operation.args || typeof operation.args !== "object" || Array.isArray(operation.args) ||
      operation.machineId !== ports.config.machineId || !isMachineId(operation.machineId) || operation.expectedEpoch !== null) {
    throw new Error("Invalid agent operation");
  }
  artifactId(operation.id);
  const args = operation.args;
  if (operation.kind === "release-export") {
    fields(args, ["exportId", "sha256"]);
    if (typeof args.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(args.sha256)) throw new Error("Invalid export acknowledgment");
    return { kind: "release-export", exportId: artifactId(args.exportId), sha256: args.sha256 };
  }
  if (operation.kind === "stores" && args.links !== undefined) {
    fields(args, ["links"]);
    if (!plainObject(args.links) || Object.entries(args.links).some(([key, stream]) => storeScope(key) === "global" || !isMachineId(stream)))
      throw new Error("Invalid linked store inventory request");
    return { kind: "stores", links: args.links as Record<string, string> };
  }
  if (operation.kind === "stores" || operation.kind === "inventory" && Object.keys(args).length === 0) { fields(args, []); return { kind: "stores" }; }
  if (operation.kind === "inventory" || operation.kind === "enable-capture" || operation.kind === "recheck-store") {
    fields(args, ["storeKey"]);
    const key = storeKey(args.storeKey);
    if (operation.kind === "enable-capture" && storeScope(key) === "worktree" ||
        operation.kind === "recheck-store" && storeScope(key) !== "worktree") throw new Error("Invalid store scope");
    return { kind: operation.kind, key };
  }
  if (operation.kind === "export") {
    const relayRefs = "relayRefsV1" in args;
    const memoryReplay = "memoryReplayV1" in args;
    const key = storeKey(args.storeKey);
    const bulk = "bulkStoreV1" in args;
    const bulkBytes = bulkOffer(args.bulkStoreV1);
    fields(args, ["storeKey", "after", "targetBytes", "batchId", ...(relayRefs ? ["relayRefsV1"] : []), ...(bulk ? ["bulkStoreV1"] : []), ...(memoryReplay ? ["memoryReplayV1"] : [])]);
    if ((bulk && bulkBytes === undefined) || (relayRefs && (args.relayRefsV1 !== true || ports.config.role !== "box")) ||
        typeof args.after !== "number" || !Number.isSafeInteger(args.after) || args.after < 0 ||
        typeof args.targetBytes !== "number" || !Number.isSafeInteger(args.targetBytes) || args.targetBytes < 1 ||
        args.targetBytes > ports.config.limits.hardBatchBytes || !validUnicode(args.batchId) || !args.batchId) {
      throw new Error("Invalid export request");
    }
    let memoryReplayBefore: number | undefined;
    if (memoryReplay) {
      const cut = args.memoryReplayV1;
      if (ports.config.role !== "box" || storeScope(key) === "worktree" || typeof cut !== "number" ||
          !Number.isSafeInteger(cut) || cut < 0 || cut > args.after) throw new Error("Invalid memory replay cut");
      memoryReplayBefore = cut;
    }
    return { kind: "export", key, after: args.after, targetBytes: args.targetBytes, batchId: args.batchId,
      ...(relayRefs && { relayRefs: true }), ...(memoryReplayBefore !== undefined && { memoryReplayBefore }),
      ...(bulkBytes !== undefined && { bulkBytes }) };
  }
  if (operation.kind === "split") {
    fields(args, ["artifactId", "manifestDigest", "head", "pageBytes", "index"]);
    if (typeof args.manifestDigest !== "string" || !/^[a-f0-9]{64}$/.test(args.manifestDigest) ||
        typeof args.head !== "string" || !/^[a-f0-9]{64}$/.test(args.head) ||
        typeof args.pageBytes !== "number" || !Number.isSafeInteger(args.pageBytes) || args.pageBytes < 1 ||
        args.pageBytes > pageLimits(ports.config.limits).manifestBytes ||
        typeof args.index !== "number" || !Number.isSafeInteger(args.index) || args.index < 0) throw new Error("Invalid manifest page request");
    return { kind: "split", artifact: artifactId(args.artifactId), digest: args.manifestDigest,
      head: args.head, pageBytes: args.pageBytes, index: args.index };
  }
  if (operation.kind === "assemble") {
    fields(args, ["sourceMachine", "transferId", "artifactId", "sha256"]);
    if (!enrolledSource(args.sourceMachine, ports) || typeof args.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(args.sha256)) {
      throw new Error("Invalid assembly request");
    }
    return { kind: "assemble", sourceMachine: args.sourceMachine, transferId: artifactId(args.transferId),
      artifact: artifactId(args.artifactId), sha256: args.sha256 };
  }
  if (operation.kind === "cursor") {
    fields(args, ["storeKey", "sourceMachine", "stream"]);
    if (!enrolledSource(args.sourceMachine, ports) || !isMachineId(args.stream)) throw new Error("Invalid cursor identity");
    return { kind: "cursor", key: storeKey(args.storeKey), sourceMachine: args.sourceMachine, stream: args.stream };
  }
  if (operation.kind === "receipt") {
    fields(args, ["storeKey", "sourceMachine", "batchId"]);
    if (!enrolledSource(args.sourceMachine, ports) || !validUnicode(args.batchId) || !args.batchId) throw new Error("Invalid receipt identity");
    return { kind: "receipt", key: storeKey(args.storeKey), sourceMachine: args.sourceMachine, batchId: args.batchId };
  }
  if (operation.kind === "import") {
    const bulk = "bulk" in args ? parseBulkEncoding(args.bulk, Number.MAX_SAFE_INTEGER) : undefined;
    fields(args, ["storeKey", "sourceMachine", "transferId", "artifactId", "sha256", "header", ...(bulk ? ["bulk"] : [])]);
    const key = storeKey(args.storeKey);
    if (!enrolledSource(args.sourceMachine, ports) || typeof args.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(args.sha256)) {
      throw new Error("Invalid import identity or digest");
    }
    assertBatchHeader(args.header);
    if (args.header.storeKey !== key || args.header.senderMachine !== args.sourceMachine || args.header.count === 0) {
      throw new Error("Invalid import header");
    }
    return { kind: "import", key, sourceMachine: args.sourceMachine, transferId: artifactId(args.transferId),
      artifact: artifactId(args.artifactId), sha256: args.sha256, header: args.header, ...(bulk && { bulk }) };
  }
  throw new Error("Invalid agent operation kind");
}
function openStore(ports: AgentPorts, key: StoreKey, allowUnassigned = false): Store {
  const store = ports.openStore(key);
  if (Number(store.db.pragma("user_version")) !== SCHEMA_VERSION) throw new Error("Unsupported store schema");
  const meta = store.db.prepare("SELECT machine_id, store_key FROM roam_meta WHERE id = 1")
    .get() as { machine_id: string; store_key: string | null } | undefined;
  if (!meta || meta.machine_id !== ports.config.machineId ||
      (meta.store_key !== key && !(allowUnassigned && meta.store_key === null))) throw new Error("Store identity does not match");
  return store;
}
function inventory(ports: AgentPorts, key: StoreKey): JsonObject {
  const { db } = openStore(ports, key);
  const meta = db.prepare("SELECT machine_id, stream_id, capture_enabled, roamable FROM roam_meta WHERE id = 1")
    .get() as { machine_id: string; stream_id: string; capture_enabled: number; roamable: number };
  const through = (db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM roam_changes").get() as { seq: number }).seq;
  if (!isMachineId(meta.stream_id) || !Number.isSafeInteger(through) || through < 0) throw new Error("Invalid store inventory");
  const cap = bulkStagingCap(ports.config.limits);
  return { protocol: 1, schema: SCHEMA_VERSION, machineId: meta.machine_id, storeKey: key, stream: meta.stream_id,
    through, captureEnabled: meta.capture_enabled === 1, roamable: meta.roamable === 1, ...(cap > 0 && { bulkStoreV1: cap }),
    ...(ports.config.role === "box" && { ledgerProofV1: true, repoMemoryStartV1: true, ledgerProofBytes: ports.config.limits.replyBytes, sealedThrough: sealedThrough(db), relayRefsV1: true, ...(storeScope(key) !== "worktree" && { memoryReplayV1: true }) }),
    ...(key.startsWith("worktree:") ? { sessions: (db.prepare("SELECT id FROM sessions ORDER BY id").all() as { id: string }[]).map(row => row.id) } : {}) };
}
function receiptRow(db: Store["db"], machine: string, batchId: string): ReceiptRow | undefined {
  const row = db.prepare("SELECT peer_stream, after_seq, through_seq, sha256 FROM roam_receipts WHERE peer_machine = ? AND batch_id = ?")
    .get(machine, batchId) as ReceiptRow | undefined;
  if (!row) return undefined;
  const cursor = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?")
    .get(machine, row.peer_stream) as { last_seq: number } | undefined;
  if (!isMachineId(row.peer_stream) || !Number.isSafeInteger(row.after_seq) || !Number.isSafeInteger(row.through_seq) ||
      row.after_seq < 0 || row.through_seq <= row.after_seq || !/^[a-f0-9]{64}$/.test(row.sha256) ||
      !cursor || !Number.isSafeInteger(cursor.last_seq) || cursor.last_seq < row.through_seq) {
    throw new Error("Durable receipt has no committed cursor");
  }
  return row;
}
function receipt(db: Store["db"], request: ImportRequest): ApplyReceipt | null {
  const row = receiptRow(db, request.sourceMachine, request.header.batchId);
  if (!row) return null;
  if (row.peer_stream !== request.header.senderStream || row.after_seq !== request.header.after ||
      row.through_seq !== request.header.through || row.sha256 !== request.sha256) throw new Error("Conflicting durable batch receipt");
  return { batchId: request.header.batchId, stream: row.peer_stream, through: row.through_seq, sha256: row.sha256, applyMs: null };
}
function receiptValue(value: ApplyReceipt): JsonObject {
  return { batchId: value.batchId, stream: value.stream, through: value.through, sha256: value.sha256, applyMs: value.applyMs };
}
function successBound(operation: Operation, request: Request, ports: AgentPorts): JsonObject | null {
  if (request.kind === "enable-capture") return { storeKey: request.key, enabled: true };
  if (request.kind === "recheck-store") return { storeKey: request.key, valid: true };
  if (request.kind === "assemble") return { artifactId: request.artifact, sha256: request.sha256, byteLength: Number.MAX_SAFE_INTEGER };
  if (request.kind === "import") return { batchId: request.header.batchId, stream: request.header.senderStream,
    through: request.header.through, sha256: request.sha256, applyMs: Number.MAX_VALUE };
  if (request.kind !== "export") return null;
  const max = Number.MAX_SAFE_INTEGER, digest = "f".repeat(64);
  return { header: { protocol: 1, schema: SCHEMA_VERSION, batchId: request.batchId, senderMachine: ports.config.machineId,
    senderStream: ports.config.machineId, storeKey: request.key, after: request.after, through: max, count: max },
    artifact: { id: operation.id, kind: request.bulkBytes ? "bulk-batch" : "batch", byteLength: max, sha256: digest, manifestDigest: digest,
      head: digest, pageBytes: max, pageCount: max },
    ...(request.bulkBytes && { bulk: { rawBytes: request.bulkBytes, rawSha256: digest } }) };
}
function sessionHome(ports: AgentPorts, id: string) {
  return replicationHome(() => openStore(ports, "global").db, id);
}
function pageLimits(limits: Limits): Limits {
  const envelope = outcome(0, "complete", "x".repeat(128), { page: null });
  const overhead = Buffer.byteLength(JSON.stringify(envelope)) - Buffer.byteLength("null");
  const available = limits.replyBytes - overhead;
  if (!Number.isSafeInteger(available) || available <= 0) throw new Error("Reply limit is too small for a manifest page");
  return { ...limits, manifestBytes: Math.min(limits.manifestBytes, available) };
}
function bulkExportHeader(result: JsonObject, request: ExportRequest, limits: Limits): BulkEncoding | undefined {
  return "bulk" in result ? parseBulkEncoding(result.bulk, Math.min(limits.bulkMaxBytes, request.bulkBytes ?? 0)) : undefined;
}
function snapshot(result: JsonObject, request: ExportRequest, store: Store, ports: AgentPorts): StoreBatchArtifact {
  if (typeof result.file !== "string" || typeof result.byteLength !== "number" || !Number.isSafeInteger(result.byteLength) ||
      result.byteLength < 1 || typeof result.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(result.sha256)) {
    throw new Error("Invalid saved export snapshot");
  }
  assertBatchHeader(result.header);
  const header = result.header;
  const bulk = bulkExportHeader(result, request, ports.config.limits);
  const directory = join(dirname(resolve(store.db.raw.name)), ".roam-batches");
  const name = basename(result.file);
  if (dirname(resolve(result.file)) !== directory || name.endsWith(".gz") !== !!bulk ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.ndjson(?:\.gz)?$/.test(name) ||
      header.storeKey !== request.key || header.batchId !== request.batchId || header.after !== request.after ||
      header.senderMachine !== ports.config.machineId) throw new Error("Conflicting saved export snapshot");
  return { file: result.file, byteLength: result.byteLength, sha256: result.sha256, header, ...(bulk && { bulk }) };
}
function outgoingManifest(ports: AgentPorts, id: string): ArtifactManifest | null {
  if (!existsSync(join(ports.root, "outgoing", "quota.db"))) return null;
  const staging = openOutgoingStaging(ports.root, ports.config.limits, false);
  try { return staging.inspect(id).current; } finally { staging.close(); }
}
function verifyOutgoing(ports: AgentPorts, manifest: ArtifactManifest): void {
  for (const chunk of manifest.chunks) {
    const bytes = readPrivate(sourceChunk(ports.root, manifest.id, chunk.index, chunk.sha256), chunk.rawLength);
    if (bytes.length !== chunk.rawLength || hash(bytes) !== chunk.sha256) throw new Error("Corrupt outgoing artifact");
  }
}
async function exportValue(operation: Operation, request: ExportRequest, ports: AgentPorts): Promise<JsonObject> {
  const store = openStore(ports, request.key);
  let saved = ports.journal.read(operation.id).find(action => action.action === "export-snapshot");
  if (!saved) {
    if (request.memoryReplayBefore !== undefined) enqueueMemoryReplay(store.db, request.memoryReplayBefore);
    const batch = await exportStoreBatch(store.db, request, store.policy, ports.config.limits);
    try {
      ports.journal.record(operation.id, "export-snapshot", { file: batch.file, byteLength: batch.byteLength,
        sha256: batch.sha256, header: { ...batch.header }, ...(batch.bulk && { bulk: { ...batch.bulk } }) });
    } catch {
      try {
        if (!ports.journal.read(operation.id).some(action => action.action === "export-snapshot" && action.result.file === batch.file)) {
          verifyStagedFile(batch.file, batch);
          unlinkSync(batch.file);
        }
      } catch { /* Unknown ownership remains fail-closed for the later sweep. */ }
      throw new PendingOperation("Export snapshot is pending reconciliation");
    }
    saved = ports.journal.read(operation.id).find(action => action.action === "export-snapshot");
  }
  if (!saved) throw new Error("Export snapshot was not recorded");
  const batch = snapshot(saved.result, request, store, ports);
  if (!batch.bulk && batch.byteLength > ports.config.limits.hardBatchBytes) {
    if (batch.header.count === 1) {
      const bytes = readPrivate(batch.file, HARD_BATCH_BYTES);
      if (bytes.length !== batch.byteLength || hash(bytes) !== batch.sha256) throw new Error("Export snapshot changed");
      const line = bytes.toString("utf8").split("\n")[1];
      const record = batchRecord(parseRoamJson(line), request.key);
      if (!("relayedChangeId" in record) && !("withheld" in record)) throw new Error(`Roaming row ${record.entity}/${record.rowKey} exceeds the configured batch limit`);
    }
    throw new Error("Export exceeds the configured batch limit");
  }
  if (batch.header.count === 0) return { header: { ...batch.header }, artifact: null };
  let manifest = outgoingManifest(ports, operation.id);
  if (manifest) {
    if (manifest.kind !== storeArtifactKind(batch.bulk) || manifest.byteLength !== batch.byteLength || manifest.sha256 !== batch.sha256) {
      throw new Error("Conflicting outgoing export artifact");
    }
    verifyOutgoing(ports, manifest);
  } else {
    verifyStagedFile(batch.file, batch);
    manifest = await stageArtifact(batch.file, storeArtifactKind(batch.bulk), ports.config.limits, { root: ports.root, artifactId: operation.id });
    if (manifest.byteLength !== batch.byteLength || manifest.sha256 !== batch.sha256) throw new Error("Export snapshot changed during staging");
  }
  const limits = pageLimits(ports.config.limits);
  const pages = createManifestPages(manifest, limits);
  return { header: { ...batch.header }, ...(batch.bulk && { bulk: { ...batch.bulk } }),
    artifact: { id: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength,
    sha256: manifest.sha256, manifestDigest: manifestDigest(manifest), head: pages.head,
    pageBytes: limits.manifestBytes, pageCount: pages.pages.length } };
}
function verifyExportResult(operation: Operation, request: ExportRequest, ports: AgentPorts, value: JsonObject): void {
  assertBatchHeader(value.header);
  if (value.header.storeKey !== request.key || value.header.batchId !== request.batchId ||
      value.header.senderMachine !== ports.config.machineId || value.header.after !== request.after) throw new Error("Conflicting export evidence");
  if (value.header.count === 0) {
    if (value.artifact !== null) throw new Error("Conflicting empty export evidence");
    return;
  }
  const artifact = value.artifact;
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact) || artifact.id !== operation.id ||
      typeof artifact.manifestDigest !== "string" || typeof artifact.pageBytes !== "number" ||
      !Number.isSafeInteger(artifact.pageBytes) || artifact.pageBytes < 1) throw new Error("Invalid export evidence");
  const manifest = outgoingManifest(ports, operation.id);
  const kind = storeArtifactKind(bulkExportHeader(value, request, ports.config.limits));
  if (!manifest || manifest.kind !== kind || artifact.kind !== kind || manifestDigest(manifest) !== artifact.manifestDigest ||
      manifest.sha256 !== artifact.sha256 || manifest.byteLength !== artifact.byteLength) throw new Error("Missing export artifact");
  verifyOutgoing(ports, manifest);
  const limits = pageLimits(ports.config.limits);
  if (artifact.pageBytes > limits.manifestBytes) throw new Error("Export page limit changed");
  const pages = createManifestPages(manifest, { ...limits, manifestBytes: artifact.pageBytes });
  if (pages.head !== artifact.head || pages.pages.length !== artifact.pageCount) throw new Error("Conflicting export pages");
}
function cleanupSnapshot(operation: Operation, request: ExportRequest, ports: AgentPorts): void {
  try {
    const saved = ports.journal.read(operation.id).filter(action => action.action === "export-snapshot");
    const store = openStore(ports, request.key);
    for (const action of saved) {
      try {
        const batch = snapshot(action.result, request, store, ports);
        verifyStagedFile(batch.file, batch);
        unlinkSync(batch.file);
      } catch { /* Keep any snapshot whose path or content cannot be verified. */ }
    }
  } catch { /* A committed export does not depend on temporary-file cleanup. */ }
}
function splitValue(ports: AgentPorts, request: Extract<Request, { kind: "split" }>): JsonObject {
  const staging = openOutgoingStaging(ports.root, ports.config.limits, false);
  let manifest: ArtifactManifest | null;
  try { manifest = staging.get(request.artifact, request.digest); } finally { staging.close(); }
  if (!manifest) {
    const saved = ports.journal.read(request.artifact).find(row => row.action === "done")?.result.value;
    const descriptor = plainObject(saved) ? saved.artifact : undefined;
    if (plainObject(descriptor) && descriptor.kind === "bulk-batch" && descriptor.manifestDigest === request.digest)
      throw new MissingStagedArtifactError("The committed bulk export is unavailable");
    throw new Error("Outgoing artifact is not committed");
  }
  const pages = createManifestPages(manifest, { ...pageLimits(ports.config.limits), manifestBytes: request.pageBytes });
  if (pages.head !== request.head || request.index >= pages.pages.length) throw new Error("Invalid manifest page digest or index");
  return { page: JSON.parse(pages.pages[request.index].toString("utf8")) as JsonObject };
}
async function assembleValue(ports: AgentPorts, request: AssembleRequest): Promise<JsonObject | null> {
  let release = acquireTransferLease(ports.root, request.sourceMachine, ports.config.limits.peerConcurrency);
  if (!release) return null;
  let releaseArtifact: (() => void) | null = null;
  try {
    const staging = openStaging(ports.root, request.sourceMachine, ports.config.limits);
    try {
      const manifest = staging.manifestFor(request.transferId);
      if (manifest.id !== request.artifact || manifest.sha256 !== request.sha256) throw new Error("Conflicting staged artifact");
      if (manifest.kind === "bulk-batch") {
        releaseArtifact = acquireBulkArtifactLease(ports.root, manifest.id);
        if (!releaseArtifact) return null;
        release(); release = null;
        await staging.assembleBulk(manifest);
      } else staging.assemble(manifest);
      return { artifactId: manifest.id, sha256: manifest.sha256, byteLength: manifest.byteLength };
    } finally { staging.close(); }
  } finally { try { release?.(); } finally { releaseArtifact?.(); } }
}
function cleanReceipt(staging: StagingStore, request: ImportRequest, store: Store, ports: AgentPorts): void {
  const manifest = staging.manifestFor(request.transferId);
  if (manifest.id !== request.artifact || manifest.sha256 !== request.sha256 || manifest.kind !== storeArtifactKind(request.bulk)) {
    throw new Error("Conflicting staged artifact");
  }
  if (!receipt(store.db, request)) throw new Error("Durable receipt is missing");
  staging.release(manifest.id, request.transferId);
  staging.removeAfterReceipt(manifest, { artifactId: manifest.id, sha256: manifest.sha256 }, () => receipt(store.db, request) !== null);
  releaseJournalArtifact(ports.journal, manifest.id);
}
function retryCleanup(ports: AgentPorts, request: ImportRequest): void {
  let release: (() => void) | null = null;
  try {
    if (!existsSync(join(ports.root, "incoming", request.sourceMachine, "quota.db"))) return;
    release = request.bulk ? acquireBulkArtifactLease(ports.root, request.artifact)
      : acquireTransferLease(ports.root, request.sourceMachine, ports.config.limits.peerConcurrency);
    if (!release) return;
    const staging = openStaging(ports.root, request.sourceMachine, ports.config.limits);
    try { cleanReceipt(staging, request, openStore(ports, request.key), ports); } finally { staging.close(); }
  } catch { /* Retain evidence if cleanup or receipt verification fails. */ }
  finally { try { release?.(); } catch { /* Cleanup cannot change a committed result. */ } }
}
function commitImport(operation: Operation, ports: AgentPorts, committed: ApplyReceipt): Outcome<JsonObject> {
  const value = receiptValue(committed);
  try { ports.journal.record(operation.id, "done", { value }); }
  catch { return outcome(3, "Operation result is pending reconciliation", operation.id); }
  return outcome(0, "complete", operation.id, value);
}
async function importBatch(operation: Operation, request: ImportRequest, ports: AgentPorts): Promise<Outcome<JsonObject>> {
  const store = openStore(ports, request.key);
  const prior = receipt(store.db, request);
  if (prior) {
    const result = commitImport(operation, ports, prior);
    retryCleanup(ports, request);
    return result;
  }
  const release = request.bulk ? acquireBulkArtifactLease(ports.root, request.artifact)
    : acquireTransferLease(ports.root, request.sourceMachine, ports.config.limits.peerConcurrency);
  if (!release) return outcome(3, ARTIFACT_PEER_SLOT_BUSY, operation.id);
  try {
    let committed = receipt(store.db, request);
    if (committed) {
      const result = commitImport(operation, ports, committed);
      try {
        const staging = openStaging(ports.root, request.sourceMachine, ports.config.limits);
        try { cleanReceipt(staging, request, store, ports); } finally { staging.close(); }
      } catch { /* Retain evidence when cleanup is unavailable. */ }
      return result;
    }
    const staging = openStaging(ports.root, request.sourceMachine, ports.config.limits);
    try {
      const manifest = staging.manifestFor(request.transferId);
      if (manifest.id !== request.artifact || manifest.sha256 !== request.sha256 || manifest.kind !== storeArtifactKind(request.bulk)) {
        throw new Error("Conflicting staged artifact");
      }
      for (const action of ports.journal.read(operation.id)) {
        if (action.action !== "validation-attempt" || typeof action.result.attemptId !== "string") continue;
        try { staging.cancelValidationCopy(manifest, action.result.attemptId, () => true, request.bulk?.rawBytes); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== "Validation reservation is missing") throw error;
        }
      }
      const attemptId = randomUUID();
      ports.journal.record(operation.id, "validation-attempt", { attemptId });
      const now = Date.now(), limit = ports.config.limits;
      const homeHistoryDb = () => openStore(ports, "global").db;
      const options = { hubMachine: ports.config.hubMachineId, effects: store.effects, now,
        sessionHome: (id: string) => replicationHome(homeHistoryDb, id), homeHistoryDb };
      const evidence = { header: request.header, sha256: manifest.sha256, byteLength: manifest.byteLength };
      if (request.bulk) {
        committed = await receiveBulk({ ...evidence, bulk: request.bulk }, limit,
          raw => applyBulkBatch(store.db, evidence, raw, { ...options, maxRows: limit.bulkApplyRows, beforeApply: ports.beforeApply,
            withWindow: bulkApplyLease(ports.root, request.sourceMachine, limit, ports.beforeApply !== undefined) }),
          { staging, manifest, attempt: attemptId });
      } else {
        let reserved = false;
        try {
          const input = staging.reserveValidationCopy(manifest, attemptId);
          reserved = true;
          const validated = await validateBatch({ ...evidence, file: input },
            { storeKey: request.key, senderMachine: request.sourceMachine, senderStream: request.header.senderStream, now,
              peerToHub: ports.config.role === "hub" });
          const file = staging.promoteValidationCopy(manifest, attemptId, validated.file);
          reserved = false;
          await ports.beforeApply?.();
          committed = applyBatch(store.db, { ...validated, file }, options);
        } catch (error) {
          if (reserved) staging.cancelValidationCopy(manifest, attemptId, () => true);
          throw error;
        }
      }
      const result = commitImport(operation, ports, committed);
      try { cleanReceipt(staging, request, store, ports); }
      catch { /* The receipt is durable. Retain anything that cannot be verified or released. */ }
      return result;
    } finally { staging.close(); }
  } finally { release(); }
}

/** Production callers share the default staging root. Tests may inject an isolated root. */
export function createAgentPorts(ports: Omit<AgentPorts, "root"> & { root?: string }): AgentPorts {
  return { ...ports, root: ports.root ?? defaultStagingRoot() };
}

function artifactFailure(ports: AgentPorts, code: 1 | 2 | 3, reason: string): Buffer {
  const bytes = Buffer.from(JSON.stringify({ code, reason }));
  if (bytes.length > ports.config.limits.replyBytes) throw new Error("Artifact reply exceeds its limit");
  return bytes;
}

export const UNSCOPED_BOX_ARTIFACT_REFUSAL = "Only batch artifacts can arrive on a box outside a context move.";

/** Route the internal artifact argv while leaving the byte payload untouched. */
export async function dispatchArtifactCommand(
  argv: readonly string[], stdin: Buffer | undefined, sourceMachine: string, ports: AgentPorts,
): Promise<Buffer> {
  if (!Array.isArray(argv) || argv.length !== 4 || argv[0] !== "roam" || argv[1] !== "artifact" || argv[2] !== "receive" ||
      typeof argv[3] !== "string" || Buffer.byteLength(argv[3]) > ports.config.limits.replyBytes) {
    return artifactFailure(ports, 2, "Invalid artifact command");
  }
  let input: unknown;
  try { input = parseRoamJson(argv[3]); }
  catch { return artifactFailure(ports, 2, "Invalid artifact command"); }
  const request = input as { operation?: { args?: { kind?: unknown } } } | null;
  if (ports.config.role === "box" && !isStoreArtifactKind(request?.operation?.args?.kind)) {
    return artifactFailure(ports, 2, UNSCOPED_BOX_ARTIFACT_REFUSAL);
  }
  return handleAgentArtifactRequest(input, stdin, sourceMachine, ports);
}

/** The source identity comes from the authenticated caller, never the request body. */
export async function handleAgentArtifactRequest(
  input: unknown, stdin: Buffer | undefined, sourceMachine: string, ports: AgentPorts,
  acceptConversation?: (id: unknown) => boolean,
): Promise<Buffer> {
  const reply = (code: 1 | 2 | 3, reason: string) => artifactFailure(ports, code, reason);
  if (!input || typeof input !== "object" || Array.isArray(input) || !enrolledSource(sourceMachine, ports)) {
    return reply(2, "Invalid artifact request");
  }
  const operation = (input as { operation?: Operation }).operation;
  if (!operation || operation.machineId !== ports.config.machineId || operation.expectedEpoch !== null || operation.kind !== "artifact-transfer") {
    return reply(2, "Invalid artifact operation");
  }
  let release: (() => void) | null = null, releaseArtifact: (() => void) | null = null;
  try {
    const bulk = operation.args?.kind === "bulk-batch";
    if (bulk) {
      releaseArtifact = acquireBulkArtifactLease(ports.root, operation.args.artifactId as string);
      if (!releaseArtifact) return reply(3, ARTIFACT_PEER_SLOT_BUSY);
    }
    if (!bulk || (input as { action?: unknown }).action !== "assemble") {
      release = acquireTransferLease(ports.root, sourceMachine, ports.config.limits.peerConcurrency);
      if (!release) return reply(3, ARTIFACT_PEER_SLOT_BUSY);
    }
    const conversation = operation.args?.kind === "conversation-feed";
    if (conversation && (ports.config.role !== "box" || !acceptConversation?.(operation.args.artifactId)))
      return reply(2, "There is no matching conversation feed offer");
    const store = openStaging(ports.root, sourceMachine, ports.config.limits);
    try {
      const response = await handleArtifactRequest(input, stdin, { store, journal: ports.journal,
        machineId: ports.config.machineId, limits: ports.config.limits });
      const decoded = JSON.parse(response.toString("utf8")) as { code?: unknown; reason?: unknown };
      if (decoded.code === 1 && typeof decoded.reason === "string" && decoded.reason.startsWith("Staging full (quota) at ")) {
        return reply(3, decoded.reason);
      }
      return response;
    } finally { store.close(); }
  } catch (error) {
    if (error instanceof StagingFullError) return reply(3, error.message);
    return reply(1, "Artifact request failed");
  } finally { try { release?.(); } finally { releaseArtifact?.(); } }
}

/** Dispatch a local operation after reserving its immutable arguments. */
export async function handleAgentOperation(operation: Operation, ports: AgentPorts): Promise<Outcome<JsonObject>> {
  const limit = ports.config.limits.replyBytes;
  if (!Number.isSafeInteger(limit) || limit < Buffer.byteLength(JSON.stringify(outcome(1, "", "")))) {
    throw new Error("Reply limit is too small for an agent outcome");
  }
  const result = await dispatchAgentOperation(operation, ports);
  if (Buffer.byteLength(JSON.stringify(result)) <= limit) return result;
  const code = result.code === 0 ? 1 : result.code;
  for (const [reason, id] of [["Reply exceeds its limit", result.operationId], ["Reply too small", ""], ["", ""]]) {
    const failure = outcome(code, reason, id);
    if (Buffer.byteLength(JSON.stringify(failure)) <= limit) return failure;
  }
  throw new Error("Reply limit is too small for an agent outcome");
}

async function dispatchAgentOperation(operation: Operation, ports: AgentPorts): Promise<Outcome<JsonObject>> {
  let id = "";
  let request: Request, recoveryKind: "mirror-export" | "sync-handshake" | "supervisor-retire" | undefined;
  try {
    if (!plainObject(operation) || !plainObject(operation.args) ||
        ("header" in operation.args && !plainObject(operation.args.header))) throw new Error("Invalid operation object");
    operation = structuredClone(operation);
    id = artifactId(operation.id);
    if (["mirror-export", "sync-handshake", "supervisor-retire"].includes(operation.kind)) {
      const config = ports.config;
      if (operation.machineId !== config.machineId || !isMachineId(operation.args.sourceMachine)) return outcome(2, "recovery-request-invalid", id);
      recoveryKind = operation.kind as typeof recoveryKind;
      if (operation.kind === "sync-handshake") {
        if (config.role !== "hub" || !config.peers.some(peer => peer.machineId === operation.args.sourceMachine) || operation.expectedEpoch !== null || Object.keys(operation.args).join() !== "sourceMachine") return outcome(1, "recovery-authority-unavailable", id);
        const db = openDbReadOnly(join(dirname(ports.openStore("global").db.raw.name), "roam", "journal.db"));
        if (!db) return outcome(3, "revocation-evidence-unavailable", id);
        try { return outcome(0, "sync-handshake", id, { ...syncHandshake(db, operation.args.sourceMachine) }); } finally { db.close(); }
      }
      if (config.role !== "box" || operation.args.sourceMachine !== config.hubMachineId) return outcome(1, "recovery-authority-unavailable", id);
      if (operation.kind === "supervisor-retire") {
        if (operation.expectedEpoch !== null || Object.keys(operation.args).sort().join() !== "reply,sourceMachine") return outcome(2, "recovery-request-invalid", id);
        return await requestSupervisorRetirement(dirname(ports.openStore("global").db.raw.name), operation, config);
      }
      if (!config.enabled) return outcome(1, "roaming-disabled", id);
      if (!["moveId,sessionId,sourceMachine", "moveId,prefix,sessionId,sourceMachine"].includes(Object.keys(operation.args).sort().join()) || typeof operation.args.sessionId !== "string" || !operation.args.sessionId || !Number.isSafeInteger(operation.expectedEpoch)) return outcome(2, "recovery-request-invalid", id);
      const home = sessionHome(ports, operation.args.sessionId);
      if (!home || home === "unknown" || home === "conflict" || home.machineId !== config.machineId || home.epoch !== operation.expectedEpoch || home.moveId !== operation.args.moveId) return outcome(1, "mirror-home-changed", id);
      const local = ports.openStore("global").db.prepare("SELECT file,cwd FROM roam_locations WHERE session_id=?").get(home.sessionId) as { file: string; cwd: string } | undefined;
      if (!local) return outcome(1, "participant-location-unavailable", id);
      const prior = ports.journal.begin(operation);
      if (prior.kind === "done") return prior.result as unknown as Outcome<JsonObject>;
      const source = await inspectSession(local.file, home.sessionId, undefined, config.limits);
      if (source.cwd !== local.cwd) return outcome(1, "participant-file-mismatch", id);
      const range = exportMirrorRange(source, (operation.args.prefix ?? null) as MirrorPrefix | null, join(ports.root, "mirror-exports"));
      let artifact;
      try { artifact = range.file === null ? null : await stageArtifact(range.file, "session", config.limits, { root: ports.root, artifactId: id }); }
      finally { if (range.file !== null) unlinkSync(range.file); }
      const result = outcome(0, range.reason, id, JSON.parse(JSON.stringify({ source, artifact, mode: range.mode, offset: range.offset, reason: range.reason })) as JsonObject);
      ports.journal.record(id, "done", result as unknown as JsonObject); return result;
    }
    const moveKinds = ["session-inspect", "session-freeze", "session-unfreeze", "session-shutdown", "session-retire", "session-readmit", "move-location", "move-diagnostics", "move-prerequisites", "move-seed", "move-observation", "move-retire-failed", "move-export", "move-import", "move-verify", "move-readmit", "move-cleanup", "move-abort-workspace", "move-cleanup-terminal", "move-intercom-inspect", "move-intercom-checkGeneration", "move-intercom-ready", "move-presentation-authority", "move-ready-target", "move-workspace-map", "move-owner-observation", "move-abort-authority", "move-retire-authority", "move-rollback-authority"];
    if (moveKinds.includes(operation.kind) || operation.kind === "session-start" && operation.args.prepared) {
      const authority = ["move-abort-authority", "move-retire-authority", "move-rollback-authority"].includes(operation.kind);
      const readonly = ["move-workspace-map", "move-owner-observation"].includes(operation.kind);
      const requester = operation.args.requesterMachine;
      if (operation.machineId !== ports.config.machineId || !(Number.isSafeInteger(operation.expectedEpoch) && Number(operation.expectedEpoch) >= 1 || readonly && operation.expectedEpoch === null) ||
          typeof operation.args.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(operation.args.sessionId) ||
          typeof operation.args.moveId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operation.args.moveId)) return outcome(2, "move-request-invalid", id);
      if (!ports.config.enabled) return outcome(1, "roaming-disabled", id);
      if (authority ? typeof requester !== "string" || !(requester === ports.config.machineId || ports.config.peers.some(peer => peer.machineId === requester)) : operation.args.sourceMachine !== ports.config.hubMachineId) return outcome(1, "move-authority-unavailable", id);
      if (!ports.move) return outcome(1, "adapter-unbound:moveControl", id);
      try { return await ports.move(operation); }
      catch (error) {
        const cause = moveFailureCause(error), exported = operation.args.exported;
        const stage = operation.kind === "move-import"
          ? plainObject(exported) && plainObject(exported.workspace) ? exported.workspace.stage : undefined
          : operation.args.stage;
        return { ...outcome(1, cause, id), causeCode: cause, failure: moveFailureDetail(error, moveOperationStep(operation.kind, stage)),
          epoch: operation.expectedEpoch, repairCommand: "spider roam doctor" };
      }
    }
    if (["session-start", "session-stop", "session-resume"].includes(operation.kind)) {
      const { handleSessionOperation } = await import("./participant-runtime");
      return await handleSessionOperation(operation, ports);
    }
    if (operation.kind === "join-unplanned") {
      return outcome(0, "complete", id, receiveUnplannedJoin(ports.openStore("global").db, ports.config, operation));
    }
    if (operation.kind === "ledger-proof") {
      if (proofFrameBytes(operation) > ports.config.limits.replyBytes) return outcome(2, "Invalid agent operation", id);
      const result = outcome(0, "complete", id, receiveProof(ports, operation));
      const frame = { ok: true, value: { version: 1, outcome: result } };
      if (Buffer.byteLength(JSON.stringify(frame)) > ports.config.limits.replyBytes) return outcome(1, "Reply exceeds its limit", id);
      return result;
    }
    request = parseRequest(operation, ports);
  } catch (error) {
    if (error instanceof RegisteredStoreRefusal && operation?.kind === "join-unplanned") return outcome(1, "registered-store-unavailable", id);
    if (error instanceof HistoryRequired) return outcome(1, error.message, id);
    if (recoveryKind) return { ...outcome(1, "Agent operation failed", id), operationKind: recoveryKind, causeCode: causeCode(error, recoveryKind) };
    return outcome(2, error instanceof ReadinessParseError ? error.reason : "Invalid agent operation", id);
  }
  if (!["export", "release-export", "split"].includes(request.kind)) return dispatchParsedOperation(operation, request, ports, id);
  let release: (() => void) | null;
  try {
    release = request.kind === "export" && request.bulkBytes !== undefined ? acquireBulkArtifactLease(ports.root, id)
      : acquireTransferLease(ports.root, ports.config.hubMachineId, ports.config.limits.peerConcurrency);
  } catch { return outcome(3, "Artifact lease is unavailable", id); }
  if (!release) return outcome(3, "Artifact operation is waiting for a peer slot", id);
  try { return await dispatchParsedOperation(operation, request, ports, id); }
  finally { release(); }
}
// Called under the transfer lease before starting a release operation.
function expiredRelease(operation: Operation, request: Extract<Request, { kind: "release-export" }>, ports: AgentPorts): Outcome<JsonObject> {
  const refused = () => outcome(1, "Release evidence is unavailable", operation.id);
  try {
    if (operation.id !== `release-${request.exportId}` || !ports.journal.lookupOperation ||
        ports.journal.lookupOperation(request.exportId) !== null || ports.journal.lookupOperation(operation.id) !== null) return refused();
    const staging = openOutgoingStaging(ports.root, ports.config.limits, false, 0);
    try {
      if (lstatSync(join(ports.root, "outgoing", request.exportId), { throwIfNoEntry: false })) return refused();
      const db = openDbReadOnly(join(ports.root, "outgoing", "quota.db"), { busyTimeoutMs: 0 });
      if (!db) return refused();
      try {
        if (db.prepare("SELECT 1 FROM outgoing_artifacts WHERE id=?").get(request.exportId) ||
            db.prepare("SELECT 1 FROM outgoing_versions WHERE artifact=?").get(request.exportId) ||
            db.prepare("SELECT 1 FROM outgoing_allocations WHERE artifact=?").get(request.exportId)) return refused();
      } finally { db.close(); }
    } finally { staging.close(); }
    return outcome(0, "complete", operation.id, { released: null });
  } catch { return refused(); }
}
async function dispatchParsedOperation(operation: Operation, request: Request, ports: AgentPorts, id: string): Promise<Outcome<JsonObject>> {
  if (request.kind === "release-export") {
    try {
      if (ports.journal.lookupOperation) {
        const existing = ports.journal.lookupOperation(request.exportId);
        if (existing === null) return expiredRelease(operation, request, ports);
        if (existing.machineId !== ports.config.machineId || existing.state !== "done") return outcome(1, "Release evidence is unavailable", id);
      } else if (!ports.journal.read(request.exportId).some(row => row.action === "done")) {
        return outcome(1, "Release evidence is unavailable", id);
      }
    } catch { return outcome(1, "Release evidence is unavailable", id); }
  }
  let entry: ReturnType<AgentPorts["journal"]["begin"]>;
  try {
    if (request.kind === "release-export") {
      const beginRelease = (ports.journal as Partial<ArtifactJournal>).beginRelease;
      if (!beginRelease) return outcome(1, "Release evidence is unavailable", id);
      const begun = beginRelease(operation);
      if (!begun) return expiredRelease(operation, request, ports);
      entry = begun;
    } else entry = readOnlyOperation(request.kind) ? { kind: "new", result: null } : ports.journal.begin(operation);
  } catch (error) {
    const invalid = error instanceof Error && /invalid operation|different arguments/i.test(error.message);
    return outcome(invalid ? 2 : 1, invalid ? "Invalid or conflicting operation arguments" : "Operation journal unavailable", id);
  }
  if (entry.kind === "done") {
    const value = entry.result?.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) return outcome(1, "Invalid committed operation result", id);
    if (request.kind === "import" && (value.batchId !== request.header.batchId || value.stream !== request.header.senderStream ||
        value.through !== request.header.through || value.sha256 !== request.sha256 ||
        !(value.applyMs === null || typeof value.applyMs === "number" && Number.isFinite(value.applyMs) && value.applyMs >= 0))) {
      return outcome(1, "Invalid committed import result", id);
    }
    const result = outcome(0, "complete", id, value);
    if (Buffer.byteLength(JSON.stringify(result)) > ports.config.limits.replyBytes) return outcome(1, "Reply exceeds its limit", id);
    if (request.kind === "import") retryCleanup(ports, request);
    if (request.kind === "assemble") {
      try {
        const available = await assembleValue(ports, request);
        if (!available || available.artifactId !== value.artifactId || available.sha256 !== value.sha256 ||
            available.byteLength !== value.byteLength) return outcome(3, "Committed assembly is unavailable", id);
      } catch { return outcome(3, "Committed assembly is unavailable", id); }
    }
    if (request.kind === "export") {
      try { verifyExportResult(operation, request, ports, value); }
      catch { return outcome(3, "Committed export artifact is unavailable", id); }
      cleanupSnapshot(operation, request, ports);
    }
    return result;
  }
  const bound = successBound(operation, request, ports);
  if (bound && Buffer.byteLength(JSON.stringify(outcome(0, "complete", id, bound))) > ports.config.limits.replyBytes) {
    return outcome(2, "Reply limit is too small", id);
  }
  try {
    if (request.kind === "import") return await importBatch(operation, request, ports);
    let value: JsonObject;
    if (request.kind === "release-export") {
      const saved = ports.journal.read(request.exportId).find(row => row.action === "done");
      const value = saved?.result.value;
      const descriptor = value && typeof value === "object" && !Array.isArray(value) ? value.artifact : null;
      if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor) || descriptor.id !== request.exportId || descriptor.sha256 !== request.sha256)
        return outcome(1, "Release evidence is unavailable", id);
      const bulk = descriptor.kind === "bulk-batch";
      const releaseArtifact = bulk ? acquireBulkArtifactLease(ports.root, request.exportId) : null;
      if (bulk && !releaseArtifact) return outcome(3, ARTIFACT_PEER_SLOT_BUSY, id);
      try {
        removeOutgoing(ports.root, request.exportId, ports.config, () => true);
        releaseJournalArtifact(ports.journal, request.exportId);
      } finally { releaseArtifact?.(); }
      ports.journal.record(id, "done", { value: { released: request.exportId, sha256: request.sha256 } });
      return outcome(0, "complete", id, { released: request.exportId, sha256: request.sha256 });
    }
    if (request.kind === "stores") {
      const problems: JsonObject[] = [], ungathered: JsonObject[] = [];
      const global = openStore(ports, "global", true).db;
      const stores = listStoreKeys(global, { onUngathered: store => { ungathered.push({ ...store }); },
        onProblem: entry => { problems.push({ entry, reason: "Unsafe or unreadable store skipped" }); } });
      value = { protocol: 1, schema: SCHEMA_VERSION, machineId: ports.config.machineId, stores, problems, ungathered,
        ...(ports.config.role === "box" && { repoMemoryStartV1: true }) };
      if (request.links) {
        const linked: JsonObject = {};
        for (const { key } of listStoreLinks(global)) {
          if (!Object.hasOwn(request.links, key)) continue;
          linked[key] = null;
          if (!stores.includes(key)) continue;
          try {
            const { db } = openStore(ports, key);
            const worktree = storeScope(key) === "worktree", source = request.links[key];
            const tip = db.prepare(`SELECT stream_id AS stream, (SELECT coalesce(max(seq),0) FROM roam_changes) AS head,
              coalesce((SELECT last_seq FROM roam_cursors WHERE peer_machine=? AND peer_stream=?),0) AS cursor
              FROM roam_meta WHERE id=1 AND roamable=1 AND problem IS NULL AND (capture_enabled=1 OR ?)`)
              .get(ports.config.hubMachineId, source, Number(worktree)) as { stream: string; head: number; cursor: number } | undefined;
            // An ordinary repo export can enqueue replay even at the current head.
            if (tip && (worktree || readLocal(db, "memory-replay-v1", tip.stream) === true))
              linked[key] = [tip.stream, tip.head, source, tip.cursor];
          } catch { /* The ordinary transfer reports the store failure. */ }
        }
        value.linked = linked;
      }
    } else if (request.kind === "inventory") value = inventory(ports, request.key);
    else if (request.kind === "enable-capture") {
      enableMemoryCapture(openStore(ports, request.key, true).db, request.key);
      value = { storeKey: request.key, enabled: true };
    } else if (request.kind === "recheck-store") {
      recheckWorktree(openStore(ports, request.key).db);
      value = { storeKey: request.key, valid: true };
    } else if (request.kind === "export") {
      checkPrefixReady(request.after, sealedThrough(openStore(ports, request.key).db));
      value = await exportValue(operation, request, ports);
    } else if (request.kind === "split") value = splitValue(ports, request);
    else if (request.kind === "assemble") {
      const assembled = await assembleValue(ports, request);
      if (!assembled) return outcome(3, "Artifact transfer is waiting for a peer slot", id);
      value = assembled;
    } else if (request.kind === "cursor") {
      const { db } = openStore(ports, request.key);
      const row = db.prepare("SELECT last_seq FROM roam_cursors WHERE peer_machine = ? AND peer_stream = ?")
        .get(request.sourceMachine, request.stream) as { last_seq: number } | undefined;
      if (row && (!Number.isSafeInteger(row.last_seq) || row.last_seq < 0)) throw new Error("Invalid stored cursor");
      const cap = bulkStagingCap(ports.config.limits);
      value = { lastSeq: row?.last_seq ?? 0, ...(cap > 0 && { bulkStoreV1: cap }),
        ...(ports.config.role === "box" && storeScope(request.key) !== "worktree" && { memoryReplayV1: true }),
        ...(ports.config.role === "box" && { repoMemoryStartV1: true }) };
    } else {
      const row = receiptRow(openStore(ports, request.key).db, request.sourceMachine, request.batchId);
      if (!row) return outcome(3, "Receipt is pending", id);
      value = { batchId: request.batchId, stream: row.peer_stream, through: row.through_seq, sha256: row.sha256, applyMs: null };
    }
    if (Buffer.byteLength(JSON.stringify(outcome(0, "complete", id, value))) > ports.config.limits.replyBytes) {
      throw new Error("Agent reply exceeds its limit");
    }
    try { if (!readOnlyOperation(request.kind)) ports.journal.record(id, "done", { value }); }
    catch { return outcome(3, "Operation result is pending reconciliation", id); }
    if (request.kind === "export") {
      cleanupSnapshot(operation, request, ports);
      if (value.artifact === null) releaseJournalArtifact(ports.journal, operation.id);
    }
    return outcome(0, "complete", id, value);
  } catch (error) {
    if (error instanceof HistoryRequired) return outcome(1, error.message, id);
    if (error instanceof PendingOperation) return outcome(3, error.message, id);
    if (error instanceof StagingFullError) return outcome(3, error.message, id);
    if (request.kind === "release-export") return outcome(1, "Release evidence is unavailable", id);
    if (request.kind === "import" && request.bulk && (error instanceof InvalidBulkPayload || error instanceof MissingStagedArtifactError) ||
        request.kind === "split" && error instanceof MissingStagedArtifactError) {
      return { ...outcome(1, "Agent operation failed", id), operationKind: request.kind, causeCode: BULK_REJECTED_CAUSE };
    }
    if (request.kind === "enable-capture" && error instanceof Error && error.message.startsWith("Roaming capture is unsafe:")) {
      return outcome(1, "Roaming capture is unsafe for this store", id);
    }
    if (error instanceof Error && (
      /^Roaming row (?:global_memory|memory|sessions|runs|run_events|session_homes)\/[A-Za-z0-9._-]{1,128} exceeds the (?:hard wire|configured batch) limit$/.test(error.message)
    )) {
      const failure = outcome(1, error.message, id);
      if (Buffer.byteLength(JSON.stringify(failure)) <= ports.config.limits.replyBytes) return failure;
    }
    if (error instanceof MappingFenceError && error.storeKey.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(error.storeKey)) {
      return { ...outcome(3, `Mapping fenced replica ${error.storeKey}. Re-resolve placement and retry.`, id),
        operationKind: request.kind, causeCode: "ROAM_MAPPING_FENCED" };
    }
    if (error && typeof error === "object" && "retryable" in error && error.retryable === true) {
      return { ...outcome(3, "Agent operation failed", id), operationKind: request.kind, causeCode: causeCode(error, request.kind) };
    }
    return { ...outcome(1, "Agent operation failed", id), operationKind: request.kind, causeCode: causeCode(error, request.kind) };
  }
}
