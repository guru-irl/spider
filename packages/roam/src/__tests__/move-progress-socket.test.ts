import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import { openJournal } from "../journal";
import { createRelocateJournal } from "../relocate/journal";
import { createV0Runtime, startV0Hub } from "../relocate/runtime";
import { requestV0Services, serveV0Control } from "../relocate/service";
import type { RelocateCheckpoint, RelocateId, SessionId } from "../relocate/types";
import { deferred } from "./relocate-fakes";

const hub = "11111111-1111-4111-8111-111111111111", box = "22222222-2222-4222-8222-222222222222";
const id = "session-1" as SessionId;
const dispose: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0).reverse()) await fn(); vi.unstubAllEnvs(); });

function fixture() {
  const root = mkdtempSync(join(testTmpDir(), "mp-")), roam = join(root, "roam");
  dispose.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(roam, { mode: 0o700 });
  writeFileSync(join(roam, "machine.json"), JSON.stringify({ machineId: hub }), { mode: 0o600 });
  writeFileSync(join(roam, "config.json"), JSON.stringify({ enabled: false, role: "hub", machineId: hub, hubMachineId: hub, coreUnit: "fixture",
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

it("rebuilds interrupted attempts on hub start from a real open journal, without recording anything", async () => {
  const { root, db, journal, socket } = fixture();
  const openMove = "v0-33333333-3333-4333-8333-333333333333" as RelocateId;
  const committedMove = "v0-44444444-4444-4444-8444-444444444444" as RelocateId;
  const doneMove = "v0-55555555-5555-4555-8555-555555555555" as RelocateId;
  const unknownMove = "v0-66666666-6666-4666-8666-666666666666" as RelocateId;
  const committedId = "session-committed" as SessionId, doneId = "session-done" as SessionId, unknownId = "session-unknown" as SessionId;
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
    await seed.save({ ...done, result: { moveId: doneMove,
      home: { ...done.plan.source, machineId: box, epoch: 3, moveId: doneMove, state: "stopped" }, disposition: "relocated" } });
  } finally { db.close(); }
  const ids = [openMove, committedMove, doneMove, unknownMove];
  const before = ids.map(moveId => journal.read(moveId));
  const server = await startV0Hub(root);
  dispose.push(server.stop);
  const result = await raw(socket, { version: 1, kind: "move-progress", request: {} });
  expect(result).toMatchObject({ version: 1, kind: "move-progress", result: [
    { sessionId: unknownId, moveId: unknownMove, state: "interrupted", availability: { state: "unknown" } },
    { sessionId: committedId, moveId: committedMove, state: "interrupted", revision: 1, startedAt: null, elapsedMs: null,
      outcome: null, phase: "starting", reasonCode: "start-pending", availability: { state: "unknown" } },
    { sessionId: id, moveId: openMove, state: "interrupted", phase: "preparing", completedPhases: ["preparing"], destinationLabel: "Build box" },
  ] });
  expect(JSON.stringify(result)).not.toMatch(/secret\.jsonl|fixture-workspace|session-done|22222222-2222/);
  expect(await requestV0Services(root).moveProgress()).toEqual((result as { result: unknown }).result);
  expect(ids.map(moveId => journal.read(moveId))).toEqual(before);
  expect(journal.lookupOperation(openMove)?.state).toBe("pending");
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
    await expect(requestV0Services(root).moveProgress()).resolves.toMatchObject([{ sessionId: id, state: "queued", moveId: null }]);
    chmodSync(socket, 0o644);
    await expect(requestV0Services(root).moveProgress()).rejects.toThrow("Unsafe v0 socket");
  } finally { release.resolve(); await held; await pending; }
});
