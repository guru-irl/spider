// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { ConsoleId, CoreId, Generation, RunId, SessionId, SpaceId, TabId, TerminalAddress } from '../../src/contracts.js';
import type { PaneAgentRow, PanePresentation, PaneTarget } from '../../src/panes/types.js';
export interface NativePresentationFact {
  address: TerminalAddress; space: SpaceId | null; tab: TabId | null; name: string | null;
  isAgent: boolean; labels: Readonly<Record<string, string>>; cwd?: string | null; sessionName?: string | null; groupMachine?: string;
  /** Set only for another machine's agent whose own pane sits in that machine's space. */
  machine?: string; pane?: string; status?: string | null;
}
export interface NavigationPresentation {
  kind: 'session' | 'terminal' | 'subagent' | 'console'; presentationId: string | null;
  generation: Generation | null; machineKey: string | null; machine: string | null; groupMachine?: string;
  /** Leftover local panes of this session that yielded to it, with their home machine. */
  leftoverHomes?: { address: string; machine: string }[];
  sessionId: SessionId | null; runId: RunId | null; consoleId: ConsoleId | null;
  execution: PaneTarget | null; displayTerminal: TerminalAddress | null; unavailableReason: string | null;
  space: SpaceId | null; tab: TabId | null; name: string; machineLabel: string; status: string;
  cwd: string | null; children: NavigationPresentation[];
  /** The pane of a native fact from another machine's own space; the only remote pane a row may focus. */
  nativeRemotePane?: string;
}
export interface PanePresentationProjectionInput {
  localMachineName?: string;
  agents: readonly PaneAgentRow[]; presentations: readonly PanePresentation[]; native: readonly NativePresentationFact[];
  /** Selected local core; null or omitted preserves an unavailable row's machine key. */
  localCoreId?: CoreId | null;
  includeChildren?: boolean;
  includeRetained?: boolean;
}
export function projectPanePresentations(input: PanePresentationProjectionInput): NavigationPresentation[];
