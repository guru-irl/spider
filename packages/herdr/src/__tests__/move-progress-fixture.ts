// SPDX-License-Identifier: MIT
import { createFeedReader } from '../../assets/shared/feed.js';

export const updatedAt = 50_000;
export const moveRecord = (changes: Record<string, unknown> = {}): Record<string, unknown> & { sessionId: string; updatedAt: number } => ({
  sessionId: 's1', requestId: 'opaque-request', moveId: 'opaque-move',
  state: 'active', revision: 1, updatedAt, sourceLabel: 'laptop', destinationLabel: 'build-box',
  startedAt: 38_000, phase: 'copying', phaseStartedAt: 41_000, elapsedMs: 12_300,
  completedPhases: ['preparing', 'stopping'], outcome: null,
  availability: { state: 'unknown' }, ...changes,
});

export function moveReader(snapshots: Record<string, unknown>[]): ReturnType<typeof createFeedReader> {
  return createFeedReader({ nodePath: '/fixture/node', cliPath: '/fixture/cli.mjs', feedRoot: '/fixture/feeds' }, {
    timer: { every: () => ({ cancel() {} }) },
    exec: async () => ({ code: 0, stdout: JSON.stringify({ version: 1, port: 34567, pid: 1, ['to' + 'ken']: 'a'.repeat(64) }), stderr: '' }),
    fetch: async url => ({ ok: true, json: async () => url.endsWith('/close') ? {} : { version: 1, entries: [], changes: [], errors: [], ...snapshots.shift() } }),
  });
}
