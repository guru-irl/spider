// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { openDbReadOnly } from '@spider/db-core';
import type { PaneServicePorts } from '../../../herdr/src/panes/service.js';
import type { PaneRoamOutcome, PaneRoamRequest } from '../../../herdr/src/panes/types.js';
import { readAwayHomeFence } from '@spider/roam/relocate/away-home';
import { requestV0Services, V0SessionCallError } from '@spider/roam/relocate/service';
import type { SessionStatus } from '@spider/roam/relocate/session-stop-types';
import type { SessionId } from '@spider/roam/relocate/types';
import { readLocalIdentity } from '@spider/roam/runtime';
import { readPaneHomeInDb, type PaneHomeClassification } from './pane-stop.js';

function paneOutcome(request: PaneRoamRequest, outcome: PaneRoamOutcome['outcome'], status: Omit<SessionStatus, 'sessionId'>): PaneRoamOutcome {
  return {
    version: 1, kind: 'roam-session-outcome', operationId: request.operationId, sessionId: request.sessionId,
    outcome, machineId: status.machineId, homeEpoch: status.homeEpoch, homeState: status.homeState,
    status: status.status, reason: status.reason, observedAt: status.observedAt,
  };
}

function roamingEnabled(root: string): boolean {
  try { return readLocalIdentity(root).enabled; }
  catch (error) {
    // Missing configuration or identity is normal. An unsafe or unreadable one is not.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Missing, different, or unreadable local state is not evidence that a session is ordinary. */
export async function classifyPaneHome(root: string, sessionId: string): Promise<PaneHomeClassification> {
  try {
    if (realpathSync(root) !== root) return 'unknown';
    const uid = process.getuid?.();
    const roam = lstatSync(join(root, 'roam'), { throwIfNoEntry: false });
    if (roam && (!roam.isDirectory() || uid !== undefined && roam.uid !== uid)) return 'unknown';
    if (await readAwayHomeFence(root, sessionId as SessionId)) return 'managed';
    const config = lstatSync(join(root, 'roam', 'config.json'), { throwIfNoEntry: false }) ? readLocalIdentity(root) : null;
    const file = join(root, 'spider.db');
    const ownedFile = (name: string) => {
      const stat = lstatSync(name, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 || uid !== undefined && stat.uid !== uid)) throw new Error('Unsafe pane home store');
      return stat !== undefined;
    };
    if (!ownedFile(file)) return config?.enabled ? 'unknown' : 'unmanaged';
    ownedFile(`${file}-wal`); ownedFile(`${file}-shm`);
    const db = openDbReadOnly(file);
    if (!db) return 'unknown';
    try {
      return db.raw.transaction(() => {
        const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
        if (config?.enabled && (!hasTable.get('session_homes') || !hasTable.get('roam_cursors'))) return 'unknown';
        if (hasTable.get('roam_meta')) {
          const meta = db.prepare('SELECT machine_id, store_key FROM roam_meta WHERE id = 1').get() as { machine_id: string; store_key: string | null } | undefined;
          if (!meta || config && meta.machine_id !== config.machineId || meta.store_key !== 'global' && meta.store_key !== null) return 'unknown';
        } else if (config?.enabled) return 'unknown';
        return readPaneHomeInDb(db, sessionId);
      })();
    } finally { db.close(); }
  } catch { return 'unknown'; }
}

export function createPaneRoamSessionPorts(root: string): Required<Pick<PaneServicePorts, 'roamSessionAction' | 'roamSessions'>> {
  const hub = requestV0Services(root);
  return {
    async roamSessionAction(request) {
      const { operationId } = request;
      // The v0 hub validates the wire ID before dispatch and binds the reply to it.
      const sessionId = request.sessionId as SessionId;
      try {
        if (request.op === 'roam-session-status') {
          const status = await hub.sessionStatus({ sessionId });
          if (status.reason === 'unmanaged-session' && await classifyPaneHome(root, sessionId) !== 'unmanaged')
            return paneOutcome(request, 'complete', { ...status, reason: 'home-unavailable' });
          return paneOutcome(request, 'complete', status);
        }
        const binding = { operationId, sessionId, machineId: request.machineId, homeEpoch: request.homeEpoch };
        const result = request.action === 'start' ? await hub.start(binding)
          : await hub.stop({ ...binding, mode: request.action === 'kill-now' ? 'hard' : 'graceful' });
        return paneOutcome(request, result.outcome, result);
      } catch (error) {
        const unknown = error instanceof V0SessionCallError && error.submission === 'unknown';
        const unmanaged = request.op === 'roam-session-status' && await classifyPaneHome(root, sessionId) === 'unmanaged';
        return paneOutcome(request, unmanaged ? 'complete' : unknown ? 'pending' : 'refused', {
          machineId: null, homeEpoch: null, homeState: null, status: null, observedAt: null,
          reason: unmanaged ? 'unmanaged-session' : unknown && request.op !== 'roam-session-status' ? 'outcome-unknown' : 'hub-unavailable',
        });
      }
    },
    async roamSessions(limit) {
      try {
        if (!roamingEnabled(root)) return { rows: [], truncated: false };
        const { rows, truncated } = await hub.sessionStatuses({ limit });
        return { rows: rows.map(({ sessionId, name, machineId, homeEpoch, homeState, status, reason, observedAt }) => (
          { sessionId, name, machineId, homeEpoch, homeState, status, reason, observedAt }
        )), truncated };
      } catch {
        return { rows: [], truncated: true };
      }
    },
  };
}
