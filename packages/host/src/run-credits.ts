import type { RunCostFormatter } from "@spider/ui";
import { priceCall } from "./usage/price.js";
import { formatAic } from "./usage/aic-display.js";

type RunUsageSnapshot = { calibration?: { status?: string; factor?: number | null } };

/** Reads the footer's existing worker snapshot, never the usage ledger. */
export function makeRunCostFormatter(snapshot: () => RunUsageSnapshot | undefined): RunCostFormatter {
  return costs => {
    let copilot = 0, other = 0, hasCopilot = false, hasOther = false, incomplete = false;
    for (const item of costs) {
      if (item.provider !== "github-copilot") {
        if (typeof item.cost === "number" && Number.isFinite(item.cost) && item.cost > 0) {
          other += item.cost; hasOther = true;
        }
        continue;
      }
      if (typeof item.cost === "number" && Number.isFinite(item.cost) && item.cost > 0) {
        copilot += item.cost * 100; hasCopilot = true;
        continue;
      }
      if (!item.usage || !item.model || item.at === undefined) { incomplete = true; continue; }
      // Older and reconnect-buffered events can combine calls. They use the
      // default tier as a lower bound; recorded individual calls use their tier.
      const model = { provider: item.provider, id: item.model };
      const aggregate = item.aggregate !== false;
      const price = priceCall(model, item.usage, item.at, { aggregate });
      if (price.status !== "priced") { incomplete = true; continue; }
      if (aggregate) {
        const single = priceCall(model, item.usage, item.at);
        if (single.status === "priced" && single.aic > price.aic) incomplete = true;
      }
      copilot += price.aic; hasCopilot = true;
    }
    const calibration = snapshot()?.calibration;
    const factor = calibration?.status === "calibrated" && typeof calibration.factor === "number"
      && Number.isFinite(calibration.factor) && calibration.factor > 0 ? calibration.factor : 1;
    const parts: string[] = [];
    if (hasCopilot && (!incomplete || copilot > 0)) {
      const amount = copilot * factor;
      parts.push(`${formatAic(amount)} AIC`);
    }
    if (hasOther) parts.push(`$${other.toFixed(2)}`);
    return parts.join(" + ");
  };
}
