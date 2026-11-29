// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { PaneServicePorts } from '../../../herdr/src/panes/service.js';
import type { PaneRoamOutcome, PaneRoamRequest } from '../../../herdr/src/panes/types.js';
import { requestV0Services, V0SessionCallError } from '@spider/roam/relocate/service';
import type { SessionStatus } from '@spider/roam/relocate/session-stop-types';
import type { SessionId } from '@spider/roam/relocate/types';
import { readLocalIdentity } from '@spider/roam/runtime';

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

export function createPaneRoamSessionPorts(root: string): Required<Pick<PaneServicePorts, 'roamSessionAction' | 'roamSessions'>> {
  const hub = requestV0Services(root);
  return {
    async roamSessionAction(request) {
      const { operationId } = request;
      // The v0 hub validates the wire ID before dispatch and binds the reply to it.
      const sessionId = request.sessionId as SessionId;
      try {
        if (request.op === 'roam-session-status') {
          return paneOutcome(request, 'complete', await hub.sessionStatus({ sessionId }));
        }
        const binding = { operationId, sessionId, machineId: request.machineId, homeEpoch: request.homeEpoch };
        const result = request.action === 'start' ? await hub.start(binding)
          : await hub.stop({ ...binding, mode: request.action === 'kill-now' ? 'hard' : 'graceful' });
        return paneOutcome(request, result.outcome, result);
      } catch (error) {
        const unknown = error instanceof V0SessionCallError && error.submission === 'unknown';
        return paneOutcome(request, unknown ? 'pending' : 'refused', {
          machineId: null, homeEpoch: null, homeState: null, status: null, observedAt: null,
          reason: unknown ? 'outcome-unknown' : 'hub-unavailable',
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
