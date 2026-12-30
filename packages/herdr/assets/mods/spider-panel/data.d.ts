// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { SessionFeed, SessionId } from '../../../src/contracts.js';
export interface PanelSpace { id: string; name: string | null }
export type NotificationPart = { type: 'command' | 'text'; text: string };
export interface PanelScope {
  spaces: readonly { id: string; name?: string | null; tabs: readonly { id: string }[] }[];
  panes: readonly { terminal: string | null; tab: string }[];
  terminals: readonly { address: string; state: string; labels?: Record<string, string> }[];
  liveOwners: ReadonlySet<string>;
}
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
export const PANEL_DISCONNECT_MS: number;
export function panelSessionState(feed: SessionFeed, now: number): 'live' | 'closed' | 'disconnected';
export function relativeAge(ms: number): string;
export function selectedSpace(spaces: readonly { id: string; name?: string | null; active?: boolean }[] | null | undefined): PanelSpace | null;
export function panelIsShown(snapshot: unknown, modId: string): boolean;
export interface PanelConfigProblem { title: string; text: string; fix: NotificationPart[]; then: string; detail: string }
export function soundPreference(props: unknown): boolean | null;
export function panelConfigProblem(props: unknown): PanelConfigProblem | null;
export interface PanelError { source: string; message: string; scope?: 'feed' | 'sessions'; command?: string | null }
export interface PanelProblem { key: string; text: string; tip: string; command: string | null }
export function describePanelProblems(errors: readonly PanelError[], options?: { limit?: number }): { rows: PanelProblem[]; all: PanelProblem[]; more: number; sessions: { detail: string } | null };
