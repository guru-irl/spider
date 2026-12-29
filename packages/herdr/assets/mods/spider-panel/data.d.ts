// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { ApprovalSummary, NotificationUrgency, RunId, SessionFeed, SessionId, SpaceId } from '../../../src/contracts.js';
export interface SpiderPanelModel {
  sessions: { id: SessionId; feed: SessionFeed }[];
  spaces: { id: SpaceId | null; name: string | null; sessionIds: SessionId[] }[];
  sharedApprovals: ApprovalSummary[];
}
export interface PanelSpace { id: string; name: string | null }
export interface PaceLabelSet { month: string | null; usedCompact: string; used: string; projected: string; budget: string; remaining: string; updatedAt: string | null }
export type PanelPace =
  | { state: 'unavailable'; reason: string }
  | { state: 'unscaled'; used: number; labels: PaceLabelSet; updated: string | null }
  | { state: 'ok'; used: number; projected: number | null; budget: number; usedFraction: number; projectedFraction: number | null;
      todayFraction: number | null; over: boolean; updated: string | null; labels: PaceLabelSet };
export type NotificationPart =
  | { type: 'agent'; icon: 'session' | 'subagent'; text: string }
  | { type: 'machine' | 'command' | 'text' | 'detail'; text: string };
export interface NotificationItem {
  kind: 'intentional'; key: string; tokens: string[]; parts: NotificationPart[]; action: 'Open';
  sessionId: SessionId; runId: RunId | null; urgency: NotificationUrgency; createdAt: number; expiresAt: number;
}
export interface SessionFact { kind: 'live' | 'ledger'; count: number; label: string }
interface LedgerPreview { ledger: SessionFeed['ledger']; moreActive: number | null }
export interface SessionFacts extends LedgerPreview {
  id: SessionId; name: string; state: string; live: number; facts: SessionFact[]; cost: string | null;
  triggers: { name: string; next: string }[];
}
export interface PanelScope {
  spaces: readonly { id: string; name?: string | null; tabs: readonly { id: string }[] }[];
  panes: readonly { terminal: string | null; tab: string }[];
  terminals: readonly { address: string; state: string; labels?: Record<string, string> }[];
  liveOwners: ReadonlySet<string>;
}
export interface PanelExtras { dismissed?: ReadonlyMap<string, number> | ReadonlySet<string>; scope?: PanelScope }
export type NotificationFilter = 'all' | 'decisions' | 'status';
export type DockButton = 'reports' | 'machines' | 'all' | `ext-${string}`;
export type DockSelection = { view: 'machines' } | { view: 'notifications'; filter: NotificationFilter };
export function readDockSelection(spaceId: string | null, read: (key: string) => unknown): DockSelection;
export function selectNotificationType(spaceId: string | null, filter: NotificationFilter, setShared: (key: string, value: DockSelection) => unknown): void;
export function dockPressedButton(layout: unknown, selection: DockSelection): DockButton | null;
export function pressDockButton(layout: unknown, spaceId: string | null, button: DockButton, ports: {
  shared(key: string): unknown;
  setShared(key: string, value: DockSelection): unknown;
  run(command: string, args: Record<string, string>): unknown;
}): void;
export type NotificationFeedRead = 'pending' | 'ready' | 'failed';
interface SpaceNotificationBase { key: string; sessionId: SessionId; name: string; action: string; labels: Readonly<Record<string, string>>; spaceId: string; spaceName: string; focusTerminal: string }
export type SpaceNotification = SpaceNotificationBase & (
  | { kind: 'decisions'; detail: string | null; at: number | null }
  | { kind: 'status'; detail: string; at: number; unread: boolean }
);
export interface SpaceNotifications {
  health: NotificationFeedRead | 'stale';
  rows: SpaceNotification[];
  counts: Record<NotificationFilter, number>;
}
export function ownerReadOptions(panes: PanelScope['panes'], terminals: readonly { address: string; state: string; pid?: number | null }[]): {
  ownerTerminals: string[]; ownerPids: Record<string, number>;
};
export const SPACE_NOTIFICATION_DISMISSED_KEY: string;
export function spaceNotificationDismissals(stored: unknown, additions?: readonly string[]): Set<string>;
export function projectSpaceNotifications(snapshot: {
  feeds: readonly SessionFeed[];
  space: PanelSpace | null;
  scope: PanelScope;
  now: number; read: NotificationFeedRead; errors: readonly { source: string }[]; seen?: ReadonlyMap<string, number>; dismissed?: ReadonlySet<string>;
  displayName?: (name: string | null, terminalName: string | null, cwd: string) => string;
}): SpaceNotifications;
export interface MemoryReviewRow extends ApprovalSummary { key: string; scopeLabel: string }
export interface SessionView extends LedgerPreview {
  id: SessionId; name: string; state: 'live' | 'closed' | 'disconnected'; moreRuns: number;
  runs: { id: string; name: string; status: string; viewer: string | null; when: string }[];
  usage: { label: string; value: string }[];
}
export const PANEL_DISCONNECT_MS: number;
export function panelSessionState(feed: SessionFeed, now: number): 'live' | 'closed' | 'disconnected';
export function projectSpiderPanel(feeds: readonly SessionFeed[]): SpiderPanelModel;
export function formatCredits(value: number): string;
export function relativeAge(ms: number): string;
export function selectedSpace(spaces: readonly { id: string; name?: string | null; active?: boolean }[] | null | undefined): PanelSpace | null;
export function projectPace(feeds: readonly SessionFeed[], now: number): PanelPace;
export function notificationText(item: NotificationItem): string;
export function projectNotifications(feeds: readonly SessionFeed[], now: number): NotificationItem[];
export function visibleNotifications(items: readonly NotificationItem[], dismissed: ReadonlyMap<string, number> | ReadonlySet<string>): NotificationItem[];
export function notificationBadge(items: readonly NotificationItem[], dismissed: ReadonlyMap<string, number> | ReadonlySet<string>): number;
export function readDismissed(value: unknown, now: number): Map<string, number>;
export function pruneDismissed(dismissed: ReadonlyMap<string, number> | ReadonlySet<string>, items: readonly NotificationItem[], now?: number): Map<string, number>;
export function panelIsShown(snapshot: unknown, modId: string): boolean;
export function projectMemoryReview(feeds: readonly SessionFeed[]): MemoryReviewRow[];
export function ledgerOpenRequest(rendered: SessionFeed, current: SessionFeed | undefined, liveOwners: ReadonlySet<string>, now: number): { op: 'openView'; view: 'ledger' } | null;
export function projectSessionView(feed: SessionFeed, now: number): SessionView;
export function projectSessionFacts(feed: SessionFeed, now: number): SessionFacts;
export function projectSpacePanel(feeds: readonly SessionFeed[], space: PanelSpace | null, now: number, extra?: PanelExtras): { space: PanelSpace | null; pace: PanelPace; notifications: NotificationItem[]; sessions: (SessionFacts & { feed: SessionFeed })[] };
export interface PanelConfigProblem { title: string; text: string; fix: NotificationPart[]; then: string; detail: string }
export function soundPreference(props: unknown): boolean | null;
export function panelConfigProblem(props: unknown): PanelConfigProblem | null;
export function doctorCommand(config: { nodePath: string; cliPath: string; configPath: string }): string;
export interface PanelError { source: string; message: string; scope?: 'feed' | 'sessions'; command?: string | null }
export interface PanelProblem { key: string; text: string; tip: string; command: string | null }
export function describePanelProblems(errors: readonly PanelError[], options?: { limit?: number }): { rows: PanelProblem[]; all: PanelProblem[]; more: number; sessions: { detail: string } | null };
export function describeFeedError(error: { source: string; message: string }): string;
