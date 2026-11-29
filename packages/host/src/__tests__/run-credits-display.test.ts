import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { openDbAt, type Db } from "@spider/db-core";
import { RunStore, recordRunUsage } from "@spider/subagents";
import { AgentStore, AgentDetail, type RunCostFormatter } from "@spider/ui";
import { makeAsyncNotifier } from "../../../subagents/src/actions/run";
import { createRunSource } from "../agents/run-source";
import { renderSpiderResult, renderSubagentDone } from "../render-result";
import { makeRunCostFormatter } from "../run-credits";

const dbs: Db[] = [], files: string[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); for (const file of files.splice(0)) rmSync(file, { force: true }); });
const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s, italic: (s: string) => s, glyph: "🕸" };
function detailFor(store: AgentStore, id: string, formatRunCost?: RunCostFormatter): AgentDetail {
  const detail = new AgentDetail(id, theme, { viewport: () => ({ safeHeight: 20 }), requestRender: () => {}, formatRunCost });
  detail.update({ kind: "loaded", run: store.getById(id), events: store.events(id) });
  return detail;
}
const usage = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200,
  cost: { input: 0.2, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.3 } };
function fixture() {
  const file = resolve(`.spider/scratch/credits-tui/fixture-${randomUUID()}.db`);
  const db = openDbAt(file, "project"); dbs.push(db); files.push(file);
  const runs = new RunStore(db), { id } = runs.create({ sessionId: "owner", agent: "worker" });
  recordRunUsage(db, id, { provider: "github-copilot", model: "fixture", usage }, "compaction", 1);
  runs.finish(id, { status: "done", result: "fixture output" });
  return { db, runs, id };
}
// Break: the run card ignores its host-owned formatter or the provider attribution is lost.
it("renders injected credit text on collapsed and expanded run cards", () => {
  const f = fixture(), row = createRunSource(f.db, "owner").getRun(f.id);
  const formatRunCost = (costs: readonly { provider?: string; cost: number }[]) => {
    expect(costs).toEqual([expect.objectContaining({ provider: "github-copilot", model: "fixture", cost: 0.3 })]);
    return "60 credits";
  };
  for (const expanded of [false, true]) {
    expect(renderSpiderResult({ details: { run: row } }, { expanded }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n"))
      .toContain("1.2k tokens · 60 credits · 1 compaction");
  }
});
// Break: the agents store drops usage attribution or does not use the current formatter on render.
it("renders the latest credit text on the agents detail without rescanning usage", () => {
  const f = fixture(); let text = "60 credits";
  const formatRunCost = () => text;
  const store = new AgentStore(createRunSource(f.db, "owner"), Date.now, formatRunCost); store.start();
  try {
    const detail = detailFor(store, f.id, formatRunCost);
    expect(detail.render(120).join("\n")).toContain("1.2k tokens · 60 credits · 1 compaction");
    text = "90 credits";
    expect(detail.render(120).join("\n")).toContain("1.2k tokens · 90 credits · 1 compaction");
    detail.dispose();
  } finally { store.stop(); }
});
// Break: the notifier does not persist converted text or the completion renderer discards it.
it("persists injected credits in new completion notices and renders them on both views", () => {
  const f = fixture(), messages: any[] = [];
  makeAsyncNotifier({ db: f.db, formatRunCost: () => "60 credits", pi: { sendMessage: (message: any) => messages.push(message) } })
    (f.runs.get(f.id), "done", "fixture output");
  expect(messages[0].content.split("\n")[1]).toBe("1,200 tokens · 60 credits · 1 compaction");
  for (const expanded of [false, true]) expect(renderSubagentDone(messages[0], { expanded }, theme).render(120).join("\n"))
    .toContain("1.2k tokens · 60 credits · 1 compaction");
});

// Break: one surface drops provider splitting, the correction, formatting, or the compaction suffix.
it.each([
  { name: "calibrated", factor: 2, provider: "github-copilot", cost: 0.3, want: "60 AIC" },
  { name: "published", provider: "github-copilot", cost: 0.3, want: "30 AIC" },
  { name: "non-Copilot", factor: 2, provider: "other-provider", cost: 0.3, want: "$0.30" },
  { name: "unknown", factor: 2, provider: "unknown", cost: 0.3, want: "$0.30" },
  { name: "mixed", factor: 2, provider: "github-copilot", cost: 0.06, other: 0.4, want: "12 AIC + $0.40" },
  { name: "tiny", provider: "github-copilot", cost: 0.0001, want: "<0.1 AIC" },
  { name: "large", provider: "github-copilot", cost: 12.345, want: "1.2k AIC" },
])("renders $name credits on every surface using real host conversion", item => {
  const f = fixture();
  // Replace only fixture events, retaining the compaction count through the next record.
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  f.db.prepare("UPDATE runs SET token_count=0 WHERE id=?").run(f.id);
  recordRunUsage(f.db, f.id, { provider: item.provider, model: "fixture", usage: { ...usage, cost: { ...usage.cost, total: item.cost } } }, "compaction", 1);
  if (item.other !== undefined) recordRunUsage(f.db, f.id, { provider: "other-provider", model: "fixture", usage: { ...usage, totalTokens: 0, input: 0, output: 0, cost: { ...usage.cost, total: item.other } } });
  const formatRunCost = makeRunCostFormatter(() => item.factor === undefined ? undefined : { calibration: { status: "calibrated", factor: item.factor } });
  const source = createRunSource(f.db, "owner"), store = new AgentStore(source, Date.now, formatRunCost); store.start();
  const want = `1.2k tokens · ${item.want} · 1 compaction`;
  try { const detail = detailFor(store, f.id); expect(detail.render(120).join("\n")).toContain(want); detail.dispose(); }
  finally { store.stop(); }
  const messages: any[] = [];
  makeAsyncNotifier({ db: f.db, formatRunCost, pi: { sendMessage: (message: any) => messages.push(message) } })(f.runs.get(f.id), "done", "fixture output");
  expect(messages[0].content.split("\n")[1]).toBe(`1,200 tokens · ${item.want} · 1 compaction`);
  for (const expanded of [false, true]) {
    expect(renderSpiderResult({ details: { run: source.getRun(f.id) } }, { expanded }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n")).toContain(want);
    expect(renderSubagentDone(messages[0], { expanded }, theme).render(120).join("\n")).toContain(want);
  }
});

// Break: a zero Pi cost is mistaken for free usage or unknown calls hide a priced subtotal.
it.each([
  { extra: false, want: "2.0 AIC" },
  { extra: true, want: "2.0 AIC" },
])("prices zero-cost Copilot calls across run surfaces, partial=$extra", ({ extra, want }) => {
  const f = fixture();
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  const zero = { input: 10000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "gpt-6.2-sol", usage: zero });
  if (extra) recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "unknown-model", usage: zero });
  const formatRunCost = makeRunCostFormatter(() => undefined);
  const row = createRunSource(f.db, "owner").getRun(f.id);
  const output = renderSpiderResult({ details: { run: row } }, { expanded: false }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n");
  expect(output).toContain(want);
  expect(output).not.toContain("≥");
  const messages: any[] = [];
  makeAsyncNotifier({ db: f.db, formatRunCost, pi: { sendMessage: (message: any) => messages.push(message) } })(f.runs.get(f.id), "done", "fixture output");
  expect(messages[0].content).toContain(want);
  expect(messages[0].content).not.toContain("≥");
});

it("prices a Copilot call when Pi omits the cost object", () => {
  const f = fixture();
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  const missing = { input: 10000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10000 };
  recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "gpt-6.2-sol", usage: missing as typeof usage });
  const formatRunCost = makeRunCostFormatter(() => undefined);
  const row = createRunSource(f.db, "owner").getRun(f.id);
  expect(renderSpiderResult({ details: { run: row } }, { expanded: false }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n"))
    .toContain("2.0 AIC");
  const messages: any[] = [];
  makeAsyncNotifier({ db: f.db, formatRunCost, pi: { sendMessage: (message: any) => messages.push(message) } })(f.runs.get(f.id), "done", "fixture output");
  expect(messages[0].content).toContain("2.0 AIC");
});

it("omits cost when only a token total is available", () => {
  const f = fixture();
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  f.db.prepare("UPDATE runs SET token_count=0 WHERE id=?").run(f.id);
  const totalOnly = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "gpt-6.2-sol", usage: totalOnly });
  const formatRunCost = makeRunCostFormatter(() => undefined);
  const row = createRunSource(f.db, "owner").getRun(f.id);
  const output = renderSpiderResult({ details: { run: row } }, { expanded: false }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n");
  expect(output).toContain("10.0k tokens");
  expect(output).not.toContain("AIC");
});

it("uses the long-context rate for a recorded individual Copilot call", () => {
  const f = fixture();
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  const long = { input: 1000000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1000000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "gpt-6.2-sol", usage: long });
  const formatRunCost = makeRunCostFormatter(() => undefined);
  const row = createRunSource(f.db, "owner").getRun(f.id);
  expect(renderSpiderResult({ details: { run: row } }, { expanded: false }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n"))
    .toContain("400 AIC");
});

it("uses each buffered aggregate's observed date and a lower-bound tier", () => {
  const f = fixture();
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  const long = { input: 1000000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1000000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const call = { provider: "github-copilot", model: "gpt-6.2-sol", usage: long };
  recordRunUsage(f.db, f.id, call, undefined, undefined, true, Date.UTC(2026, 10, 16));
  recordRunUsage(f.db, f.id, call, undefined, undefined, true, Date.UTC(2026, 10, 17));
  const formatRunCost = makeRunCostFormatter(() => undefined);
  const row = createRunSource(f.db, "owner").getRun(f.id);
  const output = renderSpiderResult({ details: { run: row } }, { expanded: false }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n");
  expect(output).toContain("200 AIC");
  expect(output).not.toContain("≥");
});

it("renders a large partially priced run as compact AIC on run and completion cards", () => {
  const f = fixture();
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "fixture",
    usage: { ...usage, cost: { ...usage.cost, total: 333.95 } } });
  recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "unknown-model",
    usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const formatRunCost = makeRunCostFormatter(() => undefined);
  const row = createRunSource(f.db, "owner").getRun(f.id);
  const output = renderSpiderResult({ details: { run: row } }, { expanded: false }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n");
  expect(output).toContain("33k AIC");
  expect(output).not.toContain("≥");
  const messages: any[] = [];
  makeAsyncNotifier({ db: f.db, formatRunCost, pi: { sendMessage: (message: any) => messages.push(message) } })(f.runs.get(f.id), "done", "fixture output");
  expect(messages[0].content).toContain("33k AIC");
  expect(messages[0].content).not.toContain("≥");
});

it("omits an entirely unpriced Copilot run rather than showing zero dollars or AIC", () => {
  const f = fixture();
  f.db.prepare("DELETE FROM run_events WHERE run_id=?").run(f.id);
  recordRunUsage(f.db, f.id, { provider: "github-copilot", model: "unknown-model", usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const formatRunCost = makeRunCostFormatter(() => undefined);
  const row = createRunSource(f.db, "owner").getRun(f.id);
  const rendered = renderSpiderResult({ details: { run: row } }, { expanded: false }, theme, { args: { action: "run" }, formatRunCost }).render(120).join("\n");
  expect(rendered).not.toMatch(/AIC|credits|\$0\.00/);
  const messages: any[] = [];
  makeAsyncNotifier({ db: f.db, formatRunCost, pi: { sendMessage: (message: any) => messages.push(message) } })(f.runs.get(f.id), "done", "fixture output");
  expect(messages[0].content).not.toMatch(/AIC|credits|\$0\.00/);
});

// A requested model is not proof of the provider behind a legacy aggregate.
it("omits an unattributed legacy Copilot total instead of displaying dollars", () => {
  const message = { details: { status: "done", model: "github-copilot/fixture", tokenCount: 1200, cost: 0.3, compactionCount: 1 }, content: "old notice" };
  for (const expanded of [false, true]) {
    const output = renderSubagentDone(message, { expanded }, theme).render(120).join("\n");
    expect(output).toContain("1.2k tokens · 1 compaction");
    expect(output).not.toContain("$0.30");
  }
});
