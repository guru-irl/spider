import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { complete, type ModelEntry, type UsageSinkFactory } from "@spider/models";
import type { AddReviewOptions as ReviewOptions } from "@spider/ledger";
import type { ConfigProject } from "./control";
import { memoryReviewerSettings } from "./memory-reviewer";

function isCompletionRegistry(value: unknown): value is Pick<ModelRegistry, "find" | "streamSimple"> {
  const registry = value as Partial<Pick<ModelRegistry, "find" | "streamSimple">> | undefined;
  return typeof registry?.find === "function" && typeof registry.streamSimple === "function";
}

export function ledgerReviewOptions(project: ConfigProject | undefined, registry: unknown, usage?: UsageSinkFactory): ReviewOptions {
  if (!project) return { skipReason: "reviewer unavailable" };
  const { enabled, modelRef, thinking, timeoutMs } = memoryReviewerSettings(project);
  if (!enabled) return { skipReason: "reviewer disabled" };
  const slash = modelRef.indexOf("/");
  if (!isCompletionRegistry(registry) || slash <= 0 || slash === modelRef.length - 1) {
    return { skipReason: "reviewer unavailable" };
  }
  const model = { provider: modelRef.slice(0, slash), id: modelRef.slice(slash + 1) } as ModelEntry;
  return {
    timeoutMs,
    reviewer: (payload, signal, system) => complete(model, payload, {
      system, registry, thinkingLevel: thinking, signal, onUsage: usage?.("ledger-review"),
    }),
  };
}
