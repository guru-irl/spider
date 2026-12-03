// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { HerdrError } from '../../../herdr/src/client/parse.js';
import { hash, readPrivateJson, writePrivateJson } from '../../../herdr/src/sessions/registry.js';

interface MoveKey { sessionId: string; moveId: string; homeEpoch: number }
const FAILURE_REASONS = ['destination-missing', 'not-live', 'overtaken', 'expired', 'refused'] as const;
export type MovePresentationFailure = typeof FAILURE_REASONS[number];
export type MovePresentationReceipt = { state: 'claimed' | 'presented'; reason?: never }
  | { state: 'pending'; reason: 'awaiting-app' }
  | { state: 'failed'; reason?: MovePresentationFailure };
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
export async function readMovePresentationReceipt(root: string, key: MoveKey): Promise<MovePresentationReceipt | null> {
  let exists = false;
  const value = await readPrivateJson(receiptPath(root, key.moveId), async handle => {
    exists = true;
    const info = await handle.stat();
    if (info.nlink !== 1 || typeof process.getuid === 'function' && info.uid !== process.getuid())
      throw new HerdrError('unsafe-move-receipt', 'Move presentation receipt is not private');
  }, 2048);
  if (!exists) return null;
  const row = value as (MoveKey & { version: unknown; state: unknown; reason?: unknown }) | null;
  const validStatus = row?.state === 'claimed' || row?.state === 'presented' ? row.reason === undefined
    : row?.state === 'failed' ? row.reason === undefined || FAILURE_REASONS.some(reason => reason === row.reason)
    : row?.state === 'pending' && row.reason === 'awaiting-app';
  if (!row || typeof row !== 'object' || Object.keys(row).length !== (row.reason === undefined ? 5 : 6) || row.version !== 1 ||
      row.sessionId !== key.sessionId || row.moveId !== key.moveId || row.homeEpoch !== key.homeEpoch || !validStatus)
    throw new HerdrError('invalid-move-receipt', 'Move presentation receipt does not match the confirmed home');
  if (row.state === 'failed') return { state: 'failed', ...(row.reason === undefined ? {} : { reason: row.reason as MovePresentationFailure }) };
  if (row.state === 'pending') return { state: 'pending', reason: 'awaiting-app' };
  return { state: row.state as 'claimed' | 'presented' };
}

export async function writeMovePresentationReceipt(root: string, { sessionId, moveId, homeEpoch }: MoveKey, receipt: MovePresentationReceipt): Promise<void> {
  await writePrivateJson(receiptPath(root, moveId), { version: 1, sessionId, moveId, homeEpoch, ...receipt }, undefined, 2048);
}
