import type { BigIntStats, Stats } from 'node:fs';

/** Discovered inputs may be readable by others, never writable by them.
 * Callers also verify the canonical path. Deploy artifacts remain private. */
export function userDataDirectory(info: Stats | BigIntStats, uid: number | undefined = process.getuid?.()): boolean {
  return info.isDirectory() && Number(info.uid) === uid && (Number(info.mode) & 0o7022) === 0;
}

export function userDataFile(info: Stats | BigIntStats, uid: number | undefined = process.getuid?.()): boolean {
  return info.isFile() && Number(info.uid) === uid && Number(info.nlink) === 1 && (Number(info.mode) & 0o7022) === 0;
}
