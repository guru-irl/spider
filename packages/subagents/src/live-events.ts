// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
// Live child events (streamed text, tool starts and ends) for anything in this
// process that previews a run, such as a Herdr viewer stream. Nothing here is
// persisted: the child's session file and run_events stay authoritative.
type Listener = (event: Record<string, any>) => void;
// Symbol.for keeps one hub across a /reload, where the old module's child pipe
// keeps reporting while the new module's viewers subscribe.
const HUB = Symbol.for('spider.liveRunEvents.v1');
const ACTIVITY = Symbol.for('spider.liveRunActivity.v1');
const PUBLISH = Symbol.for('spider.liveRunPublisher.v1');
const globals = globalThis as Record<symbol, unknown>;
const MAX_ACTIVITY = 4096;
function activity(): Map<string, boolean> {
  const existing = globals[ACTIVITY];
  return existing instanceof Map ? existing : (globals[ACTIVITY] = new Map());
}
export function liveRunWorking(runId: string): boolean | undefined { return activity().get(runId); }
function hub(): Map<string, Set<Listener>> {
  const existing = globals[HUB];
  return existing instanceof Map ? existing : (globals[HUB] = new Map());
}
/** Event types a viewer can render live. Everything else reaches it through the transcript. */
export const LIVE_EVENT_TYPES: readonly string[] = ['agent_start', 'agent_end', 'message_start', 'message_update', 'message_end', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end'];
// A retained Runner sink calls this entry point; the versioned slot carries the
// publisher from the latest activation rather than the one that spawned the child.
// The v1 publisher signature is fixed; changing it requires a new version and key.
export function publishLiveRunEvent(runId: string, event: Record<string, any>): void {
  const current = globals[PUBLISH];
  (typeof current === 'function' ? current as typeof publish : publish)(runId, event);
}
function publish(runId: string, event: Record<string, any>): void {
  if (event?.type === 'agent_start' || event?.type === 'agent_end') {
    const states = activity(); states.delete(runId); states.set(runId, event.type === 'agent_start');
    if (states.size > MAX_ACTIVITY) states.delete(states.keys().next().value!);
  }
  const listeners = hub().get(runId); if (!listeners?.size || !LIVE_EVENT_TYPES.includes(event?.type)) return;
  // A viewer can never break the child pipe that reports these events.
  for (const listener of [...listeners]) { try { listener(event); } catch { /* preview only */ } }
}
export function refreshLiveRunPublisherForActivation(): void { globals[PUBLISH] = publish; }

export function subscribeLiveRunEvents(runId: string, listener: Listener): () => void {
  const map = hub(); let listeners = map.get(runId);
  if (!listeners) map.set(runId, listeners = new Set());
  listeners.add(listener);
  return () => { listeners!.delete(listener); if (!listeners!.size && map.get(runId) === listeners) map.delete(runId); };
}
