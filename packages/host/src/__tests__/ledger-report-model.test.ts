import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { installLedgerSchema, openDb, WORKTREE_SCHEMA, type Db, installLedgerSnapshotSchema } from "@spider/db-core";
import { addRoamSchema } from "@spider/db-core/roam/schema";
import { scratchDbPath } from "@spider/db-core/testutil";
import type { ModelUsage } from "@spider/models";
import { commitChange, requestReport, type Owner } from "@spider/ledger";
import { createReportModelProvider } from "../ledger/report-model";
import { runReporter } from "../ledger/reporter";

const usage = { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const model = (provider: string, id: string) => ({ provider, id, reasoning: true, input: ["text"], contextWindow: 128_000 });
const luna = model("github-copilot", "gpt-6-luna");
const terra = model("github-copilot", "gpt-6.1-terra");
const other = model("other", "model-x");
const answer = JSON.stringify({ text: "Waiting" });
type Call = { handle: typeof terra; context: { systemPrompt?: string; messages: unknown[] };
  options: { signal?: AbortSignal; reasoning?: string; maxTokens?: number } };

function registry(available = [luna, terra, other], response: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const r = {
    getAvailable: () => available,
    getAll: () => { throw Error("unfiltered catalog used"); },
    find: (provider: string, id: string) => available.find(m => m.provider === provider && m.id === id),
    streamSimple: (handle: typeof terra, context: Call["context"], options: Call["options"]) => {
      calls.push({ handle, context, options });
      return { result: async () => ({ role: "assistant", content: [{ type: "text", text: answer }],
        api: "openai-completions", provider: handle.provider, model: handle.id, usage, stopReason: "stop", timestamp: 1, ...response }) };
    },
  };
  return { r, calls };
}

it("uses Terra Low for the overview without requiring the section model", async () => {
  const { r, calls } = registry([terra]);
  const records: ModelUsage[] = [];
  const provider = createReportModelProvider({ registry: () => r, config: () => ({}), usage: () => record => records.push(record) });
  const signal = new AbortController().signal;
  const selected = provider.resolveModel()!;
  expect(Object.keys(selected)).toEqual(["overview"]);
  expect(await selected.overview("guidance", "summary", signal)).toBe(answer);
  expect(calls.map(call => call.handle)).toEqual([terra]);
  expect(calls[0].options).toMatchObject({ signal, maxTokens: 4096, reasoning: "low" });
  expect(calls[0].context).toEqual({ systemPrompt: "guidance", messages: [expect.objectContaining({ role: "user", content: "summary" })] });
  expect(records).toEqual([{ provider: terra.provider, model: terra.id, usage }]);
});

it("binds usage to the current session generation for each completion", async () => {
  const { r } = registry(); let generation = 1;
  const accounted: number[] = [], purposes: string[] = [];
  const provider = createReportModelProvider({ registry: () => r, config: () => ({}), usage: purpose => {
    purposes.push(purpose); const bound = generation; return () => { if (bound === generation) accounted.push(bound); };
  } });
  const selected = provider.resolveModel()!;
  generation = 2; await selected.overview("s", "first", new AbortController().signal);
  generation = 3; await selected.overview("s", "second", new AbortController().signal);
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
  const { r, calls } = registry([luna, terra, other, ...(id === "gpt-6-luna" && providerName === "other" ? [chosen] : [])]);
  const selected = createReportModelProvider({ registry: () => r, config: () => config }).resolveModel()!;
  await selected.overview("s", "p", new AbortController().signal);
  expect(calls.map(call => call.handle)).toEqual([chosen]);
  expect(calls[0].options.reasoning).toBe("low");
});

it("rechecks configuration and authenticated models for each resolution", async () => {
  let available = [luna, terra, other]; let config: unknown = {};
  const fake = registry();
  const r = { ...fake.r, getAvailable: () => available,
    find: (provider: string, id: string) => available.find(m => m.provider === provider && m.id === id) };
  const provider = createReportModelProvider({ registry: () => r, config: () => config });
  const signal = new AbortController().signal;
  await provider.resolveModel()!.overview("s", "first", signal);
  config = { auxiliary: { background_review: { model: "other/model-x" } } };
  await provider.resolveModel()!.overview("s", "second", signal);
  available = [luna];
  expect(provider.resolveModel()).toBeUndefined();
  expect(fake.calls.map(call => call.handle)).toEqual([terra, other]);
});

it.each(["unavailable", "changed handle"])("does not start a turn after %s", async change => {
  const fake = registry(); let available = [luna, terra, other], handle = terra;
  const r = { ...fake.r, getAvailable: () => available, find: () => handle };
  const selected = createReportModelProvider({ registry: () => r, config: () => ({}) }).resolveModel()!;
  if (change === "unavailable") available = [other]; else handle = other;
  await expect(selected.overview("s", "p", new AbortController().signal)).rejects.toThrow();
  expect(fake.calls).toEqual([]);
});

it.each<Record<string, unknown>>([
  { provider: "other" }, { model: luna.id }, { responseModel: luna.id }, { stopReason: "length" },
  { stopReason: "aborted" }, { stopReason: "error" }, { content: [{ type: "text", text: "answer" }, { type: "toolCall" }] },
])("rejects substituted or incomplete response %# without losing usage", async response => {
  const { r, calls } = registry(undefined, response); const records: ModelUsage[] = [];
  const selected = createReportModelProvider({ registry: () => r, config: () => ({}),
    usage: () => record => records.push(record) }).resolveModel()!;
  await expect(selected.overview("s", "p", new AbortController().signal)).rejects.toThrow();
  expect(calls.map(call => call.handle)).toEqual([terra]);
  expect(records).toEqual([{ usage, provider: response.provider ?? terra.provider, model: response.responseModel ?? response.model ?? terra.id }]);
});

it("accepts a dated Copilot response alias and records its actual model", async () => {
  const responseModel = "gpt-6.1-terra-2026-11-01";
  const { r } = registry(undefined, { responseModel, content: [
    { type: "thinking", thinking: "private" }, { type: "text", text: "answer" },
  ] });
  const records: ModelUsage[] = [];
  const selected = createReportModelProvider({ registry: () => r, config: () => ({}),
    usage: () => record => records.push(record) }).resolveModel()!;
  expect(await selected.overview("s", "p", new AbortController().signal)).toBe("answer");
  expect(records).toEqual([{ usage, provider: terra.provider, model: responseModel }]);
});

it("does not start after abort or retry a rejected stream", async () => {
  const { r } = registry(); let attempts = 0;
  r.streamSimple = () => { attempts++; return { result: async () => { throw Error("offline"); } }; };
  const selected = createReportModelProvider({ registry: () => r, config: () => ({}) }).resolveModel()!;
  await expect(selected.overview("s", "p", AbortSignal.abort())).rejects.toThrow();
  expect(attempts).toBe(0);
  await expect(selected.overview("s", "p", new AbortController().signal)).rejects.toThrow();
  expect(attempts).toBe(1);
});

it("does not fall back when a configured model is missing or ambiguous", () => {
  const duplicate = model("another", "model-x");
  const { r, calls } = registry([terra, other, duplicate]);
  for (const config of [
    { auxiliary: { background_review: { model: "absent/model-x" } } },
    { auxiliary: { background_review: { model: "model-x" } } },
    { auxiliary: { background_review: { provider: "other", model: "another/model-x" } } },
    { auxiliary: { background_review: { model: "missing" } } },
  ]) expect(createReportModelProvider({ registry: () => r, config: () => config }).resolveModel()).toBeUndefined();
  expect(calls).toEqual([]);
});

it("treats a missing authenticated registry, handle or broken configuration as unavailable", () => {
  const { r, calls } = registry();
  const candidates: Array<{ registry: () => unknown; config: () => unknown }> = [
    { registry: () => undefined, config: () => ({}) },
    { registry: () => ({ getAll: () => [terra], find: r.find, streamSimple: r.streamSimple }), config: () => ({}) },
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

it("sends only current work facts to one authenticated overview completion", async () => {
  const root = mkdtempSync(join(dirname(scratchDbPath("ledger")), "report-model-"));
  let db: Db | undefined;
  onTestFinished(() => { try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); } });
  db = openDb(join(root, "fixture.db")); db.exec(WORKTREE_SCHEMA); addRoamSchema(db, "worktree", "local");
  const owner: Owner = { project: "worktree:fixture:main", sessionId: "parent" };
  db.prepare("UPDATE roam_meta SET store_key=?").run(owner.project);
  db.exec("INSERT INTO sessions(id, started_at, origin_machine) VALUES ('parent',1,'local')");
  installLedgerSchema(db); installLedgerSnapshotSchema(db);
  const work = commitChange(db, owner, { op: "add", goal: "Check", operationId: "private-op", doneWhen: "Verified", next: "Test" });
  commitChange(db, owner, { op: "record", id: work.id, expectedRevision: work.revision, operationId: "started", checkpoint: "Checking" });
  const request = requestReport(db, owner, { eventId: "start", ready: true });
  const { r, calls } = registry([terra]);
  const provider = createReportModelProvider({ registry: () => r, config: () => ({}) });
  const result = await runReporter({ db, owner, request, runId: "assigned", skills: provider.skills, model: provider.resolveModel()!,
    signal: new AbortController().signal, maxTurns: 1, ports: { isCurrentRun: () => true, unresolved: () => 0,
      previous: () => null, previousRow: () => null } });
  expect(result.status).toBe("staged");
  expect(calls).toHaveLength(1);
  const content = (calls[0].context.messages[0] as { content: string }).content;
  expect(content).not.toMatch(/assigned|private-op|unresolvedReviewCount/);
  expect(JSON.parse(content)).toEqual({ sections: [{ state: "ongoing", goal: "Check", changed: true,
    checkpoint: "Checking", agentWillDoNext: "The agent will: Test" }] });
});
