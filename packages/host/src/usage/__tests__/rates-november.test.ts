import { expect, it } from "vitest";
import { priceCall } from "../price.js";

const copilot = (id: string) => ({ provider: "github-copilot", id });
const at = Date.UTC(2026, 10, 28);
const tokens = { input: 100000, cacheRead: 10000, cacheWrite: 10000, output: 10000 };

it.each([
  ["gpt-6.2-sol", 2, 0.1, 2.5, 10, 4, 0.2, 5, 15],
  ["gpt-6.2-astra", 8, 0.4, 10, 40, 16, 0.8, 20, 60],
])("prices both tiers of %s", (id, input, read, write, output, longInput, longRead, longWrite, longOutput) => {
  const normal = priceCall(copilot(id), tokens, at);
  expect(normal).toMatchObject({ status: "priced", tier: "default", components: { input: input * 10, cacheRead: read, cacheWrite: write, output } });
  const long = priceCall(copilot(id), { ...tokens, input: 300000 }, at);
  expect(long).toMatchObject({ status: "priced", tier: "long-context", components: { input: longInput * 30, cacheRead: longRead, cacheWrite: longWrite, output: longOutput } });
});

it.each([
  ["gemini-4-hydrogen", 1.5, 0.075, 7.5],
  ["gemini-4-neon", 3, 0.15, 15],
  ["mai-code-2", 0.5, 0.025, 2.5],
  ["mai-code-2-flash", 0.05, 0.005, 0.25],
])("prices the saved page's %s", (id, input, read, output) => {
  expect(priceCall(copilot(id), tokens, at)).toMatchObject({ status: "priced", components: { input: input * 10, cacheRead: read, cacheWrite: 0, output } });
});

it("prices the 6.2 models from their November 17 launch", () => {
  expect(priceCall(copilot("gpt-6.2-sol"), tokens, Date.UTC(2026, 10, 17) - 1)).toMatchObject({ status: "unpriced" });
  expect(priceCall(copilot("gpt-6.2-sol"), tokens, Date.UTC(2026, 10, 17))).toMatchObject({ status: "priced" });
});

it("does not extend the MAI and Gemini promotions beyond their published end", () => {
  expect(priceCall(copilot("mai-code-2"), tokens, Date.UTC(2027, 4, 17))).toMatchObject({ status: "priced", components: { input: 10, cacheRead: 0.05, output: 5 } });
  expect(priceCall(copilot("gemini-4-carbon"), tokens, Date.UTC(2026, 11, 1))).toMatchObject({ status: "priced", components: { input: 40, cacheRead: 0.2, output: 20 } });
  expect(priceCall(copilot("gemini-4-argon"), tokens, Date.UTC(2026, 11, 1))).toMatchObject({ status: "unpriced" });
});
