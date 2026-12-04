// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { assertTestConfigPath, openDbReadOnly } from '@spider/db-core';
import { machineAliases } from '../../../herdr/src/client/hc.js';
import type { CoreId } from '../../../herdr/src/contracts.js';
import { paneId, paneText } from '../../../herdr/src/panes/codec.js';
import { PANE_SESSION_HOME_LIMIT, type PaneSessionHomeHints, type MachineChoice } from '../../../herdr/src/panes/types.js';
import { readLocalRoamIdentity } from '../../../roam/src/local-identity.js';
import { enrolledPeerAlias } from '../roam/machine-alias.js';

// There is no state index. Bound the walk of the session ID primary key even
// when the hub has few or no away homes. Rows older than the newest 4,096 are dropped.
// The result is a display hint, not a catalog.
const HOME_SCAN_LIMIT = 4096;
const SELECT_HOMES = `SELECT homes.session_id, homes.machine_id, homes.state, homes.destination
  FROM roam_meta AS meta CROSS JOIN session_homes AS homes
  WHERE meta.id = 1 AND meta.machine_id = ? AND (meta.store_key = 'global' OR meta.store_key IS NULL)
    AND meta.problem IS NULL AND meta.roamable = 1 AND meta.importing = 0
  ORDER BY homes.session_id DESC LIMIT ?`;

type SessionHome = PaneSessionHomeHints[string];
type HomeRow = { session_id: unknown; machine_id: unknown; state: unknown; destination: unknown };

function normalizeAlias(alias: string): string {
  return alias.toLowerCase().replace(/\.$/, '');
}

// machineAliases throws for a row without a host, or without a target and via. Such a
// row must not discard every hint, and it still counts by name toward ambiguity.
function rowAliases(row: Record<string, unknown>): string[] {
  try { return machineAliases(row); }
  catch { return typeof row.name === 'string' && row.name ? [normalizeAlias(row.name)] : []; }
}

function displayHome(alias: string, localCoreId: CoreId, machines: readonly Record<string, unknown>[], choices: readonly MachineChoice[]): SessionHome | undefined {
  const key = normalizeAlias(alias);
  const matches = machines.filter(row => rowAliases(row).includes(key));
  if (matches.length !== 1) return;
  const [row] = matches;
  if (row.id === localCoreId || machines.some(other => other !== row && other.id === row.id)) return;
  try {
    const coreId = paneId(row.id) as CoreId;
    const configured = choices.filter(choice => choice.alias !== null && choice.coreId === coreId);
    return { machine: configured.length === 1 ? configured[0]!.key : paneText(row.name), coreId };
  }
  catch { return undefined; }
}

/** A failed read grants no display override, even if a previous snapshot had one. */
export function readPaneSessionHomes(root: string, localCoreId: CoreId, machines: readonly Record<string, unknown>[], choices: readonly MachineChoice[]): PaneSessionHomeHints | undefined {
  try {
    const config = readLocalRoamIdentity(root, assertTestConfigPath);
    // The parser requires box peers to be empty; the empty-list check also refuses them.
    if (config.role !== 'hub' || config.machineId !== config.hubMachineId || !config.peers.length) return;
    const seenAliases = new Set<string>();
    const collidingAliases = new Set<string>();
    for (const peer of config.peers) {
      const key = normalizeAlias(peer.alias);
      if (seenAliases.has(key)) collidingAliases.add(key);
      seenAliases.add(key);
    }
    const db = openDbReadOnly(join(root, 'spider.db'), { busyTimeoutMs: 0 });
    if (!db) return;
    try {
      const entries = new Map<string, SessionHome>();
      const routes = new Map<string, SessionHome | undefined>();
      for (const row of db.prepare(SELECT_HOMES).iterate(config.machineId, HOME_SCAN_LIMIT) as Iterable<HomeRow>) {
        if (row.state !== 'running' || row.destination !== null || typeof row.machine_id !== 'string' || row.machine_id === config.machineId) continue;
        if (!routes.has(row.machine_id)) {
          const alias = enrolledPeerAlias(config, row.machine_id);
          routes.set(row.machine_id, alias === undefined || collidingAliases.has(normalizeAlias(alias)) ? undefined : displayHome(alias, localCoreId, machines, choices));
        }
        const home = routes.get(row.machine_id);
        if (!home) continue;
        let sessionId: string;
        try { sessionId = paneId(row.session_id); } catch { continue; }
        entries.set(sessionId, home);
        // With descending IDs, the cap drops older qualifying homes.
        if (entries.size === PANE_SESSION_HOME_LIMIT) break;
      }
      if (entries.size) return Object.fromEntries(entries);
    } finally { db.close(); }
  } catch { /* Missing, busy, invalid or pre-roaming stores have no display override. */ }
}
