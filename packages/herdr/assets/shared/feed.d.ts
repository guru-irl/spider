// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { IpcDescriptor, RunSummary, RunViewFrame, SessionFeed, SessionIpcEnvelope, SessionIpcReply, SessionIpcRequest } from '../../src/contracts.js';
export const FEED_DISCONNECT_MS: number;
export const FEED_REFRESH_MS: number;
export const LEDGER_ROWS: number;
export const LEDGER_BYTES: number;
export const LEDGER_FIELD_BYTES: number;
/** Clean display text without trimming or shortening it. */
export function cleanDisplayName(name: string): string;
export function parseFeed(text: string): SessionFeed | null;
export function parseCurrentFeed(text: string): SessionFeed | null;
export function runForFeedWire(run: RunSummary): Omit<RunSummary, 'status'> & (
  { status: Exclude<RunSummary['status'], 'waiting'>; waiting?: undefined } | { status: 'running'; waiting: true }
);
export function applyFeedHeartbeat(feed: SessionFeed, text: string | null): SessionFeed;
export type MovePhase = 'preparing' | 'stopping' | 'copying' | 'starting';
export type MoveAvailability = { state: 'unknown' } | { state: 'running' | 'stopped'; machineLabel: string; homeEpoch: number };
export interface MoveProgress {
  sessionId: string;
  requestId: string;
  moveId: string | null;
  state: 'queued' | 'active' | 'interrupted' | 'settled';
  revision: number;
  updatedAt: number;
  sourceLabel: string;
  destinationLabel: string;
  startedAt: number | null;
  /** Queued moves have no phase; active moves cannot be done. */
  phase: MovePhase | 'done' | null;
  /** Null while queued. */
  phaseStartedAt: number | null;
  /** Step and stepStartedAt are both absent while queued and otherwise appear together. */
  step?: string;
  stepStartedAt?: number;
  completedPhases: readonly MovePhase[];
  /** Null while queued; otherwise null or a safe integer in [0, MOVE_ELAPSED_MS_LIMIT]. */
  elapsedMs: number | null;
  expectedDurationMs?: number;
  estimateSampleCount?: number;
  /** Null while active or queued; paired with finishedAt when non-null. */
  outcome: 'relocated' | 'undone' | 'failed' | null;
  finishedAt?: number;
  reasonCode?: string;
  relayTarget?: string;
  presentation?: { state: 'failed' | 'pending'; reasonCode: 'presentation-failed' | 'destination-missing' | 'not-live' | 'overtaken' | 'expired' | 'refused' | 'awaiting-app'; message: string };
  availability: MoveAvailability;
  recoveryActions?: readonly ('retry-same-route' | 'undo-to-source')[];
}
export const MOVE_PROGRESS_LIMIT: number;
export const MOVE_ELAPSED_MS_LIMIT: number;
export function isMoveProgress(value: unknown): value is MoveProgress;
export type FeedMoves = Readonly<Record<string, MoveProgress>>;
export interface FeedSnapshot { feeds: SessionFeed[]; errors: { source: string; message: string }[]; moves?: FeedMoves }
export function createFeedLoad(discard?: () => void): {
  ready(): boolean;
  run<T>(work: (current: () => boolean) => T | Promise<T>): Promise<T | undefined>;
  cancel(): void;
};
export function createFeedReader(config: { nodePath: string; cliPath: string; feedRoot: string }, ports: {
  exec(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  fetch(url: string, options: { method: string; headers: Record<string, string>; body: string }): Promise<{ ok: boolean; json(): Promise<unknown> }>;
  timer: { every(ms: number, callback: () => void): { cancel(): void } };
}): { read(): Promise<FeedSnapshot>; read(options: { ownerTerminals: readonly string[]; ownerPids?: Readonly<Record<string, number>> }): Promise<FeedSnapshot & { liveOwners: Set<string> }>; contentTimes(): ReadonlyMap<string, number>; stamps(): ReadonlyMap<string, string>; reset(): void; close(): Promise<void> };
export function panelIpcArgv(nodePath: string, cliPath: string, descriptor: IpcDescriptor, request: SessionIpcRequest): string[];
export function parsePanelIpcArgv(argv: readonly string[]): { nodePath: string; cliPath: string; descriptor: IpcDescriptor; request: SessionIpcRequest } | null;
export function parseSessionIpcRequest(line: string): SessionIpcRequest | null;
export function parseSessionIpcEnvelope(line: string): SessionIpcEnvelope | null;
export function parseSessionIpcReply(line: string): SessionIpcReply | null;
export function parseRunViewFrame(line: string): RunViewFrame | null;
export function agentDisplayName(name: string | null | undefined, terminalName: string | null | undefined, cwd: string | null | undefined): string;
export function middlePath(path: string, max: number): string;

export type PaneUiRequest = import('../../src/panes/types.js').PaneServiceRequest extends infer R ? R extends import('../../src/panes/types.js').PaneServiceRequest ? Omit<R, 'version' | 'operationId'> & { operationId?: string } : never : never;
export type PaneUiMutationRequest = Exclude<PaneUiRequest, { op: 'snapshot' }>;
export function utf8Size(text: string): number;
export function requestPaneService<T extends PaneUiRequest>(config: { nodePath: string; cliPath: string }, exec: (program: string, args: string[], options?: { timeout: number }) => Promise<{ code: number; stdout: string }>, request: T, options?: { allowInProgress?: boolean }): Promise<T extends { op: 'snapshot' } ? import('../../src/panes/types.js').PaneServiceSnapshot : import('../../src/panes/types.js').PaneActionOutcome>;
