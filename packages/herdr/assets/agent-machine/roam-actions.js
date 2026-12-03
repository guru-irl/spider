// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { cleanDisplayName } from './shared/feed.js';

const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);
const absolute = value => typeof value === 'string' && value.startsWith('/') && !value.includes('\0');
const display = value => typeof value === 'string' ? cleanDisplayName(value).trim().slice(0, 4096) : '';
const epoch = value => Number.isSafeInteger(value) && value >= 0;
const json = stdout => { try { return JSON.parse(stdout); } catch { return null; } };
const unknown = { kind: 'unknown' };
// Relocate still reports some pending confirmations in its exit-1 envelope.
const pending = new Set(['outcome-unknown', 'start-pending', 'stop-timeout', 'stop-pending']);
const sessionRefusals = {
  'hub-unavailable': ['The Mac hub is unavailable.', 'Run `spider roam doctor`.'],
  'mac-hub-required': ['The action needs the Mac hub.', 'Open the agent pane on the Mac.'],
  'roaming-disabled': ['Roaming is disabled.', 'Enable roaming on the Mac.'],
  'session-not-found': ['The managed session was not found.', 'Run `spider roam status`.'],
  'home-unavailable': ['The session home could not be read.', 'Run `spider roam doctor`.'],
  'home-changed': ['The session home changed.', 'Reopen the menu to check the current home.'],
  'home-superseded': ['The session home changed.', 'Reopen the menu to check the current home.'],
  'session-busy': ['The session has work in progress.', 'Wait for it to finish before trying again.'],
};

export const AGENT_ROAM_ACTION_TIMEOUT_MS = 600_000; // Herdr's host exec cap.

export function createAgentRoamActions(config, exec, log = message => globalThis.console?.error?.(message)) {
  if (config?.version !== 1 || !absolute(config.nodePath) || !absolute(config.roamCliPath)) throw new Error('Agent roaming is not configured');
  const call = (args, timeout) => exec(config.nodePath, [config.roamCliPath, 'roam', ...args, '--json'], { on: null, timeout });
  return {
    async status(sessionId) {
      try {
        if (!token(sessionId)) return { kind: 'missing' };
        // The session-scoped status reads only the global store; a full status inspects every project store.
        const result = await call(['status', sessionId], 10_000), reply = json(result.stdout);
        if (result.code !== 0 || !reply) return { kind: 'unavailable' };
        if (reply.enabled === false) return { kind: 'disabled' };
        if (reply.enabled !== true || reply.role !== 'hub' || !token(reply.hubMachineId) || reply.available !== true ||
            !Array.isArray(reply.peers) || !Array.isArray(reply.sessions)) return { kind: 'unavailable' };
        const machines = [{ id: reply.hubMachineId, selector: 'mac', label: 'This computer' }];
        for (const peer of reply.peers) {
          if (!token(peer?.machineId) || !display(peer.alias) || machines.some(row => row.id === peer.machineId)) return { kind: 'unavailable' };
          machines.push({ id: peer.machineId, selector: peer.machineId, label: display(peer.alias) });
        }
        const matches = reply.sessions.filter(row => row?.sessionId === sessionId);
        const row = matches.length === 1 ? matches[0] : null;
        const home = machines.find(machine => machine.id === row?.machineId);
        if (!home || !epoch(row.homeEpoch)) return { kind: 'missing' };
        const state = row.homeState === 'running' && (row.status === 'running' || row.status === null) ? 'running'
          : row.homeState === 'stopped' && row.status === 'stopped' ? 'stopped' : 'unsettled';
        return { kind: 'ready', machines, home, epoch: row.homeEpoch, state };
      } catch { return { kind: 'unavailable' }; }
    },
    async run(sessionId, action) {
      const invalid = () => {
        log(`Agent machine menu: invalid roam ${action.kind} arguments`);
        return { kind: 'invalid' };
      };
      if (!token(sessionId) || action.kind === 'move' && !token(action.machine)) return invalid();
      const args = action.kind === 'move' ? ['relocate', sessionId, action.machine]
        : action.kind === 'stop' ? ['stop', sessionId, ...(action.now ? ['--now'] : [])] : ['start', sessionId];
      let result;
      try { result = await call(args, AGENT_ROAM_ACTION_TIMEOUT_MS); }
      catch { return unknown; }
      const reply = json(result.stdout);
      if (result.code === 2) return invalid();
      if (result.code === 1) {
        if (reply?.ok === false && reply.refusal) {
          const { code, message, nextStep } = reply.refusal;
          if (pending.has(code)) return unknown;
          if (token(code) && display(message) && display(nextStep)) return { kind: 'refused', code, message: display(message), nextStep: display(nextStep) };
        }
        if (reply?.code === 1 && typeof reply.reason === 'string') {
          if (pending.has(reply.reason)) return unknown;
          const code = token(reply.reason) ? reply.reason : 'session-action-refused';
          const [message, nextStep] = Object.hasOwn(sessionRefusals, code) ? sessionRefusals[code] : [
            code === 'session-action-refused' && display(reply.reason) || (action.kind === 'start' ? 'Start was refused.' : 'Stop was refused.'),
            'Run `spider roam doctor`.',
          ];
          return { kind: 'refused', code, message, nextStep };
        }
        return unknown;
      }
      if (result.code !== 0) return unknown;
      const row = action.kind === 'move' && reply?.ok === true ? reply.value?.home : reply;
      const state = action.kind === 'move' ? row?.state : row?.homeState;
      const homeEpoch = action.kind === 'move' ? row?.epoch : row?.homeEpoch;
      if (row?.sessionId !== sessionId || !token(row.machineId) || !epoch(homeEpoch)) return unknown;
      if (action.kind === 'move' ? reply.ok !== true || !['running', 'stopped'].includes(state)
        : reply.code !== 0 || reply.outcome !== 'complete' || state !== (action.kind === 'stop' ? 'stopped' : 'running')) return unknown;
      return { kind: 'complete', machineId: row.machineId, epoch: homeEpoch };
    },
  };
}
