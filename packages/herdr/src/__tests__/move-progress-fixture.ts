// SPDX-License-Identifier: MIT
import { createFeedReader } from '../../assets/shared/feed.js';

// Captured hub example, with overrides for the other display states.
export const sessionId = 'session-1';
export const requestId = '77777777-7777-4777-8777-777777777777';
export const moveId = 'v0-88888888-8888-4888-8888-888888888888';
export const updatedAt = 1740000002200;
export const moveRecord = (changes: Record<string, unknown> = {}): Record<string, unknown> & { sessionId: string; updatedAt: number } => ({
  sessionId, requestId, moveId, state: 'active', revision: 14, updatedAt,
  sourceLabel: 'Laptop', destinationLabel: 'Build box',
  startedAt: 1740000000000, phase: 'copying', phaseStartedAt: 1740000002100,
  step: 'push-destination', stepStartedAt: updatedAt,
  completedPhases: ['preparing', 'stopping'], elapsedMs: 2200,
  outcome: null, availability: { state: 'unknown' }, ...changes,
});

export function moveReader(snapshots: Record<string, unknown>[]): ReturnType<typeof createFeedReader> {
  return createFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: '/fixture/feeds' }, {
    timer: { every: () => ({ cancel() {} }) },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 34567, pid: 1, ['to' + 'ken']: 'a'.repeat(64) }), stderr: '' }),
    fetch: async url => ({ ok: true, json: async () => url.endsWith('/close') ? {} : JSON.parse(JSON.stringify({ version: 1, entries: [], changes: [], errors: [], ...snapshots.shift() })) }),
  });
}
