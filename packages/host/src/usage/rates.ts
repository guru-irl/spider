import type { ModelRate, RateTier, RateVersion } from "./types.js";

function tier(name: string, abovePromptTokens: number, input: number, cacheRead: number, cacheWrite: number, output: number): RateTier {
  return { name, abovePromptTokens, usdPerMillion: { input, cacheRead, cacheWrite, output } };
}

function model(id: string, tiers: readonly RateTier[], aliases: readonly string[] = [], validUntil?: string): ModelRate {
  return { id, aliases, tiers, ...(validUntil ? { validUntil } : {}) };
}

// Apply 2026-10-04 published rates from the 2026-06-01 billing change: https://docs.github.com/en/copilot/reference/copilot-billing/request-based-billing-legacy/what-changed-with-billing.
// All values are USD per million tokens. No runtime fetch is performed.
const PUBLIC_2026_10_04: RateVersion = {
  id: "copilot-public-2026-10-04",
  effectiveFrom: "2026-06-01T00:00:00.000Z",
  sourceAsOf: "2026-10-04",
  confidence: "estimated",
  source: "GitHub Docs, Models and pricing for GitHub Copilot: "
    + "https://docs.github.com/en/copilot/reference/ai-models/models-and-pricing. "
    + "Not applicable or absent cache-write prices are represented as 0. "
    + "Includes Claude Opus 4.8 fast mode (preview). "
    + "Gemini 3.7 Flash and Gemini 3.8 Flash promotional prices apply through 2026-12-31 inclusive (UTC); "
    + "trailing footnote markers are not model IDs. "
    + "GPT-6.1 Terra, Claude Haiku 5.5, Claude Fable 5.2, Gemini 4 Argon and Gemini 4 Carbon were added on 2026-11-11 "
    + "from the same table at https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing.",
  models: [
    model("gpt-5-mini", [tier("default", 0, 0.25, 0.025, 0, 2)]),
    model("gpt-5.3-codex", [tier("default", 0, 1.75, 0.175, 0, 14)]),
    model("gpt-5.4", [
      tier("default", 0, 2.5, 0.25, 0, 15),
      tier("long-context", 272000, 5, 0.5, 0, 22.5),
    ]),
    model("gpt-5.4-mini", [tier("default", 0, 0.75, 0.075, 0, 4.5)]),
    model("gpt-5.4-nano", [tier("default", 0, 0.2, 0.02, 0, 1.25)]),
    model("gpt-5.5", [
      tier("default", 0, 5, 0.5, 0, 30),
      tier("long-context", 272000, 10, 1, 0, 45),
    ]),
    model("gpt-5.6-luna", [
      tier("default", 0, 0.2, 0.02, 0.25, 1.2),
      tier("long-context", 200000, 0.4, 0.04, 0.5, 1.8),
    ]),
    model("gpt-5.6-sol", [
      tier("default", 0, 4, 0.4, 5, 20),
      tier("long-context", 272000, 8, 0.8, 10, 30),
    ]),
    model("gpt-5.6-terra", [
      tier("default", 0, 2, 0.2, 2.5, 12),
      tier("long-context", 272000, 4, 0.4, 5, 18),
    ]),
    model("gpt-6-astra", [
      tier("default", 0, 10, 1, 12.5, 50),
      tier("long-context", 272000, 20, 2, 25, 75),
    ]),
    model("gpt-6-luna", [
      tier("default", 0, 0.1, 0.01, 0.125, 0.5),
      tier("long-context", 272000, 0.2, 0.02, 0.25, 0.75),
    ]),
    model("gpt-6-sol", [
      tier("default", 0, 2, 0.2, 2.5, 10),
      tier("long-context", 272000, 4, 0.4, 5, 15),
    ]),
    model("gpt-6.1-sol", [
      tier("default", 0, 2, 0.1, 2.5, 10),
      tier("long-context", 272000, 4, 0.2, 5, 15),
    ]),
    model("gpt-6.1-terra", [
      tier("default", 0, 1, 0.05, 1.25, 5),
      tier("long-context", 272000, 2, 0.1, 2.5, 7.5),
    ]),
    model("claude-haiku-4.5", [tier("default", 0, 1, 0.1, 1.25, 5)]),
    model("claude-haiku-5.5", [
      tier("default", 0, 0.1, 0.01, 0.125, 0.5),
      tier("long-context", 100000, 0.5, 0.05, 0.625, 2.5),
    ]),
    model("claude-sonnet-4", [tier("default", 0, 3, 0.3, 3.75, 15)]),
    model("claude-sonnet-4.6", [tier("default", 0, 3, 0.3, 3.75, 15)]),
    model("claude-opus-4.8", [tier("default", 0, 5, 0.5, 6.25, 25)]),
    model("claude-opus-5", [tier("default", 0, 5, 0.5, 6.25, 25)]),
    // Only confirmed response aliases are normalized, never fuzzy model names.
    model("claude-opus-5.5", [tier("default", 0, 4, 0.2, 5, 20)], ["claude-opus-5-5"]),
    model("claude-sonnet-5", [tier("default", 0, 2, 0.2, 2.5, 10)]),
    model("claude-sonnet-5.5", [tier("default", 0, 2, 0.2, 2.5, 10)]),
    model("claude-opus-4.8-fast", [tier("default", 0, 10, 1, 12.5, 50)]),
    model("claude-fable-5", [tier("default", 0, 10, 1, 12.5, 50)]),
    model("claude-fable-5.1", [tier("default", 0, 10, 0.25, 12.5, 50)]),
    model("claude-fable-5.2", [tier("default", 0, 8, 0.2, 10, 40)]),
    model("gemini-3.7-flash", [tier("default", 0, 0.75, 0.075, 0, 3.75)], [], "2027-01-01T00:00:00.000Z"),
    model("gemini-3.8-flash", [tier("default", 0, 0.75, 0.075, 0, 3.75)], [], "2027-01-01T00:00:00.000Z"),
    model("gemini-4-argon", [tier("default", 0, 2, 0.1, 0, 10)]),
    model("gemini-4-carbon", [tier("default", 0, 2, 0.1, 0, 10)]),
    model("mai-code-1.1-flash", [tier("default", 0, 0.2, 0.02, 0, 1.2)]),
    model("grok-4.5", [
      tier("default", 0, 2, 0.5, 0, 6),
      tier("long-context", 200000, 4, 1, 0, 12),
    ]),
    model("grok-4.6", [
      tier("default", 0, 2, 0.5, 0, 6),
      tier("long-context", 200000, 4, 1, 0, 12),
    ]),
    model("grok-4.7", [
      tier("default", 0, 2, 0.5, 0, 6),
      tier("long-context", 200000, 4, 1, 0, 12),
    ]),
    model("kimi-k3", [tier("default", 0, 3, 0.3, 0, 15)]),
  ],
};

// The 2026-11-11 table cut Claude Sonnet 5.5 cached input from 0.2 to 0.1. Calls before that date keep the older rate.
const PUBLIC_2026_11_11: RateVersion = {
  ...PUBLIC_2026_10_04,
  id: "copilot-public-2026-11-11",
  effectiveFrom: "2026-11-11T00:00:00.000Z",
  sourceAsOf: "2026-11-11",
  source: "GitHub Docs, Models and pricing for GitHub Copilot: "
    + "https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing. "
    + "Same models and rates as copilot-public-2026-10-04 except Claude Sonnet 5.5 cached input. "
    + "Not applicable or absent cache-write prices are represented as 0. "
    + "Gemini 3.7 Flash and Gemini 3.8 Flash promotional prices apply through 2026-12-31 inclusive (UTC); "
    + "trailing footnote markers are not model IDs.",
  models: PUBLIC_2026_10_04.models.map(rate => rate.id === "claude-sonnet-5.5"
    ? model("claude-sonnet-5.5", [tier("default", 0, 2, 0.1, 2.5, 10)])
    : rate),
};

// Launch-day boundaries use UTC midnight as an estimate, not an exact effective time.
const PUBLIC_2026_11_13: RateVersion = {
  ...PUBLIC_2026_11_11,
  id: "copilot-public-2026-11-13", effectiveFrom: "2026-11-13T00:00:00.000Z", sourceAsOf: "2026-11-28",
  source: "GitHub Docs, Models and pricing for GitHub Copilot: https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing. Gemini 4 Hydrogen launch: https://github.blog/changelog/2026-11-13-gemini-4-hydrogen-in-github-copilot. UTC launch day is an estimate.",
  models: [...PUBLIC_2026_11_11.models, model("gemini-4-hydrogen", [tier("default", 0, 1.5, 0.075, 0, 7.5)])],
};

const PUBLIC_2026_11_17: RateVersion = {
  ...PUBLIC_2026_11_13,
  id: "copilot-public-2026-11-17", effectiveFrom: "2026-11-17T00:00:00.000Z",
  source: "GitHub Docs, Models and pricing for GitHub Copilot: https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing. GPT-6.2 launch: https://github.blog/changelog/2026-11-17-openais-gpt-6-2-astra-and-gpt-6-2-sol-now-available. MAI launch: https://github.blog/changelog/2026-11-17-mai-code-2-and-mai-code-2-flash-in-github-copilot. UTC launch day is an estimate; MAI prices are promotional until 2027-05-17.",
  models: [...PUBLIC_2026_11_13.models,
    model("gpt-6.2-sol", [tier("default", 0, 2, 0.1, 2.5, 10), tier("long-context", 272000, 4, 0.2, 5, 15)]),
    model("gpt-6.2-astra", [tier("default", 0, 8, 0.4, 10, 40), tier("long-context", 272000, 16, 0.8, 20, 60)]),
    model("mai-code-2", [tier("default", 0, 0.5, 0.025, 0, 2.5)]),
    model("mai-code-2-flash", [tier("default", 0, 0.05, 0.005, 0, 0.25)]),
  ],
};

const PUBLIC_2026_11_18: RateVersion = {
  ...PUBLIC_2026_11_17,
  id: "copilot-public-2026-11-18", effectiveFrom: "2026-11-18T00:00:00.000Z",
  source: PUBLIC_2026_11_17.source + " Gemini 4 Neon launch: https://github.blog/changelog/2026-11-18-gemini-4-neon-in-github-copilot.",
  models: [...PUBLIC_2026_11_17.models, model("gemini-4-neon", [tier("default", 0, 3, 0.15, 0, 15)])],
};

const PUBLIC_2026_12_01: RateVersion = {
  ...PUBLIC_2026_11_18,
  id: "copilot-public-2026-12-01", effectiveFrom: "2026-12-01T00:00:00.000Z",
  source: PUBLIC_2026_11_18.source + " Gemini 4 Carbon's promotional rate ends 2026-12-01; Argon's subsequent rate is not specified.",
  models: PUBLIC_2026_11_18.models.map(rate => rate.id === "gemini-4-carbon"
    ? model(rate.id, [tier("default", 0, 4, 0.2, 0, 20)])
    : rate.id === "gemini-4-argon" ? { ...rate, validUntil: "2026-12-01T00:00:00.000Z" } : rate),
};

// The changelog was published on December 12 UTC; the start of that day is an estimate.
const PUBLIC_2026_12_12: RateVersion = {
  ...PUBLIC_2026_12_01,
  id: "copilot-public-2026-12-12", effectiveFrom: "2026-12-12T00:00:00.000Z", sourceAsOf: "2026-12-12",
  source: PUBLIC_2026_12_01.source + " GPT-6.3 Astra launch: https://github.blog/changelog/2026-12-11-gpt-6-3-astra-in-github-copilot/. Pricing: https://github.com/github/docs/commit/273bec9bb0a06a26f061b597710c8a8efc640cd4. UTC publication-day boundary is an estimate.",
  models: [...PUBLIC_2026_12_01.models, model("gpt-6.3-astra", [
    tier("default", 0, 8, 0.4, 10, 40),
    tier("long-context", 272000, 16, 0.8, 20, 60),
  ])],
};

// As with prior launches, use the start of the UTC publication day as an estimate.
const PUBLIC_2026_12_21: RateVersion = {
  ...PUBLIC_2026_12_12,
  id: "copilot-public-2026-12-21", effectiveFrom: "2026-12-21T00:00:00.000Z", sourceAsOf: "2026-12-21",
  source: PUBLIC_2026_12_12.source + " Claude Opus 5.6 launch: https://github.blog/changelog/2026-12-21-claude-opus-5-6-and-claude-sonnet-5-6-in-github-copilot/. Pricing: https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing.",
  models: [...PUBLIC_2026_12_12.models, model("claude-opus-5.6", [tier("default", 0, 4, 0.2, 5, 20)], ["claude-opus-5-6"])],
};

const PUBLIC_2027_05_17: RateVersion = {
  ...PUBLIC_2026_12_21,
  id: "copilot-public-2027-05-17", effectiveFrom: "2027-05-17T00:00:00.000Z",
  source: PUBLIC_2026_12_21.source + " MAI Code 2 promotional rates end 2027-05-17.",
  models: PUBLIC_2026_12_21.models.map(rate => rate.id === "mai-code-2"
    ? model(rate.id, [tier("default", 0, 1, 0.05, 0, 5)])
    : rate.id === "mai-code-2-flash" ? model(rate.id, [tier("default", 0, 0.1, 0.01, 0, 0.5)]) : rate),
};

export const COPILOT_RATE_VERSIONS: readonly RateVersion[] = [PUBLIC_2026_10_04, PUBLIC_2026_11_11,
  PUBLIC_2026_11_13, PUBLIC_2026_11_17, PUBLIC_2026_11_18, PUBLIC_2026_12_01, PUBLIC_2026_12_12, PUBLIC_2026_12_21, PUBLIC_2027_05_17];

// Public aliases must retain their canonical identity across versions (tested).
// For a historical call, priceCall resolves aliases within its effective version.
export function canonicalModelId(id: string): string {
  for (const version of COPILOT_RATE_VERSIONS) {
    const match = version.models.find(model => model.id === id || model.aliases.includes(id));
    if (match) return match.id;
  }
  return id;
}
