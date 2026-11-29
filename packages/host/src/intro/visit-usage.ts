import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DockedUsage } from "@spider/ui";
import { formatAic } from "../usage/aic-display.js";
import { priceCall } from "../usage/price.js";

/** The same plain compact amount the footer shows, for example "33k AIC"; no "~" or "≥". */
export function formatVisitCredits(credits: number): string {
  return `${formatAic(credits)} AIC`;
}

/** Count every assistant response made during the visit, including abandoned branches. */
export function readVisitUsage(session: ExtensionContext["sessionManager"], from: number): DockedUsage | undefined {
  const total: DockedUsage = { credits: null, calls: 0, unpricedCalls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  for (const entry of session.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const at = Date.parse(entry.timestamp);
    if (!Number.isFinite(at) || at < from) continue;
    const message = entry.message, usage = message.usage;
    // Do not turn absent or corrupt counts into a fabricated total.
    if (!usage || ![usage.input, usage.cacheRead, usage.cacheWrite, usage.output].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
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
  }
  return total.calls ? total : undefined;
}
