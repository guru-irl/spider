// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HcClient } from '../../../herdr/src/contracts.js';
import { samePaneTarget } from '../../../herdr/src/panes/lifecycle.js';
import type { PaneMoveArrival } from '../../../herdr/src/panes/move-slots.js';
import type { PaneActionOutcome, PaneAgentRow, PaneTarget } from '../../../herdr/src/panes/types.js';
import { hash, withProcessLock } from '../../../herdr/src/sessions/registry.js';
import { requestMovePresentation, type ConfirmedMoveArrival } from '../../../roam/src/relocate/move-presentation-client.js';
import { requestMoveProgress } from '../../../roam/src/relocate/move-progress-client.js';
import type { MoveProgress } from '../../../herdr/assets/shared/feed.js';
import { readMovePresentationReceipt, writeMovePresentationReceipt } from './pane-move-receipts.js';

// A confirmed move can be visible to the hub before its destination feed appears.
const ARRIVAL_RETRY_MS = 2 * 60_000;

interface Ports {
  root: string;
  hc: Pick<HcClient, 'identity' | 'machines'>;
  clock(): number;
  currentSource(coreId: string, since: number): boolean;
  validateTarget(target: PaneTarget, cause: 'handoff'): Promise<PaneTarget>;
  presentReady(move: ConfirmedMoveArrival, target: PaneTarget, operationId: string, claim: () => Promise<boolean>): Promise<PaneActionOutcome>;
  release(move: ConfirmedMoveArrival): Promise<void>;
  sweepReceipts?(moves: readonly ConfirmedMoveArrival[]): Promise<void>;
}

async function resolveMoveCore(move: ConfirmedMoveArrival, hc: Ports['hc']): Promise<string | null> {
  const { alias } = move;
  if (alias === null) return (await hc.identity()).coreId;
  const cores = (await hc.machines()).filter(machine => machine.state === 'connected' && (machine.name === alias || machine.aliases.includes(alias)));
  return cores.length === 1 ? cores[0].id : null;
}

function findTarget(move: ConfirmedMoveArrival, rows: readonly PaneAgentRow[], core: string): PaneTarget | null {
  const sessionId: string = move.sessionId;
  const matches = rows.flatMap(row => {
    const { target } = row;
    if (!target || target.coreId !== core || row.unavailableReason !== null || row.status === 'unreachable' || target.kind !== 'session' ||
        target.sessionId !== sessionId || target.terminalId !== move.terminalId || target.homeEpoch !== move.homeEpoch ||
        target.createdMs <= 0 || !target.generation || target.identityLabels['spider.kind'] !== 'session' ||
        target.identityLabels['spider.session'] !== sessionId || target.identityLabels['spider.machine'] !== move.machineId ||
        target.identityLabels['spider.roam.epoch'] !== String(move.homeEpoch)) return [];
    return [target];
  });
  return matches.length === 1 ? matches[0] : null;
}

export async function readMovesAwaitingPresentation(root: string, signal: AbortSignal): Promise<readonly MoveProgress[]> {
  const moves = await requestMoveProgress(root, signal);
  const final = await Promise.all(moves.map(async row => {
    if (!row.moveId || row.outcome !== 'relocated' && row.outcome !== 'undone' || row.availability.state !== 'running') return false;
    const receipt = await readMovePresentationReceipt(root, { sessionId: row.sessionId, moveId: row.moveId, homeEpoch: row.availability.homeEpoch }).catch(() => null);
    return receipt === 'presented' || receipt === 'failed';
  }));
  return moves.filter((_, index) => !final[index]);
}

/** Runs in the pane service's serialized reconciliation, not in the feed helper or move turn. */
export async function reconcileMovePresentations(moves: readonly (ConfirmedMoveArrival & PaneMoveArrival)[] | null, rows: readonly PaneAgentRow[], ports: Ports): Promise<void> {
  if (!moves || !moves.length && !ports.sweepReceipts) return;
  // Serialize against receipts from overlapping pane service lifetimes, including cleanup.
  await withProcessLock(join(ports.root, 'herdr', 'panes'), 'v0-move-presentation', async () => {
    for (const move of moves) {
      if (move.outcome === 'undone' && move.alias !== null) continue;
      await reconcileMove(move, rows, ports).catch(() => { /* An unsafe or unavailable claim permits no new effect. */ });
    }
    await ports.sweepReceipts?.(moves);
  }, { reclaimReusedOwner: true }).catch(() => { /* Another presenter or an unsafe path prevents reconciliation. */ });
}

async function reconcileMove(move: ConfirmedMoveArrival, rows: readonly PaneAgentRow[], ports: Ports): Promise<void> {
  const { root } = ports;
  const previous = await readMovePresentationReceipt(root, move);
  if (previous !== null) {
    // If a former process lost the reply, do not risk opening a second pane.
    if (previous === 'claimed') await writeMovePresentationReceipt(root, move, 'failed');
    await ports.release(move);
    return;
  }
  const expired = () => ports.clock() - move.confirmedAt >= ARRIVAL_RETRY_MS;
  const core = expired() ? null : await resolveMoveCore(move, ports.hc).catch(() => null);
  const candidate = core && findTarget(move, rows, core);
  const verified = candidate ? await ports.validateTarget(candidate, 'handoff').catch(() => null) : null;
  const target = candidate && verified && samePaneTarget(candidate, verified) ? verified : null;
  // Even a complete scan can precede feed registration. Require positive evidence
  // from the current destination before giving up early on a missing target.
  const overtaken = !candidate && core && ports.currentSource(core, move.confirmedAt) && rows.some(({ target, unavailableReason }) =>
    unavailableReason === null && target?.coreId === core && target.sessionId === String(move.sessionId) &&
    target.homeEpoch !== null && target.homeEpoch > move.homeEpoch);
  const isCurrent = async () => {
    const [current] = await requestMovePresentation(root, move.moveId);
    return isDeepStrictEqual(current, move);
  };
  let claimed = false;
  const claim = async () => {
    // Layout discovery can take time. Recheck the execution and hub authority under the focus lock.
    if (expired() || !target || !samePaneTarget(target, await ports.validateTarget(target, 'handoff')) ||
        await resolveMoveCore(move, ports.hc) !== target.coreId || !await isCurrent() || expired()) return false;
    await writeMovePresentationReceipt(root, move, 'claimed');
    claimed = true;
    return true;
  };
  const reply = target && !expired() ? await ports.presentReady(move, target, 'v0-ready-' + hash(move.moveId), claim).catch(() => null) : null;
  if (!claimed) {
    const finalRefusal = reply?.status === 'refused' && ['readiness-unverified', 'stale-presentation'].includes(reply.reason);
    if ((!expired() && !overtaken && !finalRefusal) || !await isCurrent()) return;
  }
  const presented = claimed && reply?.status === 'complete';
  await writeMovePresentationReceipt(root, move, presented ? 'presented' : 'failed');
  await ports.release(move);
}
