import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { DEFAULT_LIMITS, disabledIntercom } from "@spider/roam/contracts";
import { buildIntercomFixture } from "../../../../scripts/test-bundle-fixtures.mjs";
import { INTERCOM_LINK_FEATURE, type HubLinkDelivery, type PinnedEndpoint, type RosterRow } from "../roam-link.js";
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from "../test-support.js";
import { createMessageReader, writeMessage } from "./framing.js";
import { requestLinkBroker } from "./roam-link-client.js";
import type { LinkSubmission, NegotiatedPoll, SubmissionResult } from "./relay-links.js";

export const machineId = "11111111-1111-4111-8111-111111111111" as MachineId;
export const originId = "22222222-2222-4222-8222-222222222222" as MachineId;
export const scopeId = "test-scope";

export function linkDelivery(target: PinnedEndpoint, id: string, from: PinnedEndpoint = remoteEndpoint("sender")): HubLinkDelivery {
  return { kind: "deliver", delivery: "send", from, target, toMachineId: target.machineId,
    originLabel: "Enrolled origin", generation: "fixture-generation", operationId: id,
    message: { id, timestamp: 1, text: "private fixture text" } };
}

export function remoteEndpoint(sessionId: string, machine: string = originId): PinnedEndpoint {
  return { machineId: machine, scopeId, sessionId, endpointEpoch: "remote-lifetime", pin: { kind: "resident" } };
}

export function frameInbox(socket: net.Socket): {
  frames: Record<string, unknown>[];
  take(...types: string[]): Promise<Record<string, unknown>>;
} {
  const frames: Record<string, unknown>[] = [];
  const waiters: { types: string[]; resolve(frame: Record<string, unknown>): void; reject(error: Error): void }[] = [];
  let closed: Error | undefined;
  const fail = (error: Error) => {
    closed = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("Broker connection closed")));
  socket.on("data", createMessageReader(value => {
    const frame = value as Record<string, unknown>;
    const index = waiters.findIndex(waiter => typeof frame.type === "string" && waiter.types.includes(frame.type));
    if (index < 0) frames.push(frame);
    else waiters.splice(index, 1)[0].resolve(frame);
  }, error => socket.destroy(error)));
  return {
    frames,
    take(...types: string[]): Promise<Record<string, unknown>> {
      const index = frames.findIndex(frame => typeof frame.type === "string" && types.includes(frame.type));
      if (index >= 0) return Promise.resolve(frames.splice(index, 1)[0]);
      if (closed) return Promise.reject(closed);
      return new Promise((resolve, reject) => waiters.push({ types, resolve, reject }));
    },
  };
}

interface FixtureConnection {
  socket: net.Socket;
  frames: Record<string, unknown>[];
  send(frame: unknown): void;
  take(type: string): Promise<Record<string, unknown>>;
}

interface LinkBrokerFixture {
  connect(): FixtureConnection;
  register(sessionId: string, homeEpoch?: number): Promise<FixtureConnection>;
  lookup(sessionId: string): Promise<PinnedEndpoint>;
  request(request: Parameters<typeof requestLinkBroker>[1], signal?: AbortSignal): ReturnType<typeof requestLinkBroker>;
  stop(): Promise<void>;
  start(): Promise<void>;
  readonly db: ReturnType<typeof openDb>;
  readonly agentDir: string;
  readonly intercomDir: string;
  setRole(role: "hub" | "box"): void;
  primePoll(poll: NegotiatedPoll, operation: LinkSubmission): Promise<void>;
  pauseLinkRow(): Promise<{ paused: Promise<void>; release(): void }>;
  offer(hubId: string, operation: LinkSubmission, deadlineMs?: number): Promise<{ settled: Promise<SubmissionResult> }>;
  outboxBarrier(): Promise<void>;
}

export function waitingSignal(): { promise: Promise<"waiting">; ready(): void } {
  let ready!: () => void;
  const promise = new Promise<"waiting">(resolve => { ready = () => resolve("waiting"); });
  return { promise, ready };
}

export function useLinkBroker(role: "hub" | "box" = "hub", { pauseRows = false }: { pauseRows?: boolean } = {}): LinkBrokerFixture {
  const buildDir = mkdtempSync(join(testTmpDir(), "lb-build-"));
  let root: string, agentDir: string, db: ReturnType<typeof openDb>;
  let broker: ReturnType<typeof startTestBroker> | undefined;
  const sockets = new Set<net.Socket>();
  const request: LinkBrokerFixture["request"] = (operation, signal) => requestLinkBroker(agentDir, operation, signal);
  const entry = join(buildDir, "broker.mjs");
  let nextCall = 0;

  function setRole(role: "hub" | "box") {
    writeFileSync(join(root, "roam", "config.json"), JSON.stringify({
      enabled: true, role, machineId, hubMachineId: role === "hub" ? machineId : originId, peers: [], discoveryRoots: [],
      coreUnit: "core", syncMs: 10_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom(),
    }), { mode: 0o600 });
  }
  function callOutbox(request: { hubId: string; operation: LinkSubmission; prime?: NegotiatedPoll; deadlineMs?: number }) {
    const child = broker!;
    const id = ++nextCall;
    const sent = waitingSignal();
    const settled = new Promise<SubmissionResult>((resolve, reject) => {
      const finish = () => {
        child.off("message", onMessage);
        child.off("exit", onExit);
      };
      const onExit = () => { finish(); reject(new Error("Broker exited during outbox call")); };
      const onMessage = (message: { id: number; ready?: true; result?: SubmissionResult }) => {
        if (message.id !== id) return;
        if (message.ready) sent.ready();
        if (message.result) { finish(); resolve(message.result); }
      };
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.send({ ...request, id }, error => { if (error) { finish(); reject(error); } });
    });
    // Some tests deliberately leave an offer in flight until broker teardown.
    void settled.catch(() => {});
    return { sent: sent.promise, settled };
  }
  async function primePoll(poll: NegotiatedPoll, operation: LinkSubmission) {
    const { settled } = callOutbox({ prime: poll, hubId: poll.hubId, operation });
    expect(await settled).toMatchObject({ outcome: { kind: "socket_delivered" } });
  }
  async function offer(hubId: string, operation: LinkSubmission, deadlineMs = 60_000) {
    const { sent, settled } = callOutbox({ hubId, operation, deadlineMs });
    expect(await Promise.race([sent, settled])).toBe("waiting");
    return { settled };
  }
  function outboxBarrier(): Promise<void> {
    const child = broker!, id = ++nextCall;
    return new Promise((resolve, reject) => {
      const finish = () => { child.off("message", onMessage); child.off("exit", onExit); };
      const onExit = () => { finish(); reject(new Error("Broker exited during outbox barrier")); };
      const onMessage = (message: { id: number; barrier?: true }) => {
        if (message.id === id && message.barrier) { finish(); resolve(); }
      };
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.send({ id, barrier: true }, error => { if (error) { finish(); reject(error); } });
    });
  }

  async function pauseLinkRow() {
    if (!pauseRows) throw new Error("This broker fixture cannot pause admission");
    const child = broker!;
    const id = ++nextCall;
    const armed = waitingSignal(), paused = waitingSignal();
    const onMessage = (message: { id: number; row?: "armed" | "paused" }) => {
      if (message.id !== id) return;
      if (message.row === "armed") armed.ready();
      if (message.row === "paused") { child.off("message", onMessage); paused.ready(); }
    };
    child.on("message", onMessage);
    child.send({ id, row: "arm" });
    await armed.promise;
    return { paused: paused.promise.then(() => {}), release: () => { child.send({ id, row: "release" }); } };
  }

  async function start() {
    broker = startTestBroker(process.execPath, [entry], {
      env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: agentDir, SPIDER_GLOBAL_ROOT: root },
      stdio: role === "box" || pauseRows ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    }, "suite");
    const [line] = await once(broker.stdout!, "data");
    expect(String(line)).toContain("Intercom broker started");
  }
  async function stop() {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (broker) await stopTestBroker(broker);
    broker = undefined;
  }
  function connect(): FixtureConnection {
    const socket = net.connect(join(agentDir, "intercom", "broker.sock"));
    sockets.add(socket);
    const inbox = frameInbox(socket);
    socket.on("close", () => sockets.delete(socket));
    return { socket, frames: inbox.frames, send: (frame: unknown) => writeMessage(socket, frame), take: inbox.take };
  }
  async function lookup(sessionId: string): Promise<PinnedEndpoint> {
    const reply = await request({ kind: "lookup", scopeId, selector: { by: "id", value: sessionId } });
    expect(reply).toMatchObject({ kind: "matches", rows: [expect.objectContaining({ sessionId })] });
    const { endpointEpoch, pin } = (reply as { rows: RosterRow[] }).rows[0];
    return { machineId, scopeId, sessionId, endpointEpoch, pin };
  }
  async function register(sessionId: string, homeEpoch?: number) {
    const peer = connect();
    peer.send({ type: "register", sessionId: `live-${sessionId}`, scopeId, features: [INTERCOM_LINK_FEATURE], session: {
      address: { sessionId, scopeId }, ...(homeEpoch === undefined ? {} : { v0HomeEpoch: homeEpoch }),
      cwd: "/fixture", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1,
    } });
    await peer.take("registered");
    return peer;
  }
  beforeAll(async () => {
    await buildIntercomFixture(buildDir);
    if (role !== "box" && !pauseRows) return;
    // Only the fixture bundle has this hook. The parent owns the IPC channel;
    // socket peers cannot seed the outbox or bypass source admission.
    const startup = "new IntercomBroker().start();";
    const bundle = readFileSync(entry, "utf8");
    if (!bundle.includes(startup)) throw new Error("Missing broker startup for outbox fixture");
    writeFileSync(entry, bundle.replace(startup, `
      const fixtureBroker = new IntercomBroker();
      fixtureBroker.start();
      ${pauseRows ? `
        const readRow = fixtureBroker.linkRow.bind(fixtureBroker);
        let pause;
        fixtureBroker.linkRow = async (...args) => {
          const row = await readRow(...args);
          const gate = pause;
          if (gate) {
            pause = undefined;
            process.send({ id: gate.id, row: "paused" });
            await gate.promise;
          }
          return row;
        };
      ` : ""}
      let releaseRow;
      process.on("message", async ({ id, hubId, operation, prime, row, deadlineMs, barrier }) => {
        if (barrier) { process.send({ id, barrier: true }); return; }
        ${pauseRows ? `
          if (row === "arm") {
            const promise = new Promise(resolve => { releaseRow = resolve; });
            pause = { id, promise };
            process.send({ id, row: "armed" });
            return;
          }
          if (row === "release") { releaseRow?.(); return; }
        ` : ""}
        const links = fixtureBroker.relayLinks;
        const ports = { recheck: () => true };
        const primingPoll = prime && links.pollLink(prime, ports);
        const pending = links.submitLink(hubId, operation, performance.now() + (deadlineMs ?? 60_000));
        process.send({ id, ready: true });
        if (primingPoll) {
          await primingPoll;
          await links.pollLink({ ...prime, holdMs: 0, pollId: "prime-result", result: {
            kind: "result", machineId: hubId, generation: prime.generation, operationId: operation.operationId,
            for: "deliver", outcome: { kind: "socket_delivered", id: operation.message.id },
          } }, ports);
        }
        process.send({ id, result: await pending });
      });
    `));
  }, 30_000);
  beforeEach(async () => {
    root = mkdtempSync(join(testTmpDir(), "lb-root-"));
    agentDir = mkdtempSync(join(testTmpDir(), "lb-agent-"));
    db = openDb(join(root, "spider.db"));
    migrate(db, "global", { machineId, globalRoot: root });
    db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
    mkdirSync(join(root, "roam"), { mode: 0o700 });
    setRole(role);
    writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
    await start();
  });
  afterEach(async () => {
    await stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  afterAll(() => rmSync(buildDir, { recursive: true, force: true }));
  return { connect, register, lookup, request, stop, start, setRole, primePoll, offer, outboxBarrier, pauseLinkRow,
    get db() { return db; }, get agentDir() { return agentDir; },
    get intercomDir() { return join(agentDir, "intercom"); },
  };
}
