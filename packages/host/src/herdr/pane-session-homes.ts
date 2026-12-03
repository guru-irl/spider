// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { assertTestConfigPath, openDbReadOnly } from '@spider/db-core';
import type { CoreId } from '../../../herdr/src/contracts.js';
import { paneId, paneText } from '../../../herdr/src/panes/codec.js';
import { PANE_SESSION_HOME_LIMIT, type PaneSessionHomes } from '../../../herdr/src/panes/types.js';
import { readLocalRoamIdentity } from '../../../roam/src/local-identity.js';
import { enrolledPeerAlias } from '../roam/machine-alias.js';

// There is no state index. Bound the walk of the session ID primary key even
// when the hub has few or no away homes. The result is a display hint, not a catalog.
const HOME_SCAN_LIMIT = 4096;
const SELECT_HOMES = `SELECT homes.session_id, homes.machine_id, homes.state, homes.destination
  FROM roam_meta AS meta CROSS JOIN session_homes AS homes
  WHERE meta.id = 1 AND meta.machine_id = ? AND (meta.store_key = 'global' OR meta.store_key IS NULL)
  ORDER BY homes.session_id LIMIT ?`;

type SessionHome = PaneSessionHomes[string];
type HomeRow = { session_id: unknown; machine_id: unknown; state: unknown; destination: unknown };

function displayHome(alias: string, localCoreId: CoreId, machines: readonly Record<string, unknown>[]): SessionHome | undefined {
  const matches = machines.filter(row => row.name === alias || (Array.isArray(row.aliases) && row.aliases.includes(alias)));
  if (matches.length !== 1) return;
  const [row] = matches;
  if (row.id === localCoreId || machines.some(other => other !== row && other.id === row.id)) return;
  try { return { machine: paneText(row.name), coreId: paneId(row.id) as CoreId }; }
  catch { return undefined; }
}

/** A failed read grants no display override, even if a previous snapshot had one. */
export function readPaneSessionHomes(root: string, localCoreId: CoreId, machines: readonly Record<string, unknown>[]): PaneSessionHomes | undefined {
  try {
    const config = readLocalRoamIdentity(root, assertTestConfigPath);
    if (config.role !== 'hub' || config.machineId !== config.hubMachineId || !config.peers.length) return;
    const db = openDbReadOnly(join(root, 'spider.db'), { busyTimeoutMs: 0 });
    if (!db) return;
    try {
      const entries = new Map<string, SessionHome>();
      const routes = new Map<string, SessionHome | undefined>();
      for (const row of db.prepare(SELECT_HOMES).iterate(config.machineId, HOME_SCAN_LIMIT) as Iterable<HomeRow>) {
        if (row.state !== 'running' || row.destination !== null || typeof row.machine_id !== 'string' || row.machine_id === config.machineId) continue;
        if (!routes.has(row.machine_id)) {
          const alias = enrolledPeerAlias(config, row.machine_id);
          routes.set(row.machine_id, alias === undefined ? undefined : displayHome(alias, localCoreId, machines));
        }
        const home = routes.get(row.machine_id);
        if (!home) continue;
        let sessionId: string;
        try { sessionId = paneId(row.session_id); } catch { continue; }
        entries.set(sessionId, home);
        if (entries.size === PANE_SESSION_HOME_LIMIT) break;
      }
      if (entries.size) return Object.fromEntries(entries);
    } finally { db.close(); }
  } catch { /* Missing, busy, invalid or pre-roaming stores have no display override. */ }
}
