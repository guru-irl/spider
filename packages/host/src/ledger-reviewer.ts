import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { complete, type ModelEntry, type UsageSinkFactory } from "@spider/models";
import type { AddReviewOptions as ReviewOptions } from "@spider/ledger";
import type { ConfigProject } from "./control";
import { memoryReviewerSettings } from "./memory-reviewer";
import { logLedgerError } from "./ledger/error-log";

function isCompletionRegistry(value: unknown): value is Pick<ModelRegistry, "find" | "streamSimple"> {
  const registry = value as Partial<Pick<ModelRegistry, "find" | "streamSimple">> | undefined;
  return typeof registry?.find === "function" && typeof registry.streamSimple === "function";
}

export function ledgerReviewOptions(project: ConfigProject | undefined, registry: unknown, usage?: UsageSinkFactory): ReviewOptions {
  if (!project) return { skipReason: "project unavailable" };
  let settings: ReturnType<typeof memoryReviewerSettings>;
  try { settings = memoryReviewerSettings(project); }
  catch (error) {
    logLedgerError("ledger", error);
    return { skipReason: "reviewer settings could not be read" };
  }
  const { enabled, modelRef, thinking, timeoutMs } = settings;
  if (!enabled) return { skipReason: "reviewer disabled" };
  let completionRegistry: Pick<ModelRegistry, "find" | "streamSimple">;
  try {
    if (!isCompletionRegistry(registry)) return { skipReason: "model registry unavailable" };
    completionRegistry = registry;
  } catch (error) {
    logLedgerError("ledger", error);
    return { skipReason: "model registry could not be read" };
  }
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) return { skipReason: "reviewer model setting is invalid" };
  const model = { provider: modelRef.slice(0, slash), id: modelRef.slice(slash + 1) } as ModelEntry;
  let handle: ReturnType<typeof completionRegistry.find>;
  try { handle = completionRegistry.find(model.provider, model.id); }
  catch (error) {
    logLedgerError("ledger", error);
    return { skipReason: "model registry could not be read" };
  }
  if (!handle) return { skipReason: "reviewer model not found" };
  const resolvedRegistry = { find: () => handle, streamSimple: completionRegistry.streamSimple.bind(completionRegistry) };
  return {
    timeoutMs,
    onError: error => { logLedgerError("ledger", error); },
    reviewer: (payload, signal, system) => {
      let onUsage: ReturnType<UsageSinkFactory>;
      try { onUsage = usage?.("ledger-review"); }
      catch (error) { logLedgerError("ledger", error); }
      return complete(model, payload, { system, registry: resolvedRegistry, thinkingLevel: thinking, signal, onUsage });
    },
  };
}
