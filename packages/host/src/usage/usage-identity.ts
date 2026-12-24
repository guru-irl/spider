import { createHash } from "node:crypto";
import type { CallRow } from "./ledger.js";

export type FingerprintCall = Pick<CallRow, "actor" | "aggregate" | "runId" | "provider" | "model" | "responseId" | "entryId" | "ts" | "usage">;
export function fingerprint(call: FingerprintCall): string {
  // forkFrom preserves these identities verbatim; source/run/actor can change.
  const identity = call.actor === "subagent" && call.aggregate && call.runId !== null
    ? ["report", call.runId, call.provider, call.model]
    : call.responseId ? ["response", call.provider, call.responseId]
      : ["entry", call.entryId, call.ts, call.provider, call.model, call.usage.input,
        call.usage.output, call.usage.cacheRead, call.usage.cacheWrite, call.usage.cacheWrite1h ?? null,
        call.usage.reasoning ?? null, call.usage.totalTokens ?? null];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
