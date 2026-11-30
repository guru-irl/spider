import { basename, dirname } from 'node:path';
import type { FeedMoves, MoveProgress } from '../../../herdr/assets/shared/feed.js';
import type { MovePoller } from '../../../herdr/src/feed/reader.js';
import { readLocalRoamIdentity } from '../../../roam/src/local-identity.js';
import { requestMoveProgress } from '../../../roam/src/relocate/move-progress-client.js';

export function createFeedMovePoller(feedRoot: string,
  read: (root: string, signal: AbortSignal) => Promise<readonly MoveProgress[]> = requestMoveProgress): MovePoller {
  const root = dirname(feedRoot);
  const abort = new AbortController();
  let moves: FeedMoves = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attached = false, failures = 0, backoffTicks = 0;

  function enabledHere(): boolean {
    try {
      const config = readLocalRoamIdentity(root);
      return config.enabled && config.role === 'hub';
    } catch { return false; }
  }
  async function poll() {
    try {
      if (!enabledHere()) { moves = {}; failures = backoffTicks = 0; return; }
      if (backoffTicks > 0) { backoffTicks--; return; }
      try {
        const records = await read(root, abort.signal);
        if (!abort.signal.aborted) moves = Object.fromEntries(records.map(row => [row.sessionId, row]));
        failures = 0;
      } catch {
        // Keep the last snapshot so the UI can report a stale heartbeat.
        backoffTicks = 2 ** Math.min(++failures, 5) - 1;
      }
    } finally { if (!abort.signal.aborted) schedule(1_000); }
  }
  function schedule(ms: number) { timer = setTimeout(() => { void poll(); }, ms); timer.unref(); }
  return {
    attach() {
      // The installed feed root is <globalRoot>/herdr. Never resolve a hub
      // from ambient environment variables or from a custom feed directory.
      if (attached || abort.signal.aborted || basename(feedRoot) !== 'herdr') return;
      attached = true;
      schedule(0);
    },
    snapshot: () => moves,
    close() { abort.abort(); clearTimeout(timer); moves = {}; },
  };
}
