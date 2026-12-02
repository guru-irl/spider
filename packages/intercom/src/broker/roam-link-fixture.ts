import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { migrate, openDb } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { DEFAULT_LIMITS, disabledIntercom } from "@spider/roam/contracts";
import { buildIntercom } from "../../../../scripts/build-intercom.mjs";
import { INTERCOM_LINK_FEATURE, type HubLinkDelivery, type PinnedEndpoint, type RosterRow } from "../roam-link.js";
import { startTestBroker, stopTestBroker, testBrokerEnv, testTmpDir } from "../test-support.js";
import { createMessageReader, writeMessage } from "./framing.js";
import { requestLinkBroker } from "./roam-link-client.js";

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
}

export function waitingSignal(): { promise: Promise<"waiting">; ready(): void } {
  let ready!: () => void;
  const promise = new Promise<"waiting">(resolve => { ready = () => resolve("waiting"); });
  return { promise, ready };
}

export function useLinkBroker(): LinkBrokerFixture {
  const buildDir = mkdtempSync(join(testTmpDir(), "lb-build-"));
  let root: string, agentDir: string, db: ReturnType<typeof openDb>;
  let broker: ReturnType<typeof startTestBroker> | undefined;
  const sockets = new Set<net.Socket>();
  const request: LinkBrokerFixture["request"] = (operation, signal) => requestLinkBroker(agentDir, operation, signal);

  async function start() {
    broker = startTestBroker(process.execPath, [join(buildDir, "broker.mjs")], {
      env: { ...testBrokerEnv(), PI_CODING_AGENT_DIR: agentDir, SPIDER_GLOBAL_ROOT: root },
      stdio: ["ignore", "pipe", "pipe"],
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
    const frames: Record<string, unknown>[] = [];
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", createMessageReader(value => frames.push(value as Record<string, unknown>), err => socket.destroy(err)));
    return {
      socket, frames,
      send: (frame: unknown) => writeMessage(socket, frame),
      take: (type: string) => vi.waitFor(() => {
        const index = frames.findIndex(frame => frame.type === type);
        if (index < 0) throw new Error(`Missing broker frame: ${type}`);
        return frames.splice(index, 1)[0];
      }, { timeout: 3000, interval: 5 }),
    };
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
  beforeAll(async () => { await buildIntercom(buildDir); }, 30_000);
  beforeEach(async () => {
    root = mkdtempSync(join(testTmpDir(), "lb-root-"));
    agentDir = mkdtempSync(join(testTmpDir(), "lb-agent-"));
    db = openDb(join(root, "spider.db"));
    migrate(db, "global", { machineId, globalRoot: root });
    db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
    mkdirSync(join(root, "roam"), { mode: 0o700 });
    writeFileSync(join(root, "roam", "config.json"), JSON.stringify({
      enabled: true, role: "hub", machineId, hubMachineId: machineId, peers: [], discoveryRoots: [],
      coreUnit: "core", syncMs: 10_000, limits: DEFAULT_LIMITS, intercom: disabledIntercom(),
    }), { mode: 0o600 });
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
  return { connect, register, lookup, request, stop, start,
    get db() { return db; }, get agentDir() { return agentDir; },
    get intercomDir() { return join(agentDir, "intercom"); },
  };
}
