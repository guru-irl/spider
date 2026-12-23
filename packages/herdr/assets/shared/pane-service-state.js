// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan

import { utf8Size } from './feed.js';

const plainObject = value => {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
// Match paneId and paneText in the Node-only panes/codec.ts.
const paneId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
const machineName = value => typeof value === 'string' && value.length > 0
  && !/[\x00-\x1f\x7f-\x9f]/.test(value) && utf8Size(value) <= 16384;

function validSessionHomes(homes) {
  if (!plainObject(homes)) return false;
  const entries = Object.entries(homes);
  return entries.length <= 128 && entries.every(([id, home]) => paneId(id) && plainObject(home)
    && Object.keys(home).length === 2 && Object.hasOwn(home, 'machine') && Object.hasOwn(home, 'coreId')
    && machineName(home.machine) && paneId(home.coreId));
}

// The wire envelope is checked by requestPaneService. Validate the fields used
// by the shared presentation projection before accepting a new authority.
function validateSnapshot(snapshot) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const target = value => object(value) && typeof value.address === 'string' && typeof value.coreId === 'string'
    && typeof value.terminalId === 'string' && object(value.identityLabels);
  if (!object(snapshot) || !Array.isArray(snapshot.rows) || !Array.isArray(snapshot.presentations)
    || !snapshot.rows.every(row => object(row) && typeof row.sessionId === 'string'
      && Array.isArray(row.children) && row.children.every(child => object(child) && typeof child.runId === 'string')
      && Array.isArray(row.consoles) && row.consoles.every(console => object(console) && typeof console.consoleId === 'string' && (console.target === null || target(console.target)))
      && (row.unavailableReason ? row.target === null : target(row.target) && object(row.owner?.terminal) && typeof row.owner.terminal.address === 'string'))
    || !snapshot.presentations.every(presentation => object(presentation) && typeof presentation.id === 'string'
      && typeof presentation.revision === 'number' && target(presentation.target))) throw new Error('Invalid pane snapshot');
  if (!Object.hasOwn(snapshot, 'sessionHomes') || validSessionHomes(snapshot.sessionHomes)) return snapshot;
  const { sessionHomes, ...rest } = snapshot;
  return rest;
}

/** Keep the last validated snapshot; a failed request never selects native mode. */
export function createPaneServiceState(config, { exec, timer, request, index, refreshMs, staleMs, changed }) {
  const configured = config?.paneServiceConfigured === true;
  const emptyIndex = { snapshot: null, sources: new Map(), hidden: new Map(), key: '' };
  let current = null, lastSuccess = null, retryAt = 0, failures = 0, pending = null, pendingAt = 0, pendingId = 0, pendingTimeout = null, closed = false;
  const stalePendingMs = Math.max(refreshMs, 1) * 2;
  const unavailable = () => configured && (lastSuccess === null || Date.now() - lastSuccess > staleMs);
  const state = () => ({ configured, index: configured ? current?.index ?? emptyIndex : null,
    snapshot: current?.snapshot ?? null, unavailable: unavailable() });
  const refresh = () => {
    if (!configured || closed) return Promise.resolve();
    const now = Date.now();
    if (pending) {
      if (now - pendingAt <= stalePendingMs) return pending;
      pendingTimeout?.cancel(); pendingTimeout = null; pending = null;
    }
    if (now < retryAt && retryAt - now <= 60000) return Promise.resolve();
    retryAt = now + refreshMs;
    const id = ++pendingId;
    pendingAt = now;
    const run = (async () => {
      let timeout;
      try {
        const reply = await Promise.race([
          request(config, (program, args, options) => exec(program, args, { ...options, timeout: refreshMs }), { op: 'snapshot', withSessionHomes: true }),
          new Promise((_, reject) => { timeout = timer.every(refreshMs, () => reject(new Error('Pane service timed out'))); pendingTimeout = timeout; }),
        ]);
        const snapshot = validateSnapshot(reply);
        const parsed = index(snapshot);
        if (closed || id !== pendingId) return;
        current = { snapshot, index: parsed }; lastSuccess = Date.now(); failures = 0; retryAt = lastSuccess + refreshMs;
      } catch {
        if (closed || id !== pendingId) return;
        retryAt = Date.now() + Math.min(60000, refreshMs * 2 ** Math.min(failures++, 4));
      } finally {
        timeout?.cancel();
        if (id === pendingId) { pendingTimeout = null; pending = null; }
        if (!closed && id === pendingId) changed();
      }
    })();
    pending = run;
    return run;
  };
  return { state, refresh, close() { closed = true; pendingTimeout?.cancel(); pendingTimeout = null; } };
}

/** Leave rows visible but prohibit native actions for unavailable remote owners. */
export function disableUnavailableRemoteActions(targets, unavailable, localCoreId) {
  if (!unavailable) return targets;
  const disabled = new Set();
  return targets.map(target => {
    const qualifiedRemote = target.terminal?.includes('/') && (!localCoreId || !target.terminal.startsWith(`${localCoreId}/`));
    const remote = Boolean(target.machine || qualifiedRemote || target.ownerId && disabled.has(target.ownerId));
    if (!remote) return target;
    disabled.add(target.id);
    return { ...target, action: null, disabledReason: 'Pane service unavailable; run doctor' };
  });
}

/** Track one observation per source incarnation, without replaying mutations. */
export function createSubagentOpenState({ timer, changed, refresh }) {
  const attempts = new Map();
  let closed = false;
  const identity = key => JSON.stringify([key.sessionId, key.generation, key.runId, key.coreId, key.terminalId, key.createdMs]);
  const reasons = new Map([['destination-missing', 'Select a local space and try again.'], ['view-unplaced', 'No viewer pane is available.'], ['inventory-unavailable', 'The source is unavailable. Try again.']]);
  const discard = (id, attempt) => { attempt.timer?.cancel(); attempts.delete(id); };
  return {
    state(key) { return attempts.get(identity(key))?.state ?? null; },
    async open(key, request) {
      if (closed) return;
      const id = identity(key), old = attempts.get(id);
      if (old?.state.kind === 'opening') return;
      if (old) discard(id, old);
      const attempt = { key: { ...key }, state: { kind: 'opening' }, timer: null };
      attempts.set(id, attempt);
      attempt.timer = timer.after(30000, () => {
        if (closed || attempts.get(id) !== attempt || attempt.state.kind !== 'opening') return;
        attempt.state = { kind: 'error', reason: 'Viewer not confirmed. Try again.' };
        attempt.timer?.cancel(); attempt.timer = null; changed();
      });
      changed();
      try {
        const result = await request();
        if (closed || attempts.get(id) !== attempt) return;
        if (result?.status === 'complete' || result?.status === 'pending' && result.reason === 'operation-in-progress') { refresh(); return; }
        if (attempt.state.kind !== 'opening') return;
        attempt.timer?.cancel(); attempt.timer = null;
        attempt.state = { kind: 'error', reason: reasons.get(result?.reason) ?? 'Could not open the viewer.' }; changed();
      } catch (error) {
        if (closed || attempts.get(id) !== attempt || attempt.state.kind !== 'opening') return;
        attempt.timer?.cancel(); attempt.timer = null;
        attempt.state = { kind: 'error', reason: reasons.get(error?.message) ?? 'Could not open the viewer.' }; changed();
      }
    },
    reconcile(status) {
      if (closed) return;
      let any = false;
      for (const [id, attempt] of attempts) if (status(attempt.key) !== 'waiting') { discard(id, attempt); any = true; }
      if (any) changed();
    },
    close() { closed = true; for (const [id, attempt] of attempts) discard(id, attempt); },
  };
}
