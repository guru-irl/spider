import type { ModelEntry } from "@spider/models";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}
export const AUXILIARY_CONFIG_KEYS = ["auxiliary.background_review.provider", "auxiliary.background_review.model"] as const;
export function configuredAux(cfg: unknown): { provider?: string; model?: string; sourceKey?: string } {
  const all = object(cfg);
  const nested = object(object(all.auxiliary).background_review);
  const grouped = object(all["auxiliary.background_review"]);
  const read = (key: "provider" | "model") => {
    const dotted = `auxiliary.background_review.${key}`;
    const value = all[dotted] ?? grouped[key] ?? nested[key];
    if (typeof value !== "string" || !value.trim()) return undefined;
    const sourceKey = all[dotted] != null ? dotted : grouped[key] != null ? "auxiliary.background_review" : "auxiliary";
    return { value: value.trim(), sourceKey };
  };
  const model = read("model");
  const provider = read("provider");
  return { provider: provider?.value, model: model?.value, sourceKey: (model ?? provider)?.sourceKey };
}

export const BACKGROUND_THINKING = "low";
export function backgroundModel(aux: ReturnType<typeof configuredAux>, available: ModelEntry[]): string {
  // Background learning is independent of the active session model.
  const defaultProvider = "github-copilot";
  const defaultModel = "gpt-6-luna";
  let ref: string | undefined;
  if (aux.model?.includes("/")) {
    if (aux.provider && !aux.model.startsWith(`${aux.provider}/`)) {
      throw new Error("Organism auxiliary provider and qualified model disagree.");
    }
    ref = aux.model;
  } else if (aux.model) {
    const provider = aux.provider;
    const matches = available.filter(m => m.id === aux.model && (!provider || m.provider === provider));
    if (matches.length !== 1) throw new Error(`Organism auxiliary model '${aux.model}' is unavailable or ambiguous; configure its provider explicitly.`);
    ref = `${matches[0].provider}/${matches[0].id}`;
  } else {
    ref = `${aux.provider ?? defaultProvider}/${defaultModel}`;
  }
  return ref;
}
