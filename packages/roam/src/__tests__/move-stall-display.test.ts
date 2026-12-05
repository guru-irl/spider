import { contextRelocateFixture, id } from "./fixtures/stopped-relocate";
import { expect, it } from "vitest";
import { isMoveProgress } from "../../../herdr/assets/shared/feed.js";
import { createSessionOperations } from "../relocate/session-operations";
import { deferred } from "./relocate-fakes";

function isTranscript(input: { kind: string; input?: unknown }): boolean {
  return input.kind === "artifact" && (input.input as { operation: { args: { kind: string } } }).operation.args.kind === "session";
}

it("shows the commit-home step waiting for the hub sync slot, then clears the wait", async () => {
  const f = await contextRelocateFixture();
  const entered = deferred(), release = deferred(), queued = deferred();
  const original = f.runtime.sync.syncGlobal;
  let holder: Promise<void> | undefined;
  let held = false;
  f.runtime.sync.syncGlobal = peer => {
    const result = original(peer);
    if (held) queued.resolve();
    return result;
  };
  f.hooks(async (input, run) => {
    const result = input.kind === "install" ? await run() : undefined;
    if (input.kind === "install") {
      holder = original(f.config.peers[0]);
      await Promise.race([holder, entered.promise]);
      return result;
    }
    if (input.kind === "data" && holder && !held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return run();
  });
  const move = f.relocate();
  try {
    expect(await Promise.race([queued.promise.then(() => "queued"), move])).toBe("queued");
    const rows = f.runtime.operations.moveProgress();
    expect(rows).toMatchObject([{ state: "active", step: "commit-home", reasonCode: "waiting-sync" }]);
    expect(rows.every(isMoveProgress)).toBe(true);
    release.resolve();
    expect(await move).toMatchObject({ ok: true, value: { disposition: "relocated" } });
    expect(f.runtime.operations.moveProgress()[0]).not.toHaveProperty("reasonCode");
  } finally { release.resolve(); await Promise.allSettled([move, holder]); }
});

it("shows a stalled active step without treating heartbeats as progress", async () => {
  const f = await contextRelocateFixture();
  const began = f.now();
  const ops = createSessionOperations({ clock: f.runtime.options.clock, monotonicNow: () => f.now() - began });
  const entered = deferred(), release = deferred();
  const move = ops.relocate({ sessionId: id, destinationMachine: f.config.peers[0].machineId }, async (_mark, publish) => {
    publish({ kind: "step", step: "stop-source", startedAt: f.now() });
    entered.resolve();
    await release.promise;
    return { ok: false, step: "stop-source", home: null, moveId: null,
      refusal: { code: "stop-check-failed", message: "Could not verify Stop.", nextStep: "Check the source." } };
  }, async () => null);
  try {
    await entered.promise;
    f.advance(4_000);
    expect(ops.moveProgress()[0].reasonCode).toBeUndefined();
    f.advance(5 * 60_000 - 4_000);
    expect(ops.moveProgress()).toMatchObject([{ state: "active", step: "stop-source", reasonCode: "stalled", elapsedMs: 300_000 }]);
  } finally { release.resolve(); await move; }
});

it("clears a refused attempt and starts a retry of the same move at zero", async () => {
  const f = await contextRelocateFixture();
  f.hooks((input, run) => isTranscript(input)
    ? Promise.resolve({ ok: true, value: { version: 1, wire: { code: 1, reason: "Synthetic transfer failure" } } }) : run());
  const first = await f.relocate();
  if (first.ok) throw new Error("Expected a refused move");
  expect(f.runtime.operations.moveProgress()).toEqual([]);
  f.advance(60_000);
  const entered = deferred(), release = deferred();
  f.hooks(async (input, run) => {
    if (isTranscript(input)) { entered.resolve(); await release.promise; }
    return run();
  });
  const retryAt = f.now();
  const retry = f.relocate();
  try {
    expect(await Promise.race([entered.promise.then(() => "entered"), retry])).toBe("entered");
    expect(f.runtime.operations.moveProgress()).toMatchObject([{ moveId: first.moveId, state: "active", startedAt: retryAt }]);
  } finally { release.resolve(); await retry; }
});
