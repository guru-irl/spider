import { isThinkingLevel, resolveThinking, type ThinkingLevel, type ThinkingModel } from "@spider/db-core";

const WORKER_ROUTES = {
  routine: "github-copilot/gpt-6.1-terra:xhigh",
  intensive: "github-copilot/gpt-6.1-terra:max",
  integration: "github-copilot/gpt-6.2-sol:high",
  difficult: "github-copilot/gpt-6.2-sol:xhigh",
  architecture: "github-copilot/gpt-6.3-astra:medium",
} as const;
export const ROUTE_REFS: typeof WORKER_ROUTES = Object.freeze(WORKER_ROUTES);

export type Slot = keyof typeof ROUTE_REFS;
export type WorkerPolicy =
  | { kind: "off" }
  | { kind: "invalid"; reason: string }
  | { kind: "on"; routes: Readonly<Record<Slot, string>>; premiumLimit: number };
export type ExactPick = { model: string; thinking?: ThinkingLevel };

/** Internal only: a JSON run argument cannot opt into or out of launch checks. */
export const exactAssignment: unique symbol = Symbol("exactAssignment");
export type CheckedLaunch = { [exactAssignment]?: ExactPick };

export function checkedLaunch(source: CheckedLaunch): CheckedLaunch {
  const pick = source[exactAssignment];
  return pick ? { [exactAssignment]: pick } : {};
}

export function parseWorkerPolicy(enabled: unknown, premiumLimit: unknown): WorkerPolicy {
  if (enabled === false) return { kind: "off" };
  if (enabled !== undefined && enabled !== true) {
    return { kind: "invalid", reason: "models.workerRouting must be a boolean" };
  }
  const limit = premiumLimit === undefined ? 8 : premiumLimit;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) {
    return { kind: "invalid", reason: "models.workerPremiumLimit must be a nonnegative safe integer" };
  }
  return { kind: "on", routes: ROUTE_REFS, premiumLimit: limit };
}

/** A configured provider is not proof of model availability or service entitlement. */
export function eligibleCopilot(registry: unknown, parentModel?: string): boolean {
  const prefix = "github-copilot/";
  if (typeof parentModel !== "string" || !parentModel.startsWith(prefix) || !parentModel.slice(prefix.length).trim()) return false;
  try {
    const r = registry as {
      getProvider?: (provider: string) => unknown;
      getProviderAuthStatus?: (provider: string) => { configured?: unknown } | undefined;
    } | undefined;
    if (typeof r?.getProvider !== "function" || typeof r.getProviderAuthStatus !== "function") return false;
    const provider = r.getProvider("github-copilot");
    return provider !== null && typeof provider === "object"
      && r.getProviderAuthStatus("github-copilot")?.configured === true;
  } catch {
    return false;
  }
}

/** Refuse an unavailable, substituted, clamped, or provider-remapped pick. */
export function assertExact(registry: unknown, pick: ExactPick): void {
  const level = pick.thinking;
  const detail = level !== undefined && isThinkingLevel(level) ? ` at ${level}` : "";
  try {
    const slash = pick.model.indexOf("/");
    const provider = pick.model.slice(0, slash);
    const id = pick.model.slice(slash + 1);
    const r = registry as { getAvailable?: () => unknown; find?: (provider: string, id: string) => unknown } | undefined;
    if (slash > 0 && id && typeof r?.getAvailable === "function" && typeof r.find === "function") {
      const available = r.getAvailable();
      const matches = (entry: unknown): entry is ThinkingModel => {
        if (typeof entry !== "object" || entry === null) return false;
        const candidate = entry as ThinkingModel & { provider?: unknown; id?: unknown; type?: unknown };
        return candidate.provider === provider && candidate.id === id && (candidate.type === undefined || candidate.type === "chat");
      };
      const listed = Array.isArray(available) ? available.find(matches) : undefined;
      const found = r.find(provider, id);
      if (matches(listed) && matches(found)) {
        if (level === undefined) return;
        const exactLevel = (entry: ThinkingModel): boolean => {
          if (entry.reasoning !== true || !isThinkingLevel(level)) return false;
          const mapped = entry.thinkingLevelMap?.[level];
          if (mapped !== undefined && mapped !== level) return false;
          const resolution = resolveThinking(entry, level);
          return resolution.effective === level && resolution.supported?.includes(level) === true
            && resolution.providerValue === undefined;
        };
        if (exactLevel(listed) && exactLevel(found)) return;
      }
    }
  } catch {
    // Registry errors may contain private provider details. Do not expose them.
  }
  throw new Error(`Cannot verify exact worker assignment ${pick.model}${detail}; model unavailable or thinking unsupported`);
}
