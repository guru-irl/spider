// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { hash, readPrivateJson, writePrivateJson } from '../../../herdr/src/sessions/registry.js';

interface MoveKey { sessionId: string; moveId: string; homeEpoch: number }
type PresentationState = 'claimed' | 'presented' | 'failed';
const receiptDirectory = (root: string) => join(root, 'herdr', 'panes', 'move-presentations');
const receiptName = (moveId: string) => hash(moveId) + '.json';
const receiptPath = (root: string, moveId: string) => join(receiptDirectory(root), receiptName(moveId));
const DAY_MS = 24 * 60 * 60_000;

/** Call under the move receipt lock. Never follow links or remove listed arrivals. */
export async function pruneMovePresentationReceipts(root: string, active: readonly Pick<MoveKey, 'moveId'>[], now: number): Promise<void> {
  const directory = receiptDirectory(root);
  const info = await lstat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  const uid = process.getuid?.();
  if (!info?.isDirectory() || uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) return;
  const keep = new Set(active.map(move => receiptName(move.moveId)));
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name) || keep.has(entry.name)) continue;
    const path = join(directory, entry.name);
    const file = await lstat(path);
    if (file.isFile() && file.nlink === 1 && (uid === undefined || file.uid === uid && (file.mode & 0o077) === 0) && file.mtimeMs < now - DAY_MS) await unlink(path);
  }
}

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
