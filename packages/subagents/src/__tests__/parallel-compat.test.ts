import { expect, it } from "vitest";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { SPIDER_PARAMETERS, SPIDER_TOOL_INPUT } from "../../../host/src/extension";
import { makeRunHandler } from "../actions/run";
import { teardownAllAsync } from "../coordinators";
import { SUBAGENT_CHILD_INDEX_ENV } from "../pi-args";
import { freshDb, testScratchPath } from "./helpers/testutil";

it("does not offer an ineffective concurrency setting", () => {
  expect(SPIDER_PARAMETERS.properties).not.toHaveProperty("concurrency");
});

it("accepts a legacy parallel call containing concurrency", () => {
  const input = { action: "run", tasks: [{ agent: "worker", task: "inspect" }], concurrency: 1 };
  const tool = { name: "spider", description: "", parameters: SPIDER_PARAMETERS } as unknown as Parameters<typeof validateToolArguments>[0];
  const call: ToolCall = { type: "toolCall", id: "call", name: "spider", arguments: SPIDER_TOOL_INPUT.prepareArguments(input) as ToolCall["arguments"] };
  expect(validateToolArguments(tool, call)).toEqual(input);
});

it("starts every repeated task without waiting when a legacy concurrency value is supplied", async () => {
  const db = freshDb();
  let finish!: (exit: { exitCode: number; result: string }) => void;
  const exit = new Promise<{ exitCode: number; result: string }>(resolve => { finish = resolve; });
  const childIndexes: string[] = [];
  const handler = makeRunHandler({ spawner: spec => {
    childIndexes.push(spec.env[SUBAGENT_CHILD_INDEX_ENV]);
    return { wait: () => exit, kill() {}, detach() {} };
  } });
  const ctx = { db, sessionId: "parallel-owner", cwd: process.cwd(), childMode: "print",
    project: { dbPath: testScratchPath("parallel-compat.db") }, pi: { sendMessage() {} } };
  try {
    const result = await handler({ tasks: [{ agent: "worker", task: "inspect", count: 2 }, { agent: "worker", task: "check" }], concurrency: 1 }, ctx);
    expect(result.details.runs).toHaveLength(3);
    expect(new Set(result.details.runs.map((run: { id: string }) => run.id)).size).toBe(3);
    expect(result.details.runs.map((run: { status: string }) => run.status)).toEqual(["running", "running", "running"]);
    expect(childIndexes).toEqual(["0", "1", "2"]);
  } finally {
    finish({ exitCode: 0, result: "done" });
    await teardownAllAsync({ graceMs: 0 });
    db.close();
  }
});
