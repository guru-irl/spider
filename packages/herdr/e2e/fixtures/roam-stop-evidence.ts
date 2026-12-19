// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import type { PeerObservation } from '../../../roam/src/diagnostics.js';
import type { SessionStatus, StopObservation } from '../../../roam/src/relocate/session-stop-types.js';
import type { HarnessError } from '../harness/environment.js';

interface StopSources {
  initial: Pick<SessionStatus, 'observedAt' | 'reason'>;
  participant(): { proof?: { home: { epoch: number }; observedAt: number; evidence: StopObservation['evidence'] }; refusal?: string };
  sync(): Pick<PeerObservation, 'observedAt' | 'lastSyncAt' | 'connected' | 'failure'> | undefined;
}

export function reopenDeadline(error: HarnessError, _stop?: StopSources): Error {
  const { last } = error.details as { last?: SessionStatus };
  return new Error(`${error.message}. Last status: ${JSON.stringify(last ?? null)}`, { cause: error });
}
