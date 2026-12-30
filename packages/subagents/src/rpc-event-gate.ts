import { PERSISTED_EVENT_TYPES } from "./run-events";
import { sumUsage, TOOL_USAGE_BUCKET } from "./usage";

/** Streaming partials: each carries the whole message so far and a full message event follows. Never buffered. */
const PARTIAL_EVENT_TYPES: readonly string[] = ["message_update", "tool_execution_update"];

/** Bounds on what is held while the sink is unbound (a reload gap is seconds long). Non-persisted and
 *  persisted events have separate budgets, so the former can never push out the latter. */
export const MAX_BUFFERED_EVENTS: number = 500;
export const MAX_BUFFERED_BYTES: number = 1024 * 1024;
export const MAX_BUFFERED_PERSISTED: number = 1000;
export const MAX_BUFFERED_PERSISTED_BYTES: number = 4 * 1024 * 1024;

type RpcEvent = Record<string, any>;
export type EventSink = (event: RpcEvent) => void;
interface Buffered { seq: number; event: RpcEvent; bytes: number }
interface Lane { queue: Buffered[]; bytes: number; dropped: number }

/** v1 data and gate operation signatures are fixed; changing either requires a new dispatch version and key. */
export interface EventGateState {
  sink?: EventSink;
  buffering: boolean;
  seq: number;
  latest?: { provider: string; model: string };
  persisted: Lane;
  other: Lane;
  // Pi rolls nested tool usage into the top-level result. Don't add it twice.
  countedToolResults: Set<string>;
  // Provider/model/purpose/cost-presence/day aggregates, outside both evictable lanes.
  bufferedUsage: Map<string, Buffered>;
}

export function newEventGateState(sink?: EventSink, requestedModel?: string): EventGateState {
  const slash = requestedModel?.indexOf("/") ?? -1;
  const latest = !requestedModel ? undefined : slash > 0
    ? { provider: requestedModel.slice(0, slash), model: requestedModel.slice(slash + 1) }
    : { provider: "unknown", model: requestedModel };
  return {
    sink, buffering: false, seq: 0, latest,
    persisted: { queue: [], bytes: 0, dropped: 0 },
    other: { queue: [], bytes: 0, dropped: 0 },
    countedToolResults: new Set(), bufferedUsage: new Map(),
  };
}

function deliver(state: EventGateState, event: RpcEvent): void {
  try { state.sink?.(event); } catch { /* reporting cannot block pipe drainage */ }
}
function sizeOf(event: RpcEvent): number {
  try { return JSON.stringify(event).length; } catch { return 0; }
}

export function reportEvent(state: EventGateState, event: RpcEvent): void {
  if (["message_start", "message_update", "message_end"].includes(event.type) && event.message?.role === "assistant") {
    const message = event.message;
    if (message.provider && (message.responseModel ?? message.model)) state.latest = { provider: message.provider, model: message.responseModel ?? message.model };
    if (event.type === "message_end" && message.usage && state.latest) reportEvent(state, { type: "spider_usage", ...state.latest, usage: message.usage });
  } else if (event.type === "message_end" && event.message?.role === "toolResult") {
    const message = event.message;
    const id = typeof message.toolCallId === "string" && message.toolCallId.trim() ? message.toolCallId : undefined;
    if (message.usage && id && !message.parentToolCallId && !state.countedToolResults.has(id)) {
      state.countedToolResults.add(id);
      reportEvent(state, { type: "spider_usage", ...TOOL_USAGE_BUCKET, usage: message.usage, purpose: "tools" });
    }
  } else if (event.type === "compaction_end" && event.aborted === false && event.result) {
    // pi 0.87 built-in compactions emit only compaction_end. Boundary drafts emit
    // only entry_appended, so these two paths cannot count the same compaction twice.
    reportCompaction(state, event.result.usage);
  } else if (event.type === "entry_appended" && event.entry) {
    const entry = event.entry;
    if (entry.type === "compaction") reportCompaction(state, entry.usage);
    else if (entry.type === "usage" && entry.usage) {
      reportEvent(state, { type: "spider_usage", provider: entry.provider, model: entry.model, usage: entry.usage, purpose: entry.kind });
    } else if (entry.type === "branch_summary" && entry.usage) {
      // Defensive branch_summary support: pi does not emit it to children today.
      if (state.latest) reportEvent(state, { type: "spider_usage", ...state.latest, usage: entry.usage, purpose: entry.type });
      else reportEvent(state, { type: "warning", message: `Usage accounting skipped ${entry.type}: model unknown.` });
    }
  }
  if (!state.buffering) return deliver(state, event);
  if (event.type === "spider_usage" || event.type === "spider_compaction") {
    const reportedCost = event.usage?.cost?.total;
    const hasCost = typeof reportedCost === "number" && Number.isFinite(reportedCost) && reportedCost > 0;
    const priceAt = Date.now();
    const day = event.type === "spider_usage" ? Math.floor(priceAt / 86_400_000) : undefined;
    const key = JSON.stringify([event.type, event.provider, event.model, event.purpose, hasCost, day]);
    const prior = state.bufferedUsage.get(key);
    if (prior) {
      if (event.type === "spider_compaction") prior.event.count += event.count;
      else {
        prior.event.usage = sumUsage([prior.event.usage, event.usage]);
        if (prior.event.compactionCount !== undefined || event.compactionCount !== undefined) {
          prior.event.compactionCount = (prior.event.compactionCount ?? 0) + (event.compactionCount ?? 0);
        }
      }
    } else state.bufferedUsage.set(key, { seq: state.seq++, event: { ...event, ...(event.type === "spider_usage" ? { aggregate: true, priceAt } : {}) }, bytes: 0 });
    return;
  }
  if (PARTIAL_EVENT_TYPES.includes(event.type)) return;
  const isPersisted = PERSISTED_EVENT_TYPES.includes(event.type);
  const lane = isPersisted ? state.persisted : state.other;
  const item: Buffered = { seq: state.seq++, event, bytes: sizeOf(event) };
  lane.queue.push(item);
  lane.bytes += item.bytes;
  const maxCount = isPersisted ? MAX_BUFFERED_PERSISTED : MAX_BUFFERED_EVENTS;
  const maxBytes = isPersisted ? MAX_BUFFERED_PERSISTED_BYTES : MAX_BUFFERED_BYTES;
  while (lane.queue.length > maxCount || (lane.bytes > maxBytes && lane.queue.length > 0)) {
    lane.bytes -= lane.queue.shift()!.bytes;
    lane.dropped++;
  }
}

function reportCompaction(state: EventGateState, usage: unknown): void {
  if (usage && state.latest) reportEvent(state, { type: "spider_usage", ...state.latest, usage, purpose: "compaction", compactionCount: 1 });
  else {
    // A successful compaction need not have priced usage. Store a count-only signal,
    // never a fabricated model or token total, and aggregate it in the durable lane.
    reportEvent(state, { type: "spider_compaction", count: 1 });
    if (usage) reportEvent(state, { type: "warning", message: "Usage accounting skipped compaction: model unknown." });
  }
}

export function unbindEventSink(state: EventGateState): void {
  state.buffering = true;
  state.sink = undefined;
}

export function bindEventSink(state: EventGateState, next: EventSink): void {
  state.sink = next;
  state.buffering = false;
  const { persisted, other, bufferedUsage } = state;
  const replay = [...persisted.queue, ...other.queue, ...bufferedUsage.values()].sort((a, b) => a.seq - b.seq);
  bufferedUsage.clear();
  persisted.queue.length = 0; other.queue.length = 0; persisted.bytes = 0; other.bytes = 0;
  if (persisted.dropped) deliver(state, { type: "warning", eventsLost: persisted.dropped, message: `Events lost during reload: ${persisted.dropped} child event(s) did not fit the reload buffer and were dropped.` });
  else if (other.dropped) deliver(state, { type: "warning", message: `Reload gap: ${other.dropped} non-persisted child event(s) were dropped from the reload buffer.` });
  persisted.dropped = 0; other.dropped = 0;
  for (const { event } of replay) deliver(state, event);
}
