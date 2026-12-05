import { contextRelocateFixture, destination, id } from "./fixtures/stopped-relocate";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { main } from "../cli";
import { runV0Control } from "../relocate/cli";
import { requestV0Services, serveV0Control } from "../relocate/service";
import { deferred } from "./relocate-fakes";

function isTranscript(input: { kind: string; input?: unknown }): boolean {
  return input.kind === "artifact" && (input.input as { operation: { args: { kind: string } } }).operation.args.kind === "session";
}

it("reports a running move at the client deadline and the hub completes after disconnect", async () => {
  const f = await contextRelocateFixture();
  const entered = deferred(), release = deferred(), completed = deferred();
  f.hooks(async (input, run) => {
    if (isTranscript(input)) { entered.resolve(); await release.promise; }
    return run();
  });
  const socket = await serveV0Control(f.hub.root, { ...f.runtime.services, async relocate(...args) {
    try { return await f.runtime.services.relocate(...args); }
    finally { completed.resolve(); }
  } });
  f.onClose(() => socket.close());
  // Drive the actual socket deadline, not the wall clock or a guessed delay.
  const setTimeout = Socket.prototype.setTimeout;
  let expire: (() => void) | undefined;
  const timer = vi.spyOn(Socket.prototype, "setTimeout").mockImplementation(function (this: Socket, ms, callback) {
    if (this.connecting && ms === 30 * 60_000 && callback && !expire) { expire = callback; return this; }
    return setTimeout.call(this, ms, callback);
  });
  f.onClose(() => { timer.mockRestore(); });
  const io = { out: vi.fn<(text: string) => void>(), err: vi.fn<(text: string) => void>(), confirmation: async () => null };
  const cli = runV0Control({ kind: "relocate", session: id, machine: destination }, f.config, [{ id, name: null }], requestV0Services(f.hub.root), io, { json: true });
  try {
    expect(await Promise.race([entered.promise.then(() => "in flight"), cli])).toBe("in flight");
    const home = await f.runtime.homes.read(id);
    expect(home).toMatchObject({ state: "moving", moveId: expect.any(String) });
    if (!expire) throw new Error("The caller did not arm its deadline");
    expire();
    expect(await cli).toBe(4);
    const response = JSON.parse(io.out.mock.calls[0][0]);
    expect(response).toMatchObject({ state: "running", moveId: home!.moveId, followCommand: expect.stringMatching(/^spider roam move-status /) });
    const status = { out: vi.fn<(text: string) => void>(), err: vi.fn<(text: string) => void>() };
    const follow = response.followCommand.split(" ").slice(1);
    expect(await main([...follow, "--json"], status)).toBe(0);
    expect(JSON.parse(status.out.mock.calls[0][0])).toMatchObject({ state: "running", moveId: home!.moveId });
    release.resolve();
    await completed.promise;
    expect(await f.runtime.homes.read(id)).toMatchObject({ state: "running", machineId: destination, moveId: home!.moveId });
    expect(f.launches).toEqual([destination]);
    status.out.mockClear();
    expect(await main([...follow, "--json"], status)).toBe(0);
    expect(JSON.parse(status.out.mock.calls[0][0])).toMatchObject({ state: "settled", moveId: home!.moveId, outcome: "relocated" });
  } finally { release.resolve(); await cli; await socket.close(); }
});

it("falls back to legacy relocation if the hub does not support tracking", async () => {
  const f = await contextRelocateFixture();
  const relocate = vi.fn(async () => ({ ok: false as const, home: null, moveId: null, step: "check" as const,
    refusal: { code: "home-unavailable" as const, message: "No home.", nextStep: "Check status." } }));
  const socket = await serveV0Control(f.hub.root, { ...f.runtime.services, relocate, moveProgressForRequest: undefined });
  f.onClose(() => socket.close());
  const io = { out: vi.fn(), err: vi.fn(), confirmation: async () => null };
  const code = await runV0Control({ kind: "relocate", session: id, machine: destination }, f.config,
    [{ id, name: null }], requestV0Services(f.hub.root), io);
  expect(code).toBe(1);
  expect(relocate).toHaveBeenCalledExactlyOnceWith({ sessionId: id, destinationMachine: destination });
  expect(io.err).toHaveBeenCalledWith("No home.\nCheck status.\n");
});
