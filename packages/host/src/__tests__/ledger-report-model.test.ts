import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db, installLedgerSnapshotSchema } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { ModelUsage } from "@spider/models";
import { commitChange, requestReport, type Owner } from "@spider/ledger";
import { createReportModelProvider } from "../ledger/report-model";
import { ledgerProperties } from "../ledger/schema";
import { runReporter } from "../ledger/reporter";

const usage = { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const model = (provider: string, id: string) => ({ provider, id, reasoning: true, input: ["text"], contextWindow: 128_000 });
const luna = model("github-copilot", "gpt-6-luna");
const terra = model("github-copilot", "gpt-6.1-terra");
const other = model("other", "model-x");
const defaultAnswer = JSON.stringify({ text: "Waiting", unresolvedReviewCount: 0 });

type Call = { handle: unknown; context: { systemPrompt?: string; messages: unknown[] }; options: { signal?: AbortSignal; reasoning?: string; maxTokens?: number } };
function registry(available = [luna, terra, other], response: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const r = {
    getAvailable: () => available,
    // getAll is not an authentication source and must never be consulted.
    getAll: () => { throw Error("unfiltered catalog used"); },
    find: (provider: string, id: string) => available.find(m => m.provider === provider && m.id === id),
    streamSimple: (handle: unknown, context: Call["context"], options: Call["options"]) => {
      calls.push({ handle, context, options });
      const answer = handle === luna ? JSON.stringify({ text: "Checking" }) : defaultAnswer;
      return { result: async () => ({ role: "assistant", content: [{ type: "text", text: answer }],
        api: "openai-completions", provider: (handle as typeof luna).provider, model: (handle as typeof luna).id,
        usage, stopReason: "stop", timestamp: 1, ...response }) };
    },
  };
  return { r, calls };
}

it("uses Luna High and Terra Low with independent bounded requests and usage", async () => {
  const { r, calls } = registry();
  const records: ModelUsage[] = [];
  const provider = createReportModelProvider({ registry: () => r, config: () => ({}), usage: () => record => records.push(record) });
  const signal = new AbortController().signal;
  const selected = provider.resolveModel()!;
  expect(selected).toMatchObject({ section: expect.any(Function), overview: expect.any(Function) });
  await selected.section("guidance", "entry", signal);
  expect(await selected.overview("guidance", "summary", signal)).toBe(defaultAnswer);
  expect(calls.map(call => call.handle)).toEqual([luna, terra]);
  expect(calls.map(call => call.options.reasoning)).toEqual(["high", "low"]);
  for (const [i, call] of calls.entries()) {
    expect(call.options).toMatchObject({ signal, maxTokens: 4096 });
    expect(call.context).toEqual({ systemPrompt: "guidance", messages: [expect.objectContaining({
      role: "user", content: i ? "summary" : "entry",
    })] });
  }
  expect(records).toEqual([luna, terra].map(({ provider, id }) => ({ provider, model: id, usage })));
});

it("binds usage to the current session generation for each turn", async () => {
  const { r } = registry();
  let generation = 1;
  const accounted: number[] = [];
  const purposes: string[] = [];
  const provider = createReportModelProvider({ registry: () => r, config: () => ({}), usage: purpose => {
    purposes.push(purpose);
    const bound = generation;
    return () => { if (bound === generation) accounted.push(bound); };
  } });
  const selected = provider.resolveModel()!;
  expect(purposes).toEqual([]);
  generation = 2;
  await selected.section("s", "first", new AbortController().signal);
  generation = 3;
  await selected.overview("s", "second", new AbortController().signal);
  expect(purposes).toEqual(["ledger-report", "ledger-report"]);
  expect(accounted).toEqual([2, 3]);
});

it.each<[unknown, string, string]>([
  [{ auxiliary: { background_review: { model: "other/model-x" } } }, "other", "model-x"],
  [{ "auxiliary.background_review": { provider: "other", model: "model-x" } }, "other", "model-x"],
  [{ "auxiliary.background_review.model": "model-x" }, "other", "model-x"],
  [{ "auxiliary.background_review.provider": "other" }, "other", "gpt-6-luna"],
])("resolves configured auxiliary selection %# against available models", async (config, providerName, id) => {
  const chosen = model(providerName, id);
  const { r, calls } = registry([luna, other, ...(id === "gpt-6-luna" && providerName === "other" ? [chosen] : [])]);
  const provider = createReportModelProvider({ registry: () => r, config: () => config });
  const selected = provider.resolveModel();
  expect(selected).toBeDefined();
  const signal = new AbortController().signal;
  await selected!.section("s", "p", signal);
  await selected!.overview("s", "p", signal);
  expect(calls.map(c => c.handle)).toEqual([chosen, chosen]);
  expect(calls.map(c => c.options.reasoning)).toEqual(["low", "low"]);
});

it("rechecks the current configuration and authenticated catalog for each resolution", async () => {
  let available = [luna, terra, other];
  let config: unknown = {};
  const seen: string[] = [];
  const fake = registry();
  const r = { ...fake.r, getAvailable: () => available,
    find: (provider: string, id: string) => available.find(m => m.provider === provider && m.id === id),
    streamSimple: (handle: typeof luna, context: Call["context"], options: Call["options"]) => {
      seen.push(`${handle.provider}/${handle.id}`);
      return fake.r.streamSimple(handle, context, options);
    } };
  const provider = createReportModelProvider({ registry: () => r, config: () => config });
  const signal = new AbortController().signal;
  await provider.resolveModel()!.section("s", "first", signal);
  config = { auxiliary: { background_review: { model: "other/model-x" } } };
  await provider.resolveModel()!.section("s", "second", signal);
  available = [luna];
  expect(provider.resolveModel()).toBeUndefined();
  expect(seen).toEqual(["github-copilot/gpt-6-luna", "other/model-x"]);
});

it.each(["unavailable", "changed handle"])("does not start a turn after %s", async change => {
  const fake = registry();
  let available = [luna, terra, other];
  let handle = luna;
  const r = { ...fake.r, getAvailable: () => available, find: (_provider: string, id: string) => id === terra.id ? terra : handle };
  const selected = createReportModelProvider({ registry: () => r, config: () => ({}) }).resolveModel();
  expect(selected).toBeDefined();
  if (change === "unavailable") available = [other];
  else handle = other;
  await expect(selected!.section("s", "p", new AbortController().signal)).rejects.toThrow();
  expect(fake.calls).toEqual([]);
});

it("requires both defaults but explicitly configured Luna can do both roles at Low", async () => {
  for (const only of [luna, terra]) {
    const { r, calls } = registry([only]);
    expect(createReportModelProvider({ registry: () => r, config: () => ({}) }).resolveModel()).toBeUndefined();
    expect(calls).toEqual([]);
  }
  const { r, calls } = registry([luna]);
  const models = createReportModelProvider({ registry: () => r,
    config: () => ({ "auxiliary.background_review.model": "github-copilot/gpt-6-luna" }) }).resolveModel()!;
  for (const role of [models.section, models.overview]) await role("s", "p", new AbortController().signal);
  expect(calls.map(c => c.handle)).toEqual([luna, luna]);
  expect(calls.map(c => c.options.reasoning)).toEqual(["low", "low"]);
});

it("rechecks the active registry before starting the overview", async () => {
  const first = registry(), second = registry([luna]);
  let active = first.r;
  const models = createReportModelProvider({ registry: () => active, config: () => ({}) }).resolveModel()!;
  const signal = new AbortController().signal;
  await models.section("s", "p", signal);
  active = second.r;
  await expect(models.overview("s", "p", signal)).rejects.toThrow();
  expect(first.calls.map(c => c.handle)).toEqual([luna]);
  expect(second.calls).toEqual([]);
});

it.each<Record<string, unknown>>([
  { provider: "other" }, { model: terra.id }, { responseModel: terra.id }, { stopReason: "length" },
  { stopReason: "aborted" }, { stopReason: "error" },
  { content: [{ type: "text", text: "answer" }, { type: "toolCall" }] },
])("rejects substituted or incomplete response %# without losing usage or retrying", async response => {
  const { r, calls } = registry(undefined, response);
  const records: ModelUsage[] = [];
  const models = createReportModelProvider({ registry: () => r, config: () => ({}),
    usage: () => record => records.push(record) }).resolveModel()!;
  await expect(models.section("s", "p", new AbortController().signal)).rejects.toThrow();
  expect(calls.map(c => c.handle)).toEqual([luna]);
  expect(records).toEqual([{ usage, provider: response.provider ?? luna.provider,
    model: response.responseModel ?? response.model ?? luna.id }]);
});

it("keeps a dated response alias for usage and returns only visible text", async () => {
  const responseModel = "gpt-6-luna-2026-11-01";
  const { r } = registry(undefined, { responseModel, content: [
    { type: "thinking", thinking: "private" }, { type: "text", text: "answer" },
  ] });
  const records: ModelUsage[] = [];
  const models = createReportModelProvider({ registry: () => r, config: () => ({}),
    usage: () => record => records.push(record) }).resolveModel()!;
  expect(await models.section("s", "p", new AbortController().signal)).toBe("answer");
  expect(records).toEqual([{ usage, provider: luna.provider, model: responseModel }]);
});

it("does not start after abort or retry a rejected stream", async () => {
  const { r } = registry();
  let attempts = 0;
  r.streamSimple = () => { attempts++; return { result: async () => { throw Error("offline"); } }; };
  const models = createReportModelProvider({ registry: () => r, config: () => ({}) }).resolveModel()!;
  await expect(models.section("s", "p", AbortSignal.abort())).rejects.toThrow();
  expect(attempts).toBe(0);
  await expect(models.overview("s", "p", new AbortController().signal)).rejects.toThrow();
  expect(attempts).toBe(1);
});

it("never falls back to another available model when the configured one is missing or ambiguous", () => {
  const duplicate = model("another", "model-x");
  const { r, calls } = registry([luna, other, duplicate]);
  for (const config of [
    { auxiliary: { background_review: { model: "absent/model-x" } } },
    { auxiliary: { background_review: { model: "model-x" } } },
    { auxiliary: { background_review: { provider: "other", model: "another/model-x" } } },
    { auxiliary: { background_review: { model: "missing" } } },
  ]) {
    expect(createReportModelProvider({ registry: () => r, config: () => config }).resolveModel()).toBeUndefined();
  }
  expect(calls).toEqual([]);
});

it("treats a missing authenticated registry, handle or broken configuration as unavailable", () => {
  const { r, calls } = registry();
  const candidates: Array<{ registry: () => unknown; config: () => unknown }> = [
    { registry: () => undefined, config: () => ({}) },
    { registry: () => ({ getAll: () => [luna], find: r.find, streamSimple: r.streamSimple }), config: () => ({}) },
    { registry: () => ({ ...r, getAvailable: () => { throw Error("no catalog"); } }), config: () => ({}) },
    { registry: () => ({ ...r, getAvailable: () => [other] }), config: () => ({}) },
    { registry: () => ({ ...r, find: () => undefined }), config: () => ({}) },
    { registry: () => ({ ...r, find: () => other }), config: () => ({}) },
    { registry: () => ({ ...r, find: () => { throw Error("no handle"); } }), config: () => ({}) },
    { registry: () => ({ ...r, streamSimple: undefined }), config: () => ({}) },
    { registry: () => r, config: () => { throw Error("no config"); } },
  ];
  for (const candidate of candidates) expect(createReportModelProvider(candidate).resolveModel()).toBeUndefined();
  expect(calls).toEqual([]);
});

it("sends only the four packaged guidance texts and the bounded snapshot to the reporter", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "report-model-"));
  let db: Db | undefined;
  onTestFinished(() => { try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  db = openDb(join(root, "fixture.db"));
  db.exec(WORKTREE_SCHEMA);
  addRoamSchema(db, "worktree", "local");
  const owner: Owner = { project: "worktree:example:main", sessionId: "parent" };
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec("INSERT INTO sessions(id, started_at, origin_machine) VALUES ('parent', 1, 'local')");
  installLedgerSchema(db);
  installLedgerSnapshotSchema(db);
  commitChange(db, owner, { op: "add", goal: "Check", operationId: "private-op", doneWhen: "Verified", next: "Test" });
  const request = requestReport(db, owner, { eventId: "start", ready: true });
  const { r, calls } = registry();
  const provider = createReportModelProvider({ registry: () => r, config: () => ({}) });
  const selected = provider.resolveModel();
  expect(selected).toBeDefined();
  const signal = new AbortController().signal;
  const result = await runReporter({ db, owner, request, runId: "assigned", skills: provider.skills, model: selected!, signal, maxTurns: 4,
    ports: { isCurrentRun: (who, group, run) => who.sessionId === "parent" && group === request && run === "assigned",
      unresolved: () => 0, previous: () => null, previousRow: () => null } });
  expect(result.status).toBe("staged");
  expect(calls).toHaveLength(2);
  const names = ["status-report", "show-me-your-work", "unslop", "bro"] as const;
  expect(Object.keys(provider.skills).sort()).toEqual([...names].sort());
  for (const name of names) {
    const source = readFileSync(new URL(`../../../pstack/skills/${name}/SKILL.md`, import.meta.url), "utf8").trim();
    expect(source).not.toBe("");
    expect(provider.skills[name].trim()).toBe(source);
    for (const { context } of calls) expect(context.systemPrompt!.split(`# ${name}\n${source}`)).toHaveLength(2);
  }
  for (const { context } of calls) {
    expect(Object.keys(context).sort()).toEqual(["messages", "systemPrompt"]);
    expect(context.messages).toHaveLength(1);
    expect(context.messages[0]).toMatchObject({ role: "user" });
    expect(JSON.stringify(context.messages)).not.toMatch(/assigned|private-op/);
  }
  expect(calls[0].context.systemPrompt).not.toContain("For each individual entry, carry its source revision");
  expect(calls[0].context.systemPrompt).not.toContain("Reuse a previous section only when");
  expect(calls[0].context.systemPrompt).toContain("exactly ONE workstream");
  expect(calls[1].context.systemPrompt).toContain("You are the final editor");
  const section = calls[0].context.systemPrompt!.split("The host already read the snapshot")[1];
  expect(section).toMatch(/one or two short sentences/i);
  expect(section).toMatch(/do not repeat the goal, state, blocker or next action/i);
  expect(section).not.toContain("Include the next action for active work");
  expect(section).toMatch(/request IDs, hashes, run IDs or script names unless the reader needs them to act/i);
  const overview = calls[1].context.systemPrompt!.split("You are the final editor")[1];
  expect(overview).toMatch(/one sentence.*about 90 characters/i);
  expect(overview).toMatch(/second sentence only if something needs the reader/i);
  expect(JSON.parse((calls[1].context.messages[0] as { content: string }).content)).toEqual({
    sections: [["next", "Checking"]], unresolvedReviewCount: 0,
  });
});


it("describes a short goal without changing the existing input limit", () => {
  expect(ledgerProperties.goal).toMatchObject({
    description: expect.stringMatching(/outcome in one line of about 70 characters/i),
    maxLength: 2000,
  });
});
