// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { realpathSync, readdirSync } from 'node:fs';

export type LogicalPath = readonly [string, ...string[]];
export type FolderIdentity = { path: string; dev: string; ino: string };

export class MoveRefusal extends Error {
  constructor(readonly code: string, message: string, readonly systemCode?: string) { super(message); }
}
const unsafe = () => new MoveRefusal('destination-name-unsafe', 'The logical path contains an unsafe name.');
export const foldName = (value: string): string => value.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');

export function parseLogicalPath(input: unknown): LogicalPath {
  if (!Array.isArray(input) || !input.length) throw unsafe();
  for (const name of input) {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.startsWith('-') || name.includes('/') || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) || name.normalize('NFC') !== name || Buffer.from(name).toString('utf8') !== name || Buffer.byteLength(name) > 255) throw unsafe();
  }
  return input as unknown as LogicalPath;
}

export function nativeLogicalPath(cwd: string, accountHome: string): LogicalPath {
  const home = realpathSync.native(accountHome, { encoding: 'buffer' });
  const actual = realpathSync.native(cwd, { encoding: 'buffer' });
  const prefix = home.equals(Buffer.from('/')) ? home : Buffer.concat([home, Buffer.from('/')]);
  if (actual.length <= prefix.length || !actual.subarray(0, prefix.length).equals(prefix)) throw new MoveRefusal('source-outside-home', 'The source is outside the account home.');
  const suffix = actual.subarray(prefix.length);
  const parts: Buffer[] = []; let start = 0;
  for (let i = 0; i <= suffix.length; i++) if (i === suffix.length || suffix[i] === 47) { parts.push(suffix.subarray(start, i)); start = i + 1; }
  let parent = home;
  // Preserve a leading BOM so parseLogicalPath can reject it.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const names: string[] = [];
  for (const part of parts) {
    // Enumeration preserves bytes that a string-based path API could replace.
    if (!readdirSync(parent, { encoding: 'buffer' }).some(entry => entry.equals(part))) throw unsafe();
    try { names.push(decoder.decode(part)); } catch { throw unsafe(); }
    parent = Buffer.concat([parent, parent.equals(Buffer.from('/')) ? Buffer.alloc(0) : Buffer.from('/'), part]);
  }
  return parseLogicalPath(names);
}
