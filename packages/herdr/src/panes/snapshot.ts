// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { encodePaneServiceReply, PANE_REPLY_LIMIT } from './codec.js';
import { PANE_SESSION_HOME_LIMIT } from './types.js';
import type { MachineChoice, PaneAgentRow, PaneServiceSnapshot, PaneSessionHomeHints, PaneTerminalFacts, PlacementState } from './types.js';
export function paneSnapshot(state: PlacementState, machines: readonly MachineChoice[], inventory: { rows: readonly PaneAgentRow[]; complete: boolean }, facts: Readonly<Record<string, PaneTerminalFacts>>, sessionHomes?: PaneSessionHomeHints): PaneServiceSnapshot {
  const live = state.presentations.filter(p => p.visibility !== 'ended');
  const presentations = live.slice(0, 256), rows = inventory.rows.slice(0, 256);
  const targetFacts = Object.fromEntries(presentations.flatMap(p => {
    const key = `${p.target.coreId}/${p.target.terminalId}`;
    return facts[key] ? [[key, facts[key]]] : [];
  }));
  const reply: PaneServiceSnapshot = { version: 1, kind: 'snapshot', revision: state.revision, machines, presentations, rows, targetFacts,
    complete: inventory.complete && inventory.rows.length <= 256 && live.length <= 256, omittedRows: inventory.rows.length - rows.length };
  // The CLI adds a newline to the JSON reply.
  const budget = PANE_REPLY_LIMIT - 1;
  let bytes: number;
  while ((bytes = Buffer.byteLength(JSON.stringify(reply))) > budget) {
    reply.complete = false;
    if (rows.length) { rows.pop(); reply.omittedRows++; continue; }
    const key = Object.keys(targetFacts).at(-1);
    if (key) { delete targetFacts[key]; continue; }
    if (presentations.length) { presentations.pop(); continue; }
    break;
  }
  if (sessionHomes) {
    let spare = budget - bytes - Buffer.byteLength(',"sessionHomes":{}');
    // The cap and byte trim drop the oldest session IDs first.
    const entries = Object.entries(sessionHomes).sort(([a], [b]) => a < b ? 1 : a > b ? -1 : 0).slice(0, PANE_SESSION_HOME_LIMIT);
    let count = 0;
    for (const [id, home] of entries) {
      spare -= Buffer.byteLength(JSON.stringify(id)) + 1 + Buffer.byteLength(JSON.stringify(home)) + (count ? 1 : 0);
      if (spare < 0) break;
      count++;
    }
    if (count) reply.sessionHomes = Object.fromEntries(entries.slice(0, count));
  }
  encodePaneServiceReply(reply); return reply;
}
