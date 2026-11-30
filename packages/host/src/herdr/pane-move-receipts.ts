// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { join } from 'node:path';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { hash, readPrivateJson, writePrivateJson } from '../../../herdr/src/sessions/registry.js';

interface MoveKey { sessionId: string; moveId: string; homeEpoch: number }
type PresentationState = 'claimed' | 'presented' | 'failed';
const receiptPath = (root: string, moveId: string) => join(root, 'herdr', 'panes', 'move-presentations', hash(moveId) + '.json');

/** A missing receipt permits an attempt. A corrupt one must not. */
export async function readMovePresentationReceipt(root: string, key: MoveKey): Promise<PresentationState | null> {
  let exists = false;
  const value = await readPrivateJson(receiptPath(root, key.moveId), async handle => {
    exists = true;
    const info = await handle.stat();
    if (info.nlink !== 1 || typeof process.getuid === 'function' && info.uid !== process.getuid())
      throw new HerdrError('unsafe-move-receipt', 'Move presentation receipt is not private');
  }, 2048);
  if (!exists) return null;
  const row = value as (MoveKey & { version: unknown; state: unknown }) | null;
  if (row === null || typeof row !== 'object' || Object.keys(row).length !== 5 || row.version !== 1 || row.sessionId !== key.sessionId ||
      row.moveId !== key.moveId || row.homeEpoch !== key.homeEpoch ||
      row.state !== 'claimed' && row.state !== 'presented' && row.state !== 'failed')
    throw new HerdrError('invalid-move-receipt', 'Move presentation receipt does not match the confirmed home');
  return row.state;
}

export async function writeMovePresentationReceipt(root: string, { sessionId, moveId, homeEpoch }: MoveKey, state: PresentationState): Promise<void> {
  await writePrivateJson(receiptPath(root, moveId), { version: 1, sessionId, moveId, homeEpoch, state }, undefined, 2048);
}
