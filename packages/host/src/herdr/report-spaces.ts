// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { invokeCli, observeCoreIdentity } from '@spider/herdr/client/hc';
import { object, parseTerminal } from '@spider/herdr/client/parse';
import { inspectPanePlacement } from '@spider/herdr/panes/store';
import { HERDR_KINDS, HERDR_LABELS, type TerminalSummary } from '@spider/herdr';
import type { PanePresentation } from '@spider/herdr/panes/types';
import { tabTerminals, type LayoutSnapshot } from '@spider/herdr/spaces/setup';
import type { RemoteReport } from '../reports.js';

export async function observeReportSpaces(reports: readonly RemoteReport[], globalRoot: string, binary: string,
  env: Readonly<NodeJS.ProcessEnv>, readLayout: (timeoutMs: number) => Promise<LayoutSnapshot>): Promise<Map<string, string>> {
  const { presentations } = await inspectPanePlacement(join(globalRoot, 'roam', 'placement'));
  if (!presentations.length) return new Map();
  // The Reports client allows 15 seconds for the entire list, including startup.
  const timeoutMs = 3000;
  const { coreId: localCore } = await observeCoreIdentity(binary, env, { timeoutMs });
  const [layout, inventory] = await Promise.all([
    readLayout(timeoutMs),
    invokeCli(binary, ['ls', '--json', '--label', `${HERDR_LABELS.kind}=${HERDR_KINDS.paneProxy}`], env, undefined, undefined, { timeoutMs }),
  ]);
  const { terminals } = object(inventory);
  if (!Array.isArray(terminals)) return new Map();
  return resolveReportSpaces(reports, { localCore, presentations, layout, terminals: terminals.map(parseTerminal) });
}

interface LocalEvidence {
  localCore: string;
  presentations: readonly PanePresentation[];
  terminals: readonly TerminalSummary[];
  layout: LayoutSnapshot;
}

// Keep duplicate keys ambiguous even if a later observation would match.
function uniqueBy<T>(rows: readonly T[], key: (row: T) => string | null): Map<string, T | null> {
  const index = new Map<string, T | null>();
  for (const row of rows) {
    const id = key(row);
    if (id) index.set(id, index.has(id) ? null : row);
  }
  return index;
}

export function resolveReportSpaces(reports: readonly RemoteReport[], evidence: LocalEvidence): Map<string, string> {
  const { localCore, presentations, terminals, layout } = evidence;
  const localId = (address: string) => {
    const parts = address.split('/');
    return parts.length === 1 ? address : parts.length === 2 && parts[0] === localCore ? parts[1] : null;
  };
  const agents = uniqueBy(presentations, p => p.role === 'agent' && p.target.kind === 'session' && p.visibility === 'visible' ? p.target.sessionId : null);
  const proxies = uniqueBy(terminals, t => localId(t.address));
  const byPane = uniqueBy(terminals, t => t.state === 'live' && localId(t.address) ? t.labels[HERDR_LABELS.paneId] : null);
  const locations = uniqueBy(layout.spaces.flatMap(space => space.tabs.flatMap(tab => tabTerminals(tab).map(row => ({
    space: space.id, tab: tab.id, terminal: row.terminal, owner: row.ownerSessionId,
  })))), row => localId(row.terminal));

  const result = new Map<string, string>();
  for (const report of reports) {
    const p = agents.get(report.sessionId);
    if (!p || p.mode !== 'proxy' || p.launch !== 'acknowledged' || p.conversion || p.adoption || !p.proxy || !p.slot ||
      p.target.createdMs <= 0 || p.target.coreId === localCore || p.target.coreId !== report.coreId || p.target.generation !== report.generation) continue;
    const sessionLabel = p.target.identityLabels[HERDR_LABELS.session];
    if (sessionLabel !== undefined && sessionLabel !== report.sessionId) continue;
    const id = localId(p.proxy);
    if (!id) continue;
    const terminal = proxies.get(id), location = locations.get(id);
    if (!location || location.space !== p.slot.space || location.tab !== p.slot.tab || (location.owner && location.owner !== report.sessionId)) continue;
    if (terminal?.state !== 'live' || byPane.get(p.id) !== terminal) continue;
    const labels = terminal.labels;
    if (labels[HERDR_LABELS.kind] !== HERDR_KINDS.paneProxy ||
      labels[HERDR_LABELS.targetCore] !== report.coreId || labels[HERDR_LABELS.targetTerminal] !== p.target.terminalId ||
      labels[HERDR_LABELS.ownerGeneration] !== report.generation) continue;
    result.set(report.id, location.space);
  }
  return result;
}
