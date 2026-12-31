import type { Db } from "@spider/db-core";
import type { Home, MachineId, StoreKey } from "@spider/db-core/roam/types";
import type { StoreLink } from "@spider/db-core/roam/store-links";
import type { StoreCut } from "../move-store-cuts";
import type { MoveStores, NativeOrigin } from "./folder-registry";
import type { LogicalPath } from "./logical-path";
import type {
  ArtifactManifest, Clock, GitPorts, Journal, Limits, RoamConfig,
  SessionManifest, SyncService, Transport, WorkspaceImportPorts,
  WorkspaceSnapshot,
} from "../contracts";

export type SessionId = string & { readonly __sessionId: unique symbol };
export type RelocateId = string & { readonly __relocateId: unique symbol };

export type HomeIdentity = Omit<Home, "sessionId" | "moveId"> & {
  sessionId: SessionId;
  moveId: RelocateId | null;
};
export type RunningHome = HomeIdentity & { state: "running"; destination: null };
export type StoppedHome = HomeIdentity & { state: "stopped"; destination: null };
export type MovingHome = Omit<HomeIdentity, "moveId"> & {
  state: "moving";
  moveId: RelocateId;
  destination: MachineId;
};
export type SettledHome = RunningHome | StoppedHome;
export type RelocateHome = SettledHome | MovingHome;
export type HomeAdmission =
  | { kind: "unmanaged" }
  | { kind: "managed"; home: RelocateHome | null }
  // lane 2: home-I5
  | { kind: "unavailable"; awayMachine?: MachineId };

export type RelocateStep =
  | "check" | "mark-moving" | "stop-source" | "pull-source"
  | "push-destination" | "install-destination" | "commit-home"
  | "start-destination" | "confirm";

export const v0RefusalCodes = [
  "invalid-arguments", "mac-required", "replication-disabled",
  "session-not-found", "ambiguous-session", "machine-not-found",
  "home-unavailable", "home-conflict", "move-in-progress",
  "source-unreachable", "destination-unreachable",
  "destination-not-provisioned", "repo-unmapped",
  "source-upgrade-required", "destination-upgrade-required",
  "source-binding-unproved", "source-outside-home", "return-folder-missing",
  "legacy-record-unconverted", "store-link-conflict",
  "destination-parent-missing", "destination-parent-foreign", "destination-parent-setgid",
  "destination-folder-exists", "destination-folder-similar", "destination-folder-create-failed",
  "destination-override-required", "destination-name-unsafe", "destination-policy-missing",
  "destination-install-locked", "destination-window-blocked", "destination-space-low", "source-space-low",
  "unsupported-workspace", "destination-dirty",
  "confirmation-required", "destination-copy-missing",
  "stop-timeout", "stop-check-failed", "stop-pending", "sync-failed", "transfer-failed",
  "install-failed", "start-pending", "journal-unavailable", "machine-revoked", "session-busy",
] as const;
export type V0RefusalCode = typeof v0RefusalCodes[number];

export const START_REPLY_PENDING = "The launch reply is pending; retry without starting another copy.";

export interface V0Refusal {
  code: V0RefusalCode;
  message: string;
  nextStep: string;
}
export type V0Result<T> = { ok: true; value: T } | { ok: false; refusal: V0Refusal };

export type HomeCasResult =
  | { kind: "applied" | "already-applied"; home: RelocateHome }
  | { kind: "conflict"; home: RelocateHome | null };
export interface HomeStore {
  read(sessionId: SessionId): Promise<RelocateHome | null>;
  initialize(sessionId: SessionId, sourceMachine: MachineId): Promise<RunningHome>;
  compareAndSwap(expected: RelocateHome, next: RelocateHome): Promise<HomeCasResult>;
  list(): Promise<readonly RelocateHome[]>;
}
export interface HomeStoreOptions { db: Db; hubMachineId: MachineId; localMachineId: MachineId }

/** Retained for old Start/Stop and the cutover reader, never a live move input. */
export interface LegacySessionPlacement {
  version?: undefined;
  sessionId: SessionId;
  machineId: MachineId;
  repoKey: string;
  workspaceId: string;
  repository: string;
  cwd: string;
  file: string;
  stores: readonly StoreKey[];
  historyMachine: MachineId;
}
export interface PlacementV1 {
  version: 1;
  sessionId: SessionId;
  machineId: MachineId;
  historyMachine: MachineId;
  logicalPath: LogicalPath | null;
  cwd: string;
  file: string;
  stores: MoveStores;
  nativeOrigin: NativeOrigin | null;
}
export type SessionPlacement = LegacySessionPlacement | PlacementV1;
export interface RelocateRequest { sessionId: SessionId; destinationMachine: MachineId }
export interface RelocateCheckResult {
  sessionId: SessionId;
  sourceMachine: MachineId | null;
  destinationMachine: MachineId;
  checked: readonly string[];
  notChecked: readonly string[];
  folder?: string | null;
  sourceState?: "running" | "not-running" | "unknown";
  writers?: readonly string[];
  policy?: { freeBytes: string; floorBytes: number };
  stores?: { linked: number; new: number };
}
export interface LegacyRelocatePlan {
  version?: undefined;
  moveId: RelocateId;
  source: SettledHome;
  sourcePlacement: LegacySessionPlacement;
  destinationPlacement: LegacySessionPlacement;
  destinationPrerequisites: readonly string[];
  startedAt: number;
}
export interface RelayPlan {
  via: MachineId;
  target: MachineId;
  first: RelocateId;
  leg: 1 | 2;
  resume: boolean;
}
export interface ContextRelocatePlan {
  version: 1;
  relay?: RelayPlan;
  startupRows?: 1 | 2;
  compareRows?: true;
  preparedBase?: PreparedRefV1;
  moveId: RelocateId;
  source: SettledHome;
  sourcePlacement: PlacementV1;
  destinationPlacement: PlacementV1;
  startedAt: number;
}
export interface PreparedRefV1 {
  kind: "parked";
  scope: {
    moveId: RelocateId; departure: RelocateId; sessionId: SessionId; historyMachine: MachineId;
    sourceMachine: MachineId; sourceEpoch: number; destinationMachine: MachineId; route: string;
  };
  generation: string;
  bodyBytes: number;
  bodySha256: string;
}
export interface PreparedCaptureV1 {
  base: PreparedRefV1;
  sourceHeaderBytes: number;
  delta: ArtifactManifest & { kind: "session" };
}
export type RelocatePlan = LegacyRelocatePlan | ContextRelocatePlan;
export function arrivalState(plan: RelocatePlan): "running" | "stopped" {
  return plan.version === 1 && plan.relay ? plan.relay.leg === 1 || !plan.relay.resume ? "stopped" : "running" : plan.source.state;
}
/** Legacy capture evidence; live moves have no workspace artifact. */
export interface CapturedSession {
  session: SessionManifest;
  workspace: WorkspaceSnapshot & { bundle: { kind: "ready"; artifactId: string; byteLength: number } };
  transcriptArtifact: ArtifactManifest;
  bundleArtifact: ArtifactManifest;
}
export interface ContextCapturedSession {
  session: SessionManifest;
  transcriptArtifact: ArtifactManifest & { kind: "session" };
  sourceCuts: readonly StoreCut[];
  rows?: import("./ledger-gate").MoveRows;
}
export type MoveCapture = CapturedSession | ContextCapturedSession;
export interface StartupRowsProof {
  capture: string;
  digests: readonly [string, string];
}
export type ArrivalStoreProof = { sessionId: SessionId; originMachine: MachineId; rows?: import("./ledger-gate").MoveRows } & (
  | { stores: readonly [StoreLink & { cursor: StoreCut }, StoreLink & { cursor: StoreCut }]; startupRows?: never }
  | { stores: readonly [StoreLink, StoreLink]; startupRows: StartupRowsProof & { cuts: readonly StoreCut[] } }
);
export interface InstalledSession {
  placement: SessionPlacement;
  session: SessionManifest;
  proof?: ArrivalStoreProof;
  arrival?: ArrivalNote;
  // lane 3: adapters-I3
  branchDetached?: true;
}
export interface ArrivalNote {
  epoch: number;
  timestamp: string;
  text: string;
  bytes: number;
}
export interface ContextInstalledSession extends InstalledSession {
  placement: PlacementV1;
  proof: ArrivalStoreProof;
  arrival: ArrivalNote;
}
export interface ArrivalFinalizer {
  finalizeArrival(home: SettledHome, placement: SessionPlacement): Promise<V0Result<void>>;
}
export interface RelocateSuccess {
  moveId: RelocateId | null;
  home: RunningHome;
  placement: SessionPlacement;
  terminal: string;
  disposition: "relocated" | "already-home" | "undone";
  firstHomeAssigned?: true;
  // lane 3: adapters-I3
  branchRecovery?: { savedBranch: string; command: string };
  // lane 3: move-10
  localPid?: number;
}
export interface StoppedRelocateResult {
  moveId: RelocateId;
  home: StoppedHome;
  disposition: "relocated" | "undone";
}
export type RelocateOutcome =
  | { ok: true; value: RelocateSuccess }
  | { ok: false; refusal: V0Refusal; step: RelocateStep; home: RelocateHome | null; moveId: RelocateId | null };

export interface RelocateCheckpoint {
  // Old checkpoints remain readable for repair and cutover.
  version?: 1;
  destinationCuts?: readonly StoreCut[];
  plan: RelocatePlan;
  completed: readonly RelocateStep[];
  captured: MoveCapture | null;
  installed: InstalledSession | null;
  terminal: string | null;
  result: RelocateSuccess | StoppedRelocateResult | null;
}
export interface RelocateJournal {
  load(moveId: RelocateId): Promise<RelocateCheckpoint | null>;
  finishRefusal(moveId: RelocateId, refusal: V0Refusal): Promise<void>;
  save(checkpoint: RelocateCheckpoint, timing?: { step: RelocateStep; startedAt: number; endedAt: number; elapsedMs: number }): Promise<void>;
}

export interface SessionMachinePorts {
  locate(machineId: MachineId, sessionId: SessionId): Promise<V0Result<SessionPlacement>>;
  publishHome(home: RelocateHome, machineId: MachineId): Promise<V0Result<void>>;
  activate(home: RunningHome, placement: SessionPlacement): Promise<V0Result<void>>;
  start(home: RunningHome, placement: SessionPlacement): Promise<V0Result<{ terminal: string }>>;
  confirm(home: RunningHome, placement: SessionPlacement): Promise<V0Result<{ terminal: string }>>;
}
export interface RelocatePorts extends SessionMachinePorts, Partial<ArrivalFinalizer> {
  verifyLedger: import("../ledger-upgrade-contracts").VerifyLedger;
  prepareFirstMove?(request: RelocateRequest, home: RelocateHome | null): Promise<V0Result<void>>;
  homes: HomeStore;
  journal: RelocateJournal;
  relocateMachineTarget?(machineId: MachineId): string;
  newMoveId(): RelocateId;
  withSession<T>(sessionId: SessionId, run: () => Promise<T>): Promise<T>;
  initialSource(sessionId: SessionId): Promise<V0Result<MachineId>>;
  readExactHome(sessionId: SessionId): Promise<import("./home").ExactHome>;
  fenceResident(source: MachineId, id: SessionId, fenceId: string): Promise<V0Result<void>>;
  unfenceResident(source: MachineId, id: SessionId, fenceId: string): Promise<V0Result<void>>;
  // lane 3: home-C2
  initialEpoch?(sessionId: SessionId): number;
  // lane 3: move-10
  unlabelledLocalRunner?(home: RunningHome): Promise<number | null>;
  check(request: RelocateRequest, source: SettledHome, moveId: RelocateId, verifyStopped?: (home: StoppedHome) => Promise<V0Result<void>>): Promise<V0Result<RelocatePlan>>;
  stopSource(plan: RelocatePlan, moving: MovingHome, undo?: true): Promise<V0Result<void>>;
  pullSource(plan: RelocatePlan): Promise<V0Result<MoveCapture>>;
  pushDestination(plan: RelocatePlan, captured: MoveCapture, cuts?: readonly StoreCut[]): Promise<V0Result<void>>;
  installDestination(plan: RelocatePlan, captured: MoveCapture, home: RunningHome, cuts?: readonly StoreCut[]): Promise<V0Result<InstalledSession>>;
}

export interface SetHomeRequest {
  sessionId: SessionId;
  destinationMachine: MachineId;
  force: boolean;
  confirmation: string;
}
export interface SetHomePorts extends SessionMachinePorts {
  verifyLedger: import("../ledger-upgrade-contracts").VerifyLedger;
  homes: HomeStore;
  newMoveId(): RelocateId;
  withSession<T>(sessionId: SessionId, run: () => Promise<T>): Promise<T>;
}
export interface SupervisorEntry {
  sessionId: SessionId; home: RelocateHome | null; placement: SessionPlacement | null;
  // lane 1: entry-I7
  placementRefusal?: V0Refusal;
}
export type SessionOwner = { kind: "free" } | { kind: "live"; pid: number; terminal: string | null } | { kind: "unknown"; blockers?: readonly string[] };
export interface HomeSupervisorPorts extends Partial<ArrivalFinalizer> {
  machineId: MachineId;
  clock: Clock;
  entries(): Promise<readonly SupervisorEntry[]>;
  owner(sessionId: SessionId): Promise<SessionOwner>;
  stop(sessionId: SessionId): Promise<V0Result<void>>;
  activate(home: RunningHome, placement: SessionPlacement, activation?: { liveOwner: true }): Promise<V0Result<void>>;
  start: SessionMachinePorts["start"];
  report(sessionId: SessionId | null, refusal: V0Refusal): void;
}
export interface HomeSupervisor { tick(): Promise<void>; start(): void; stop(): Promise<void> }

export interface RelocateAdapterOptions {
  cutover?: import("./context-cutover").CutoverInventory;
  root: string;
  config: RoamConfig;
  globalDb: Db;
  homes: HomeStore;
  journal: Journal;
  sync: SyncService;
  ledger?: import("./ledger-gate").LedgerAccess;
  transport: Transport;
  clock: Clock;
  git: GitPorts;
  workspaceImport: WorkspaceImportPorts;
  limits: Limits;
}
export interface RelocateAdapters {
  ports: RelocatePorts;
  supervisor: HomeSupervisorPorts;
  setHome: SetHomePorts;
  dispose(): Promise<void>;
}

export type V0PublicControl =
  | { kind: "relocate"; session: string; machine: string; check?: true }
  | { kind: "relocate"; session: string; machine?: undefined; check: true }
  | { kind: "set-home"; session: string; machine: string; force: true; confirmation: string | null };
export interface V0ControlServices {
  relocate(request: RelocateRequest): Promise<RelocateOutcome>;
  setHome(request: SetHomeRequest): Promise<V0Result<RunningHome>>;
}
export interface V0CommandIO {
  out(text: string): void;
  err(text: string): void;
  confirmation(prompt: string): Promise<string | null>;
}
