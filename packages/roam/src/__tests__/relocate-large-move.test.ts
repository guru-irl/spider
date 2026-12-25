import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as processLocks from "@spider/herdr/sessions/registry";
import * as sessionFile from "../session-file";
import { createHomeSupervisor } from "../relocate/supervisor";
import { foldName } from "../relocate/logical-path";
import { arrivalNotes, contextRelocateFixture, destination, id } from "./fixtures/stopped-relocate";
import { deferred } from "./relocate-fakes";

it.each([false, true])("fixture overlap is permitted only when requested (enabled=%s)", async enabled => {
  const f = await contextRelocateFixture({ overlapBoxCalls: enabled });
  const nested = f.onBox(() => f.onBox(async () => "done"));
  if (enabled) await expect(nested).resolves.toBe("done");
  else await expect(nested).rejects.toThrow("box calls overlap");
});

it.each([
  { action: "chunk", fileMs: 30_000, wait: 6_000, succeeds: true },
  { action: "manifest", fileMs: 30_000, wait: 6_000, succeeds: false },
  { action: "chunk", fileMs: 5_000, wait: 5_000, succeeds: false },
] as const)("bounds the folder wait for $action with fileMs=$fileMs", async ({ action, fileMs, wait, succeeds }) => {
  const f = await contextRelocateFixture();
  f.config.limits.fileMs = fileMs;
  const root = join(f.box.root, "roam", "move-folder-locks");
  const key = `${destination}\0${foldName(f.arrival)}`;
  const enter = deferred(), release = deferred(), queued = deferred();
  const lock = processLocks.withProcessLock;
  let now = Date.now(), intercepted = false;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(processLocks, "withProcessLock").mockImplementation((r, k, run, options) => {
    const result = lock(r, k, run, options);
    if (r === root && k === key && intercepted) queued.resolve();
    return result;
  });
  f.hooks(async (input, run) => {
    if (input.kind !== "artifact" || !input.move || input.move.storeKey ||
        (input.input as { action: string }).action !== action || intercepted) return run();
    const holding = lock(root, key, async () => { enter.resolve(); await release.promise; });
    try {
      await enter.promise;
      intercepted = true;
      const chunk = run();
      await queued.promise;
      now += wait;
      release.resolve();
      return await chunk;
    } finally { release.resolve(); await holding; }
  });
  const result = await f.relocate();
  expect(intercepted).toBe(true);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: succeeds });
  if (succeeds) expect(arrivalNotes(f.boxTranscript)).toHaveLength(1);
});

it.each([false, true])("supervisor finalizes a slow pending arrival (stopped=%s)", async stopped => {
  const f = await contextRelocateFixture({ stopped });
  f.faultAtCommit("after");
  const result = await f.relocate();
  if (result.ok || !result.home || result.home.state === "moving") throw new Error("Expected a committed arrival");
  expect(await f.runtime.adapters.ports.publishHome(result.home, destination)).toMatchObject({ ok: true });
  const finish = sessionFile.finalizeArrivalNote;
  let slow = false;
  vi.spyOn(sessionFile, "finalizeArrivalNote").mockImplementation(async (input, ports) => {
    slow = true;
    f.advance(f.config.limits.readyMs + 1);
    return finish(input, ports);
  });
  await f.onBox(async () => {
    const supervisor = createHomeSupervisor(f.target.adapters.supervisor, () => {});
    try { await supervisor.tick(); } finally { await supervisor.stop(); }
  });
  expect(slow).toBe(true);
  expect(arrivalNotes(f.boxTranscript)).toMatchObject([{ details: { sessionId: id } }]);
  expect(f.launches).toEqual(stopped ? [] : [destination]);
});

it("moves more than eight chunks after one stored chunk loses its reply", async () => {
  const f = await contextRelocateFixture({ overlapBoxCalls: true });
  f.config.limits.chunkBytes = 4096;
  f.config.limits.retryDelaysMs = [1];
  const text = "x".repeat(16 * f.config.limits.chunkBytes);
  const entry = JSON.stringify({ type: "message", id: "long-entry", parentId: "entry", timestamp: "2020-01-01T00:00:00Z",
    message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
  writeFileSync(f.file, readFileSync(f.file, "utf8") + entry);
  let lost = false, active = 0, peak = 0;
  const indexes: number[] = [];
  f.hooks(async (input, run) => {
    if (input.kind !== "artifact" || !input.move || input.move.storeKey ||
        (input.input as { action: string }).action !== "chunk") return run();
    indexes.push((input.input as { index: number }).index); active++; peak = Math.max(peak, active);
    try {
      const result = await run();
      if (!lost && (input.input as { index: number }).index === 3) { lost = true; throw new Error("connection lost"); }
      return result;
    } finally { active--; }
  });
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: true, value: { home: { machineId: destination } } });
  expect(lost).toBe(true);
  expect(indexes.length).toBeGreaterThan(8);
  expect(indexes.filter(index => index === 3)).toHaveLength(2);
  expect(peak).toBeGreaterThan(1);
  expect(readFileSync(f.boxTranscript, "utf8")).toContain(entry.trim());
  expect(arrivalNotes(f.boxTranscript)).toMatchObject([{ details: { sessionId: id } }]);
});
