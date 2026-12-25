import type { SCHEMA_VERSION } from "../schema-version";
import type { LedgerEntity } from "./ledger-descriptors";
import type { Db } from "../db";
import type { SessionRowEntity } from "../session-row-keys";

export type Scope = "global" | "repo" | "worktree";
export type MachineId = string;
export type StoreKey = "global" | `repo:${string}` | `worktree:${string}:${string}`;
export type Entity = "global_memory" | "memory" | "sessions" | "todos" | "runs" | "run_events" | "session_homes" | SessionRowEntity;
export interface Descriptor {
  scope: Scope;
  table: string;
  key: string;
  generatedKey?: true;
  columns: readonly string[];
  sessionColumn: string | null;
  immutable: readonly string[];
}
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export interface Hlc { ms: number; count: number; machine: MachineId; stream: string }
export interface Home { sessionId: string; machineId: MachineId; epoch: number; moveId: string | null; updatedAt: number }
export type ReplicationHome = (Home & { state?: string | null; destination?: string | null }) | null | "conflict" | "unknown";
export interface OrdinaryChange {
  changeId: string; entity: Exclude<Entity, "todos">; rowKey: string; op: "put" | "delete"; clock: Hlc;
  writerSession: string | null; writerEpoch: number | null; schema: typeof SCHEMA_VERSION; body: JsonObject | null;
}
export type LedgerChange = Pick<OrdinaryChange, "changeId" | "rowKey" | "clock"> & {
  schema: typeof SCHEMA_VERSION; entity: LedgerEntity; writerSession: string; writerEpoch: number;
} & ({ op: "put"; body: JsonObject } | { op: "delete"; body: null });
export type Change = OrdinaryChange | LedgerChange;
export type RecordChange = Change & { seq: number };
export type BatchRecord = RecordChange | { seq: number; relayedChangeId: string } | { seq: number; withheld: true };
export type StoredRecord = RecordChange | (Omit<OrdinaryChange, "schema" | "entity"> & { schema: 14; entity: Entity; seq: number });
export interface BatchHeader {
  protocol: 1; schema: typeof SCHEMA_VERSION; batchId: string; senderMachine: MachineId; senderStream: string;
  storeKey: StoreKey; after: number; through: number; count: number;
}
export interface BatchArtifact {
  file: string; byteLength: number; sha256: string; header: BatchHeader;
  /** Local export metadata, not part of the wire header. */
  memoryReplay?: true;
}
declare const validatedBatchBrand: unique symbol;
export type ValidatedBatch = BatchArtifact & { readonly [validatedBatchBrand]: true };
/** `applyMs` is unavailable when replaying a persisted digest receipt. */
export interface ApplyReceipt { batchId: string; stream: string; through: number; sha256: string; applyMs: number | null }
export interface StoreBarrier { storeKey: StoreKey; stream: string; through: number }
export type LocalState = "active" | "frozen" | "retired";
export interface SessionState { sessionId: string; epoch: number; state: LocalState; moveId: string | null; freezeSeq: number | null }
export interface Locator { machineId: MachineId; repoKey: string; workspaceId: string; relativePath: string }
export interface HistoryRef { machineId: MachineId; reference: string }
export interface Segment {
  version: 1; moveId: string; epoch: number; previousMachine: MachineId; nextMachine: MachineId;
  historyMachine: MachineId; parentRef: HistoryRef | null;
}
export interface Blocker { kind: string; id: string; detail: string }
interface ReadinessOwner { sessionId: string; epoch: number; cwd: string; file: string; core: string; terminal: string }
export interface HubOperationReadiness extends ReadinessOwner { origin: "hub-operation"; opId: string }
export interface BoxLocalReadiness extends ReadinessOwner { origin: "box-local"; machineId: MachineId }
export type Readiness = HubOperationReadiness | BoxLocalReadiness;
export interface ExportPolicy { encode(entity: Entity, body: JsonObject, origin: MachineId): JsonObject }
export interface ReplicaWriter {
  winning(before: { rowid: number; body: JsonObject } | null, after: { rowid: number } | null, change: OrdinaryChange): void;
}
export interface ReplicaEffects {
  /** Create a writer for one apply transaction, never shared across commits or rollbacks. */
  begin(db: Db): ReplicaWriter;
  committed(storeKey: StoreKey): void;
}
export interface ProcessIdentity { bootId: string; pid: number; startTime: string }
export type Probe = { kind: "absent" } | { kind: "uncertain" } | { kind: "live"; identity: ProcessIdentity };
