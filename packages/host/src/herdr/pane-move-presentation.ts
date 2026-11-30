// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { HcClient } from '../../../herdr/src/contracts.js';
import { samePaneTarget } from '../../../herdr/src/panes/lifecycle.js';
import type { PaneActionOutcome, PaneAgentRow, PaneTarget } from '../../../herdr/src/panes/types.js';
import { hash, withProcessLock } from '../../../herdr/src/sessions/registry.js';
import { requestMovePresentation, type ConfirmedMoveArrival } from '../../../roam/src/relocate/move-presentation-client.js';
import { requestMoveProgress } from '../../../roam/src/relocate/move-progress-client.js';
import type { MoveProgress } from '../../../herdr/assets/shared/feed.js';
import { readMovePresentationReceipt, writeMovePresentationReceipt } from './pane-move-receipts.js';

// The destination can confirm its pi ID lock before the pane inventory observes its feed.
const INVENTORY_GRACE_MS = 15_000;

interface Ports {
  root: string;
  hc: Pick<HcClient, 'identity' | 'machines'>;
  clock(): number;
  validateTarget(target: PaneTarget, cause: 'handoff'): Promise<PaneTarget>;
  presentReady(move: ConfirmedMoveArrival, target: PaneTarget, operationId: string, claim: () => Promise<boolean>): Promise<PaneActionOutcome>;
  presented(move: ConfirmedMoveArrival): Promise<void>;
}

async function findTarget(move: ConfirmedMoveArrival, rows: readonly PaneAgentRow[], hc: Ports['hc']): Promise<PaneTarget | null> {
  const sessionId: string = move.sessionId;
  const matches = rows.flatMap(row => {
    const { target } = row;
    if (!target || row.unavailableReason !== null || row.status === 'unreachable' || target.kind !== 'session' ||
        target.sessionId !== sessionId || target.terminalId !== move.terminalId || target.homeEpoch !== move.homeEpoch ||
        target.createdMs <= 0 || !target.generation || target.identityLabels['spider.kind'] !== 'session' ||
        target.identityLabels['spider.session'] !== sessionId || target.identityLabels['spider.machine'] !== move.machineId ||
        target.identityLabels['spider.roam.epoch'] !== String(move.homeEpoch)) return [];
    return [target];
  });
  if (!matches.length) return null;
  const { alias } = move;
  const cores = alias === null ? [(await hc.identity()).coreId] : (await hc.machines())
    .filter(machine => machine.state === 'connected' && (machine.name === alias || machine.aliases.includes(alias))).map(machine => machine.id);
  if (cores.length !== 1) return null;
  const targets = matches.filter(target => target.coreId === cores[0]);
  return targets.length === 1 ? targets[0] : null;
}

export async function readMovesAwaitingPresentation(root: string, signal: AbortSignal): Promise<readonly MoveProgress[]> {
  const moves = await requestMoveProgress(root, signal);
  const shown = await Promise.all(moves.map(async row => {
    if (!row.moveId || row.outcome !== 'relocated' || row.availability.state !== 'running') return false;
    return await readMovePresentationReceipt(root, { sessionId: row.sessionId, moveId: row.moveId, homeEpoch: row.availability.homeEpoch })
      .catch(() => null) === 'presented';
  }));
  return moves.filter((_, index) => !shown[index]);
}

/** Runs in the pane service's serialized reconciliation, not in the feed helper or move turn. */
export async function reconcileMovePresentations(rows: readonly PaneAgentRow[], ports: Ports): Promise<void> {
  const { root } = ports;
  const moves = await requestMovePresentation(root).catch(() => []);
  for (const move of moves) {
    // This lock also protects a claim if two pane service lifetimes overlap.
    await withProcessLock(join(root, 'herdr', 'panes'), 'v0-move-presentation', async () => {
      const previous = await readMovePresentationReceipt(root, move);
      if (previous !== null) {
        // If a former process lost the reply, do not risk opening a second pane.
        if (previous === 'claimed') await writeMovePresentationReceipt(root, move, 'failed');
        return;
      }
      let target = await findTarget(move, rows, ports.hc).catch(() => null);
      if (target) {
        const verified = await ports.validateTarget(target, 'handoff').catch(() => null);
        target = verified && samePaneTarget(target, verified) ? verified : null;
      }
      if (!target && ports.clock() - move.confirmedAt < INVENTORY_GRACE_MS) return;
      const isCurrent = async () => {
        const [current] = await requestMovePresentation(root, move.moveId);
        return isDeepStrictEqual(current, move);
      };
      let claimed = false;
      const claim = async () => {
        // Target validation and layout discovery can take time. Recheck before any effect.
        if (!await isCurrent()) return false;
        await writeMovePresentationReceipt(root, move, 'claimed');
        claimed = true;
        return true;
      };
      const reply = target ? await ports.presentReady(move, target, 'v0-ready-' + hash(move.moveId), claim).catch(() => null) : null;
      if (!claimed && !await isCurrent()) return;
      const presented = claimed && reply?.status === 'complete';
      await writeMovePresentationReceipt(root, move, presented ? 'presented' : 'failed');
      if (presented) await ports.presented(move);
    }, { reclaimReusedOwner: true }).catch(() => { /* An unsafe or unavailable claim permits no new effect. */ });
  }
}
