// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { Language } from '@spider/context';
export type { Language } from '@spider/context';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
type Id<K extends string> = string & { readonly __kind: K };
export type CoreId = Id<'core'>;
export type TerminalId = Id<'terminal'>;
export type TerminalAddress = Id<'terminal-address'>;
export type SessionId = Id<'session'>;
export interface TerminalPlacement { terminal: TerminalAddress; sessionId: SessionId }
export type MachineName = Id<'machine'>;
export type JobId = Id<'job'>;
export type RunId = Id<'run'>;
export type ConsoleId = Id<'console'>;
export type Generation = Id<'generation'>;
export type SpaceId = Id<'space'>;
export type TabId = Id<'tab'>;
export type PaneId = Id<'pane'>;
export const REMOTE_RELEASE_WINDOW_MS = 60_000;
export interface Disposable { dispose(): void | Promise<void> }
export type AcceptanceMode = "fake" | "hc" | "app";
export interface PendingCounts { queued: number; running: number; paused: number; waiting: number }
export interface CoreIdentity { coreId: CoreId; socket: string; sessionNamespace: string }
export interface TerminalIdentity extends CoreIdentity { terminalId: TerminalId; address: TerminalAddress }
export interface Owner { sessionId: SessionId; generation: Generation; terminal: TerminalIdentity; cwd: string; sessionFile: string | null; name: string | null }
export type ProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error';
export interface ProgramStatus { state: ProgramState; msg?: string; [key: string]: unknown }
export interface TerminalSummary {
  address: TerminalAddress; parent: TerminalAddress | null; labels: Readonly<Record<string, string>>;
  state: 'live' | 'finished'; status: ProgramStatus | null; exitCode: number | null;
  reason: string | null; signal: number | null; finishedAt: number | null;
  notify?: boolean; cols?: number; rows?: number;
}
export interface TerminalHandle { address: TerminalAddress; coreId: CoreId }
export interface HcRunRequest {
  name?: string;
  argv: readonly string[]; cwd: string | null; on?: MachineName; labels: Readonly<Record<string, string>>;
  parent?: TerminalAddress | null; outliveParent: boolean; background: boolean; noNotify: true;
}
export interface MachineRuntime {
  cwd: string | null; directory: string; commands: Readonly<Record<string, readonly string[]>>;
}
export interface MachineSummary {
  id: CoreId; name: MachineName; aliases: readonly string[]; state: 'connected' | 'disconnected';
  sessionNamespace: string; runtime: MachineRuntime | null;
}
export type HcEvent =
  | { type: 'snapshot' | 'missed'; seq: number; terminals: readonly TerminalSummary[]; generation?: string }
  | { type: 'created' | 'restarted'; seq: number; terminal: TerminalAddress; data: TerminalSummary; generation?: string }
  // Only the status is unchanged; other pane facts may still have changed.
  | { type: 'status'; seq: number; terminal: TerminalAddress; data: { status: ProgramStatus | null }; generation?: string; unchanged?: true }
  | { type: 'finished'; seq: number; terminal: TerminalAddress; data: TerminalFinish; generation?: string }
  | { type: 'lost'; seq: number; terminal: TerminalAddress; data: Omit<TerminalFinish, 'finishedAt'> & { finishedAt: number | null }; generation?: string }
  | { type: 'removed'; seq: number; terminal: TerminalAddress; generation?: string }
  | { type: 'heartbeat'; seq: number; generation?: string };
/**
 * A per-call view of one client-owned, lazily started `hc events --json` process.
 * Once initialized, each subscription receives the current materialized snapshot
 * on the next microtask, then ordered live events. Before initialization it
 * receives the real snapshot. Missed lists and resubscription snapshots replace
 * the materialized state. Disposing a view removes only its own listeners;
 * disposing the client returned by createHcClient stops the shared process.
 */
export interface HcEventStream extends Disposable {
  ready: Promise<void>; lookup(address: TerminalAddress): Promise<TerminalSummary | null>;
  subscribe(listener: (event: HcEvent) => void): () => void;
}
export interface HcClientOptions {
	isolationProof?: TestIsolationProof;
	binary: string;
	env: Readonly<NodeJS.ProcessEnv>;
	maxReplyBytes?: number;
}
export interface HcCallOptions { signal?: AbortSignal; timeoutMs?: number }
export interface HcByteOptions {
  timeoutMs: number; maxBytes: number; stdin?: Buffer; signal?: AbortSignal;
  remoteTimeoutMs?: number; postReserveMs?: number; stdinForTimeout?: (remoteTimeoutMs: number) => Buffer;
  /** Called once after the child has spawned and the complete stdin has been handed to its pipe. */
  onStdinHandoff?: () => void;
}
export interface HcArgvClient {
  exec(on: string, argv: readonly string[], options: HcByteOptions): Promise<Buffer>;
  run(on: string, argv: readonly string[], labels: Readonly<Record<string, string>>, options?: { signal?: AbortSignal }): Promise<{ terminal: string }>;
}
export interface HcClient {
	identity(): Promise<CoreIdentity>;
	caller(env: Readonly<NodeJS.ProcessEnv>): Promise<TerminalIdentity>;
	machines(options?: HcCallOptions): Promise<MachineSummary[]>;
	run(request: HcRunRequest): Promise<TerminalHandle>;
	get(address: TerminalAddress, options?: HcCallOptions): Promise<TerminalSummary>;
	read(address: TerminalAddress, options: { lines: number }): Promise<string>;
	kill(address: TerminalAddress, options?: HcCallOptions): Promise<void>;
	rm(address: TerminalAddress, options?: HcCallOptions): Promise<void>;
	setLabels(address: TerminalAddress, labels: Readonly<Record<string, string | null>>): Promise<void>;
	fileRead(on: MachineName, path: string): Promise<Buffer>;
	fileWrite(on: MachineName, path: string, bytes: Buffer, options?: HcCallOptions): Promise<void>;
	events(): HcEventStream;
}
export interface AppClientOptions { binary: string; env: Readonly<NodeJS.ProcessEnv> }
export type AppReply = { space?: SpaceId; tab?: TabId; pane?: PaneId; terminal?: TerminalAddress; pending?: boolean; error?: never }
  | { error: { code: string; message: string }; space?: never; tab?: never; pane?: never; terminal?: never };
export interface OwnerPlacement { space: SpaceId; tab: TabId; pane: PaneId }
export interface AppSpaceInfo { id: SpaceId; name: string; machine: string | null; active?: boolean; tabs: readonly { id: TabId; name: string }[] }
export interface AppPaneInspection {
	listSpaces?(): Promise<readonly AppSpaceInfo[]>;
	tabPanes(placement: Pick<OwnerPlacement, 'space' | 'tab'>): Promise<readonly { terminal: TerminalAddress; pane: PaneId }[]>;
	tabIndex(placement: Pick<OwnerPlacement, 'space' | 'tab'>): Promise<number>;
	focusedPane(): Promise<OwnerPlacement | null>;
	selectedSpace?(): Promise<SpaceId | null>;
	ownerPlacementWithin?(address: TerminalAddress, timeoutMs: number): Promise<OwnerPlacement>;
}
export interface AppClient {
	tabTerminals(placement: Pick<OwnerPlacement, 'space' | 'tab'>): Promise<readonly TerminalAddress[]>;
	ownerPlacement(address: TerminalAddress): Promise<OwnerPlacement>;
	tabSpace?(tab: TabId): Promise<SpaceId | null>;
	awaitPane(viewer: TerminalAddress, owner: OwnerPlacement,
		options: { signal?: AbortSignal; timeoutMs: number }): Promise<PaneId>;
	command(name: string, args: Readonly<Record<string, unknown>>): Promise<AppReply>;
}
export interface UploadedFile { path: string; bytes: Buffer; sha256: string }
export interface PreparedProgram {
  /** Secret-scrubbed, single-line original command preview, at most 180 characters. */
  commandPreview?: string;
	/** Present only when this launch has an agent console retaining its remote output. */
	consoleDirectory?: string;
	/** Absolute destination private directory: `${RuntimeTarget.directory}/<128-bit random hex>`. */
	directory: string;
	argv: readonly string[];
	cwd: string | null;
	files: readonly UploadedFile[];
	env: Readonly<NodeJS.ProcessEnv>;
}
export type RemoteSource =
	| { kind: "code"; language: Language; code: string }
	| { kind: "file"; language: Language; path: string; code: string };
export interface RuntimeTarget {
	on: MachineName;
	cwd: string | null;
	directory: string;
	commands: Readonly<Record<string, readonly string[]>>;
	environment: Readonly<NodeJS.ProcessEnv>;
	nodePath: string;
	runtimePath: string;
	runtimeSha256: string;
}
export interface RemoteExecuteRequest {
	source: RemoteSource;
	kind?: JobRecord['kind'];
	on: MachineName;
	owner: Owner;
	timeout?: number;
	background?: boolean;
	signal?: AbortSignal;
	onData?: (chunk: string) => void;
}
export interface RemoteCopyRequest {
	on: MachineName;
	owner: Owner;
	direction: 'to' | 'from';
	local: string;
	remote: string;
	signal?: AbortSignal;
	onProgress?: (progress: { transferredBytes: number; totalBytes: number }) => void;
}
export interface RemoteCopyResult {
	direction: 'to' | 'from';
	machine: MachineName;
	source: string;
	destination: string;
	bytes: number;
	mode: number;
	sha256: string;
	note?: string;
}
export interface RemoteExecutionPort {
	execute(request: RemoteExecuteRequest): Promise<RemoteResult>;
	copy?(request: RemoteCopyRequest): Promise<RemoteCopyResult>;
}
export interface RemoteResult {
	warnings?: string[];
	evidenceConflict?: boolean;
	exitEvidence?: JobExitEvidence;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	outcome: "exited" | "signal" | "spawn-error" | "aborted" | "timeout" | "unknown";
	signal?: string;
	timedOut: boolean;
	backgrounded?: boolean;
	backgroundJob?: {
		id: string; dir: string; manifest: string; receipt: string;
		logs: { stdout: string; stderr: string };
	};
	backgroundLogs?: { stdout: string; stderr: string };
	aborted?: boolean;
	remoteAbortInfo?: string;
	retained?: boolean;
	retainedReason?: string;
	remote: { jobId: JobId; machine: MachineName; address: TerminalAddress | null };
}
export type ExecutionEnvironmentPolicy =
	(env: Readonly<NodeJS.ProcessEnv>) => Readonly<NodeJS.ProcessEnv>;
export interface TerminalFinish { exitCode: number | null; reason: string; signal: number | null; finishedAt: number }
export interface JobExitEvidence { native: TerminalFinish; receipt: TerminalFinish }
export interface JobFinish extends TerminalFinish { evidenceConflict?: boolean; exitEvidence?: JobExitEvidence }
export type ReleaseObservation = { kind: 'not_found' } | { kind: 'matched' }
  | { kind: 'address'; expected: string; actual: string }
  | { kind: 'labels'; differences: { label: string; expected: string; actual: string | null }[]; omitted?: number };
export interface ReleaseConfirmation {
  checks: number;
  notFound: number;
  first: ReleaseObservation;
  last: ReleaseObservation;
}
export interface ReleaseFailure {
  step: 'hc get' | 'fileRead' | 'release write' | 'overall check';
  elapsedMs: number;
  beforeReleaseMs: number;
  queueWaitMs: number;
  timerDriftMs: number;
  confirmation?: ReleaseConfirmation;
}
export type JobPhase = { kind: 'preparing' } | { kind: 'waiting-for-pane'; address: TerminalAddress }
  | { kind: 'running'; address: TerminalAddress; releasedAt: number } | { kind: 'disconnected'; address: TerminalAddress; lastSeq: number }
  | { kind: 'finished'; address: TerminalAddress; result: TerminalFinish } | { kind: 'launch-failed'; error: string; releaseFailure?: ReleaseFailure };
export interface JobRecord {
  exitEvidence?: JobExitEvidence;
  version: 1; id: JobId; owner: Owner; machine: MachineName; kind: 'exec' | 'exec-file' | 'batch'; phase: JobPhase;
  runId?: RunId;
  commandPreview?: string;
  viewer: TerminalAddress | null; remoteDirectory: string; localDirectory: string; detached: boolean;
  noticeMode: 'tool' | 'async'; notice: 'pending' | 'submitted' | 'observed';
}
export interface JobPort extends Disposable {
	start(prepare: () => Promise<PreparedProgram>, owner: Owner, on: MachineName,
		options: { background?: boolean; signal?: AbortSignal; kind?: JobRecord['kind'] }): Promise<JobHandle>;
	/** `keepRunning` leaves the job alive if its caller crashes, like a background job. */
	detach(jobId: JobId, keepRunning?: boolean): Promise<void>;
	toolReturned(jobId: JobId): Promise<void>;
	consumeNotice(jobId: JobId): Promise<void>;
}
export interface JobHandle {
	id: JobId;
	address: TerminalAddress;
	remoteDirectory: string;
	localDirectory: string;
	finished: Promise<JobFinish>;
	cancel(reason: "abort" | "timeout" | "viewer-closed" | "shutdown"): Promise<void>;
}
export interface PaneReservation { id: JobId | RunId | ConsoleId; owner: Owner; kind: 'remote' | 'subagent' | 'console'; viewer: TerminalAddress; pane: PaneId }
/** A reservation acknowledges a local waiting pane before any source view launches. */
export interface PresentedAuxiliaryActor {
  reservePresented(kind: 'subagent' | 'console', id: RunId | ConsoleId, owner: Owner,
    options: import('./jobs/placement.js').PaneAcquireOptions): Promise<PaneReservation | null>;
}
export interface AuxiliaryPanes extends Disposable {
	acquire(kind: "remote" | "subagent", id: JobId | RunId,
		owner: Owner, options: { signal?: AbortSignal; timeoutMs: number }): Promise<PaneReservation | null>;
	release(reservation: PaneReservation): Promise<void>;
	park(runId: RunId): Promise<void>;
}
export interface SessionPlacement { spaceId: SpaceId; spaceName: string | null; spaceOrder: number | null; tabId: TabId | null }
export interface RunSummary { id: RunId; ownerSessionId: SessionId; name: string | null; status: 'queued' | 'running' | 'paused' | 'waiting' | 'done' | 'failed' | 'cancelled'; childMode: 'rpc' | 'print'; canSteer: boolean; startedAt: number | null; finishedAt: number | null; viewer: TerminalAddress | null; result: string | null }

/** The turn phase permits a reply; callers must still prove ownership and a live pipe. */
export function isReplyableRunPhase(status: RunSummary['status'] | null): boolean {
  return status === 'running' || status === 'waiting';
}
/** An authorized active workstream preview, not a storage row or a review item. */
export interface LedgerRow {
  sessionId: SessionId; id: string; state: 'Next' | 'Ongoing' | 'Blocked';
  goal: string; next: string; latest: string; skippedReview?: boolean;
}
export interface LedgerCounts { active: number; paused: number; ended: number; due: number; review: number }
export interface LedgerSummary extends LedgerCounts {
  ready: true; total: number; staleReport: boolean; rows: LedgerRow[]; truncated: boolean;
}
export interface TriggerSummary { name: string; kind: 'loop' | 'schedule'; nextAt: number | null; tz: string | null; state: string; prompt: string }
export interface PaceSummary { scope: 'shared' | 'session'; used: number | null; budget: number | null; projected: number | null; remaining: number | null; periodStart: number | null; periodEnd: number | null; updatedAt: number | null; unavailableReason: string | null;
  /** The usage dashboard's own formatting of the same values (the panel runtime has no Intl). */
  labels?: PaceLabels }
/** Strings made by the dashboard's formatters: compact for the track, exact for the popover. */
export interface PaceLabels { month: string | null; usedCompact: string; used: string; projected: string; budget: string; remaining: string; updatedAt: string | null }
/** One session's credits since the billing month began, as the dashboard's session table shows them. */
export interface SessionMonthCost { credits: number | null; label: string }
export interface ApprovalSummary { uuid: string; scope: 'global' | 'repo'; repoKey: string | null; ownerSessionId: SessionId | null; category: string; preview: string; origin?: string }
export interface JobResultSummary {
  outcome?: RemoteResult['outcome']; evidenceConflict?: boolean; exitEvidence?: JobExitEvidence;
  id: JobId; runId: RunId | null; commandPreview: string; machine: MachineName;
  exitCode: number | null; signal: number | null; finishedAt: number; address: TerminalAddress;
}
export type NotificationUrgency = 'low' | 'attention' | 'urgent';
export type IntentionalNotification = {
  id: string; createdAt: number; title: string; body: string;
  /** Decisions and reports use their own headline and native toast. Older notices omit this. */
  source?: 'decision' | 'status';
  kind: 'intentional'; scope: 'session'; sessionId: SessionId; ownerAddress: TerminalAddress; urgency: NotificationUrgency;
} & (
  | { runId: null; action: { kind: 'focus-owner'; sessionId: SessionId; address: TerminalAddress } }
  | { runId: RunId; action: { kind: 'open-run'; sessionId: SessionId; runId: RunId } }
);
export type PanelNotification = IntentionalNotification
  | { id: string; createdAt: number; title: string; body: string;
      kind: 'subagent-result' | 'escalation' | 'job-result'; scope: 'session';
      sessionId: SessionId; ownerAddress: TerminalAddress;
      /** Absent in feeds written before structured job results existed. */
      job?: JobResultSummary;
      action: { kind: 'focus-owner'; sessionId: SessionId; address: TerminalAddress } }
  | { id: string; createdAt: number; title: string; body: string;
      kind: 'budget'; scope: 'shared'; sessionId: null; ownerAddress: null;
      action: { kind: 'open-usage'; scope: 'shared' } };
export type HerdrNotification = PanelNotification;
export interface IpcDescriptor { version: 1; sessionId: SessionId; generation: Generation; address: string; capabilityFile: string }
/** Phase 4 notification summary. Timestamps are nonnegative safe integers in Unix milliseconds. */
export interface SessionNeeds {
  /** Integer from 0 to 9999, inclusive. */
  openDecisions: number;
  waiting: boolean;
  /** Newest open decision. ID: 128 UTF-8 bytes; preview: 320. Both nonempty and single-line. */
  decision?: { id: string; at: number; preview: string };
  /** Latest status. Headline: nonempty, single-line, at most 240 UTF-8 bytes. */
  status?: { at: number; headline: string };
}
export interface SessionFeed {
  version: 2; sessionId: SessionId; generation: Generation; revision: number; updatedAt: number; owner: Owner;
  placement: SessionPlacement | null; lifecycle: 'live' | 'closed'; closeReason?: 'quit' | 'handoff' | 'replaced'; status: { native: ProgramState | null; effective: ProgramState | null; message: string | null };
  runs: { rows: RunSummary[]; total: number; truncated: boolean };
  /** Retained snapshots and current sessions without Ledger access have no counts or rows. */
  ledger: LedgerSummary | { ready: false };
  triggers: TriggerSummary[]; pace: PaceSummary; approvals: ApprovalSummary[]; notifications: PanelNotification[];
  ipc: { address: string; capabilityFile: string } | null; errors: { source: string; message: string }[];
  /** Absent in feeds written before month costs existed. */
  monthCost?: SessionMonthCost;
  /** Absent in older feeds; contributes no Decisions or Status updates. */
  needs?: SessionNeeds;
}
export interface SessionDataSource extends Disposable {
	snapshot(owner: Owner): Promise<SessionFeed>;
	subscribe(listener: () => void): () => void;
}
export type ViewName = "agents" | "ledger" | "usage" | "memory" | "triggers";
export type HerdrViews = Readonly<Record<ViewName,
	(ctx: ExtensionContext) => Promise<void>>>;
export interface HerdrConfigBase {
  enabled: 'auto' | boolean; core: { binary: string; config: string };
  agentDirectory: string; globalRoot: string; shellRc: string;
  resume?: 'offer' | 'auto';
  layout?: 'panes' | 'tabs';
  automaticSubagentPanes?: boolean;
  /** Local pane source, enabled by default. */
  paneSource?: boolean;
  look?: { autoHideTabs: boolean; windowBlur?: boolean };
  /** Intentional notification sounds default to true when this setting is absent. */
  notifications?: { sound: boolean };
  spaces: { name: string; layout?: 'panes' | 'tabs'; sessions: ({ file: string } | { name: string; sessionId?: string })[] }[];
  machines: { name: MachineName; aliases: string[]; runtime: MachineRuntime; nodePath?: string; paneSource?: boolean; globalRoot?: string }[];
  fonts?: { body?: { path: string; license: string }; label?: { path: string; license: string }; paths?: { path: string; license: string } };
  limits: { auxiliaryPanes: number; completedRows: number; completedHours: number };
  retention: { foregroundDays: number }; admin: { wrappers: { path: string; sha256: string }[] };
}
export type FullHerdrConfig = HerdrConfigBase & { mode?: 'full'; app: { binary: string; home: string } };
export type CoreOnlyHerdrConfig = HerdrConfigBase & { mode: 'core-only'; app?: never };
export type HerdrConfig = FullHerdrConfig | CoreOnlyHerdrConfig;

const MOD_LABELS = {
  paneId: 'spider.pane-id', paneOperation: 'spider.pane-operation', targetCore: 'spider.target-core', targetTerminal: 'spider.target-terminal',
  paneRole: 'spider.pane-role', ownerGeneration: 'spider.owner-generation',
  session: 'spider.session', ownerCore: 'spider.owner-core', ownerTerminal: 'spider.owner-terminal',
  kind: 'spider.kind', job: 'spider.job', run: 'spider.run', space: 'herdr.space', tab: 'herdr.tab', machine: 'spider.machine',
  parentName: 'spider.parent-name', steer: 'spider.steer', displayName: 'spider.display-name', viewerLifetime: 'spider.viewer-lifetime',
  sessionAccent: 'spider.session-accent',
} as const;
export const HERDR_LABELS: typeof MOD_LABELS & { readonly runtime: 'spider.runtime' } = { ...MOD_LABELS, runtime: 'spider.runtime' };
export const HERDR_KINDS = {
  paneProxy: 'pane-proxy', paneService: 'pane-service', exec: 'exec', execFile: 'exec-file', batch: 'batch', remoteObserver: 'remote-observer',
  subagentViewer: 'subagent-viewer', setupProbe: 'setup-probe', session: 'session', remoteConsole: 'remote-console',
} as const;
export type HerdrKind = typeof HERDR_KINDS[keyof typeof HERDR_KINDS];

export interface TestIsolationProof {
	checkout: string;
	sessionNamespace: string;
	coreIds: readonly CoreId[];
	sockets: readonly string[];
}

export interface ProcessPresence {
  pid: number; startIdentity: string; sessionFile: string | null; sessionName: string | null;
  kind: 'top-level' | 'child'; hcAddress: TerminalAddress | null;
}
export interface HerdrLabelContract { version: 1; labels: typeof MOD_LABELS; kinds: typeof HERDR_KINDS }
export const HerdrLabelContract: HerdrLabelContract = { version: 1, labels: MOD_LABELS, kinds: HERDR_KINDS };
export type ViewerIntent = 'automatic' | 'explicit';
export type ViewerLauncher = (runId: RunId, owner: Owner, signal?: AbortSignal, intent?: ViewerIntent) => Promise<TerminalAddress>;

/** Opaque source-owned event position and transcript byte offset, at most 1024 UTF-8 bytes. */
export type RunCursor = string & { readonly __kind: 'run-cursor' };
export interface RunViewEvent {
  runId: RunId;
  id: number;
  type: string;
  text?: string;
  summary?: string;
  tool?: string;
  /** Stable identity of a completed assistant message, including across replay. */
  messageId?: string;
  /** This cursor's transcript has already supplied this message's prose. */
  streamed?: boolean;
}
/** A serialized transcript page is at most 64 KiB. */
export interface TranscriptPage {
  text: string;
  events: RunViewEvent[];
}
/** The run-view protocol this build speaks. Viewers request it; owners answer with the version they serve. */
export const RUN_VIEW_PROTOCOL = 2;
/** Present on snapshots only for a viewer that requested a protocol. */
export interface RunViewInfo {
  protocol: number; sessionFile?: string | null; model?: string | null; modelName?: string | null;
  thinking?: string | null; contextWindow?: number | null;
  iconStyle?: 'text' | 'nerd'; inputBand?: boolean; creditFactor?: number | null; working?: boolean; accent?: string;
}
/** Stream frames are at most 256 KiB; overflow ends a subscription for cursor-based reconnect. */
export type RunViewFrame =
  | { runId: RunId; cursor: RunCursor; kind: 'snapshot'; data: { run: RunSummary; view?: RunViewInfo } }
  | { runId: RunId; cursor: RunCursor; kind: 'event'; data: TranscriptPage }
  /** A child's live pi event (streamed text, tool starts and ends). Sent only to protocol 2 viewers. */
  | { runId: RunId; cursor: RunCursor; kind: 'live'; data: { event: { type: string } & Record<string, unknown> } }
  | { runId: RunId; cursor: RunCursor; kind: 'gap'; data: { reason: string } }
  | { runId: RunId; cursor: RunCursor; kind: 'end'; data: {
      reason: 'finished' | 'disposed' | 'wrong-generation' | 'overflow' | 'run-not-owned';
    } };
interface SteerReplyDetails {
  queued: boolean;
  transformed?: boolean;
  error?: string;
}
/** Preserve the message action's acknowledgement without treating uncertain input as delivered. */
export type SteerReply = SteerReplyDetails & (
  | { delivery: 'delivered'; accepted: true; delivered: true }
  | { delivery: 'accepted but not confirmed' | 'broker-accepted'; accepted: true; delivered: false }
  | { delivery: 'consumed by an extension, not delivered'; accepted: true; delivered: false }
  | { delivery: 'no reply yet, delivery unknown'; accepted: false; delivered: false }
  | { delivery: 'refused'; accepted: false; delivered: false }
);
export type IpcMoveDestination = { kind: 'new' } | { kind: 'hide' } | { kind: 'tab'; tab: TabId };
export type Destination = { space: SpaceId; tab: TabId } | null;
/** Every IPC request is generation-bound, and steer text is at most 16 KiB of UTF-8. */
export type SessionIpcRequest =
  | { op: 'ping'; generation: Generation }
  | { op: 'openView'; view: ViewName; generation: Generation }
  | { op: 'openStatus'; generation: Generation }
  | { op: 'openDecisions'; generation: Generation }
  | { op: 'openSession'; generation: Generation; destination: Destination; requestId?: string; returnFocus?: OwnerPlacement; backgroundKeep?: boolean }
  | { op: 'cancelOpen'; generation: Generation; requestId: string }
  | { op: 'openRun'; runId: RunId; generation: Generation; requestId?: string }
  | { op: 'killRun'; runId: RunId; generation: Generation }
  | { op: 'killSession'; generation: Generation }
  | { op: 'moveRun'; runId: RunId; destination: IpcMoveDestination; generation: Generation }
  | { op: 'moveSession'; destination: Exclude<IpcMoveDestination, { kind: 'hide' }>; generation: Generation }
  /** The owning session acquires the job's local observer with AuxiliaryPanes.acquire('remote', jobId, owner, options). */
  | { op: 'openJob'; jobId: JobId; generation: Generation; requestId?: string }
  | { op: 'killJob'; jobId: JobId; generation: Generation }
  | { op: 'moveJob'; jobId: JobId; viewer: TerminalAddress; destination: Exclude<IpcMoveDestination, { kind: 'hide' }>; generation: Generation }
  | { op: 'steerRun'; runId: RunId; text: string; generation: Generation }
  | { op: 'subscribeRun'; runId: RunId; cursor: RunCursor | null; generation: Generation; view?: number };
/** The first Unix-socket JSON line carries a 64-hex-character capability and is at most 256 KiB. */
export interface SessionIpcEnvelope { v: 1; capability: string; request: SessionIpcRequest }
/** Stable IPC failures let callers distinguish authentication, lifecycle, bounds, and action refusal. */
export type IpcErrorCode = 'wrong-generation' | 'unauthorized' | 'unknown-op' | 'too-large'
  | 'not-found' | 'unavailable' | 'status-instance-unavailable' | 'refused';
/** A steer refusal preserves the reason the existing message action cannot deliver. */
export type SteerRefusal = 'queued' | 'paused' | 'print-mode' | 'slash-prefixed' | 'wrong-owner' | 'dead-pipe';
/** A CLI reply is one JSON line; refusal reasons are valid only for a refused action. */
export type SessionIpcReply =
  | { ok: true; op: 'ping'; status: { native: ProgramState | null; effective: ProgramState | null } }
  | { ok: true; op: 'openView' }
  | { ok: true; op: 'openStatus' }
  | { ok: true; op: 'openDecisions' }
  | { ok: true; op: 'openSession'; terminal: TerminalAddress }
  | { ok: true; op: 'cancelOpen' }
  | { ok: true; op: 'killRun' }
  | { ok: true; op: 'killSession' }
  | { ok: true; op: 'moveSession' }
  | { ok: true; op: 'moveRun'; viewer: TerminalAddress | null }
  | { ok: true; op: 'moveJob'; viewer: TerminalAddress | null }
  | { ok: true; op: 'openRun'; viewer: TerminalAddress }
  | { ok: true; op: 'openJob'; viewer: TerminalAddress }
  | { ok: true; op: 'killJob'; jobId: JobId }
  | { ok: true; op: 'steerRun'; acknowledgement: SteerReply }
  | { ok: false; code: Exclude<IpcErrorCode, 'refused'>; message: string; reason?: never }
  | { ok: false; code: 'refused'; message: string; reason?: SteerRefusal };

export { panelIpcArgv, parsePanelIpcArgv, parseSessionIpcRequest, parseSessionIpcEnvelope,
  parseSessionIpcReply, parseRunViewFrame } from '../assets/shared/feed.js';
