// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { MOVE_PROGRESS_LIMIT, type MoveProgress } from '../../assets/shared/feed.js';
import { HerdrError } from '../client/parse.js';
import { readPrivateJson, writePrivateJson } from '../sessions/registry.js';
import { paneId, paneRecord, parsePaneSlot } from './codec.js';
import type { PaneSlot, PlacementState } from './types.js';

interface MoveKey { sessionId: string; moveId: string }
export interface PaneMoveArrival extends MoveKey { alias: string | null; outcome?: 'relocated' | 'undone'; confirmedAt: number }
interface Hold extends MoveKey { space: string; tab: string; expiresAt: number | null }
export interface PaneMoveSlotAccess {
  get(key: MoveKey): Promise<PaneSlot | null>;
  release(key: MoveKey): Promise<void>;
}
const sameMove = (hold: MoveKey, key: MoveKey) => hold.sessionId === key.sessionId && hold.moveId === key.moveId;
const MAX_BYTES = 128 * 1024;
const HOLD_MS = 10 * 60_000;

/** Only the pane service's serialized reconciliation writes this file. */
export function createPaneMoveSlots(root: string, clock: () => number): PaneMoveSlotAccess & {
  sync(state: PlacementState, moves: readonly MoveProgress[], arrivals: readonly PaneMoveArrival[] | null): Promise<void>;
} {
  const file = join(root, 'move-slot-holds.json');
  async function load(): Promise<Hold[]> {
    let legacyExpiry = 0;
    const value = await readPrivateJson(file, async handle => { legacyExpiry = Math.floor((await handle.stat()).mtimeMs) + HOLD_MS; }, MAX_BYTES);
    if (value === null) return [];
    const { version, holds } = paneRecord(value, ['version', 'holds']);
    if (version !== 1 || !Array.isArray(holds) || holds.length > MOVE_PROGRESS_LIMIT)
      throw new HerdrError('invalid-move-slots', 'Invalid pane move holds');
    return holds.map(value => {
      const row = paneRecord(value, ['sessionId', 'moveId', 'space', 'tab', 'expiresAt']);
      const expiresAt = row.expiresAt === undefined ? legacyExpiry : row.expiresAt;
      if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 0))
        throw new HerdrError('invalid-move-slots', 'Invalid pane move hold expiry');
      return { sessionId: paneId(row.sessionId), moveId: paneId(row.moveId), space: paneId(row.space), tab: paneId(row.tab), expiresAt };
    });
  }
  const save = (holds: readonly Hold[]) => writePrivateJson(file, { version: 1, holds }, undefined, MAX_BYTES);
  return {
    async get(key) {
      const hold = (await load()).find(row => sameMove(row, key) && (row.expiresAt === null || row.expiresAt > clock()));
      return hold ? parsePaneSlot({ space: hold.space, tab: hold.tab, pane: null }) : null;
    },
    async release(key) {
      const holds = await load(), remaining = holds.filter(hold => !sameMove(hold, key));
      if (remaining.length !== holds.length) await save(remaining);
    },
    async sync(state, moves, arrivals) {
      const now = clock(), previous = await load();
      const arrivalFor = (key: MoveKey) => arrivals?.find(arrival => (arrival.outcome !== 'undone' || arrival.alias === null) && sameMove(arrival, key));
      const inFlight = (row: MoveProgress) => row.state === 'active' || row.state === 'interrupted';
      const holds = previous.flatMap(hold => {
        const arrival = arrivalFor(hold);
        const tracked = moves.some(row => row.moveId === hold.moveId && row.sessionId === hold.sessionId && inFlight(row));
        // Without confirmed timing, give a disappeared active move a bounded hold as well.
        const expiresAt = arrival ? arrival.confirmedAt + HOLD_MS : tracked ? null : hold.expiresAt ?? now + HOLD_MS;
        return expiresAt === null || expiresAt > now ? [{ ...hold, expiresAt }] : [];
      });
      for (const row of moves) {
        const { sessionId, moveId, outcome, availability, updatedAt, finishedAt } = row;
        if (moveId === null) continue;
        const key = { sessionId, moveId }, index = holds.findIndex(hold => sameMove(hold, key));
        const arrival = arrivalFor(key);
        // If the arrival list failed, we cannot tell whether an undo needs its tab.
        if (outcome === 'undone' && arrivals === null) continue;
        const expiresAt = arrival ? arrival.confirmedAt + HOLD_MS : inFlight(row) ? null : (finishedAt ?? updatedAt) + HOLD_MS;
        if (!arrival && (outcome === 'failed' || outcome === 'undone') || expiresAt !== null && expiresAt <= now) {
          if (index !== -1) holds.splice(index, 1);
          continue;
        }
        if (!(arrival || inFlight(row) || outcome === 'relocated' && availability.state === 'running')) continue;
        if (index !== -1) { holds[index] = { ...holds[index], expiresAt }; continue; }
        if (holds.length >= MOVE_PROGRESS_LIMIT) continue;
        const panes = state.presentations.filter(p => p.role === 'agent' && p.target.sessionId === sessionId && p.slot && p.visibility !== 'closing');
        const slot = state.choices.find(row => row.session === sessionId) ?? state.slots.find(row => row.session === sessionId)
          ?? (panes.length === 1 ? panes[0].slot : null);
        if (slot) holds.push({ ...key, space: slot.space, tab: slot.tab, expiresAt });
      }
      if (!isDeepStrictEqual(holds, previous)) await save(holds);
    },
  };
}
