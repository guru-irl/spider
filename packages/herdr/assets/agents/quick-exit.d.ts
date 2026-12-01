// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { HerdrLabelContract, SessionFeed } from '../../src/contracts.js';
import type { PaneServiceSnapshot } from '../../src/panes/types.js';
import type { MoveProgress } from '../shared/feed.js';
import type { AgentTerminal } from './children.js';

type Moves = Readonly<Record<string, MoveProgress>> | undefined;
type Snapshot = PaneServiceSnapshot | null | undefined;
type Labels = HerdrLabelContract['labels'];
type AgentStatus = { address: string; seq: number; program?: { key?: string; name?: string } };

export function watchAgentExits(root: string, readTextFile: (path: string) => Promise<string | null>, parseFeed: (text: string | null) => SessionFeed | null, observe: (feed: SessionFeed) => void): {
  changed(paths: readonly string[]): void; close(): void;
};
export function closedAgentKeys(feed: SessionFeed, snapshot: Snapshot, coreId?: string, moves?: Moves): string[];
export function createAgentExitVisibility(): {
  observe(feed: SessionFeed, snapshot: Snapshot, coreId: string | undefined, moves: Moves, nativeState: () => { agents: readonly AgentStatus[]; terminals: readonly AgentTerminal[] }, labels: Labels): boolean;
  reconcile(snapshot: Snapshot, coreId?: string, moves?: Moves): boolean;
  project<T extends AgentStatus>(snapshot: Snapshot, coreId: string | undefined, agents: readonly T[], terminals: readonly AgentTerminal[], labels: Labels): { agents: readonly T[]; paneSnapshot: Snapshot };
};
