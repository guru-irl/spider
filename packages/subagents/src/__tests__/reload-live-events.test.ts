import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { openDbAt } from "@spider/db-core";
import type { ExitInfo } from "../child-registry";
import { RunStore } from "../run-store";
import { RunEventTailer } from "../event-tailer";
import { testScratchPath } from "./helpers/testutil";

const teardown: Array<() => void> = [];
afterEach(() => {
  for (const close of teardown.splice(0).reverse()) close();
  vi.restoreAllMocks();
  vi.resetModules();
});
function runDb() {
  const path = testScratchPath(`reload-live-events/${randomUUID()}/project.db`);
  const db = openDbAt(path, "project");
  teardown.push(() => db.close());
  return { path, db, store: new RunStore(db) };
}

it("uses the latest live-event filter from a callback held by a running child", async () => {
  const { db, path, store } = runDb();
  const first = await import("../live-events");
  const { Runner } = await import("../runner");
  const tailer = new RunEventTailer(db);
  teardown.push(() => tailer.stop());
  let report!: (event: Record<string, unknown>) => void;
  const runner = new Runner(db, "owner", testScratchPath("cwd"), {
    store, tailer, dbPath: path, scratchRoot: testScratchPath("reload-singletons"),
    spawn: spec => {
      report = spec.onRpcEvent!;
      return { wait: () => new Promise<ExitInfo>(() => {}), kill() {}, detach() {} };
    },
  });
  teardown.push((await import("../coordinators")).teardownAll);
  const run = runner.runAsync({ agent: "worker", task: "fixture task", context: "fresh" });
  const seen: string[] = [];
  teardown.push(first.subscribeLiveRunEvents(run.id, event => seen.push(event.type)));
  report({ type: "agent_start" });
  const oldIncludes = first.LIVE_EVENT_TYPES.includes.bind(first.LIVE_EVENT_TYPES);
  vi.spyOn(first.LIVE_EVENT_TYPES, "includes").mockImplementation(type => type !== "message_end" && oldIncludes(type));

  vi.resetModules();
  const next = await import("../live-events");
  expect(next.liveRunWorking(run.id)).toBe(true);
  const after: string[] = [];
  teardown.push(next.subscribeLiveRunEvents(run.id, event => after.push(event.type)));
  report({ type: "message_end" });
  report({ type: "agent_end" });

  expect(seen).toEqual(["agent_start", "message_end", "agent_end"]);
  expect(after).toEqual(["message_end", "agent_end"]);
  expect(next.liveRunWorking(run.id)).toBe(false);
});
