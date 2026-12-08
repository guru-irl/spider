import type { Db } from "@spider/db-core";
import type { Blocker } from "@spider/db-core/roam/types";
import type { IntercomIntakeFence, SessionAddress, SessionEndpoint } from "@spider/intercom/protocol";
export type { IntercomIntakeFence } from "@spider/intercom/protocol";
export interface IntercomMoveInspection { blockers: readonly Blocker[]; cancelledWork: readonly never[]; warnings: readonly string[] }
export interface IntercomMovePorts {
  close(address: SessionAddress, moveId: string, expectedEpoch: number, generation?: string): Promise<IntercomIntakeFence>;
  drain(fence: IntercomIntakeFence): Promise<void>;
  inspect(fence: IntercomIntakeFence): Promise<IntercomMoveInspection>;
  checkGeneration(fence: IntercomIntakeFence): Promise<void>;
  /** The freeze adapter separately proves durable move cancellation before calling abort. */
  abort(fence: IntercomIntakeFence): Promise<void>;
  ready(fence: IntercomIntakeFence, endpoint: SessionEndpoint): Promise<{ intercomAddress: string; warnings: readonly string[] }>;
}
import type {
  ApplyReceipt, ExportPolicy, Home, JsonObject, MachineId, Probe, ProcessIdentity,
  HubOperationReadiness, Readiness, ReplicaEffects, StoreBarrier, StoreKey,
} from "@spider/db-core/roam/types";
import { HARD_BULK_APPLY_ROWS, HARD_BULK_BYTES } from "@spider/db-core/roam/bulk-codec";
import type { StoreBatchArtifact } from "./bulk-format";
import type { MoveSyncOptions, MoveTransportScope, StoreCut } from "./move-store-cuts";
import type { BootstrapOptions, Inventory } from "./provision-contracts";
import type { AgentOperationKind } from "./cause-codes";
import { INTERCOM_QUEUE_BYTES, INTERCOM_QUEUE_MESSAGES } from "./intercom-contracts";

export interface Peer {
  machineId: MachineId; alias: string; node: string; pi: string; cli: string; core: string; globalRoot: string; agentDir?: string; coreUnit?: string;
}
export type BootstrapPeer = Pick<Peer, "alias" | "node" | "pi" | "cli" | "core" | "globalRoot" | "agentDir">;
export interface Limits {
  chunkBytes: number; replyBytes: number; manifestBytes: number; targetBatchBytes: number; hardBatchBytes: number;
  bulkCutoffBytes: number; bulkMaxBytes: number; bulkApplyRows: number;
  applyTargetMs: number; workspaceBytes: number; sessionBytes: number; agentBytes: number; stagingBytes: number;
  fileMs: number; controlMs: number; exportMs: number; importMs: number; directMs: number; launchMs: number;
  readyMs: number; transferMs: number; peerConcurrency: number; retryDelaysMs: readonly number[]; retentionMs: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  chunkBytes: 384 * 1024,
  replyBytes: 1024 * 1024,
  manifestBytes: 512 * 1024,
  targetBatchBytes: 4 * 1024 * 1024,
  hardBatchBytes: 16 * 1024 * 1024,
  bulkCutoffBytes: 8 * 1024 * 1024,
  bulkMaxBytes: HARD_BULK_BYTES,
  bulkApplyRows: HARD_BULK_APPLY_ROWS,
  applyTargetMs: 250,
  workspaceBytes: 256 * 1024 * 1024,
  sessionBytes: 1024 * 1024 * 1024,
  agentBytes: 256 * 1024 * 1024,
  stagingBytes: 4 * 1024 * 1024 * 1024,
  fileMs: 30_000,
  controlMs: 60_000,
  exportMs: 120_000,
  importMs: 600_000,
  directMs: 600_000,
  launchMs: 60_000,
  readyMs: 60_000,
  transferMs: 30 * 60_000,
  peerConcurrency: 2,
  retryDelaysMs: Object.freeze([1_000, 2_000, 4_000]),
  retentionMs: 7 * 24 * 60 * 60_000,
});

export interface IntercomLimits { queueMessages: number; queueBytes: number }
export const DEFAULT_INTERCOM_LIMITS: Readonly<IntercomLimits> = Object.freeze({
  queueMessages: INTERCOM_QUEUE_MESSAGES, queueBytes: INTERCOM_QUEUE_BYTES,
});
export type IntercomRoute =
  | { kind: "direct"; peer: Peer; edgeEpoch: string }
  | { kind: "relay"; peer: Peer; via: MachineId };
export interface IntercomConnectorRecipe { check: readonly string[]; host: readonly string[]; connect: readonly string[]; localPort: number; pairPorts?: Readonly<Record<string, number>> }
interface IntercomSettings {
  mode: "hub-only" | "peers"; protocolFeature: "federation-v1";
  routes: readonly IntercomRoute[]; limits: IntercomLimits; connector?: IntercomConnectorRecipe;
}
export type IntercomConfig = IntercomSettings & (
  | { enabled: false; machineAlias: string | null }
  | { enabled: true; machineAlias: string }
);
export function disabledIntercom(): IntercomConfig {
  return { enabled: false, mode: "hub-only", machineAlias: null, protocolFeature: "federation-v1",
    routes: [], limits: { ...DEFAULT_INTERCOM_LIMITS } };
}
export interface RoamConfig {
  enabled: boolean; role: "hub" | "box"; machineId: MachineId; hubMachineId: MachineId;
  peers: readonly Peer[]; discoveryRoots: readonly string[]; coreUnit: string; syncMs: number; limits: Limits;
  intercom: IntercomConfig;
  /** Hub only. When absent, share only the conversation of a moved session. */
  shareRepoConversations?: boolean;
}
export interface Operation { id: string; machineId: MachineId; expectedEpoch: number | null; kind: string; args: JsonObject }

// Release P v1. These identifiers are branded by the release wire parser.
declare const releaseValue: unique symbol;
type ReleaseValue<T, Kind extends string> = T & { readonly [releaseValue]: Kind };
export type SessionRowReleaseDigest = ReleaseValue<string, "digest">;
type ReleaseId = ReleaseValue<string, "release">;
type WorkId = ReleaseValue<string, "work">;
type Seq = ReleaseValue<number, "sequence">;
type Epoch = ReleaseValue<number, "epoch">;
type Digest = SessionRowReleaseDigest;
type LinkedKey = Exclude<StoreKey, "global">;
type StoreRef = { machineId: MachineId; storeKey: LinkedKey; streamId: string };
export type SessionRowReleasePin = StoreRef & { instanceDigest: Digest };
export type SessionRowReleaseHome = { sessionId: string; machineId: MachineId; homeEpoch: Epoch; moveId: string | null };
type ReleaseCut = { source: SessionRowReleasePin; through: Seq; projectionDigest: Digest };
type ReleaseScope =
  | { kind: "session"; home: SessionRowReleaseHome; departureDigest: Digest }
  | { kind: "repo-content"; homesDigest: Digest; recipientsDigest: Digest };
type BackfillBasis = { scope: ReleaseScope; sourceCut: ReleaseCut };
type ReleaseStep = { workId: WorkId; index: Seq; previousReceiptDigest: Digest | null };
type Family = "conversation" | "content" | "decisions" | "status_reports" | "status_pull_requests";
type ReleasePage = { family: Family; after: Seq | string | null; limit: number };
type UndoRef = { entryId: string; format: 1 | 2; sha256: Digest };

type ConversationRow =
  | { type: "message"; seq: Seq; row_key: string; session_id: string; entry_at: string; entry_id: string;
      part: Seq; kind: "user" | "assistant" | "tool" | "message"; label: string | null; text: string }
  | { type: "session"; session_id: string; rev: Seq; started_at: string; name: string | null; first_words: string | null };
type ContentRow = { sourceIdentityDigest: Digest; occurrence: number; source: string; hash: string | null;
  heading: string | null; chunk: string; is_code: 0 | 1; created_at: number };
type DecisionRow = { session_id: string; number: number; title: string; why: string; question: string;
  options_json: string; recommended_json: string | null; multi_select: 0 | 1; waiting: 0 | 1;
  state: "open" | "answered" | "withdrawn"; revision: number; answer_json: string | null; note: string | null;
  withdraw_reason: string | null; created_at: number; updated_at: number;
  answer_seq: number | null; answered_at: number | null; delivered_at: number | null };
type StatusRow = { session_id: string; version: number; report_json: string; created_at: number };
type PullRequestRow = { session_id: string; key: string; url: string; generation: string };
type StatusRestore = { kind: "adopt-or-fill"; row: StatusRow } |
  { kind: "shift-owner"; fromVersion: number; toVersion: number; fingerprint: Digest };
type RestoreFrame =
  | { family: "conversation"; generation: string; page: { after: Seq; through: Seq; rows: ConversationRow[] } }
  | { family: "content"; rows: ContentRow[] }
  | { family: "decisions"; rows: DecisionRow[] }
  | { family: "status_reports"; rows: StatusRestore[] }
  | { family: "status_pull_requests"; rows: PullRequestRow[] };

export type SessionRowReleaseAction =
  | { action: "inspect-backfill"; basis: BackfillBasis; page: ReleasePage; undo: UndoRef | null }
  | { action: "backup-backfill"; basis: BackfillBasis; planDigest: Digest; step: ReleaseStep }
  | { action: "restore-backfill"; basis: BackfillBasis; planDigest: Digest; backupReceiptDigest: Digest;
      inputDigest: Digest; step: ReleaseStep; frame: RestoreFrame }
  | { action: "verify-backfill"; basis: BackfillBasis; planDigest: Digest; activationDigest: Digest | null;
      expectedReceiptSetDigest: Digest; page: ReleasePage }
  | { action: "prepare-store"; phase: "apply" | "admit"; activationDigest: Digest; step: ReleaseStep }
  | { action: "seed-store"; phase: "apply" | "first-home"; activationDigest: Digest; prepareReceiptDigest: Digest;
      home: SessionRowReleaseHome; seedCut: ReleaseCut; ownerProofDigest: Digest; step: ReleaseStep }
  | { action: "deactivate-store"; activationDigest: Digest; prepareReceiptDigest: Digest; step: ReleaseStep };
export type SessionRowReleaseArgs = { version: 1; hubMachineId: MachineId; manifestDigest: Digest; releaseId: ReleaseId;
  target: StoreRef & { instanceDigest: Digest | null }; request: SessionRowReleaseAction; requestDigest: Digest };
export type SessionRowReleaseOperation = { id: string; machineId: MachineId; expectedEpoch: null;
  kind: "session-row-release"; args: SessionRowReleaseArgs };
export type SessionRowReleaseRequest = { version: 1; kind: "data"; operation: SessionRowReleaseOperation };

export type SessionRowReleaseHoldCode =
  | "unsupported-consumer" | "authority-stale" | "store-changed" | "home-changed" | "cut-changed"
  | "step-conflict" | "layout-drift" | "not-prepared" | "nonportable-row" | "limit-exceeded"
  | "busy" | "resource-hold" | "backup-unverified" | "undo-unverified"
  | "archive-mismatch" | "feed-collision" | "coverage-unproved";
type ReleaseResultBase = { version: 1; action: SessionRowReleaseAction["action"]; releaseId: ReleaseId;
  target: SessionRowReleasePin; requestDigest: Digest };
export type SessionRowReleaseHold = Omit<ReleaseResultBase, "target"> & { target: StoreRef; status: "held";
  code: SessionRowReleaseHoldCode; lastReceiptDigest: Digest | null;
  feed: { sessionId: string; cursor: Seq; collisionSeq: number } | null };
type LayoutProof = { layoutDigest: Digest; optionalGroupDigest: Digest | null;
  legacyStartupIndexDigest: Digest; sessionRowsStartupIndexDigest: Digest };
type ProgressBoundary = { family: Family; through: Seq | string; committedRows: Seq };
type Progress = { status: "progress"; boundary: ProgressBoundary } | { status: "complete"; boundary: ProgressBoundary | null };
export type SessionRowReleaseCommit = ReleaseResultBase & ReleaseStep & { receiptDigest: Digest } & (
  | { action: "prepare-store" | "deactivate-store"; status: "complete"; proof: LayoutProof }
  | { action: "backup-backfill"; status: "complete"; proof: { backupId: string; bytes: number; sha256: Digest } }
  | ({ action: "restore-backfill"; proof: { planDigest: Digest; inputDigest: Digest; readBackDigest: Digest } } & Progress)
  | ({ action: "seed-store"; proof: { home: SessionRowReleaseHome; sourceCut: ReleaseCut; seedDigest: Digest } } & Progress));
type FeedProof = { sourceStream: string; generation: string; cursor: Seq; head: Seq; collision: { seq: number; through: Seq } | null };
type InspectionItem = { keyDigest: Digest; ordinal: Seq; rowFingerprint: Digest | null;
  state: "present" | "deleted" | "absent"; evidence: "sql" | "undo-1" | "undo-2" | "feed" };
type InspectionProof = { departureProofDigest: Digest; schemaDigest: Digest; projectionDigest: Digest;
  feed: FeedProof | null; items: InspectionItem[]; nextAfter: Seq | string | null;
  undo: (UndoRef & { through: Seq; tail: "complete" | "sql-proved" }) | null };
type VerificationProof = { planDigest: Digest; receiptSetDigest: Digest; readBackDigest: Digest;
  keysDigest: Digest; ftsDigest: Digest | null; aroundDigest: Digest | null; statusOrderDigest: Digest | null;
  deliveryDigest: Digest | null; prMembershipDigest: Digest | null; nextAfter: Seq | string | null };
type ReleaseObservation = ReleaseResultBase & (
  | { status: "observed"; action: "inspect-backfill"; proof: InspectionProof }
  | { status: "observed"; action: "verify-backfill"; proof: VerificationProof });
export type SessionRowReleaseResult = SessionRowReleaseHold | SessionRowReleaseCommit | ReleaseObservation;
export type SessionRowReleasePort = (request: SessionRowReleaseArgs) => Promise<SessionRowReleaseResult>;

// The C5 compatibility projection. Process evidence is not part of an action or a durable store receipt.
export type SessionRowFleetBuild = Readonly<{ sha: string; builtAt: string; version: string }>;
export type SessionRowFleetProcessKind = "hub" | "supervisor" | "top-level-pi" | "child" | "usage" | "other-writer";
export type SessionRowFleetProcessIdentity = Readonly<{ kind: SessionRowFleetProcessKind; pid: number; startIdentity: string }>;
export type SessionRowFleetProcess = SessionRowFleetProcessIdentity & Readonly<{ build: SessionRowFleetBuild; artifactSha256: Digest }>;
type FleetMachine = Readonly<{ machineId: MachineId; role: "hub" | "box"; routeDigest: Digest | null;
  archiveSha256: Digest; cliSha256: Digest }>;
export type SessionRowFleetParticipant = FleetMachine & Readonly<{ build: SessionRowFleetBuild;
  loadedArtifacts: Readonly<Partial<Record<SessionRowFleetProcessKind, Digest>>> }>;
export type SessionRowFleetManifest = Readonly<{ version: 1; hubMachineId: MachineId;
  participants: readonly SessionRowFleetParticipant[]; undoEvidenceManifestDigest: Digest | null }>;
export type SessionRowFleetMember = FleetMachine & Readonly<{ routeGeneration: string | null; bootIdentity: string;
  sessionRowReleaseV1: 1; censusDigest: Digest; processes: readonly SessionRowFleetProcess[] }>;
export type SessionRowFleetRound = Readonly<{ roundId: string; manifestDigest: Digest; members: readonly SessionRowFleetMember[] }>;

export interface Outcome<T> {
  code: 0 | 1 | 2 | 3; reason: string; operationId: string; home: Home | null;
  epoch: number | null; repairCommand: string | null; value: T | null; causeCode?: string; operationKind?: AgentOperationKind;
  failure?: import("./move-failure").MoveFailureDetail;
}
export interface CallOptions {
  timeoutMs: number; maxBytes: number; stdin?: Buffer;
  remoteTimeoutMs?: number; postReserveMs?: number; signal?: AbortSignal;
  move?: MoveTransportScope;
  stdinForTimeout?: (remoteTimeoutMs: number) => Buffer;
  /** Called once after the child has spawned and the complete stdin has been handed to its pipe. */
  onStdinHandoff?: () => void;
  onConnected?: (connected: boolean) => void;
}
export interface Transport {
  resolve(peer: Peer, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Peer>;
  bootstrapProbe(peer: BootstrapPeer, kind: "inventory", options?: BootstrapOptions): Promise<Inventory>;
  exec(peer: Peer, argv: readonly string[], options: CallOptions): Promise<Buffer>;
  run(peer: Peer, argv: readonly string[], operationId: string): Promise<{ terminal: string }>;
  read(peer: Peer, path: string, options: CallOptions): Promise<Buffer>;
  write(peer: Peer, path: string, bytes: Buffer, timeoutMs: number): Promise<void>;
}
export interface Clock { now(): number; later(ms: number, fn: () => void): () => void }
export interface JournalOperationState { machineId: MachineId; state: "pending" | "done" }
export interface Journal {
  begin(operation: Operation): { kind: "new" | "pending" | "done"; result: JsonObject | null };
  /** Mirror operations require this lookup and refuse journals that cannot provide it. */
  lookupOperation?(id: string): JournalOperationState | null;
  /** Record an action result. The reserved action `done` commits the operation result. */
  record(id: string, action: string, result: JsonObject): void;
  read(id: string): readonly { action: string; result: JsonObject }[];
}
export interface ArtifactManifest {
  id: string; kind: "batch" | "bulk-batch" | "conversation-feed" | "session" | "workspace" | "release" | "agent" | "auth"; byteLength: number; sha256: string;
  chunks: readonly { index: number; rawLength: number; sha256: string }[];
}
export interface AgentPorts {
  config: RoamConfig; journal: Journal; root: string;
  beforeApply?(): Promise<void>;
  openStore(key: StoreKey): { db: Db; effects: ReplicaEffects; policy: ExportPolicy };
  move?(operation: Operation): Promise<Outcome<JsonObject>>;
  sessionRowRelease?: SessionRowReleasePort;
}
export interface StorePort {
  list(peer: MachineId): readonly StoreKey[];
  cursor(key: StoreKey, machine: MachineId, stream: string): number;
  accept(key: StoreKey, artifact: StoreBatchArtifact, beforeApply?: () => void, movePriority?: boolean): Promise<ApplyReceipt>;
  export(key: StoreKey, after: number, targetBytes: number, batchId: string, bulkBytes?: number): Promise<StoreBatchArtifact>;
}
export interface SyncService {
  start(): void; stop(): void;
  sync(peer?: MachineId): Promise<readonly Outcome<ApplyReceipt>[]>;
  barriers(peer: MachineId, required: readonly StoreBarrier[]): Promise<boolean>;
  syncMoveCuts?(peer: Peer, direction: "pull" | "push", cuts: readonly StoreCut[], move?: MoveSyncOptions): Promise<readonly StoreCut[]>;
  /** Home publication is ordinary global replication, not a move-store operation. */
  syncGlobal?(peer: Peer): Promise<void>;
}
export interface PlacementPort { reconcile(rows: readonly Readiness[]): Promise<{ pending: readonly string[] }> }
export type PlacementFactory = (input: { root: string; globalDb: Db; config: RoamConfig }) => PlacementPort & { dispose(): Promise<void> };
export interface HubPorts { config: RoamConfig; sync: SyncService; journal: Journal; clock: Clock; placement: PlacementPort }
export interface IntercomDiagnostic { peer: MachineId; status: string; since: number; reason: string }
export interface IntercomLifecycle {
  start(): Promise<void>;
  stop(): Promise<void>;
  diagnostics(): readonly IntercomDiagnostic[];
  readiness?(): { state: "disabled" | "pending" | "ready"; reason: string | null };
}
export interface Diagnostic { code?: import("./hosting-warning").HostingWarning["code"]; reason: string; severity: "info" | "warning" | "block"; repairCommand: string | null; writerEpoch?: number }
export type NativeHostingOutcome = "live" | "killed" | "core-loss" | "unexpected-exit" | "unknown";
export interface HostIntent {
  sessionId: string; epoch: number; desired: "running" | "stopped"; suspended: string | null;
  file: string; cwd: string; moveId: string | null;
}

export interface GitRunFailure extends Error { status: number; stdout: Buffer; stderr: Buffer }
export interface GitPorts {
  /** Nonzero commands reject with GitRunFailure; consumers fail closed if details are missing. */
  run(cwd: string, argv: readonly string[], options?: { env?: Readonly<NodeJS.ProcessEnv>; stdin?: Buffer }): Promise<Buffer>;
  journal: Journal; limits: Limits; scratch: string; worktreeCommand: readonly string[] | null;
}
export interface WorkspaceSnapshot {
  root: string; repoKey: string; workspaceId: string; moveId: string; stage: "pre" | "final"; head: string;
  /** Full symbolic ref, such as refs/heads/main, or null for a detached HEAD. */
  branch: string | null; objectFormat: "sha1" | "sha256"; indexTree: string; workingTree: string;
  relativeCwd: string; sparsePatterns: string | null; worktreeConfig: string | null;
  /** Names of unsafe worktree settings omitted from worktreeConfig, without their values. */
  droppedConfigKeys: readonly string[];
  /** Effective source Git values for checkout line-ending normalization, or null when unset. */
  normalization: { autocrlf: string | null; eol: string | null };
  /** Effective sparse-checkout enablement and cone-mode setting, or null when cone mode is unset. */
  sparse: { enabled: boolean; cone: boolean | null };
  refs: readonly string[]; prerequisites: readonly string[];
  bundle: { kind: "unbundled" } | { kind: "ready"; artifactId: string; byteLength: number };
}
export interface WorkspaceImportPorts extends GitPorts {
  /** Resolve the local repository mapping, not a path supplied by a remote snapshot. */
  resolveCommonRepository(mapping: { repoKey: string; workspaceId: string; destination: string; sourceRoot?: string; moveId?: string }): Promise<string | null>;
  /** Load this checkout's last exported snapshot, including exports from earlier moves. */
  lastExportedSnapshot(checkout: { repoKey: string; workspaceId: string; root: string }): Promise<WorkspaceSnapshot | null>;
  /** Resolve an artifact only after the local transfer store has verified it. */
  verifiedArtifactPath(artifactId: string): Promise<string | null>;
}
/** Portable changes made while restoring source settings on this destination. */
export type RestoreAdjustment = "sparse-cone-defaulted-to-false";
export interface PreparedWorkspace {
  root: string; snapshot: WorkspaceSnapshot; previous: WorkspaceSnapshot | null; moveId: string;
  adjustments: readonly RestoreAdjustment[];
}
export interface SessionManifest { file: string; sessionId: string; cwd: string; leaf: string; size: number; sha256: string; historySha256: string; artifactId: string }
export interface FreezeAck {
  operationId: string; sessionId: string; epoch: number; owner: ProcessIdentity | null;
  file: string; cwd: string; leaf: string; size: number; sha256: string; barriers: readonly StoreBarrier[];
  intercomGeneration: string;
}
export interface MoveRequest { operation: Operation; sessionId: string; destinationMachine: MachineId }
export type SourceCleanup = { status: "done" } | { status: "pending"; reason: MoveRefusalCode; blockers: readonly ValidatedBlockerId[] };
export interface MoveResult { destinationRoot?: string; home: Home; terminal: string | null; intercomAddress: string; warnings: readonly string[]; sourceCleanup: SourceCleanup }
/** Validated at the blocker boundary, never inferred from a message body. */
declare const validatedBlockerId: unique symbol;
export type ValidatedBlockerId = string & { readonly [validatedBlockerId]: true };
export const MOVE_REFUSAL_MESSAGES = {
  "roaming-disabled": "Roaming is disabled.",
  "move-requires-hub": "Run this move on the hub.",
  "move-request-invalid": "The move request is invalid.",
  "move-operation-conflict": "This operation ID has different move arguments.",
  "move-session-conflict": "Another move already reserves this session.",
  "move-lock-pending": "The session move lock is busy.",
  "move-lock-failed": "The session move lock could not be inspected or acquired.",
  "move-power-pending": "The move power assertion could not be acquired.",
  "move-journal-invalid": "The move journal contains invalid evidence.",
  "move-journal-unavailable": "The move journal could not be read or written.",
  "move-preflight-refused": "Move preflight could not be verified.",
  "move-preflight-blocked": "Unsettled work blocks this move.",
  "move-home-invalid": "The home observation is invalid.",
  "initial-home-conflict": "The initial origin is conflicting. Run spider roam claim after stopping every competing copy.",
  "move-owner-invalid": "The process ownership observation is invalid.",
  "move-warnings-invalid": "Move warnings could not be verified.",
  "move-check-invalid": "Move preflight returned inconsistent evidence.",
  "move-source-home-mismatch": "Seed and sync did not confirm the expected source home.",
  "move-source-owner-uncertain": "The source owner could not be verified.",
  "move-barrier-invalid": "A store barrier is invalid.",
  "move-barrier-missing": "A required store barrier is missing.",
  "move-barriers-pending": "A destination or source cursor has not reached every required barrier.",
  "move-freeze-invalid": "The source freeze acknowledgement is invalid.",
  "move-prepared-invalid": "The prepared workspace or session is invalid.",
  "move-readiness-invalid": "Destination readiness does not match the move.",
  "move-observation-invalid": "The destination observation does not match the move.",
  "move-intercom-blocked": "Unsettled intercom work blocks this move.",
  "move-blockers-invalid": "Blocker identities could not be verified.",
  "intercom-fence-unsupported": "The required intercom move ports are unavailable.",
  "intercom-endpoint-not-ready": "The admitted destination intercom endpoint is not ready.",
  "move-destination-pending": "The source is paused to avoid running two copies. Destination readiness needs reconciliation.",
  "move-cleanup-pending": "The source has stopped; its remaining local cleanup has not finished.",
  "move-source-stop-pending": "The source process has not been proved stopped and retired.",
  "move-home-changed": "The committed home changed before move completion.",
  "move-pending": "This move is pending to avoid running two copies. Reconcile it before retrying.",
  "move-rollback-proof-missing": "Rollback readmission proof is missing.",
  "move-abort-pending": "Waiting for the hub to confirm the cancelled move.",
  "move-ownership-unavailable": "Source ownership cannot be proved.",
} as const;
export type MoveRefusalCode = keyof typeof MOVE_REFUSAL_MESSAGES;
export interface MoveRefusal { code: MoveRefusalCode; blockers: readonly ValidatedBlockerId[]; message: string; hostingWarning?: import("./hosting-warning").HostingWarning;
  firstHomeWithheld?: import("./first-home-diagnostics").FirstHomeWithheld }
export type MoveOutcome = { ok: true; value: MoveResult } | { ok: false; refusal: MoveRefusal };
/** The existing command envelope is retained; consumers never parse reason to recover refusal structure. */
export type MoveSessionOutcome = Outcome<MoveResult> & (
  ({ code: 0 } & Extract<MoveOutcome, { ok: true }>) |
  ({ code: 1 | 2 | 3; value: null } & Extract<MoveOutcome, { ok: false }>)
);
export interface MoveCheck {
  source: Home; destinationMachine: MachineId; repoKey: string; workspaceId: string; sourceRoot: string;
  sourceFile: string; sourceCwd: string; destinationRoot: string; destinationCwd: string;
  storeKeys: readonly StoreKey[]; warnings: readonly string[];
}
export interface PreparedMove { workspace: PreparedWorkspace; session: SessionManifest }
export interface DestinationObservation {
  hostingWarning?: import("./hosting-warning").HostingWarning;
  home: Home; owner: Probe; readiness: HubOperationReadiness | null; launchFailure: string | null; retired: boolean;
  /** True only after durable retirement permanently cancels further activation at this epoch. */
  activationCancelled?: boolean;
}
export interface MovePorts {
  config: RoamConfig; globalDb: Db; journal: Journal; clock: Clock;
  intercom: {
    address: SessionAddress;
    ports: IntercomMovePorts;
    /** Read the admitted destination endpoint; missing readiness refuses with a named reason. */
    destinationEndpoint(home: Home): Promise<SessionEndpoint>;
  };
  check(request: MoveRequest): Promise<MoveCheck>;
  power(): Promise<() => Promise<void>>;
  seed(check: MoveCheck): Promise<readonly StoreBarrier[]>;
  prepare(check: MoveCheck, operation: Operation): Promise<PreparedMove>;
  freeze(home: Home, operation: Operation): Promise<FreezeAck>;
  transfer(check: MoveCheck, ack: FreezeAck, operation: Operation): Promise<PreparedMove>;
  verifySource(ack: FreezeAck, workspace: WorkspaceSnapshot): Promise<void>;
  barriers(machine: MachineId, required: readonly StoreBarrier[]): Promise<boolean>;
  replicateHome(home: Home): Promise<void>;
  start(home: Home, prepared: PreparedMove, operation: Operation): Promise<Outcome<HubOperationReadiness>>;
  inspect(home: Home, operation: Operation): Promise<DestinationObservation>;
  retire(home: Home, operation: Operation): Promise<Probe>;
  /** Routes session-unfreeze through authorizeAbort and the participant's intercom abort fence release. */
  unfreeze(home: Home, operation: Operation): Promise<void>;
  /**
   * Participant adapter verifies the current authoritative source home at exactly source.epoch + 2,
   * its separate committed rollback receipt, and destination stopped ownership, durable retirement
   * and permanent cancellation of activation at e+1. Missing proof returns a typed refusal without effects.
   * Atomically advances each affected membership e to e+2 before readmission under that home.
   * Reuses the original process or exact original file, never appends a segment. Unknown ownership stays closed.
   * Order is verify evidence, advance membership, readmit, then reopen intercom. Release only this move's
   * original fence generation under the freshly verified source home e+2 and its committed rollback receipt.
   * Any generation, home or receipt mismatch leaves the fence closed, without partial reopening.
   * The higher-epoch release is guarded separately; ordinary intercom abort/ready cannot bypass these proofs.
   * Same operation retries return the same durable result, including after partial membership advancement.
   */
  readmitSource(source: Home, restoredHome: Home, operation: Operation): Promise<MoveSessionOutcome>;
  cleanup(check: MoveCheck, operation: Operation): Promise<void>;
  /** Best-effort cleanup after a committed cancellation or rollback, retried from its durable queue. */
  abortWorkspace?(check: MoveCheck, operation: Operation): Promise<void>;
  recovery: RecoveryPort;
}
/** A verified local target locator. Presentation composition enriches its own terminal identity. */
export interface PaneTarget {
  machineId: MachineId; alias: null; sessionId: string; homeEpoch: number;
  coreId: string; terminalId: string;
}
export interface PaneActionOutcome {
  status: "complete" | "pending" | "refused"; reason: string; presentation: unknown | null;
}
export interface WorkspaceRestore {
  snapshot: WorkspaceSnapshot; destination: string; repository: string; ports: WorkspaceImportPorts;
  /** Hold participant session ownership locks before the entry point acquires its checkout lock. */
  withBothLocks<T>(effect: () => Promise<T>): Promise<T>;
}
export interface RecoveryPort {
  blockers(): readonly string[];
  /** The private hub journal DB, never a portable global store. */
  revocationDb: Db;
  workspaceRestores?(): Promise<readonly WorkspaceRestore[]>;
  presentReadyTarget(target: PaneTarget): Promise<PaneActionOutcome>;
  homes(machine: MachineId): readonly Home[];
  mirror(sessionId: string, epoch: number): Promise<SessionManifest | null>;
  /** Idempotent session start after validated mirror installation, mapped workspace and local auth.
   * Unknown starts reconcile the same operation rather than launch a second owner. */
  restore(home: Home, mirror: SessionManifest, operation: Operation): Promise<Outcome<HubOperationReadiness>>;
  /** Complete reachable origin inventory. Absent proves a stopped copy, never an offline machine. */
  conflicts(sessionId: string): Promise<readonly { machineId: MachineId; owner: Probe }[]>;
}
