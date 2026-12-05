import { describe, it, expect } from "vitest";
import { runMemoryTodoPass } from "../passes/run-memory-todo.js";
import type { DigestBundle, DigestModel } from "../types.js";

const bundle: DigestBundle = {
  sessionId: "s1", reason: "shutdown",
  runs: [{ id: "r1", sessionId: "s1", agent: "worker", status: "done", stepCount: 5, tokenCount: 99 } as any],
  runEvents: [{ id: 1, runId: "r1", ts: 1, type: "tool_result", tool: "bash", summary: "vitest needs --run in CI" }],
  events: [], todos: [], transcript: [],
};
const fakeModel = (json: object): DigestModel => ({ complete: async () => JSON.stringify(json) });

describe("runMemoryTodoPass", () => {
  it("asks for actionable follow-ups and includes current activity", async () => {
    const requests: Parameters<DigestModel["complete"]>[] = [];
    await runMemoryTodoPass({ ...bundle, events: [
      { id: 2, ts: 2, phase: "before", tool: "bash", description: "Checking the manifest" },
    ] }, { complete: async (...args) => { requests.push(args); return "Nothing to save."; } });
    expect(requests).toHaveLength(1);
    const [system, messages] = requests[0];
    expect(messages[0].content).toContain("status=done");
    expect(messages[0].content).toContain("tracked before tool=bash: Checking the manifest");
    expect(system).toMatch(/actionable follow-up/i);
    expect(system).toMatch(/what.+where.+why/is);
    expect(system).toMatch(/do not.+already under way/is);
  });
  it("captures a durable tool-quirk + a follow-up todo", async () => {
    const r = await runMemoryTodoPass(bundle, fakeModel({
      memory: [{ category: "tool-quirk", content: "vitest needs --run in CI", scope: "repo", justification: "CI behavior affecting future test runs", evidence: "src/ci.ts:4" }],
      todos: [{ text: "pin vitest --run in CI config" }], skills: [],
    }));
    expect(r.memory[0].content).toContain("vitest");
    expect(r.todos[0].text).toContain("vitest");
  });
  it("caps supported run memories after metadata and guardrail rejection", async () => {
    const valid = { category: "convention", content: "Run the project checks before review", scope: "repo",
      justification: "Standing repo process for future changes", evidence: "src/checks.ts:4" };
    const r = await runMemoryTodoPass(bundle, fakeModel({ memory: [
      { ...valid, content: "Missing source", evidence: "uncited" },
      { ...valid, category: "failure", content: "browser tools do not work" },
      valid,
      { ...valid, content: "Use a review checklist for each change" },
    ], todos: [{ text: "Keep the follow-up" }], skills: [] }), 1);
    expect(r.memory.map(m => m.content)).toEqual([valid.content]);
    expect(r.capDropped).toBe(1);
    expect(r.todos).toEqual([{ text: "Keep the follow-up" }]);
  });

  it("drops a negative-tool-claim via anti-poison guardrails", async () => {
    const r = await runMemoryTodoPass(bundle, fakeModel({
      memory: [{ category: "failure", content: "the bash tool does not work" }], todos: [], skills: [],
    }));
    expect(r.memory).toHaveLength(0);
  });
});
