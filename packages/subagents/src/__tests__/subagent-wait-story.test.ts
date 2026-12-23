import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bus, openDbAt } from "@spider/db-core";
import { buildFixture } from "../../../../scripts/test-bundle";
import { RunStore, isTerminalRunStatus } from "../run-store";
import { attachRpcReader } from "../rpc-child";
import { makeRunHandler, adoptReloadedChildren } from "../actions/run";
import { makeMessageHandler } from "../actions/message";
import { detachForReload, getChild, reloadWouldInterrupt, teardownAllAsync } from "../coordinators";
import { releaseShared } from "../child-registry";
import { readSupervisorState, spawnDurableChild, supervisorIsAlive } from "../durable-child";
import { isProcessAlive } from "../kill-process";
import { killRun } from "../kill";
import { deferred } from "./helpers/deferred";
import { SUBAGENT_RESULT_INTERCOM_EVENT, SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT } from "../intercom";
import { testScratchPath } from "./helpers/testutil";

type Notice = { content: string; customType: string; details: {
  runId: string; waiting?: boolean; output?: string; chain?: unknown;
} };
const owner = "waiting-owner";
const bundles = mkdtempSync(testScratchPath("wait-bundles-"));
const supervisorEntry = join(bundles, "supervisor.mjs");
const fakePi = join(bundles, "fake-pi.mjs");
const clockEntry = join(bundles, "clock.mjs");

afterAll(() => rmSync(bundles, { recursive: true, force: true }));
beforeAll(async () => {
  for (const [source, outfile] of [["../supervisor-main.ts", supervisorEntry], ["./helpers/wait-fake-pi.ts", fakePi]]) {
    await buildFixture({ entryPoints: [fileURLToPath(new URL(source, import.meta.url))], outfile,
      external: ["better-sqlite3", "sqlite-vec", "@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"] });
  }
  // Intercept only the long deadline in this supervisor process. Control messages
  // advance its clock; the actual sockets, child, and receipt still run normally.
  writeFileSync(clockEntry, `import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const clock = createConnection( { host: '127.0.0.1', port: Number(spec.env.FIXTURE_CONTROL_PORT) } );
const send = (name, extra={}) => clock.write(JSON.stringify({name,...extra})+'\\n');
clock.unref();
const start = globalThis.setTimeout, stop = globalThis.clearTimeout, timers = new Map();
let now = 0, armed = 0;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms < 60_000) return start(fn, ms, ...args);
  const id = { unref() { return this; } };
  timers.set(id, { at: now + ms, fn: () => fn(...args) });
  send('armed-'+(++armed), { ms });
  return id;
};
globalThis.clearTimeout = id => { if (!timers.delete(id)) stop(id); };
createInterface({input:clock}).on('line', line => {
  const {ms,request} = JSON.parse(line);
  now += ms;
  let fired = 0;
  for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); ++fired; timer.fn(); }
  send(request, {fired, remaining:timers.size});
});
clock.on('connect', () => send('clock-connected'));
await import(${JSON.stringify(supervisorEntry)});
`);
});

// Re-read complete SQLite rows and atomically published records. No elapsed
// time is part of an assertion, and no change notification can get lost.
function records() {
  const pending = new Set<NodeJS.Timeout>();
  onTestFinished(() => { for (const timer of pending) clearInterval(timer); });
  return <T>(read: () => T, ready: (value: T) => boolean): Promise<T> => new Promise((done, reject) => {
    const poll = () => {
      try { const value = read(); if (ready(value)) { clearInterval(timer); pending.delete(timer); done(value); } }
      catch (error) { clearInterval(timer); pending.delete(timer); reject(error); }
    };
    const timer = setInterval(poll, 20);
    pending.add(timer);
    poll();
  });
}

async function fixture(clock = false, holdStop = false) {
  const root = mkdtempSync(testScratchPath("wait-story-"));
  const db = openDbAt(join(root, "project.db"), "project"), store = new RunStore(db);
  const globalDb = openDbAt(join(root, "routes.db"), "global");
  const messages: Notice[] = [];
  const received = new Map<string, Record<string, any>>();
  const sockets = new Set<Socket>();
  let control: Socket | undefined, clockSocket: Socket | undefined, currentDir: string | undefined;
  let steps = 0, advances = 0;
  let finishPeer: (() => void) | undefined;
  const controlReady = deferred<void>();
  const settled = deferred<void>();
  const resumed = deferred<void>();
  const stopTimedOut = deferred<void>();
  let simulateStopTimeout = false;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    attachRpcReader(socket, message => {
      if (message.name === "child-connected") {
        control = socket;
        controlReady.resolve();
      }
      if (message.name === "clock-connected") clockSocket = socket;
      received.set(message.name, message);
    }, () => socket.destroy());
  });
  const record = records();
  const until = record;
  onTestFinished(async () => {
    simulateStopTimeout = false;
    stopTimedOut.resolve();
    try { await teardownAllAsync({ graceMs: 30 }); }
    finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(r => server.close(() => r()));
      if (currentDir) {
        const state = readSupervisorState(currentDir);
        if (state && supervisorIsAlive(state)) {
          try { process.kill(state.supervisorPid, "SIGTERM"); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
          await until(() => supervisorIsAlive(state), alive => !alive);
        }
      }
      db.close(); globalDb.close(); rmSync(root, { recursive: true, force: true });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const ctx = { db, globalDb, sessionId: owner, cwd: root, runDbPath: db.raw.name,
    pi: { sendMessage: (m: Notice) => messages.push(m) } };
  const run = makeRunHandler({ supervise: true, spawner: spec => {
    if (++steps > 1) {
      // Stage progression uses the real Runner. Only the waiting first child
      // needs a process; the next stage/parallel peer can finish via a gate.
      const exit = new Promise<{ exitCode: number; result: string }>(resolve => {
        finishPeer = () => resolve({ exitCode: 0, result: "Peer finished." });
      });
      return { wait: () => exit, detach() {}, kill() { finishPeer?.(); } };
    }
    currentDir = join(root, "supervisor");
    const child = spawnDurableChild({ ...spec, argv: [process.execPath, fakePi],
      env: { ...spec.env, FIXTURE_CONTROL_PORT: String((server.address() as AddressInfo).port), FIXTURE_HOLD_EOF: holdStop ? "1" : "0" },
      onRpcEvent(event) {
        spec.onRpcEvent?.(event);
        if (event.type === "agent_settled") settled.resolve();
        if (event.type === "message_start" && event.message?.customType === "intercom_message") resumed.resolve();
      },
      supervisor: { ...spec.supervisor!, directory: currentDir, entry: clock ? clockEntry : supervisorEntry } });
    if (holdStop) {
      const stop = child.killAsync!;
      // Model a stop that never reaches the supervisor. Drive the transport
      // timeout at this seam; the real Runner still cancels and rolls back.
      child.killAsync = async (graceMs, reason) => {
        if (!simulateStopTimeout) return stop(graceMs, reason);
        simulateStopTimeout = false;
        await stopTimedOut.promise;
        throw new Error("No supervisor reply. Do not resend.");
      };
    }
    return child;
  } });
  const start = async (args: Parameters<typeof run>[0] = { agent: "worker", task: "Choose how to finish.", name: "choose" }) => {
    const { details } = await run(args, ctx);
    const row = details.run ?? details.runs?.[0] ?? store.get(details.firstRunId);
    expect(row).toMatchObject({ status: "running" });
    const dir = currentDir!;
    const child = getChild(owner, row.id)!;
    const state = await until(() => readSupervisorState(dir), state => state?.ownerPid === process.pid);
    await until(() => received.get("prompt-1"), Boolean);
    // The child can buffer prompt-1 before its connect callback sends the handshake.
    await controlReady.promise;
    return { row, child, state: state!, dir };
  };
  const release = async () => {
    await detachForReload(owner, { durableOnly: true });
    await until(() => readSupervisorState(currentDir!), state => state?.ownerPid === null);
    // Lose the old registry entry as a fresh parent process would.
    const runId = readSupervisorState(currentDir!)!.runId;
    releaseShared(runId);
  };
  const gate = (op: "ask" | "finish" | "fail" | "exit-after-eof" | "intercom", text?: string) => control!.write(JSON.stringify({ op, text }) + "\n");
  const seen = (name: string) => until(() => received.get(name), Boolean);
  const statuses = (id: string) => (db.prepare("SELECT payload FROM run_events WHERE run_id=? AND type='status' ORDER BY id").all(id) as { payload: string }[])
    .map(({ payload }) => JSON.parse(payload).status) as string[];
  const advance = async (ms: number) => {
    await seen("clock-connected");
    const request = `clock-${++advances}`;
    clockSocket!.write(JSON.stringify({ ms, request }) + "\n");
    return seen(request);
  };
  const waitOrExit = (id: string) => until(() => store.get(id)!, row => row.status === "waiting" || isTerminalRunStatus(row.status));
  const finishNotice = (id?: string) => until(() => messages.find(m => m.customType === "spider.subagent_done" && (!id || m.details.runId === id)), Boolean);
  return { db, store, globalDb, ctx, start, release, gate, seen, until, waitOrExit, statuses, finishNotice, advance, messages,
    settled: settled.promise, resumed: resumed.promise,
    holdNextStop: () => { simulateStopTimeout = true; }, timeOutStop: () => stopTimedOut.resolve(),
    finishPeer: () => finishPeer!(), steps: () => steps };
}

it("a child asks, waits, receives a reply, and completes on the same run", async () => {
  const f = await fixture();
  const { row, child, state, dir } = await f.start();
  f.gate("ask");
  expect(await f.waitOrExit(row.id)).toMatchObject({ status: "waiting", id: row.id, pid: state.childPid,
    started_at: row.started_at, ended_at: null, result: null });
  const notice = await f.until(() => f.messages.find(m => m.details.waiting), Boolean);
  expect(notice).toMatchObject({ customType: "spider.escalation", details: { runId: row.id, name: "choose", severity: "question", summary: "Which option?" } });
  expect(notice?.content).toContain("Waiting for your reply. Use `spider message` to reply to this run.");
  expect(f.messages).toHaveLength(1);
  expect(f.statuses(row.id).filter(isTerminalRunStatus)).toEqual([]);
  expect(existsSync(join(dir, "exit.json"))).toBe(false);
  expect(getChild(owner, row.id)).toBe(child);
  expect(f.globalDb.prepare("SELECT session_id FROM run_routes WHERE run_id=?").get(row.id)).toEqual({ session_id: owner });

  const reply = await makeMessageHandler()({ to: row.id, message: "Use option B." }, f.ctx);
  expect(reply.details).toMatchObject({ delivered: true, delivery: "delivered" });
  expect(await f.seen("prompt-2")).toMatchObject({ text: "Use option B.", pid: state.childPid, id: reply.details.requestId });
  expect(f.store.get(row.id)).toMatchObject({ status: "running", pid: state.childPid, started_at: row.started_at, ended_at: null, result: null });
  expect(f.statuses(row.id).slice(-2)).toEqual(["waiting", "running"]);
  f.gate("finish");
  await f.finishNotice();
  expect(await f.seen("eof")).toMatchObject({ prompts: 2 });
  expect(f.store.get(row.id)).toMatchObject({ status: "done", result: "Finished using option B.\n\n1 steer(s) delivered." });
  expect(f.statuses(row.id).filter(isTerminalRunStatus)).toEqual(["done"]);
  expect(f.messages.map(m => m.customType)).toEqual(["spider.escalation", "spider.subagent_done"]);
  expect(f.messages[1].details.output).toBe("Finished using option B.\n\n1 steer(s) delivered.");
  expect(f.steps()).toBe(1);
  expect(await child.wait()).toMatchObject({ exitCode: 0 });
});

it("a peer can resume a waiting child by intercom session name, not run ID", async () => {
  const f = await fixture();
  const { row, state, child } = await f.start();
  const inbox = "choose-child-inbox";
  const text = "Use option B.";
  f.store.setLaunch(row.id, { childMode: "rpc", intercomSession: inbox });
  f.gate("ask");
  expect((await f.waitOrExit(row.id)).status).toBe("waiting");

  // Replace only the broker and child inbox with the fixture transport. The
  // message routing, supervisor, RPC events and persisted transitions are real.
  const broker = new EventEmitter();
  broker.on(SUBAGENT_RESULT_INTERCOM_EVENT, ({ to, message, requestId }) => {
    if (to === inbox) f.gate("intercom", message);
    broker.emit(SUBAGENT_RESULT_INTERCOM_DELIVERY_EVENT, { requestId, delivered: to === inbox });
  });
  const peer = { ...f.ctx, sessionId: "peer", pi: { events: {
    on(name: string, fn: (...args: any[]) => void) { broker.on(name, fn); return () => broker.off(name, fn); },
    emit(name: string, payload: unknown) { broker.emit(name, payload); },
  } } };
  const send = makeMessageHandler();
  expect(await send({ to: row.id, message: text }, peer)).toMatchObject({ details: { delivery: "refused" } });
  expect(f.store.get(row.id)?.status).toBe("waiting");
  expect(await send({ to: inbox, message: text }, peer)).toMatchObject({ details: { delivery: "broker-accepted" } });
  expect(await f.seen("intercom-turn")).toMatchObject({ text, pid: state.childPid });
  expect(await f.until(() => f.store.get(row.id)!, r => r.status === "running")).toMatchObject({ pid: state.childPid, started_at: row.started_at });
  f.gate("finish");
  expect(await child.wait()).toMatchObject({ exitCode: 0 });
  expect(await f.seen("eof")).toMatchObject({ prompts: 1 });
});

it("an unowned durable child parks and is adopted without a replacement process", async () => {
  const f = await fixture();
  const { row, state, dir } = await f.start();
  await f.release();
  f.gate("ask");
  expect(await f.waitOrExit(row.id)).toMatchObject({ status: "waiting", pid: state.childPid, host_pid: state.supervisorPid });
  expect(f.messages).toHaveLength(0);
  expect(existsSync(join(dir, "exit.json"))).toBe(false);
  expect(f.db.prepare("SELECT 1 FROM run_events WHERE run_id=? AND type='completion_delivered'").get(row.id)).toBeUndefined();
  const adopted = adoptReloadedChildren(f.ctx);
  expect(adopted.adopted).toEqual([row.id]);
  const notice = await f.until(() => f.messages.find(m => m.details.waiting), Boolean);
  expect(notice?.details).toMatchObject({ runId: row.id, summary: "Which option?" });
  expect(readSupervisorState(dir)).toMatchObject({ childPid: state.childPid, supervisorPid: state.supervisorPid, ownerPid: process.pid });
  const result = await makeMessageHandler()({ to: row.id, message: "Use option B." }, f.ctx);
  expect(result.details).toMatchObject({ delivery: "delivered" });
  f.gate("finish");
  await f.finishNotice();
  expect(f.messages.map(m => m.customType)).toEqual(["spider.escalation", "spider.subagent_done"]);
  expect(JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"))).toMatchObject({ exitCode: 0, result: "Finished using option B." });
  expect(f.steps()).toBe(1);
});

it("an attached wait has no deadline; reattaching resets the two-hour unowned limit", async () => {
  const f = await fixture(true);
  const { row, dir } = await f.start();
  f.gate("ask");
  expect((await f.waitOrExit(row.id)).status).toBe("waiting");
  await f.until(() => f.messages.find(m => m.details.waiting), Boolean);
  const twoHours = 2 * 60 * 60 * 1000;
  expect(await f.advance(twoHours)).toMatchObject({ fired: 0, remaining: 0 });

  await f.release();
  expect(await f.advance(0)).toMatchObject({ fired: 0, remaining: 1 });
  expect(await f.seen("armed-1")).toMatchObject({ ms: twoHours });
  expect(await f.advance(twoHours - 1)).toMatchObject({ fired: 0, remaining: 1 });
  expect(adoptReloadedChildren(f.ctx).adopted).toEqual([row.id]);
  await f.until(() => readSupervisorState(dir), state => state?.ownerPid === process.pid);
  expect(await f.advance(1)).toMatchObject({ fired: 0, remaining: 0 });
  expect(f.store.get(row.id)).toMatchObject({ status: "waiting", result: null, ended_at: null });
  expect(existsSync(join(dir, "exit.json"))).toBe(false);

  await f.release();
  expect(await f.advance(0)).toMatchObject({ fired: 0, remaining: 1 });
  expect(await f.seen("armed-2")).toMatchObject({ ms: twoHours });
  expect(await f.advance(twoHours)).toMatchObject({ fired: 1, remaining: 0 });
  expect(await f.seen("eof")).toMatchObject({ prompts: 1 });
  await f.until(() => existsSync(join(dir, "exit.json")), Boolean);
  const result = "question: Which option?\n\nStopped after waiting 2 h with no parent attached.";
  expect(f.store.get(row.id)).toMatchObject({ status: "failed", result });
  expect(JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"))).toEqual({ exitCode: 1, result });
  expect(f.statuses(row.id).filter(isTerminalRunStatus)).toEqual(["failed"]);
  expect(adoptReloadedChildren(f.ctx).adopted).toEqual([row.id]);
  expect((await f.finishNotice())?.details.output).toBe(result);
});

it("closes an unrecorded wait even when a stop times out and restores running", async () => {
  const f = await fixture(false, true);
  const { row, child } = await f.start();
  f.holdNextStop();
  const stopped = killRun({ db: f.db, store: f.store }, owner, row);
  expect(f.store.get(row.id)?.status).toBe("cancelled");
  f.gate("ask");
  await f.settled; // The supervisor already tried to commit the wait edge.
  f.timeOutStop();
  expect(await stopped).toMatchObject({ via: "handle", outcome: "failed", error: expect.stringContaining("No supervisor reply") });
  expect(f.store.get(row.id)?.status).toBe("running");
  expect(await f.seen("eof"), "the unrecorded wait should close the pipe").toMatchObject({ prompts: 1 });
  f.gate("exit-after-eof");
  expect(await child.wait()).toMatchObject({ exitCode: 1, result: "question: Which option?" });
  await f.finishNotice(row.id);
  expect(f.messages.map(message => message.customType)).toEqual(["spider.subagent_done"]);
});

it("completes after intercom resumes a waiting child during a failed stop", async () => {
  const f = await fixture(false, true);
  const { row, child } = await f.start();
  f.gate("ask");
  expect((await f.waitOrExit(row.id)).status).toBe("waiting");
  f.holdNextStop();
  const stopped = killRun({ db: f.db, store: f.store }, owner, f.store.get(row.id)!);
  expect(f.store.get(row.id)?.status).toBe("cancelled");

  f.gate("intercom", "Use option B.");
  await f.resumed; // The supervisor observed the resume before the stop failed.
  expect(f.store.get(row.id)?.status).toBe("cancelled");
  f.timeOutStop();
  expect(await stopped).toMatchObject({ outcome: "failed", error: expect.stringContaining("No supervisor reply") });
  const restored = f.store.get(row.id);

  f.gate("finish");
  await f.seen("eof");
  f.gate("exit-after-eof");
  expect(await child.wait()).toEqual({ exitCode: 0, result: "Finished using option B." });
  await f.finishNotice(row.id);
  expect(f.store.get(row.id)).toMatchObject({ status: "done", result: "Finished using option B." });
  expect(restored).toMatchObject({ status: "running", ended_at: null, result: null });
});

it("a failed stop does not roll back a durable cancellation receipt already issued at exit", async () => {
  const f = await fixture(false, true);
  const { row, child } = await f.start();
  f.holdNextStop();
  const stopped = killRun({ db: f.db, store: f.store }, owner, row);
  expect(f.store.get(row.id)?.status).toBe("cancelled");

  f.gate("finish");
  await f.seen("eof");
  f.gate("exit-after-eof");
  const receipt = await child.wait();
  f.timeOutStop();
  expect(await stopped).toMatchObject({ outcome: "failed", error: expect.stringContaining("No supervisor reply") });
  expect(receipt).toEqual({ exitCode: 130, result: "killed by spider kill from this session" });
  expect(f.store.get(row.id)).toMatchObject({ status: "cancelled", result: receipt.result });
});

it("expires an unowned parked pipe after a fallback kill cannot verify its identity", async () => {
  const f = await fixture(true);
  const { row, state, dir } = await f.start();
  await f.release();
  f.gate("ask");
  const waiting = await f.waitOrExit(row.id);
  expect(waiting.status).toBe("waiting");
  await f.seen("armed-1");
  expect(await killRun({ db: f.db, store: f.store, probeStartTime: () => "different start time" }, owner, waiting))
    .toMatchObject({ via: "none", outcome: "unconfirmed" });
  expect(f.store.get(row.id)?.status).toBe("cancelled");
  expect(isProcessAlive(state.childPid!)).toBe(true);
  expect(await f.advance(2 * 60 * 60 * 1000)).toMatchObject({ fired: 1, remaining: 0 });
  expect(await f.seen("eof"), "expiry should close the pipe even on a cancelled row").toMatchObject({ prompts: 1 });
  await f.until(() => existsSync(join(dir, "exit.json")), Boolean);
  expect(JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"))).toMatchObject({ exitCode: 130 });
  expect(f.messages).toEqual([]);
});

it("stopping an idle durable child leaves a cancellation receipt and no replyable process", async () => {
  const f = await fixture();
  const { row, child, state, dir } = await f.start();
  f.gate("ask");
  expect((await f.waitOrExit(row.id)).status).toBe("waiting");
  await child.killAsync!(300, "Explicit stop");
  expect(await child.wait()).toMatchObject({ exitCode: 130 });
  expect(JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"))).toMatchObject({ exitCode: 130, result: "Explicit stop" });
  expect(f.store.get(row.id)).toMatchObject({ status: "cancelled", result: "Explicit stop" });
  await f.until(() => isProcessAlive(state.childPid!), alive => !alive);
  expect((await makeMessageHandler()({ to: row.id, message: "Must not restart." }, f.ctx)).details.delivery).toBe("refused");
  expect(adoptReloadedChildren(f.ctx).adopted).toEqual([]);
  expect(f.steps()).toBe(1);
});

const stages = [{ agent: "worker", name: "choose", task: "Choose." },
  { agent: "worker", name: "verify", task: "Verify {previous}" }];

it.each(["chain", "pipeline"] as const)("a %s holds the next stage until the waiting step exits", async kind => {
  const f = await fixture();
  const { row } = await f.start({ [kind]: stages });
  f.gate("ask");
  expect((await f.waitOrExit(row.id)).status).toBe("waiting");
  await f.until(() => f.messages.find(m => m.details.waiting), Boolean);
  expect(reloadWouldInterrupt(owner)).toBe(true);
  expect((f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(owner) as ReturnType<RunStore["listActive"]>)).toHaveLength(1);
  const handoffs = () => f.db.prepare("SELECT id FROM run_events WHERE run_id=? AND type='handoff'").all(row.id);
  expect(handoffs()).toEqual([]);
  expect(f.messages.map(m => m.customType)).toEqual(["spider.escalation"]);

  expect((await makeMessageHandler()({ to: row.id, message: "Use option B." }, f.ctx)).details.delivery).toBe("delivered");
  expect(f.steps()).toBe(1); // Starting another turn is not a terminal handoff either.
  f.gate("finish");
  const [next] = await f.until(() => (f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(owner) as ReturnType<RunStore["listActive"]>).filter(r => r.id !== row.id), rows => rows.length === 1);
  expect(next.task).toContain("Verify Finished using option B.");
  expect(next.task).not.toContain("Which option?");
  expect(f.store.get(row.id)?.status).toBe("done");
  if (kind === "pipeline") expect(handoffs()).toHaveLength(1);
  f.finishPeer();
  await f.finishNotice(next.id);
});

it("a resumed chain step with no deliverable still stops the chain", async () => {
  const f = await fixture();
  const { row } = await f.start({ chain: stages });
  f.gate("ask");
  expect((await f.waitOrExit(row.id)).status).toBe("waiting");
  expect((await makeMessageHandler()({ to: row.id, message: "Use option B." }, f.ctx)).details.delivery).toBe("delivered");
  f.gate("fail");
  const done = await f.finishNotice(row.id);
  expect(f.store.get(row.id)?.status).toBe("failed");
  expect(done?.details.chain).toMatchObject({ outcome: "stopped", notStarted: ["verify"] });
  expect(f.steps()).toBe(1);
});

it("an async parallel sibling finishes while the waiting child stays live", async () => {
  const f = await fixture();
  const { row } = await f.start({ tasks: stages });
  const sibling = (f.db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY started_at, id").all(owner) as ReturnType<RunStore["listActive"]>).find(r => r.id !== row.id)!;
  f.gate("ask");
  expect((await f.waitOrExit(row.id)).status).toBe("waiting");
  f.finishPeer();
  await f.finishNotice(sibling.id);
  expect(f.store.get(sibling.id)).toMatchObject({ status: "done", result: "Peer finished." });
  expect(f.store.get(row.id)).toMatchObject({ status: "waiting", ended_at: null, result: null });
  expect(f.messages.some(m => m.customType === "spider.subagent_done" && m.details.runId === row.id)).toBe(false);
});

it("the authenticated supervisor attachment is visible to the owning session", async () => {
  const f = await fixture();
  const attached: string[] = [];
  const off = bus.on(e => { if (e.sessionId === owner && e.type === "child_attached" && e.runId) attached.push(e.runId); });
  onTestFinished(off);
  const { row, child } = await f.start();
  await f.until(() => child.isAttached?.(), Boolean);
  expect(attached).toEqual([row.id]);
});
