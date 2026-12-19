import { describe, expect, it } from "vitest";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { assertExact, eligibleCopilot, parseWorkerPolicy, ROUTE_REFS, type ExactPick } from "../worker-policy";

// Expected assignments are independent of the production table.
const expectedRoutes = {
  routine: "github-copilot/gpt-6.1-terra:xhigh",
  intensive: "github-copilot/gpt-6.1-terra:max",
  integration: "github-copilot/gpt-6.2-sol:high",
  difficult: "github-copilot/gpt-6.2-sol:xhigh",
  architecture: "github-copilot/gpt-6.3-astra:medium",
};

const picks: ExactPick[] = [
  { model: "github-copilot/gpt-6.1-terra", thinking: "xhigh" },
  { model: "github-copilot/gpt-6.1-terra", thinking: "max" },
  { model: "github-copilot/gpt-6.2-sol", thinking: "high" },
  { model: "github-copilot/gpt-6.2-sol", thinking: "xhigh" },
  { model: "github-copilot/gpt-6.3-astra", thinking: "medium" },
];

type Chat = Model<Api>;
type Catalog = Pick<ModelRegistry, "getAvailable" | "getAll" | "find">;

function chat(id: string, changes: Partial<Chat> = {}): Chat {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider: "github-copilot",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    ...changes,
  };
}

const terra = chat("gpt-6.1-terra");
const sol = chat("gpt-6.2-sol", { thinkingLevelMap: { xhigh: "xhigh" } });
const astra = chat("gpt-6.3-astra", { thinkingLevelMap: undefined });
const otherTerra = chat("gpt-6.1-terra", { provider: "other-provider" });

function catalog(available: Chat[], found: Chat[] = available, all: Chat[] = available): Catalog {
  return {
    getAvailable: () => available,
    getAll: () => all,
    find: (provider, id) => found.find((entry) => entry.provider === provider && entry.id === id),
  };
}

const configured = {
  getProvider: (provider: string) => provider === "github-copilot" ? { id: provider } : undefined,
  getProviderAuthStatus: (provider: string) => {
    if (provider !== "github-copilot") throw new Error("wrong provider");
    // Any attempt to read other status fields fails this test.
    return new Proxy({ configured: true }, {
      get: (target, key) => {
        if (key !== "configured") throw new Error("status field must not be read");
        return target.configured;
      },
    });
  },
  getAvailable: () => { throw new Error("eligibility must not inspect the catalog"); },
};

describe("worker routing policy", () => {
  it("defaults on with the five fixed routes and eight nonroutine launches", () => {
    expect(parseWorkerPolicy(undefined, undefined)).toEqual({ kind: "on", routes: expectedRoutes, premiumLimit: 8 });
    expect(ROUTE_REFS).toEqual(expectedRoutes);
    expect(Object.isFrozen(ROUTE_REFS)).toBe(true);
    expect(parseWorkerPolicy(true, 0)).toEqual({ kind: "on", routes: expectedRoutes, premiumLimit: 0 });
    expect(parseWorkerPolicy(true, Number.MAX_SAFE_INTEGER)).toMatchObject({ kind: "on", premiumLimit: Number.MAX_SAFE_INTEGER });
  });

  it("lets the global off switch win even over an invalid cap", () => {
    expect(parseWorkerPolicy(false, null)).toEqual({ kind: "off" });
    expect(parseWorkerPolicy(false, "secret-cap-value")).toEqual({ kind: "off" });
  });

  it.each([null, "true", "secret-routing-value", 0, {}, []])("rejects invalid routing setting %# without echoing it", (enabled) => {
    const result = parseWorkerPolicy(enabled, 8);
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.reason).toMatch(/workerRouting/);
    expect(JSON.stringify(result)).not.toContain("secret-routing-value");
  });

  it.each([null, "secret-cap-value", -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])(
    "rejects invalid enabled cap %# without echoing it", (cap) => {
      const result = parseWorkerPolicy(true, cap);
      expect(result.kind).toBe("invalid");
      if (result.kind === "invalid") expect(result.reason).toMatch(/workerPremiumLimit/);
      expect(JSON.stringify(result)).not.toContain("secret-cap-value");
    },
  );

  it("requires only configured Copilot in the active session, not a catalog lookup", () => {
    expect(eligibleCopilot(configured, "github-copilot/gpt-6.1-terra")).toBe(true);
    expect(eligibleCopilot(configured, "github-copilot/not-installed")).toBe(true);
  });

  it.each([undefined, "", "gpt-6.1-terra", "github-copilot/", "github-copilot-extra/gpt-6.1-terra", "not-github-copilot/gpt-6.1-terra", "openai/gpt-6.1-terra"])(
    "rejects an absent or different active provider %#", (parent) => {
      expect(eligibleCopilot(configured, parent)).toBe(false);
    },
  );

  it.each([
    undefined,
    {},
    { getProvider: () => undefined, getProviderAuthStatus: () => ({ configured: true }) },
    { getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: false }) },
    { getProvider: () => ({}), getProviderAuthStatus: () => ({}) },
    { getProvider: () => ({}), getProviderAuthStatus: () => ({ configured: "true" }) },
    { getProvider: () => { throw new Error("provider error"); }, getProviderAuthStatus: () => ({ configured: true }) },
    { getProvider: () => ({}), getProviderAuthStatus: () => { throw new Error("status error"); } },
  ])("fails closed for missing, incomplete, unconfigured or throwing registry %#", (registry) => {
    expect(eligibleCopilot(registry, "github-copilot/active")).toBe(false);
  });
});

describe("exact assignment preflight", () => {
  it.each(picks)("accepts an exact available assignment $model at $thinking", (pick) => {
    expect(() => assertExact(catalog([otherTerra, terra, sol, astra]), pick)).not.toThrow();
  });

  const max = { model: "github-copilot/gpt-6.1-terra", thinking: "max" } satisfies ExactPick;
  const failures: Array<[string, Partial<Chat>]> = [
    ["missing map", { thinkingLevelMap: { xhigh: "xhigh" } }],
    ["null map", { thinkingLevelMap: { max: null, xhigh: "xhigh" } }],
    ["empty map", { thinkingLevelMap: { max: "", xhigh: "xhigh" } }],
    ["alias", { thinkingLevelMap: { max: "xhigh", xhigh: "xhigh" } }],
    ["nonreasoning", { reasoning: false }],
  ];
  it.each(failures)("rejects max with %s in the available entry", (_name, changes) => {
    expect(() => assertExact(catalog([chat("gpt-6.1-terra", changes)], [terra]), max)).toThrow(/max/);
  });
  it.each(failures)("rejects max with %s in the find entry", (_name, changes) => {
    expect(() => assertExact(catalog([terra], [chat("gpt-6.1-terra", changes)]), max)).toThrow(/max/);
  });

  it("names the unavailable model when two assignments use xhigh", () => {
    for (const model of ["github-copilot/gpt-6.1-terra", "github-copilot/gpt-6.2-sol"]) {
      expect(() => assertExact(catalog([]), { model, thinking: "xhigh" })).toThrow(`${model} at xhigh`);
    }
  });

  it("requires a literal xhigh mapping too", () => {
    const pick = { model: "github-copilot/gpt-6.1-terra", thinking: "xhigh" } satisfies ExactPick;
    for (const map of [{}, { xhigh: null }, { xhigh: "" }, { xhigh: "high" }]) {
      expect(() => assertExact(catalog([chat("gpt-6.1-terra", { thinkingLevelMap: map })]), pick)).toThrow(/xhigh/);
    }
  });

  it("permits omitted high and medium mappings but rejects null or aliases", () => {
    for (const pick of [picks[2]!, picks[4]!]) {
      const id = pick.model.split("/")[1]!;
      expect(() => assertExact(catalog([chat(id, { thinkingLevelMap: undefined })]), pick)).not.toThrow();
      const level = pick.thinking!;
      for (const value of [null, "", "alias"]) {
        expect(() => assertExact(catalog([chat(id, { thinkingLevelMap: { [level]: value } })]), pick)).toThrow();
      }
    }
  });

  it("checks identity in both available chat and find, never a bare-id or getAll match", () => {
    const differentProvider = catalog([otherTerra], [otherTerra], [otherTerra, terra, astra]);
    expect(() => assertExact(differentProvider, max)).toThrow();
    expect(() => assertExact(catalog([terra], [otherTerra], [terra, otherTerra]), max)).toThrow();
    expect(() => assertExact(catalog([otherTerra], [terra], [terra, otherTerra]), max)).toThrow();
    expect(() => assertExact(catalog([terra], [terra], [terra, astra]), picks[4]!)).toThrow();
    expect(() => assertExact({ getAll: () => [astra], find: () => astra }, picks[4]!)).toThrow();
    expect(() => assertExact(catalog([]), max)).toThrow();
    expect(() => assertExact(catalog([terra]), { model: "gpt-6.1-terra", thinking: "max" })).toThrow();
    expect(() => assertExact(catalog([terra]), { model: "github-copilot/unknown", thinking: "max" })).toThrow();
  });

  it("rejects a conflicting find result, non-chat entry and registry errors", () => {
    const wrongIdentity = { ...catalog([terra]), find: () => otherTerra };
    const classifier = { ...terra, type: "classifier" };
    const throwingAvailable = { ...catalog([terra]), getAvailable: () => { throw new Error("private"); } };
    const throwingFind = { ...catalog([terra]), find: () => { throw new Error("private"); } };
    expect(() => assertExact(wrongIdentity, max)).toThrow();
    expect(() => assertExact({ getAvailable: () => [classifier], find: () => classifier }, max)).toThrow();
    expect(() => assertExact(throwingAvailable, max)).toThrow();
    expect(() => assertExact(throwingFind, max)).toThrow();
  });

  it("checks availability and identity without requiring thinking for a level-free pick", () => {
    const withoutReasoning = chat("gpt-6.1-terra", { reasoning: false, thinkingLevelMap: undefined });
    expect(() => assertExact(catalog([withoutReasoning]), { model: "github-copilot/gpt-6.1-terra" })).not.toThrow();
    expect(() => assertExact(catalog([]), { model: "github-copilot/gpt-6.1-terra" })).toThrow();
  });
});
