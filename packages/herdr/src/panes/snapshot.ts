// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { encodePaneServiceReply, PANE_REPLY_LIMIT, PANE_ROAM_ROW_LIMIT } from './codec.js';
import type { MachineChoice, PaneAgentRow, PaneRoamSessionList, PaneServiceSnapshot, PaneTerminalFacts, PlacementState } from './types.js';
export function paneSnapshot(state: PlacementState, machines: readonly MachineChoice[], inventory: { rows: readonly PaneAgentRow[]; complete: boolean }, facts: Readonly<Record<string, PaneTerminalFacts>>, roaming?: PaneRoamSessionList): PaneServiceSnapshot {
  const live = state.presentations.filter(p => p.visibility !== 'ended');
  const presentations = live.slice(0, 256), rows = inventory.rows.slice(0, 256);
  const targetFacts = Object.fromEntries(presentations.flatMap(p => {
    const key = `${p.target.coreId}/${p.target.terminalId}`;
    return facts[key] ? [[key, facts[key]]] : [];
  }));
  const roamSessions = roaming?.rows.slice(0, PANE_ROAM_ROW_LIMIT);
  const omittedRows = inventory.rows.length - rows.length + (roaming ? Math.max(0, roaming.rows.length - PANE_ROAM_ROW_LIMIT) : 0);
  const reply: PaneServiceSnapshot = { version: 1, kind: 'snapshot', revision: state.revision, machines, presentations, rows, targetFacts,
    complete: inventory.complete && live.length <= 256 && omittedRows === 0 && !roaming?.truncated, omittedRows,
    ...(roamSessions ? { roamSessions } : {}) };
  // The socket counts the newline delimiter against this limit, too.
  while (Buffer.byteLength(JSON.stringify(reply)) >= PANE_REPLY_LIMIT) {
    reply.complete = false;
    if (roamSessions?.length) { roamSessions.pop(); reply.omittedRows++; continue; }
    if (rows.length) { rows.pop(); reply.omittedRows++; continue; }
    const key = Object.keys(targetFacts).at(-1);
    if (key) { delete targetFacts[key]; continue; }
    if (presentations.length) { presentations.pop(); continue; }
    break;
  }
  encodePaneServiceReply(reply); return reply;
}
