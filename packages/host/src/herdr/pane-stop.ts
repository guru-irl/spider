// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openDb, type Db } from '@spider/db-core';
import { readLocal, writeLocal } from '@spider/db-core/roam/local-state';
import { readLocalIdentity } from '../../../roam/src/runtime.js';
import type { HostIntent } from '../../../roam/src/contracts.js';
import type { BoxLocalOrigin } from '../../../roam/src/session-control.js';
import { readManagedHome } from '@spider/roam/relocate/home';
import type { SessionId } from '@spider/roam/relocate/types';
import type { Owner } from '../../../herdr/src/contracts.js';
import { HerdrError } from '../../../herdr/src/client/parse.js';

export type PaneHomeClassification = 'managed' | 'unmanaged' | 'unknown';

/** A marker fences even a missing home. Only inspect the exact session's key. */
export function readPaneHomeInDb(db: Db, sessionId: string): Exclude<PaneHomeClassification, 'unknown'> {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const key = `spider-local:relocate-managed:[${JSON.stringify(sessionId)},`;
  if (hasTable.get('roam_cursors') && db.prepare("SELECT 1 FROM roam_cursors WHERE peer_machine = '' AND instr(peer_stream, ?) = 1 LIMIT 1").get(key)) return 'managed';
  if (hasTable.get('session_homes') && readManagedHome(db, sessionId as SessionId)) return 'managed';
  return 'unmanaged';
}

export function requireLegacyPaneHome(home: PaneHomeClassification): void {
  if (home === 'managed') throw new HerdrError('managed-session-use-stop', 'Managed sessions must use Stop');
  if (home === 'unknown') throw new HerdrError('home-unverified', 'Session home could not be verified');
}

/** Called in the owning process. Generation and home checks share the intent transaction. */
export function persistPaneStoppedIntent(db: Db, input: { machineId: string; sessionId: string; sessionFile: string | null; current(): boolean }): void {
  db.raw.transaction(() => {
    if (!input.current()) throw new HerdrError('stale-pane-owner', 'Source session changed');
    requireLegacyPaneHome(readPaneHomeInDb(db, input.sessionId));
    const home = db.prepare('SELECT machine_id, epoch FROM session_homes WHERE session_id = ?').get(input.sessionId) as { machine_id: string; epoch: number } | undefined;
    if (home && home.machine_id !== input.machineId) throw new HerdrError('stale-pane-home', 'Session has another execution home');
    const previous = readLocal<{ intent: HostIntent; operationId: string; stopToken?: string }>(db, 'participant-intent', input.sessionId);
    if (previous) {
      if (previous.intent.file !== input.sessionFile || home && previous.intent.epoch !== home.epoch) throw new HerdrError('stale-pane-home', 'Session home changed');
      writeLocal(db, 'participant-intent', input.sessionId, { ...previous, intent: { ...previous.intent, desired: 'stopped' }, stopToken: previous.intent.desired === 'stopped' && previous.stopToken || randomUUID() });
    } else {
      const origin = readLocal<BoxLocalOrigin>(db, 'participant-origin', input.sessionId);
      if (origin) {
        if (origin.machineId !== input.machineId || origin.file !== input.sessionFile || home && origin.epoch !== home.epoch) throw new HerdrError('stale-pane-home', 'Session origin changed');
        writeLocal(db, 'participant-origin', input.sessionId, { ...origin, stopped: true });
      } else if (home) throw new HerdrError('stale-pane-home', 'Session hosting provenance is unavailable');
    }
  }).immediate();
}
export function stopPaneHosting(root: string, owner: Owner, current: () => boolean): void {
  if (!current()) throw new HerdrError('stale-pane-owner', 'Source session changed');
  if (!existsSync(join(root, 'roam', 'config.json'))) return;
  const config = readLocalIdentity(root);
  const db = openDb(join(root, 'spider.db'), { fileMustExist: true });
  try { persistPaneStoppedIntent(db, { machineId: config.machineId, sessionId: owner.sessionId, sessionFile: owner.sessionFile, current }); }
  finally { db.close(); }
}
