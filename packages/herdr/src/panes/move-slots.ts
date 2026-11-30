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
interface Hold extends MoveKey { space: string; tab: string }
export interface PaneMoveSlotAccess {
  get(key: MoveKey): Promise<PaneSlot | null>;
  release(key: MoveKey): Promise<void>;
}
const sameMove = (hold: MoveKey, key: MoveKey) => hold.sessionId === key.sessionId && hold.moveId === key.moveId;
const MAX_BYTES = 128 * 1024;

/** Only the pane service's serialized reconciliation writes this file. */
export function createPaneMoveSlots(root: string): PaneMoveSlotAccess & { sync(state: PlacementState, moves: readonly MoveProgress[]): Promise<void> } {
  const file = join(root, 'move-slot-holds.json');
  async function load(): Promise<Hold[]> {
    const value = await readPrivateJson(file, undefined, MAX_BYTES);
    if (value === null) return [];
    const { version, holds } = paneRecord(value, ['version', 'holds']);
    if (version !== 1 || !Array.isArray(holds) || holds.length > MOVE_PROGRESS_LIMIT)
      throw new HerdrError('invalid-move-slots', 'Invalid pane move holds');
    return holds.map(value => {
      const row = paneRecord(value, ['sessionId', 'moveId', 'space', 'tab']);
      return { sessionId: paneId(row.sessionId), moveId: paneId(row.moveId), space: paneId(row.space), tab: paneId(row.tab) };
    });
  }
  const save = (holds: readonly Hold[]) => writePrivateJson(file, { version: 1, holds }, undefined, MAX_BYTES);
  return {
    async get(key) {
      const hold = (await load()).find(row => sameMove(row, key));
      return hold ? parsePaneSlot({ space: hold.space, tab: hold.tab, pane: null }) : null;
    },
    async release(key) {
      const holds = await load(), remaining = holds.filter(hold => !sameMove(hold, key));
      if (remaining.length !== holds.length) await save(remaining);
    },
    async sync(state, moves) {
      const previous = await load(), holds: Hold[] = [];
      for (const { sessionId, moveId, state: phase, outcome, availability } of moves) {
        if (moveId === null || !(phase === 'active' || phase === 'settled' && outcome === 'relocated' && availability.state === 'running')) continue;
        const key = { sessionId, moveId };
        const panes = state.presentations.filter(p => p.role === 'agent' && p.target.sessionId === sessionId && p.slot && p.visibility !== 'closing');
        const slot = state.choices.find(row => row.session === sessionId) ?? state.slots.find(row => row.session === sessionId)
          ?? (panes.length === 1 ? panes[0].slot : null) ?? previous.find(hold => sameMove(hold, key));
        if (slot) holds.push({ ...key, space: slot.space, tab: slot.tab });
      }
      if (!isDeepStrictEqual(holds, previous)) await save(holds);
    },
  };
}
