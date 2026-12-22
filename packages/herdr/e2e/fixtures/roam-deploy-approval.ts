// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { isSessionId } from '../../../roam/src/session-id.js';

export type FixtureDecision = { session: string; id: string };

/** Supply an existing fixture decision. The packed CLI verifies its scope and consumes it. */
export function fixtureApproval(args: readonly string[], decision?: FixtureDecision): { args: string[]; session: string } {
  if (args[0] !== '--approve' || args.includes('--decision') || !decision || !/^D[1-9][0-9]*$/.test(decision.id) ||
      !isSessionId(decision.session))
    throw new Error('Linux approval requires a fixture decision');
  return { args: [...args, '--decision', decision.id], session: decision.session };
}
