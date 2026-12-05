import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DockedUsage } from "@spider/ui";
import { sessionHistory, type SessionUsageFact } from "../session-history.js";
import { formatAic } from "../usage/aic-display.js";
import { priceCall } from "../usage/price.js";

/** The same plain compact amount the footer shows, for example "33k AIC"; no "~" or "≥". */
export function formatVisitCredits(credits: number): string {
  return `${formatAic(credits)} AIC`;
}

type AssistantBilling = Pick<Extract<SessionUsageFact, { source: "assistant" }>, "provider" | "model" | "responseModel" | "usage">;

function addAssistant(total: DockedUsage, message: AssistantBilling, at: number): boolean {
  const { usage } = message;
  // Do not turn absent or corrupt counts into a fabricated total.
  if (!usage || ![usage.input, usage.cacheRead, usage.cacheWrite, usage.output].every(value => Number.isSafeInteger(value) && value >= 0)) return false;
  total.calls++;
  total.input += usage.input;
  total.cacheRead += usage.cacheRead;
  total.cacheWrite += usage.cacheWrite;
  total.output += usage.output;
  if (total.reasoning !== null) total.reasoning = Number.isSafeInteger(usage.reasoning) && usage.reasoning! >= 0
    ? total.reasoning + usage.reasoning! : null;
  const price = priceCall({ provider: message.provider, id: message.responseModel ?? message.model }, usage, at);
  if (price.status === "priced") total.credits = (total.credits ?? 0) + price.aic;
  else total.unpricedCalls++;
  return true;
}

/** Count every assistant response made during the visit, including abandoned branches. */
export function readVisitUsage(session: ExtensionContext["sessionManager"], from: number): DockedUsage | undefined {
  const history = sessionHistory(session);
  if (history.kind === "unknown") return undefined;
  const total: DockedUsage = { credits: null, calls: 0, unpricedCalls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  if (history.kind === "stock") {
    for (const entry of session.getEntries()) {
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      const at = Date.parse(entry.timestamp);
      if (!Number.isFinite(at) || at < from) continue;
      if (!addAssistant(total, entry.message, at)) return undefined;
    }
    return total.calls ? total : undefined;
  }

  // Pi can index an older assistant row that has no usable billing fact. Check
  // the number of eligible rows before publishing anything, without reading bodies.
  const expected = history.metadata({ select: [{ type: "message", role: "assistant" }] }, rows => {
    let start: number | undefined, count = 0;
    for (const row of rows) {
      const at = Date.parse(row.timestamp);
      if (!Number.isFinite(at) || at < from) continue;
      start ??= row.ordinal;
      count++;
    }
    return { start, count };
  });
  if (expected.kind === "unknown" || expected.value.start === undefined) return undefined;
  const usage = history.usage(expected.value.start, facts => {
    for (const fact of facts) {
      if (fact.source !== "assistant") continue;
      const at = Date.parse(fact.timestamp);
      if (!Number.isFinite(at) || at < from) continue;
      if (!addAssistant(total, fact, at)) return undefined;
    }
    return total;
  });
  return usage.kind === "known" && usage.value?.calls === expected.value.count ? usage.value : undefined;
}
