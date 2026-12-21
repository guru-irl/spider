// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { isThinkingLevel } from '../../../db-core/src/thinking.js';
import { join, isAbsolute } from 'node:path';
import { unlink } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import type { ProcessPresence, SessionId } from '../contracts.js';
import { HerdrError } from '../client/parse.js';
import { canonicalSessionFile, recordedExtensionArguments, hash, jsonFiles, readPrivateJson, writePrivateJson } from './registry.js';
export interface PresenceBuild { sha: string; builtAt: string; version: string; dirty: boolean }
export interface PresenceMetadata { build?: Readonly<PresenceBuild>; selection?: Readonly<{ provider: string; model: string; thinking: string }>; turn?: Readonly<{ active: boolean; since: number; seq: number; renewedAt: number }>; capabilities?: Readonly<Record<string, string | number | boolean> & { deploy?: number }> }
export interface PresenceRecord extends ProcessPresence, PresenceMetadata { version: 1; sessionId: SessionId | null; mode: string; extensionArguments: readonly string[] }
export interface ProcessPresenceStore {
  record(record: ProcessPresence & PresenceMetadata & { sessionId?: SessionId | null; mode?: string; extensionArguments?: readonly string[] }, canPublish?: () => boolean): Promise<void>;
  list(): Promise<PresenceRecord[]>;
  remove(identity: { pid: number; startIdentity: string }): Promise<void>;
}
function validate(value: unknown): PresenceRecord {
  const r = value as PresenceRecord;
  if (!r || r.version !== 1 || !Number.isInteger(r.pid) || r.pid <= 0 || typeof r.startIdentity !== 'string' || !r.startIdentity || !(r.sessionFile === null || typeof r.sessionFile === 'string' && isAbsolute(r.sessionFile)) || !(r.sessionId === null || typeof r.sessionId === 'string' && r.sessionId.length > 0) || !(r.sessionName === null || typeof r.sessionName === 'string') || !['top-level', 'child'].includes(r.kind) || typeof r.mode !== 'string' || !(r.hcAddress === null || typeof r.hcAddress === 'string')) throw new HerdrError('invalid-process-presence', 'Process presence has an invalid shape');
  if (r.build !== undefined && (!r.build || typeof r.build !== 'object' || Array.isArray(r.build) || Object.keys(r.build).some(key => !['sha', 'builtAt', 'version', 'dirty'].includes(key)) || [r.build.sha, r.build.builtAt, r.build.version].some(value => typeof value !== 'string' || !value.trim() || value.includes('\0')) || typeof r.build.dirty !== 'boolean')) throw new HerdrError('invalid-process-presence', 'Process build metadata has an invalid shape');
  if (r.selection !== undefined && (!r.selection || typeof r.selection !== 'object' || Array.isArray(r.selection) || Object.keys(r.selection).some(key => !['provider', 'model', 'thinking'].includes(key)) || [r.selection.provider, r.selection.model].some(value => typeof value !== 'string' || !/^[A-Za-z0-9._/:-]{1,128}$/.test(value)) || !isThinkingLevel(r.selection.thinking))) throw new HerdrError('invalid-process-presence', 'Process selection metadata has an invalid shape');
  if (r.turn !== undefined && (!r.turn || typeof r.turn !== 'object' || Array.isArray(r.turn) || Object.keys(r.turn).sort().join(',') !== 'active,renewedAt,seq,since' || typeof r.turn.active !== 'boolean' || !Number.isSafeInteger(r.turn.since) || r.turn.since < 0 || Object.is(r.turn.since, -0) || !Number.isSafeInteger(r.turn.seq) || r.turn.seq < 0 || Object.is(r.turn.seq, -0) || !Number.isSafeInteger(r.turn.renewedAt) || r.turn.renewedAt < 0 || Object.is(r.turn.renewedAt, -0))) throw new HerdrError('invalid-process-presence', 'Process turn metadata has an invalid shape');
  if (r.capabilities !== undefined && (!r.capabilities || typeof r.capabilities !== 'object' || Array.isArray(r.capabilities) || Object.entries(r.capabilities).some(([key, value]) => !key || !(typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isSafeInteger(value)) || key === 'deploy' && !(typeof value === 'number' && Number.isSafeInteger(value) && value > 0)))) throw new HerdrError('invalid-process-presence', 'Process capability metadata has an invalid shape');
  recordedExtensionArguments(r.extensionArguments); return r;
}
export function createProcessPresence(root: string): ProcessPresenceStore {
  const directory = join(root, 'processes'); const path = (id: { pid: number; startIdentity: string }) => join(directory, `${id.pid}-${hash(id.startIdentity)}.json`);
  return {
    async record(r, canPublish) { await writePrivateJson(path(r), validate({ version: 1, sessionId: r.sessionId ?? null, pid: r.pid, startIdentity: r.startIdentity, sessionFile: r.sessionFile === null ? null : await canonicalSessionFile(r.sessionFile), sessionName: r.sessionName, kind: r.kind, mode: r.mode ?? 'unknown', extensionArguments: recordedExtensionArguments(r.extensionArguments ?? []), hcAddress: r.hcAddress, ...(r.build === undefined ? {} : { build: r.build }), ...(r.selection === undefined ? {} : { selection: r.selection }), ...(r.turn === undefined ? {} : { turn: r.turn }), ...(r.capabilities === undefined ? {} : { capabilities: r.capabilities }) }), canPublish ? async (source, destination) => {
      // Do not yield between checking the live Pi state and publishing its idle proof.
      if (!canPublish()) throw new HerdrError('stale-process-presence', 'Process presence changed before publication');
      renameSync(source, destination);
    } : undefined); },
    async list() { const records = []; for (const p of await jsonFiles(directory)) { const r = await readPrivateJson(p); if (r !== null) records.push(validate(r)); } return records; },
    async remove(id) { await unlink(path(id)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); },
  };
}
