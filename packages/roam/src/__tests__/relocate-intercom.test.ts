import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrate, openDb } from "@spider/db-core";
import { testTmpDir } from "@spider/intercom/test-support";
import { parseV0AgentReply, parseV0AgentRequest, parseV0RelayAgentRequest, V0_INTERCOM_BYTES, type V0AgentRequest, type V0Endpoint, type V0Text } from "@spider/intercom/roam-v0";
import type { Peer } from "../contracts";
import { main } from "../cli";
import { openJournal } from "../journal";
import { readV0Routes } from "../relocate/intercom-routes";
import { readLocalIdentity } from "../runtime";
import { revokeMachine } from "../revocation";

const MAC = "11111111-1111-4111-8111-111111111111";
const BOX = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const roots: string[] = [];

function machineFixture(machineId: string): { root: string; agentDir: string } {
  const root = mkdtempSync(join(testTmpDir(), "ic2-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  mkdirSync(join(root, "herdr"), { mode: 0o700 });
  mkdirSync(agentDir, { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), JSON.stringify({
    enabled: true, role: machineId === MAC ? "hub" : "box", machineId, hubMachineId: MAC,
    peers: [], discoveryRoots: [], coreUnit: "core.service",
  }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(join(root, "roam", "intercom-v0.json"), JSON.stringify({
    version: 1, sendTo: [], acceptFrom: machineId === MAC ? [] : [{ machineId: MAC, alias: "mac" }],
  }), { mode: 0o600 });
  writeFileSync(join(root, "herdr", "config.json"), JSON.stringify({
    mode: "core-only", core: { binary: "/usr/bin/env", config: join(root, "core.toml") },
    globalRoot: root, agentDirectory: agentDir, shellRc: join(root, "shell.rc"), machines: [],
  }), { mode: 0o600 });
  const db = openDb(join(root, "spider.db"));
  try {
    migrate(db, "global", { machineId, globalRoot: root });
    db.prepare("UPDATE roam_meta SET store_key='global' WHERE id=1").run();
    const insert = db.prepare("INSERT INTO session_homes(session_id,machine_id,epoch,updated_at,state) VALUES (?,?,?,1,'running')");
    insert.run("alice", MAC, 1);
    insert.run("ben", BOX, 2);
  } finally { db.close(); }
  return { root, agentDir };
}
function boxFixture() { return machineFixture(BOX); }
function peer(machineId: string, name: string, fixture: { root: string; agentDir: string }): Peer {
  return { machineId, alias: name, node: "/node", pi: "/pi", cli: "/spider", core: "/core",
    globalRoot: fixture.root, agentDir: fixture.agentDir };
}
function configure(root: string, sendTo: readonly Peer[], acceptFrom: readonly { machineId: string; alias: string }[]) {
  writeFileSync(join(root, "roam", "intercom-v0.json"), JSON.stringify({ version: 1, sendTo, acceptFrom }), { mode: 0o600 });
}
function forgetPeer(root: string, machineId: string) {
  const file = join(root, "roam", "journal.db");
  openJournal(file);
  const db = openDb(file);
  try { revokeMachine(db, machineId); } finally { db.close(); }
}
const message: V0Text = { id: "message-1", timestamp: 123, text: "hello" };

const ben: V0Endpoint = {
  address: { sessionId: "ben", scopeId: "scope-1" }, name: "ben", homeEpoch: 2, endpointEpoch: "ben-connection",
};
const findBen: V0AgentRequest = {
  version: 1, requestId: "request-1", toMachineId: BOX, kind: "lookup",
  from: { machineId: MAC, address: { sessionId: "alice", scopeId: "scope-1" }, name: "alice", homeEpoch: 1, endpointEpoch: "alice-connection" },
  selector: { by: "name", value: "ben" },
};


afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("roaming intercom configuration", () => {
  it("parses a correlated reply-only refusal", () => {
    const reply = { version: 1, requestId: "request-1", machineId: BOX, kind: "refused", code: "reply-only" };
    expect(parseV0AgentReply(reply)).toEqual(reply);
  });

  it("parses only a bounded relay envelope for lookup or delivery", () => {
    const deliver = { version: 1, requestId: "delivery-1", toMachineId: BOX, from: findBen.from,
      kind: "deliver", target: ben, message } as const;
    const relay = { version: 2, relayId: OTHER, request: findBen };
    expect(parseV0RelayAgentRequest(relay)).toEqual(relay);
    expect(parseV0RelayAgentRequest({ ...relay, request: deliver })).toEqual({ ...relay, request: deliver });
    expect(parseV0AgentRequest(relay)).toBeNull();
    expect(parseV0AgentRequest(findBen)).toEqual(findBen);
    for (const wrong of [findBen, { ...relay, version: 1 }, { ...relay, relayId: "" }, { ...relay, extra: true },
      { ...relay, request: { ...findBen, version: 2 } }, { ...relay, request: { ...deliver, kind: "ask", timeoutMs: 2000 } },
      { ...relay, request: { ...deliver, message: { ...message, text: "x".repeat(V0_INTERCOM_BYTES) } } }]) {
      expect(parseV0RelayAgentRequest(wrong)).toBeNull();
    }
  });

  it("reads the ninth direct v1 hub route without changing the v2 cap", () => {
    const hub = machineFixture(MAC);
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    const config = readLocalIdentity(hub.root), file = join(hub.root, "roam", "intercom-v0.json");
    const aliases = ["box-a", "box-b", "box-c", "box-d", "box-e", "box-f", "box-g", "box-h", "box-i"];
    const sendTo = aliases.map((alias, index) => peer(`10000000-0000-4000-8000-${String(index).padStart(12, "0")}`, alias, hub));
    const write = (value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    write({ version: 2, sendTo: sendTo.slice(0, 8), acceptFrom: [] });
    expect(readV0Routes(hub.root, config).sendTo).toEqual(sendTo.slice(0, 8));
    write({ version: 2, sendTo, acceptFrom: [] });
    expect(() => readV0Routes(hub.root, config)).toThrow("Invalid intercom configuration");
    write({ version: 1, sendTo, acceptFrom: [] });
    expect(readV0Routes(hub.root, config).sendTo.map(peer => peer.alias)).toEqual(aliases);
  });

  it("drops a forgotten UUID from the version 2 hub direct route list", () => {
    const hub = machineFixture(MAC), forgotten = peer(BOX, "box", boxFixture()), active = peer(OTHER, "active", machineFixture(OTHER));
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    writeFileSync(join(hub.root, "roam", "intercom-v0.json"), JSON.stringify({ version: 2, sendTo: [forgotten, active], acceptFrom: [] }));
    const config = readLocalIdentity(hub.root);
    expect(readV0Routes(hub.root, config).sendTo).toEqual([forgotten, active]);
    forgetPeer(hub.root, BOX);
    expect(readV0Routes(hub.root, config).sendTo).toEqual([active]);
  });

  it("rejects case-folded duplicate aliases in a direct hub route file", () => {
    const hub = machineFixture(MAC);
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    configure(hub.root, [peer(BOX, "Box-A", hub), peer(OTHER, "box-a", hub)], []);
    expect(() => readV0Routes(hub.root, readLocalIdentity(hub.root))).toThrow("Invalid intercom routes");
  });

  it("applies the 65,536-byte direct route file bound before parsing", () => {
    const hub = machineFixture(MAC);
    vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
    const file = join(hub.root, "roam", "intercom-v0.json"), config = readLocalIdentity(hub.root);
    const route = JSON.stringify({ version: 1, sendTo: [peer(BOX, "box-a", hub)], acceptFrom: [] });
    writeFileSync(file, route.padEnd(65_536), { mode: 0o600 });
    expect(readV0Routes(hub.root, config).sendTo.map(peer => peer.alias)).toEqual(["box-a"]);
    writeFileSync(file, route.padEnd(65_537), { mode: 0o600 });
    expect(() => readV0Routes(hub.root, config)).toThrow("Unsafe intercom configuration");
  });

  it("does not make a malformed intercom file a relocate prerequisite", async () => {
    const sender = machineFixture(MAC);
    vi.stubEnv("SPIDER_GLOBAL_ROOT", sender.root);
    writeFileSync(join(sender.root, "roam", "intercom-v0.json"), "{invalid", { mode: 0o600 });
    const relocate = vi.fn(async () => ({ ok: false as const, step: "check" as const, home: null, moveId: null,
      refusal: { code: "session-not-found" as const, message: "No session.", nextStep: "Choose a session." } }));
    const services = { relocate, setHome: vi.fn(async () => ({ ok: false as const, refusal: {
      code: "destination-copy-missing" as const, message: "No copy.", nextStep: "Choose a copy." } })) };
    let output = "";
    const code = await main(["roam", "relocate", "alice", "mac", "--json"],
      { out: text => { output += text; }, err: () => {} },
      { v0: { services, catalog: [{ id: "alice", name: "alice" }] } });
    expect(code).toBe(1);
    expect(relocate).toHaveBeenCalledOnce();
    expect(JSON.parse(output)).toMatchObject({ refusal: { code: "session-not-found" } });
  });
});
