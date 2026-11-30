import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import type { MoveProgress } from "../../../herdr/assets/shared/feed.js";
import { openJournal } from "../journal";
import { createRelocateJournal } from "../relocate/journal";
import { isConfirmedMoveArrival, requestMovePresentation } from "../relocate/move-presentation-client";
import { createV0Runtime, startV0Hub } from "../relocate/runtime";
import { requestV0Services, serveV0Control } from "../relocate/service";
import type { RelocateCheckpoint, RelocateId, SessionId } from "../relocate/types";
import { deferred } from "./relocate-fakes";

const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const id = "session-1" as SessionId;
const dispose: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0).reverse()) await fn(); vi.unstubAllEnvs(); });

function fixture(enabled = false) {
  const root = mkdtempSync(join(testTmpDir(), "mp-")), roam = join(root, "roam");
  dispose.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: hub }), { mode: 0o600 });
  writeFileSync(join(roam, "config.json"), JSON.stringify({ enabled, role: "hub", machineId: hub, hubMachineId: hub, coreUnit: "fixture",
    peers: [{ machineId: box, alias: "Build box", node: "/bin/node", pi: "/bin/pi", cli: "/bin/cli", core: "/bin/hc", globalRoot: "/box/spider" }],
  }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  migrate(db, "global", { machineId: hub, globalRoot: root });
  db.exec("UPDATE roam_meta SET store_key='global', capture_enabled=1");
  const journal = openJournal(join(roam, "journal.db"));
  vi.stubEnv("HC_SOCKET", join(root, "hc.sock"));
  vi.stubEnv("HC_SESSION", "progress-fixture");
  return { root, db, journal, socket: join(roam, "relocate.sock") };
}
function checkpoint(sessionId: SessionId, moveId: RelocateId): RelocateCheckpoint {
  const common = { sessionId, historyMachine: hub, repoKey: "fixture-repo", workspaceId: "fixture-workspace", stores: ["global"] as const };
  return { plan: { moveId, source: { sessionId, epoch: 1, machineId: hub, state: "running", moveId: null, destination: null, updatedAt: 5 },
    sourcePlacement: { ...common, stores: [...common.stores], machineId: hub, repository: "/source/repo", cwd: "/source/repo", file: "/source/secret.jsonl" },
    destinationPlacement: { ...common, stores: [...common.stores], machineId: box, repository: "/dest/repo", cwd: "/dest/repo", file: "/dest/secret.jsonl" },
    startedAt: 12345, destinationPrerequisites: [] }, completed: ["check", "mark-moving"], result: null, terminal: null, captured: null, installed: null };
}
function raw(socketPath: string, request: object): Promise<unknown> {
  return new Promise((done, reject) => {
    const socket = createConnection(socketPath); let reply = "";
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", bytes => { reply += String(bytes); });
    socket.once("end", () => { try { done(JSON.parse(reply)); } catch (error) { reject(error); } });
    socket.once("error", reject);
  });
}

async function serveMock(socket: string, reply: (request: unknown) => object): Promise<void> {
  const server = createServer(client => client.once("data", bytes => client.end(`${JSON.stringify(reply(JSON.parse(String(bytes))))}\n`)));
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(socket, ready));
  dispose.push(() => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())));
  chmodSync(socket, 0o600);
}

it("rebuilds interrupted attempts on hub start from a real open journal, without recording anything", async () => {
  const { root, db, journal, socket } = fixture();
  const openMove = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
  const committedMove = "v0-44444444-4444-4444-8444-444444444444" as RelocateId;
  const doneMove = "v0-55555555-5555-4555-8555-555555555555" as RelocateId;
  const unknownMove = "v0-66666666-6666-4666-8666-666666666666" as RelocateId;
  const rolledBackMove = "v0-77777777-7777-4777-8777-777777777777" as RelocateId;
  const oldMove = "v0-88888888-8888-4888-8888-888888888888" as RelocateId;
  const committedId = "session-committed" as SessionId, doneId = "session-done" as SessionId, unknownId = "session-unknown" as SessionId;
  const rolledBackId = "session-rolled-back" as SessionId;
  const seed = createRelocateJournal(journal, hub);
  const open = checkpoint(id, openMove), committed = checkpoint(committedId, committedMove), done = checkpoint(doneId, doneMove);
  try {
    const writeHome = db.prepare("INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,?,?,?,?)");
    writeHome.run(id, hub, 2, openMove, open.plan.startedAt, "moving", box);
    writeHome.run(committedId, box, 3, committedMove, committed.plan.startedAt, "running", null);
    await seed.save(open);
    await seed.save(committed);
    writeHome.run(unknownId, box, 3, "invalid-home-move-id", 12345, "running", null);
    await seed.save(checkpoint(unknownId, unknownMove));
    const rolledBack = checkpoint(rolledBackId, rolledBackMove);
    writeHome.run(rolledBackId, hub, 3, rolledBackMove, rolledBack.plan.startedAt, "running", null);
    await seed.save({ ...rolledBack, completed: ["check"] });
    writeHome.run(doneId, box, 3, doneMove, done.plan.startedAt, "stopped", null);
    await seed.save(checkpoint(doneId, oldMove));
    await seed.save({ ...done, result: { moveId: doneMove,
      home: { ...done.plan.source, machineId: box, epoch: 3, moveId: doneMove, state: "stopped" }, disposition: "relocated" } });
  } finally { db.close(); }
  const ids = [openMove, committedMove, doneMove, unknownMove, rolledBackMove, oldMove];
  const before = ids.map(moveId => journal.read(moveId));
  const server = await startV0Hub(root);
  dispose.push(server.stop);
  const result = await raw(socket, { version: 1, kind: "move-progress", request: {} });
  expect(result).toMatchObject({ version: 1, kind: "move-progress", result: [
    { sessionId: committedId, moveId: committedMove, state: "interrupted", revision: 1, startedAt: null, elapsedMs: null,
      outcome: null, phase: "starting", reasonCode: "start-pending", availability: { state: "unknown" } },
    { sessionId: id, moveId: openMove, state: "interrupted", phase: "preparing", completedPhases: ["preparing"], destinationLabel: "Build box" },
  ] });
  expect(JSON.stringify(result)).not.toMatch(/secret\.jsonl|fixture-workspace|session-done|22222222-2222/);
  expect(await requestV0Services(root).moveProgress()).toEqual((result as { result: unknown }).result);
  expect(ids.map(moveId => journal.read(moveId))).toEqual(before);
  expect(journal.lookupOperation(openMove)?.state).toBe("pending");
});

it("retains an interrupted attempt's request ID across hub restarts", async () => {
  const { root, db, journal } = fixture();
  const moveId = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
  const saved = checkpoint(id, moveId);
  try {
    db.prepare("INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,?,?,?,?)")
      .run(id, hub, 2, moveId, saved.plan.startedAt, "moving", box);
    // A crash after the moving CAS but before publication still needs a row.
    await createRelocateJournal(journal, hub).save({ ...saved, completed: ["check"] });
  } finally { db.close(); }
  async function readAfterStart() {
    const server = await startV0Hub(root);
    try { return await requestV0Services(root).moveProgress(); }
    finally { await server.stop(); }
  }
  const first = await readAfterStart(), second = await readAfterStart();
  expect(first).toMatchObject([{ sessionId: id, moveId, state: "interrupted", requestId: expect.any(String) }]);
  expect(second).toMatchObject([{ sessionId: id, moveId, state: "interrupted", requestId: first[0].requestId }]);
});

it("does not recover a pending operation recorded by a different machine", async () => {
  const { root, db, journal } = fixture();
  const moveId = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
  const saved = checkpoint(id, moveId);
  try {
    db.prepare("INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,?,?,?,?)")
      .run(id, hub, 2, moveId, saved.plan.startedAt, "moving", box);
    await createRelocateJournal(journal, box).save(saved);
  } finally { db.close(); }
  const server = await startV0Hub(root);
  dispose.push(server.stop);
  expect(await requestV0Services(root).moveProgress()).toEqual([]);
});

describe("move progress row validation", () => {
  const good: MoveProgress = { sessionId: id, requestId: "some-request", moveId: null, state: "queued", revision: 1, updatedAt: 12,
    sourceLabel: "Laptop", destinationLabel: "Build box", startedAt: null, phase: null, phaseStartedAt: null,
    completedPhases: [], elapsedMs: null, outcome: null, availability: { state: "unknown" } };
  const bad = { ...good, sessionId: "bad-session", revision: -1 };
  const reply = (result: unknown) => ({ version: 1, kind: "move-progress", result });

  it("only sends valid rows to the socket client", async () => {
    const { root, db, socket } = fixture(); db.close();
    const runtime = createV0Runtime(root, { liveHub: true });
    dispose.push(runtime.close);
    const server = await serveV0Control(root, { ...runtime.services, moveProgress: () => [bad, good] });
    dispose.push(server.close);
    expect(await raw(socket, { version: 1, kind: "move-progress", request: {} })).toEqual(reply([good]));
  });

  it("keeps valid rows when an older hub sends a malformed row", async () => {
    const { root, db, socket } = fixture(); db.close();
    await serveMock(socket, () => reply([bad, good]));
    await expect(requestV0Services(root).moveProgress()).resolves.toEqual([good]);
  });
});

describe('private move presentation', () => {
  const moveId = 'v0-11111111-2222-4333-8444-555555555555' as RelocateId;
  const terminalId = 'private-destination-terminal';
  const read = (socket: string, request: object = {}) => raw(socket, { version: 1, kind: 'move-presentation', request });
  const empty = { version: 1, kind: 'move-presentation', result: [] };

  async function arrival(kind: 'relocated' | 'undone' | 'stopped' | 'failed' | 'unconfirmed' = 'relocated', homeEpoch = 3) {
    const { root, db, journal, socket } = fixture(true);
    const saved = checkpoint(id, moveId);
    const machineId = kind === 'undone' ? hub : box;
    const home = { ...saved.plan.source, machineId, epoch: 3, moveId, updatedAt: saved.plan.startedAt, destination: null };
    const placement = kind === 'undone' ? saved.plan.sourcePlacement : saved.plan.destinationPlacement;
    const c = { ...saved, terminal: terminalId, completed: ['check', 'mark-moving', 'stop-source', 'pull-source', 'push-destination', 'install-destination', 'commit-home', 'start-destination', 'confirm'] as const };
    try {
      db.prepare('INSERT INTO session_homes (session_id,machine_id,epoch,move_id,updated_at,state,destination) VALUES (?,?,?,?,?,?,?)')
        .run(id, machineId, homeEpoch, moveId, home.updatedAt, kind === 'stopped' ? 'stopped' : 'running', null);
      const writer = createRelocateJournal(journal, hub);
      if (kind === 'stopped') {
        await writer.save({ ...saved, result: { home: { ...home, state: 'stopped' }, moveId, disposition: 'relocated' } });
      } else if (kind === 'failed' || kind === 'unconfirmed') {
        await writer.save({ ...c, completed: c.completed.slice(0, -1) });
        // Even a completed error with an observed terminal cannot authorize presentation.
        if (kind === 'failed') journal.record(moveId, 'done', { result: { home, moveId, disposition: 'failed', terminal: terminalId } });
      } else {
        await writer.save({ ...c, result: { home: { ...home, state: 'running' }, placement, terminal: terminalId, moveId, disposition: kind } });
      }
    } finally { db.close(); }
    const runtime = createV0Runtime(root, { liveHub: true });
    dispose.push(runtime.close);
    const server = await serveV0Control(root, runtime.services);
    dispose.push(server.close);
    return { root, socket, journal, runtime };
  }

  it('finds an exact confirmed arrival after hub startup without putting the terminal in public move progress', async () => {
    const { root, socket, journal, runtime } = await arrival();
    const before = journal.read(moveId);
    const reply = await read(socket);
    expect(reply).toEqual({ version: 1, kind: 'move-presentation', result: [
      { sessionId: id, moveId, homeEpoch: 3, machineId: box, alias: 'Build box', terminalId, confirmedAt: expect.any(Number) },
    ] });
    expect(await read(socket, { moveId })).toEqual(reply);
    expect(await read(socket, { includeUndone: true })).toEqual(reply);
    expect(await read(socket, { moveId: 'v0-22222222-2222-4222-8222-222222222222' })).toEqual(empty);
    expect(await read(socket, { moveId, terminalId })).toEqual({ version: 1, error: 'invalid-arguments' });
    const arrivals = await requestMovePresentation(root, moveId);
    expect(arrivals).toEqual((reply as { result: unknown }).result);
    const acceptsLegacyRow = (value: object) => Object.keys(value).length === 7 && isConfirmedMoveArrival(value);
    expect(arrivals).toHaveLength(1);
    expect(arrivals.every(acceptsLegacyRow)).toBe(true);
    expect(isConfirmedMoveArrival({ ...arrivals[0], outcome: "relocated" })).toBe(true);
    expect(isConfirmedMoveArrival({ ...arrivals[0], outcome: "failed" })).toBe(false);
    expect(await requestV0Services(root).moveProgress()).toEqual([]);
    const saved = checkpoint(id, moveId);
    await runtime.operations.relocate({ sessionId: id, destinationMachine: box }, async (_mark, publish) => {
      publish({ kind: 'move', moveId });
      return { ok: true, value: { home: { ...saved.plan.source, machineId: box, state: 'running', epoch: 3, moveId },
        moveId, terminal: terminalId, disposition: 'relocated', placement: saved.plan.destinationPlacement } };
    }, () => runtime.homes.read(id));
    const progress = await raw(socket, { version: 1, kind: 'move-progress', request: {} });
    expect(progress).toMatchObject({ version: 1, kind: 'move-progress', result: [{ sessionId: id, moveId, state: 'settled',
      outcome: 'relocated', availability: { state: 'running', homeEpoch: 3 } }] });
    expect(JSON.stringify(progress)).not.toContain(terminalId);
    expect(journal.read(moveId)).toEqual(before);
    chmodSync(socket, 0o644);
    await expect(requestMovePresentation(root, moveId)).rejects.toThrow('Unsafe v0 socket');
  });

  it('lists the restarted hub terminal for a confirmed undo', async () => {
    const { root, socket } = await arrival('undone');
    const journalDb = openDb(join(root, 'roam', 'journal.db'), { fileMustExist: true, checkpointOnClose: false });
    let completedAt: number;
    try {
      const completed = journalDb.prepare('SELECT completed_at FROM roam_operations WHERE operation_id = ?').get(moveId) as { completed_at: number };
      completedAt = completed.completed_at;
    } finally { journalDb.close(); }
    const undo = { sessionId: id, moveId, homeEpoch: 3, machineId: hub, alias: null, terminalId, confirmedAt: completedAt, outcome: 'undone' };
    expect(await read(socket)).toEqual(empty);
    expect(await read(socket, { moveId })).toEqual(empty);
    expect(await read(socket, { includeUndone: false })).toEqual({ version: 1, error: 'invalid-arguments' });
    const flagged = { version: 1, kind: 'move-presentation', result: [undo] };
    expect(await read(socket, { includeUndone: true })).toEqual(flagged);
    expect(await read(socket, { moveId, includeUndone: true })).toEqual(flagged);
    expect(await requestMovePresentation(root, moveId)).toEqual([undo]);
  });

  it('falls back once to the plain lookup when an older hub refuses the opt-in', async () => {
    const { root, db, socket } = fixture(); db.close();
    const requests: unknown[] = [];
    const oldRow = { sessionId: id, moveId, machineId: box, alias: 'Build box', homeEpoch: 3, terminalId, confirmedAt: 17 };
    await serveMock(socket, value => {
      requests.push(value);
      // The old parser accepts either no keys or a valid move ID as the only key.
      const { request } = value as { request: Record<string, unknown> };
      if (Object.keys(request).length !== 1 || request.moveId !== moveId)
        return { version: 1, error: 'invalid-arguments' };
      return { ...empty, result: [oldRow] };
    });
    await expect(requestMovePresentation(root, moveId)).resolves.toEqual([oldRow]);
    expect(requests).toEqual([
      { version: 1, kind: 'move-presentation', request: { moveId, includeUndone: true } },
      { version: 1, kind: 'move-presentation', request: { moveId } },
    ]);
  });

  it('does not fall back on a different refusal', async () => {
    const { root, db, socket } = fixture(); db.close();
    const requests: unknown[] = [];
    await serveMock(socket, value => {
      requests.push(value);
      return { version: 1, error: 'unsupported-control' };
    });
    await expect(requestMovePresentation(root)).rejects.toThrow('Invalid V0 move-presentation reply');
    expect(requests).toEqual([{ version: 1, kind: 'move-presentation', request: { includeUndone: true } }]);
  });

  it.each(['stopped', 'failed', 'unconfirmed'] as const)('does not expose a terminal for a %s move', async kind => {
    const { socket } = await arrival(kind);
    expect(await read(socket)).toEqual(empty);
  });

  it.each(['relocated', 'undone'] as const)('withholds a confirmed %s arrival after its home epoch changes', async kind => {
    const { root, socket } = await arrival(kind, 4);
    expect(await read(socket, { moveId, includeUndone: true })).toEqual(empty);
    expect(await requestMovePresentation(root)).toEqual([]);
  });
});

it("answers a progress read while the same session's turn is held", async () => {
  const { root, db, socket } = fixture(); db.close();
  const runtime = createV0Runtime(root, { liveHub: true });
  dispose.push(runtime.close);
  const server = await serveV0Control(root, runtime.services);
  dispose.push(server.close);
  const release = deferred(), entered = deferred();
  const held = runtime.operations.enqueue(id, () => { entered.resolve(); return release.promise; });
  await entered.promise;
  const pending = runtime.services.relocate({ sessionId: id, destinationMachine: box });
  try {
    const frame = await raw(socket, { version: 1, kind: "move-progress", request: { extra: true } });
    expect(frame).toEqual({ version: 1, error: "invalid-arguments" });
    await expect(requestV0Services(root).moveProgress()).resolves.toMatchObject([{
      sessionId: id, state: "queued", moveId: null, sourceLabel: "Unknown machine", destinationLabel: "Build box",
    }]);
    chmodSync(socket, 0o644);
    await expect(requestV0Services(root).moveProgress()).rejects.toThrow("Unsafe v0 socket");
  } finally { release.resolve(); await held; await pending; }
});
