import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { acquireTransferLease } from "../staging";
import { main } from "../cli";
import { serveV0Control } from "../relocate/service";
import type { RelocateId } from "../relocate/types";
import { deferred } from "./relocate-fakes";

function isTranscript(input: { kind: string; input?: unknown }): boolean {
  return input.kind === "artifact" && (input.input as { operation: { args: { kind: string } } }).operation.args.kind === "session";
}

const failedArtifact = { ok: true, value: { version: 1, wire: { code: 1, reason: "Synthetic transfer failure" } } };
const invokeSettle = async (operationId: string) => {
  const io = { out: vi.fn<(text: string) => void>(), err: vi.fn<(text: string) => void>() };
  const code = await main(["roam", "settle", operationId, "--json"], io);
  return { code, body: JSON.parse(io.out.mock.calls[0]?.[0] ?? "null") as unknown };
};

it("closes each failed transcript push, even when a retry reuses the move ID", async () => {
  const f = await contextRelocateFixture();
  let pushes = 0;
  f.hooks(async (input, run) => {
    if (!isTranscript(input)) return run();
    ++pushes;
    return failedArtifact;
  });
  const first = await f.relocate();
  const journal = f.runtime.options.journal;
  const firstState = !first.ok && first.moveId && journal.lookupOperation!(first.moveId)?.state;
  const second = await f.relocate();
  expect(pushes).toBe(2);
  expect(first).toMatchObject({ ok: false, step: "push-destination", moveId: expect.any(String), refusal: { code: "transfer-failed" } });
  if (first.ok || !first.moveId || second.ok) throw new Error("Expected two refused pushes");
  expect(second).toMatchObject({ moveId: first.moveId, step: "push-destination", refusal: { code: "transfer-failed" } });
  expect(firstState).toBe("done");
  expect(journal.lookupOperation!(first.moveId)?.state).toBe("done");
  expect(journal.read(first.moveId).at(-1)).toMatchObject({ action: "done", result: { refusal: { code: "transfer-failed" } } });
});

it("records refusal when an already checkpointed move cannot mark its home", async () => {
  const f = await contextRelocateFixture();
  await f.runtime.homes.initialize(id, mac);
  const compare = f.runtime.homes.compareAndSwap;
  f.runtime.homes.compareAndSwap = async (home, next) => {
    if (next.state !== "moving") return compare(home, next);
    // The failed caller cannot prove whether the CAS took effect or who won.
    await compare(home, next);
    throw new Error("Home reply lost");
  };
  const result = await f.relocate();
  expect(result).toMatchObject({ ok: false, step: "mark-moving", home: { state: "moving" } });
  if (result.ok || !result.moveId) throw new Error("Expected a checkpointed refusal");
  expect(f.runtime.options.journal.lookupOperation!(result.moveId)?.state).toBe("done");
});

it.each(["relocated", "undone"] as const)("records a stopped %s result if the first done write fails", async disposition => {
  const f = await contextRelocateFixture({ stopped: true });
  if (disposition === "undone") {
    f.faultAtCommit("before");
    expect(await f.relocate()).toMatchObject({ ok: false, home: { state: "moving" } });
  }
  const journal = f.runtime.options.journal, record = journal.record;
  let unavailable = true;
  journal.record = (operationId, action, result) => {
    if (action === "done" && result.result && unavailable) {
      unavailable = false;
      throw new Error("Done write interrupted before commit");
    }
    record(operationId, action, result);
  };
  await f.relocate(disposition === "undone" ? mac : destination);
  const home = await f.runtime.homes.read(id);
  expect(home).toMatchObject({ state: "stopped", machineId: disposition === "undone" ? mac : destination, moveId: expect.any(String) });
  expect(unavailable).toBe(false);
  expect(journal.lookupOperation!(home!.moveId!)?.state).toBe("done");
  expect(journal.read(home!.moveId!).at(-1)).toEqual({ action: "done", result: { result: { moveId: home!.moveId, home, disposition } } });
  expect(f.launches).toEqual([]);
});

it("settles a stale transfer without transport, launch, or a home write", async () => {
  const f = await contextRelocateFixture();
  f.hooks(async (input, run) => isTranscript(input) ? failedArtifact : run());
  const move = await f.relocate();
  if (move.ok || !move.moveId) throw new Error("Expected a failed transcript push");
  const transfer = `${move.moveId}-push-session`, journal = f.runtime.options.journal;
  expect(journal.read(transfer).at(-1)?.action).toBe("layout");
  const socket = await serveV0Control(f.hub.root, f.runtime.services);
  f.onClose(() => socket.close());
  const home = await f.runtime.homes.read(id), count = f.calls.length;
  const settled = await invokeSettle(transfer);
  expect(f.calls).toHaveLength(count);
  expect(f.launches).toEqual([]);
  expect(await f.runtime.homes.read(id)).toEqual(home);
  expect(settled).toMatchObject({ code: 0, body: { operationId: transfer, state: "abandoned", kind: "artifact-transfer", lastAction: "layout" } });
  expect(journal.lookupOperation!(transfer)?.state).toBe("done");
  const actions = journal.read(transfer);
  expect(await invokeSettle(transfer)).toEqual(settled);
  expect(journal.read(transfer)).toEqual(actions);
});

it("settles an interrupted move without changing home or allowing it to resume", async () => {
  const f = await contextRelocateFixture();
  const moveId = "v0-c09398bc-2a56-43df-a6ff-b7943d41db77" as RelocateId;
  const plan = await f.prepare(moveId);
  await f.moveJournal.save({ version: 1, plan, completed: ["check"], captured: null, installed: null, terminal: null,
    result: null, destinationCuts: [] });
  const home = { ...plan.source, state: "moving" as const, epoch: plan.source.epoch + 1, moveId, destination, updatedAt: plan.startedAt };
  expect(await f.runtime.homes.compareAndSwap(plan.source, home)).toMatchObject({ kind: "applied" });
  const socket = await serveV0Control(f.hub.root, f.runtime.services);
  f.onClose(() => socket.close());
  const count = f.calls.length;
  expect(await invokeSettle(moveId)).toMatchObject({ code: 0, body: { operationId: moveId, state: "abandoned", kind: "relocate-v0", lastStep: "check" } });
  expect(await f.relocate()).toMatchObject({ ok: false });
  expect(f.calls).toHaveLength(count);
  expect(f.launches).toEqual([]);
  expect(await f.runtime.homes.read(id)).toEqual(home);
});

it("refuses to settle a transfer with a live lease even when no move is running", async () => {
  const f = await contextRelocateFixture();
  const operationId = "send-live-batch", journal = f.runtime.options.journal;
  journal.begin({ id: operationId, kind: "artifact-transfer", expectedEpoch: null, machineId: destination, args: {} });
  const socket = await serveV0Control(f.hub.root, f.runtime.services);
  f.onClose(() => socket.close());
  const release = acquireTransferLease(join(f.hub.root, "roam", "staging"), destination, f.config.limits.peerConcurrency);
  if (!release) throw new Error("Expected a free transfer lease");
  try {
    expect(await invokeSettle(operationId)).toMatchObject({ code: 1, body: { state: "active" } });
    expect(journal.lookupOperation!(operationId)?.state).toBe("pending");
  } finally { release(); }
  expect(await invokeSettle(operationId)).toMatchObject({ code: 0, body: { state: "abandoned" } });
});

it("refuses to settle a transitively owned move and its in-flight transfer", async () => {
  const f = await contextRelocateFixture();
  const entered = deferred(), release = deferred();
  let transfer: string | undefined;
  f.hooks(async (input, run) => {
    if (!isTranscript(input)) return run();
    transfer = ("input" in input ? input.input as { operation: { id: string } } : undefined)?.operation.id;
    entered.resolve();
    await release.promise;
    return failedArtifact;
  });
  const socket = await serveV0Control(f.hub.root, f.runtime.services);
  f.onClose(() => socket.close());
  const running = f.relocate();
  try {
    expect(await Promise.race([entered.promise.then(() => "in flight"), running])).toBe("in flight");
    const home = await f.runtime.homes.read(id);
    if (!transfer || !home?.moveId) throw new Error("Expected an active move and transfer");
    expect(await invokeSettle(home.moveId)).toMatchObject({ code: 1, body: { state: "active" } });
    expect(await invokeSettle(transfer)).toMatchObject({ code: 1, body: { state: "active" } });
    expect(f.runtime.options.journal.lookupOperation!(transfer)?.state).toBe("pending");
    expect(await f.runtime.homes.read(id)).toEqual(home);
    expect(f.launches).toEqual([]);
  } finally { release.resolve(); await running; }
});
