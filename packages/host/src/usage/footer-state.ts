import type { SessionUsageFact } from "../session-history.js";
import { priceCall } from "./price.js";
import type { ModelRef, UsageTokens } from "./types.js";

export type FooterTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  piCost: number;
  aic: number;
  unpricedEntries: number;
  aggregateEntries: number;
  estimated: boolean;
  latestCacheHitRate: number | null;
};

function emptyTotals(): FooterTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, piCost: 0, aic: 0,
    unpricedEntries: 0, aggregateEntries: 0, estimated: false, latestCacheHitRate: null };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

interface Charge {
  usage: UsageTokens;
  cost: unknown;
  assistant: boolean;
  aggregate: boolean;
  model: ModelRef;
  at: number;
}

/** Reset for a new history, then append only its newly committed suffix. */
export class FooterAccumulator {
  private totals = emptyTotals();

  reset(entries: readonly unknown[]): void {
    this.totals = emptyTotals();
    this.append(entries);
  }

  append(entries: readonly unknown[]): void {
    for (const value of entries) {
      const entry = record(value);
      if (!entry) continue;
      const message = entry.type === "message" ? record(entry.message) : undefined;
      const assistant = message?.role === "assistant";
      const summary = entry.type === "compaction" || entry.type === "branch_summary";
      const source = entry.type === "usage" || summary ? entry
        : assistant || message?.role === "toolResult" ? message : undefined;
      const raw = record(source?.usage);
      if (!raw) continue;
      // Tools and summaries have no public billing-model attribution.
      const attributed = assistant || entry.type === "usage";
      const entryTime = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      this.charge({
        usage: raw as unknown as UsageTokens, cost: record(raw.cost)?.total, assistant,
        aggregate: entry.type === "usage" && entry.kind === "subagent",
        model: { provider: attributed ? text(source?.provider) : null,
          id: attributed ? text(assistant ? source?.responseModel ?? source?.model : source?.model) : null },
        at: Number.isFinite(entryTime) ? entryTime : typeof message?.timestamp === "number" ? message.timestamp : NaN,
      });
    }
  }

  appendUsageFacts(facts: Iterable<SessionUsageFact>): void {
    for (const fact of facts) {
      const assistant = fact.source === "assistant";
      const attributed = assistant || fact.source === "usage";
      const entryTime = typeof fact.timestamp === "string" ? Date.parse(fact.timestamp) : NaN;
      this.charge({
        usage: fact.usage, cost: fact.usage.cost.total, assistant,
        aggregate: fact.source === "usage" && fact.kind === "subagent",
        model: { provider: attributed ? text(fact.provider) : null,
          id: attributed ? text(assistant ? fact.responseModel ?? fact.model : fact.model) : null },
        at: Number.isFinite(entryTime) ? entryTime : assistant ? fact.messageTimestamp ?? NaN : NaN,
      });
    }
  }

  private charge({ usage, cost, assistant, aggregate, model, at }: Charge): void {
    // The four buckets already include reasoning and one-hour cache writes.
    this.totals.input += tokenCount(usage.input);
    this.totals.output += tokenCount(usage.output);
    this.totals.cacheRead += tokenCount(usage.cacheRead);
    this.totals.cacheWrite += tokenCount(usage.cacheWrite);
    if (typeof cost === "number" && Number.isFinite(cost)) this.totals.piCost += cost;
    if (assistant) {
      const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
      this.totals.latestCacheHitRate = Number.isFinite(prompt) && prompt > 0
        && [usage.input, usage.cacheRead, usage.cacheWrite].every(value => Number.isFinite(value) && value >= 0)
        ? usage.cacheRead / prompt * 100 : null;
    }
    if (aggregate) this.totals.aggregateEntries++;
    const price = priceCall(model, usage, at, { aggregate });
    if (price.status === "priced") {
      this.totals.aic += price.aic;
      this.totals.estimated ||= price.confidence === "estimated";
    } else {
      this.totals.unpricedEntries++;
    }
    this.totals.estimated ||= aggregate;
  }

  snapshot(): FooterTotals {
    return { ...this.totals };
  }
}
