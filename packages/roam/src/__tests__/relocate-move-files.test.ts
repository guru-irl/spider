import { contextRelocateFixture, destination, id, mac } from "./fixtures/stopped-relocate";
import { createConnection } from "node:net";
import * as fs from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDbReadOnly } from "@spider/db-core";
import { stageArtifact, transferArtifact } from "../artifacts";
import { openOutgoingStaging, openStaging, readPrivate, sourceChunk } from "../staging";
import { createRelocateJournal, sessionArtifactForMove } from "../relocate/journal";
import { relocate } from "../relocate/relocate";
import { v0SocketPath } from "../relocate/control-socket";
import { requestV0Services, serveV0Control } from "../relocate/service";
import { createV0ArtifactTransport } from "../relocate/remote";

it("replays a saved move and a public repeat after staged bytes are removed", async () => {
  const f = await contextRelocateFixture();
  const first = await f.relocate();
  if (!first.ok || !first.value.moveId) throw new Error("Expected a completed move");
  const moveId = first.value.moveId, root = join(f.hub.root, "roam", "staging");
  const store = openOutgoingStaging(root, f.config.limits);
  try { store.remove(sessionArtifactForMove(moveId)); } finally { store.close(); }
  const journal = createRelocateJournal(f.runtime.options.journal, mac);
  const checkpoint = await journal.load(moveId);
  expect(checkpoint?.result).toEqual(first.value);
  const before = f.calls.length;
  await journal.save(checkpoint!);
  expect(await journal.load(moveId)).toEqual(checkpoint);
  expect(await f.relocate()).toMatchObject({ ok: true, value: { moveId, disposition: "already-home", home: first.value.home } });
  expect(f.calls.slice(before).some(call => ["capture", "stage-transcript"].includes(call.input.kind))).toBe(false);
});

it("removes only this move's hub files after returning its recorded result", async () => {
  const f = await contextRelocateFixture(), root = join(f.hub.root, "roam", "staging");
  const other = await stageArtifact(f.file, "session", f.config.limits, { root, artifactId: "another-move" });
  let stagedBeforeReply = false, doneBeforeReply = false;
  const server = await serveV0Control(f.hub.root, { ...f.runtime.services, async relocate(request) {
    const result = await f.runtime.services.relocate(request);
    if (result.ok && result.value.moveId) {
      stagedBeforeReply = existsSync(join(root, "outgoing", sessionArtifactForMove(result.value.moveId)));
      doneBeforeReply = f.runtime.options.journal.lookupOperation!(result.value.moveId)?.state === "done";
    }
    return result;
  } });
  f.onClose(() => server.close());
  const result = await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination });
  if (!result.ok || !result.value.moveId) throw new Error(`Expected a completed move: ${JSON.stringify(result)}`);
  await server.close();
  expect({ stagedBeforeReply, doneBeforeReply }).toEqual({ stagedBeforeReply: true, doneBeforeReply: true });
  const pool = openOutgoingStaging(root, f.config.limits);
  try {
    expect(pool.inspect(sessionArtifactForMove(result.value.moveId)).current).toBeNull();
    expect(pool.inspect(other.id).current).toEqual(other);
  } finally { pool.close(); }
  expect(existsSync(join(root, "outgoing", other.id))).toBe(true);
  const quota = openDbReadOnly(join(root, "outgoing", "quota.db"))!;
  try {
    expect(quota.prepare("SELECT count(*) AS count FROM outgoing_allocations WHERE artifact=?").get(sessionArtifactForMove(result.value.moveId))).toEqual({ count: 0 });
    expect((quota.prepare("SELECT count(*) AS count FROM outgoing_allocations WHERE artifact=?").get(other.id) as { count: number }).count).toBeGreaterThan(0);
  } finally { quota.close(); }
  const journal = createRelocateJournal(f.runtime.options.journal, mac), saved = await journal.load(result.value.moveId);
  if (!saved?.captured || !("sourceCuts" in saved.captured)) throw new Error("Expected a captured context move");
  const before = f.calls.length;
  await journal.save(saved);
  expect(await relocate({ sessionId: id, destinationMachine: destination }, { ...f.runtime.adapters.ports, journal,
    async pullSource() { throw new Error("Completed replay must not pull"); },
    async pushDestination() { throw new Error("Completed replay must not push"); },
  })).toMatchObject({ ok: true, value: { moveId: result.value.moveId, disposition: "already-home" } });
  const transport = createV0ArtifactTransport({ ...f.runtime.options.transport,
    async resolve() { throw new Error("Replay must not reconnect"); },
    async exec() { throw new Error("Replay must not transfer"); },
  }, mac);
  expect(await transferArtifact(f.config.peers[0], saved.captured.transcriptArtifact, {
    root, limits: f.config.limits, journal: f.runtime.options.journal, transport,
    operationId: `${result.value.moveId}-push-session`, movePriority: true,
  })).toMatchObject({ code: 0, reason: "complete" });
  const repeatServer = await serveV0Control(f.hub.root, f.runtime.services);
  f.onClose(() => repeatServer.close());
  expect(await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination }))
    .toMatchObject({ ok: true, value: { moveId: result.value.moveId, disposition: "already-home" } });
  expect(f.calls.slice(before).some(call => ["capture", "stage-transcript"].includes(call.input.kind))).toBe(false);
});

it("removes the hub's incoming and outgoing files and their quota on return", async () => {
  const f = await contextRelocateFixture(), root = join(f.hub.root, "roam", "staging");
  f.hooks(async (input, run) => {
    const reply = await run() as { ok: boolean; value?: Record<string, unknown> };
    if (input.kind !== "hello" || !reply.ok || !reply.value) return reply;
    const { preparedTail: _tail, startupRows: _rows, startupRowPages: _pages, ...value } = reply.value;
    return { ...reply, value };
  });
  const first = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => first.close());
  const departure = await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination });
  if (!departure.ok || !departure.value.moveId) throw new Error(`Expected a completed departure: ${JSON.stringify(departure)}`);
  await first.close();
  const boxRoot = join(f.box.root, "roam", "staging");
  expect(existsSync(join(boxRoot, "incoming", mac, "artifacts", sessionArtifactForMove(departure.value.moveId)))).toBe(true);
  expect(existsSync(join(boxRoot, "outgoing", departure.value.moveId))).toBe(true);
  const other = await stageArtifact(f.file, "session", f.config.limits, { root, artifactId: "another-return" });
  for (const peer of [destination, mac]) {
    const store = openStaging(root, peer, f.config.limits);
    try {
      store.declare(other, "another-return-operation");
      for (const chunk of other.chunks) store.receive(other, chunk.index, readPrivate(sourceChunk(root, other.id, chunk.index, chunk.sha256), chunk.rawLength));
      store.assemble(other);
    } finally { store.close(); }
  }
  let incomingBeforeReply: string[] = [], preparedBeforeReply = false;
  const second = await serveV0Control(f.hub.root, { ...f.runtime.services, async relocate(request) {
    const result = await f.runtime.services.relocate(request);
    if (result.ok && result.value.moveId) {
      const artifact = sessionArtifactForMove(result.value.moveId);
      preparedBeforeReply = existsSync(join(root, "outgoing", result.value.moveId));
      incomingBeforeReply = [join(root, "incoming", destination, "artifacts", artifact),
        join(root, "incoming", destination, "artifacts", `tail-${artifact}`), join(root, "incoming", mac, "artifacts", artifact)]
        .filter(path => existsSync(path));
    }
    return result;
  } });
  f.onClose(() => second.close());
  const result = await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: mac });
  if (!result.ok || !result.value.moveId) throw new Error(`Expected a completed return: ${JSON.stringify(result)}`);
  expect(incomingBeforeReply.length).toBe(2);
  expect(preparedBeforeReply).toBe(true);
  await second.close();
  for (const path of incomingBeforeReply) expect(existsSync(path)).toBe(false);
  const artifact = sessionArtifactForMove(result.value.moveId);
  for (const peer of [destination, mac]) {
    const file = join(root, "incoming", peer, "quota.db");
    if (!existsSync(file)) continue;
    const db = openDbReadOnly(file)!;
    try {
      expect(db.prepare("SELECT count(*) AS count FROM staging_allocations WHERE artifact IN (?, ?)").get(artifact, `tail-${artifact}`)).toEqual({ count: 0 });
      expect((db.prepare("SELECT count(*) AS count FROM staging_allocations WHERE artifact=?").get(other.id) as { count: number }).count).toBeGreaterThan(0);
      expect(existsSync(join(root, "incoming", peer, "artifacts", other.id))).toBe(true);
    } finally { db.close(); }
  }
  expect(existsSync(join(root, "outgoing", artifact))).toBe(false);
  expect(existsSync(join(root, "outgoing", result.value.moveId))).toBe(false);
  expect(existsSync(join(boxRoot, "outgoing", artifact))).toBe(true);
  expect(f.calls.some(call => call.input.kind === "data" && call.input.operation.kind === "release-export" &&
    [artifact, result.value.moveId, sessionArtifactForMove(departure.value.moveId!)].includes(String(call.input.operation.args.exportId)))).toBe(false);
  const quota = openDbReadOnly(join(root, "outgoing", "quota.db"))!;
  try { expect(quota.prepare("SELECT count(*) AS count FROM outgoing_allocations WHERE artifact=?").get(result.value.moveId)).toEqual({ count: 0 }); }
  finally { quota.close(); }
  const journal = createRelocateJournal(f.runtime.options.journal, mac), saved = await journal.load(result.value.moveId);
  expect(saved?.result).toMatchObject({ moveId: result.value.moveId, disposition: "relocated" });
  await journal.save(saved!);
  const before = f.calls.length;
  const repeatServer = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => repeatServer.close());
  expect(await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: mac }))
    .toMatchObject({ ok: true, value: { moveId: result.value.moveId, disposition: "already-home" } });
  expect(f.calls.slice(before).some(call => ["capture", "stage-transcript"].includes(call.input.kind))).toBe(false);
});

it("removes a prepared return delta used by the completed running move", async () => {
  const f = await contextRelocateFixture({ siblingAgent: true }), root = join(f.hub.root, "roam", "staging");
  const first = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => first.close());
  expect(await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination })).toMatchObject({ ok: true });
  await first.close();
  let deltaBeforeReply = "";
  const second = await serveV0Control(f.hub.root, { ...f.runtime.services, async relocate(request) {
    const result = await f.runtime.services.relocate(request);
    if (result.ok && result.value.moveId) {
      deltaBeforeReply = join(root, "incoming", destination, "artifacts", `tail-${sessionArtifactForMove(result.value.moveId)}`);
      expect(existsSync(deltaBeforeReply)).toBe(true);
    }
    return result;
  } });
  f.onClose(() => second.close());
  const result = await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: mac });
  expect(result).toMatchObject({ ok: true, value: { home: { state: "running", machineId: mac } } });
  await second.close();
  expect(deltaBeforeReply).not.toBe("");
  expect(existsSync(deltaBeforeReply)).toBe(false);
});

it("keeps staged files when a relocation ends at a stopped home", async () => {
  const f = await contextRelocateFixture({ stopped: true }), root = join(f.hub.root, "roam", "staging");
  const server = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => server.close());
  const result = await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination });
  if (!result.ok || !result.value.moveId) throw new Error(`Expected a stopped move: ${JSON.stringify(result)}`);
  expect(result.value.home.state).toBe("stopped");
  await server.close();
  expect(existsSync(join(root, "outgoing", sessionArtifactForMove(result.value.moveId)))).toBe(true);
});

it("logs a removal failure once without changing the saved success", async () => {
  const f = await contextRelocateFixture(), root = join(f.hub.root, "roam", "staging");
  const remove = fs.rmSync, log = vi.spyOn(console, "error").mockImplementation(() => {});
  const fault = vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (typeof path === "string" && path.startsWith(join(root, "outgoing", "session-"))) throw new Error("Fixture removal failed");
    return remove(path, options);
  });
  try {
    const server = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => server.close());
    const result = await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination });
    if (!result.ok || !result.value.moveId) throw new Error(`Expected a completed move: ${JSON.stringify(result)}`);
    await server.close();
    expect(result).toMatchObject({ ok: true, value: { disposition: "relocated", home: { state: "running" } } });
    expect(f.runtime.options.journal.lookupOperation!(result.value.moveId)?.state).toBe("done");
    expect(existsSync(join(root, "outgoing", sessionArtifactForMove(result.value.moveId)))).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
  } finally { fault.mockRestore(); log.mockRestore(); }
});

it.each(["refused", "unknown"] as const)("keeps files after an %s install and a subsequent undo", async mode => {
  const f = await contextRelocateFixture(), root = join(f.hub.root, "roam", "staging");
  f.hooks(async (input, run) => {
    if (input.kind !== "install") return run();
    if (mode === "unknown") { await run(); throw new Error("Reply lost"); }
    return { ok: false, refusal: { code: "install-failed", message: "Fixture refusal.", nextStep: "Retry." } };
  });
  const server = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => server.close());
  const client = requestV0Services(f.hub.root);
  const failed = await client.relocate({ sessionId: id, destinationMachine: destination });
  if (failed.ok || !failed.moveId) throw new Error("Expected an incomplete move");
  const artifact = join(root, "outgoing", sessionArtifactForMove(failed.moveId));
  expect(existsSync(artifact)).toBe(true);
  f.hooks(undefined);
  expect(await client.relocate({ sessionId: id, destinationMachine: mac })).toMatchObject({ ok: true, value: { disposition: "undone" } });
  await server.close();
  expect(existsSync(artifact)).toBe(true);
});

it("keeps earlier files when a move resumes after a lost transfer checkpoint", async () => {
  const f = await contextRelocateFixture(), root = join(f.hub.root, "roam", "staging");
  const journal = f.runtime.options.journal, record = journal.record.bind(journal);
  let interrupt = true;
  const fault = vi.spyOn(journal, "record").mockImplementation((moveId, action, data) => {
    const checkpoint = data.checkpoint as { completed?: string[] } | undefined;
    if (interrupt && action === "relocate-checkpoint" && checkpoint?.completed?.at(-1) === "push-destination") {
      interrupt = false; throw new Error("Lost transfer checkpoint");
    }
    return record(moveId, action, data);
  });
  try {
    const server = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => server.close());
    const client = requestV0Services(f.hub.root);
    const failed = await client.relocate({ sessionId: id, destinationMachine: destination });
    if (failed.ok || !failed.moveId) throw new Error("Expected an interrupted move");
    expect(interrupt).toBe(false);
    const path = join(root, "outgoing", sessionArtifactForMove(failed.moveId));
    expect(existsSync(path)).toBe(true);
    expect(await client.relocate({ sessionId: id, destinationMachine: destination })).toMatchObject({
      ok: true, value: { moveId: failed.moveId, disposition: "relocated" },
    });
    await server.close();
    expect(existsSync(path)).toBe(true);
  } finally { fault.mockRestore(); }
});

it("keeps staged bytes while destination confirmation is pending", async () => {
  const f = await contextRelocateFixture(), root = join(f.hub.root, "roam", "staging");
  let entered!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  f.hooks(async (input, run) => {
    if (input.kind !== "confirm") return run();
    entered();
    return { ok: false, refusal: { code: "start-pending", message: "Confirmation pending.", nextStep: "Retry." } };
  });
  const server = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => server.close());
  const pending = requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination });
  await reached; f.advance(f.config.limits.readyMs);
  const result = await pending;
  if (result.ok || !result.moveId) throw new Error("Expected a pending move");
  expect(result).toMatchObject({ ok: false, step: "confirm", home: { state: "running", machineId: destination } });
  await server.close();
  expect(existsSync(join(root, "outgoing", sessionArtifactForMove(result.moveId)))).toBe(true);
  expect(f.runtime.options.journal.lookupOperation!(result.moveId)?.state).toBe("pending");
});

it("keeps staged bytes when the requester disconnects before the result is sent", async () => {
  const f = await contextRelocateFixture(), root = join(f.hub.root, "roam", "staging");
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  f.hooks(async (input, run) => {
    const result = await run();
    if (input.kind === "confirm") { entered(); await held; }
    return result;
  });
  const server = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => server.close());
  const socket = createConnection(v0SocketPath(f.hub.root));
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  socket.write(JSON.stringify({ version: 1, kind: "relocate", request: { sessionId: id, destinationMachine: destination } }) + "\n");
  await reached;
  socket.destroy(); release();
  await server.close();
  const home = await f.runtime.homes.read(id);
  expect(home).toMatchObject({ machineId: destination, state: "running" });
  if (!home?.moveId) throw new Error("Expected the recorded move");
  expect(f.runtime.options.journal.lookupOperation!(home.moveId)?.state).toBe("done");
  const staged = join(root, "outgoing", sessionArtifactForMove(home.moveId));
  expect(existsSync(staged)).toBe(true);
  const repeatServer = await serveV0Control(f.hub.root, f.runtime.services); f.onClose(() => repeatServer.close());
  expect(await requestV0Services(f.hub.root).relocate({ sessionId: id, destinationMachine: destination }))
    .toMatchObject({ ok: true, value: { moveId: home.moveId, disposition: "already-home" } });
  await repeatServer.close();
  expect(existsSync(staged)).toBe(true);
});
