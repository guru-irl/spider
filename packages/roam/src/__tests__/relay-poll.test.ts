import type { LinkDelivery, LinkResult } from "@spider/intercom/roam-link";
import { decodeNegotiatedPoll, encodeNegotiatedReply } from "@spider/intercom/broker/roam-relay-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testTmpDir } from "@spider/intercom/test-support";
import { V0_INTERCOM_MS, V0_TEXT_BYTES } from "@spider/intercom/roam-v0";
import {
  decodeRelayPoll, decodeRelayPollReply, encodeRelayPoll, encodeRelayPollReply, RELAY_MAX_SLOTS,
  type RelayPoll, type RelayResult, type RelaySubmit,
} from "@spider/intercom/relay-protocol";
import { main } from "../cli";
import type { Peer } from "../contracts";
import { readLocalIdentity } from "../runtime";
import { readV0Routes } from "../relocate/intercom-routes";
import { runNegotiatedRelayPoll, type NegotiatedRelayPollOptions } from "../relocate/relay-poll";

const RELAY = "11111111-1111-4111-8111-111111111111";
const ORIGIN = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const relay = { machineId: RELAY, alias: "hub.invalid" };
const peer: Peer = { machineId: ORIGIN, alias: "origin.invalid", node: "/node", pi: "/pi", cli: "/spider", core: "/core",
  globalRoot: "/fixture/root", agentDir: "/fixture/agent" };
const hello = { type: "hello", version: 1, relay, toMachineId: ORIGIN, linkId: "link-1", pollId: "poll-1" } as const;
const reach = { type: "reach", peers: [relay] } as const;
const ready = { type: "ready", version: 1, machineId: ORIGIN, linkId: "link-1", pollId: "poll-1", ok: true } as const;
const origin = { machineId: ORIGIN, address: { sessionId: "sender", scopeId: "scope" }, name: "origin",
  homeEpoch: 1, endpointEpoch: "origin-epoch" };
const submit = (id: string, text = "test message"): RelaySubmit => ({ type: "submit", kind: "send", from: origin,
  target: { machineId: RELAY, selector: { by: "name", value: "recipient" }, homeEpoch: 2 }, message: { id, timestamp: 1, text } });
const delivered = (id: string): RelayResult => ({ type: "result", messageId: id, attempted: true,
  outcome: { kind: "socket_delivered", id } });
const lines = (...values: unknown[]): Buffer => Buffer.from(values.map(value => `${JSON.stringify(value)}\n`).join(""));
const roots: string[] = [];

function localConfig(machineId = ORIGIN) {
  const root = mkdtempSync(join(testTmpDir(), "links-"));
  roots.push(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
  for (const dir of ["roam", "herdr", "agent"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const write = (file: string, data: unknown) => writeFileSync(join(root, file), JSON.stringify(data), { mode: 0o600 });
  write("roam/config.json", { enabled: true, role: machineId === RELAY ? "hub" : "box", machineId, hubMachineId: RELAY,
    peers: [], discoveryRoots: [], coreUnit: "fixture.service" });
  write("roam/machine.json", { machineId });
  const agentDir = join(root, "agent");
  write("herdr/config.json", { mode: "core-only", core: { binary: "/usr/bin/env", config: join(root, "core.toml") }, globalRoot: root,
    agentDirectory: agentDir, shellRc: join(root, "shell.rc"), machines: [] });
  return { root, agentDir, config: readLocalIdentity(root), writeRoutes: (data: unknown) => write("roam/intercom-v0.json", data) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("rejects retired private sender entry points", async () => {
  const { root, writeRoutes } = localConfig();
  writeRoutes({ version: 2, sendTo: [], acceptFrom: [relay], relays: [RELAY] });
  const output: string[] = [];
  const io = { out: (chunk: string) => output.push(chunk), err() {} };
  const lookup = { version: 1, requestId: "retired", toMachineId: ORIGIN, kind: "lookup",
    from: { machineId: RELAY, address: { sessionId: "sender", scopeId: null }, name: "sender", homeEpoch: 1, endpointEpoch: "epoch" },
    selector: { by: "name", value: "recipient" } };
  const base = ["--global-root", root, "roam", "agent", "--v0"];
  expect(await main([...base, "intercom"], io, { stdin: Buffer.from(JSON.stringify(lookup)) })).not.toBe(0);
  expect(await main([...base, "link", "--hold-ms", "0"], io, { stdin: lines(hello, reach) })).not.toBe(0);
  expect(await main([...base, "relay"], io)).not.toBe(0);
});

describe("private relay configuration and batches", () => {
  it("keeps version 1 exact and defaults the optional version 2 fields", () => {
    const { root, config, agentDir, writeRoutes } = localConfig();
    const base = { sendTo: [], acceptFrom: [relay] };
    writeRoutes({ version: 1, ...base });
    expect(readV0Routes(root, config)).toEqual({ version: 1, ...base, agentDir, relays: [], linkTo: [] });
    writeRoutes({ version: 1, ...base, relays: [] });
    expect(() => readV0Routes(root, config)).toThrow();
    writeRoutes({ version: 2, ...base });
    expect(readV0Routes(root, config)).toEqual({ version: 2, ...base, agentDir, relays: [], linkTo: [] });
    writeRoutes({ version: 2, ...base, receiveFrom: [] });
    expect(() => readV0Routes(root, config)).toThrow();
    writeRoutes({ version: 2, ...base });
    chmodSync(join(root, "roam", "intercom-v0.json"), 0o644);
    expect(() => readV0Routes(root, config)).toThrow();
  });

  it("keeps the configured order and links only from a listed relay to pinned sendTo peers", () => {
    const { root, config, writeRoutes } = localConfig(RELAY);
    const otherPeer = { ...peer, machineId: OTHER, alias: "other.invalid" };
    const routes = { version: 2, sendTo: [peer, otherPeer], acceptFrom: [], relays: [OTHER, RELAY], linkTo: [OTHER, ORIGIN] };
    writeRoutes(routes);
    expect(readV0Routes(root, config)).toMatchObject({ relays: [OTHER, RELAY], linkTo: [OTHER, ORIGIN], acceptFrom: [] });
    for (const invalid of [{ ...routes, sendTo: [peer] }, { ...routes, relays: [OTHER] },
      { ...routes, relays: [RELAY, RELAY] }, { ...routes, linkTo: [ORIGIN, ORIGIN] }, { ...routes, linkTo: ["other.invalid"] }]) {
      writeRoutes(invalid);
      expect(() => readV0Routes(root, config)).toThrow();
    }
  });

  it("accepts a full batch of independently bounded submissions", () => {
    const submissions = Array.from({ length: 16 }, (_, i) => submit(`m-${i}`, "x".repeat(V0_TEXT_BYTES)));
    const fullBatch = lines(ready, ...submissions);
    expect(fullBatch.byteLength).toBeGreaterThan(1024 * 1024);
    expect(decodeRelayPollReply(fullBatch).submissions).toEqual(submissions);
    expect(decodeRelayPollReply(encodeRelayPollReply({ ready, submissions }))).toEqual({ ready, submissions });
    expect(() => decodeRelayPollReply(lines(ready, ...submissions, submit("m-17")))).toThrow();
  });

  it("counts the LF in the frame limit and rejects invalid UTF-8", () => {
    const header = JSON.stringify(ready);
    const fits = Buffer.from(header.padEnd(262_143, " ") + "\n");
    const tooBig = Buffer.from(header.padEnd(262_144, " ") + "\n");
    expect(decodeRelayPollReply(fits).ready).toEqual(ready);
    expect(() => decodeRelayPollReply(tooBig)).toThrow("Invalid relay poll protocol");
    const malformed = lines(ready, submit("m-1"));
    malformed[malformed.indexOf("test message")] = 0xff;
    expect(() => decodeRelayPollReply(malformed)).toThrow("Invalid relay poll protocol");
    expect(() => decodeRelayPollReply(lines(ready, submit("m-1", "\\".repeat(V0_TEXT_BYTES / 2 + 1))))).toThrow();
  });

  it("rejects extra fields, incomplete batches, reordered headers, and result IDs that do not match", () => {
    const poll: RelayPoll = { holdMs: 0, hello, reach, results: [delivered("sent")] };
    expect(decodeRelayPoll(encodeRelayPoll(poll), 0)).toEqual(poll);
    const malformedPolls = [lines(hello), lines(hello, hello, reach), lines(reach, hello), lines({ ...hello, holdMs: 0 }, reach),
      lines(hello, reach, { ...delivered("sent"), outcome: { kind: "socket_delivered", id: "another" } }),
      lines(hello, reach, { ...delivered("sent"), attempted: false }),
      lines(hello, reach, ...Array.from({ length: 17 }, (_, i) => delivered(`result-${i}`)))];
    for (const bytes of malformedPolls) expect(() => decodeRelayPoll(bytes, 0)).toThrow("Invalid relay poll protocol");
    expect(() => decodeRelayPoll(lines(hello, reach, delivered("sent")), 20_000)).toThrow();
    for (const bytes of [lines(ready, ready), lines(ready).subarray(0, -1), lines({ ...ready, ok: false, code: "unauthorized" }, submit("bad")),
      lines(ready, { ...submit("bad"), from: { ...origin, pid: 123 } }),
      lines(ready, { ...submit("bad"), kind: "ask", timeoutMs: 540_001 }),
      lines(ready, { ...submit("bad"), target: { machineId: RELAY, selector: { by: "id", value: "recipient" }, homeEpoch: 0 } })]) {
      expect(() => decodeRelayPollReply(bytes)).toThrow("Invalid relay poll protocol");
    }
  });


});

const tick = () => vi.advanceTimersByTimeAsync(0);

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

it("reopens a negotiated hold immediately and sends results independently, only from the polled origin", async () => {
  vi.useFakeTimers({ now: 0 });
  const controller = new AbortController();
  const calls: { holdMs: number; reply(...items: LinkDelivery[]): void; result?: LinkResult }[] = [];
  const context = { machineId: ORIGIN, generation: "g" };
  const endpoint = { machineId: ORIGIN, sessionId: "sender", scopeId: null, endpointEpoch: "e", pin: { kind: "resident" as const } };
  const offer: LinkDelivery = { kind: "deliver", delivery: "send", from: endpoint, generation: "g", operationId: "good",
    toMachineId: RELAY, target: { ...endpoint, machineId: RELAY }, message: { id: "message-id", text: "text", timestamp: 1 } };
  const finish = deferred<LinkResult>();
  const forwarded: unknown[] = [];
  const loop = runNegotiatedRelayPoll({ context, hubId: RELAY, brokerInstanceId: "instance", peer, signal: controller.signal,
    async checkCurrent() { return true; },
    async forward(origin, operation) { forwarded.push([origin, operation.operationId]); return finish.promise; },
    transport: { async exec(_peer, _argv, options) {
      const poll = decodeNegotiatedPoll(options.stdin!);
      const d = deferred<Buffer>();
      const abort = () => d.reject(new Error("stopped"));
      options.signal!.addEventListener("abort", abort, { once: true });
      calls.push({ holdMs: poll.holdMs, result: poll.result, reply(...submissions) {
        d.resolve(encodeNegotiatedReply(poll, { ok: true, submissions }));
      } });
      try { return await d.promise; } finally { options.signal!.removeEventListener("abort", abort); }
    } },
  });
  try {
    await tick();
    expect(calls.map(call => call.holdMs)).toEqual([20_000]);
    calls[0].reply(offer, { ...offer, operationId: "foreign", from: { ...endpoint, machineId: OTHER },
      message: { ...offer.message, id: "foreign-message" } });
    await tick();
    expect(forwarded).toEqual([[context, "good"]]);
    expect(calls.map(call => call.holdMs).sort((a, b) => a - b)).toEqual([0, 20_000, 20_000]);
    const quick = calls.find(call => call.holdMs === 0)!;
    expect(quick.result).toMatchObject({ operationId: "foreign", outcome: { kind: "refused", code: "unauthorized" } });
    quick.reply();
    finish.resolve({ kind: "result", machineId: RELAY, generation: "g", operationId: "good", for: "deliver", outcome: { kind: "socket_delivered", id: "message-id" } });
    await tick();
    expect(calls[3]).toMatchObject({ holdMs: 0, result: { operationId: "good", outcome: { kind: "socket_delivered" } } });
    expect(Date.now()).toBe(0);
  } finally { controller.abort(); await loop; }
});


it("runs ready negotiated results concurrently with one generation check per call", async () => {
  vi.useFakeTimers({ now: 0 });
  const stop = new AbortController();
  const calls: { holdMs: number; reply(...items: LinkDelivery[]): void; result?: LinkResult }[] = [];
  const checkCurrent = vi.fn(async () => true);
  const loop = runNegotiatedRelayPoll({ context: { machineId: ORIGIN, generation: "g" }, hubId: RELAY,
    brokerInstanceId: "instance", peer, signal: stop.signal, checkCurrent,
    async forward(_origin, operation) { return negotiatedDeliveryResult(operation as LinkDelivery); },
    transport: { async exec(_peer, _argv, options) {
      const poll = decodeNegotiatedPoll(options.stdin!);
      const d = deferred<Buffer>();
      const abort = () => d.reject(new Error("stopped"));
      options.signal!.addEventListener("abort", abort, { once: true });
      calls.push({ holdMs: poll.holdMs, result: poll.result, reply(...submissions) {
        d.resolve(encodeNegotiatedReply(poll, { ok: true, submissions }));
      } });
      try { return await d.promise; } finally { options.signal!.removeEventListener("abort", abort); }
    } },
  });
  try {
    await tick();
    const ids = ["one", "two", "three", "four", "five"];
    calls[0].reply(...ids.map(negotiatedOffer));
    await tick();
    const quick = () => calls.filter(call => call.holdMs === 0);
    expect(quick().map(call => call.result?.operationId)).toEqual(ids.slice(0, 4));
    expect(checkCurrent).toHaveBeenCalledTimes(5); // Completed hold plus four result calls.
    quick()[0].reply();
    await tick();
    expect(quick().map(call => call.result?.operationId)).toEqual(ids);
  } finally { stop.abort(); await loop; }
});

function negotiatedOffer(id: string): LinkDelivery {
  const endpoint = { machineId: ORIGIN, sessionId: "sender", scopeId: null, endpointEpoch: "e", pin: { kind: "resident" as const } };
  return { kind: "deliver", delivery: "send", from: endpoint, generation: "g", operationId: id,
    toMachineId: RELAY, target: { ...endpoint, machineId: RELAY }, message: { id: `m-${id}`, text: "text", timestamp: 1 } };
}
function negotiatedDeliveryResult(operation: LinkDelivery): LinkResult {
  return { kind: "result", machineId: RELAY, generation: "g", operationId: operation.operationId,
    for: "deliver", outcome: { kind: "socket_delivered", id: operation.message.id } };
}


function negotiatedDriver(forward: NegotiatedRelayPollOptions["forward"]) {
  vi.useFakeTimers({ now: 0 });
  const stop = new AbortController();
  const calls: { holdMs: number; result?: LinkResult; reply(...items: LinkDelivery[]): void }[] = [];
  const loop = runNegotiatedRelayPoll({ context: { machineId: ORIGIN, generation: "g" }, hubId: RELAY, peer,
    brokerInstanceId: "instance", signal: stop.signal, async checkCurrent() { return true; }, forward,
    transport: { async exec(_peer, _argv, options) {
      const poll = decodeNegotiatedPoll(options.stdin!);
      const d = deferred<Buffer>();
      const abort = () => d.reject(new Error("stopped"));
      options.signal!.addEventListener("abort", abort, { once: true });
      calls.push({ holdMs: poll.holdMs, result: poll.result, reply(...submissions) {
        d.resolve(encodeNegotiatedReply(poll, { ok: true, submissions }));
      } });
      try { return await d.promise; } finally { options.signal!.removeEventListener("abort", abort); }
    } },
  });
  return { calls, stop, loop };
}

it("aborts a stalled negotiated forward and sends an unknown result at its deadline", async () => {
  let forwarding: AbortSignal | undefined;
  const { calls, stop, loop } = negotiatedDriver(async (_origin, _operation, signal) => {
    forwarding = signal;
    return new Promise<LinkResult>(() => {});
  });
  try {
    await tick();
    calls[0].reply(negotiatedOffer("stalled"));
    await tick();
    await vi.advanceTimersByTimeAsync(V0_INTERCOM_MS - 1);
    expect(forwarding?.aborted).toBe(false);
    expect(calls.filter(call => call.result)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(forwarding?.aborted).toBe(true);
    expect(calls.find(call => call.result)?.result).toMatchObject({ operationId: "stalled", outcome: { kind: "unknown", id: "m-stalled" } });
  } finally { stop.abort(); await loop; }
});


it("waits for forward cleanup after aborting a negotiated generation", async () => {
  const cleanup = deferred<LinkResult>();
  let forwardedSignal: AbortSignal | undefined;
  const { calls, stop, loop } = negotiatedDriver(async (_origin, _operation, signal) => {
    forwardedSignal = signal;
    return cleanup.promise;
  });
  let stopped = false;
  void loop.then(() => { stopped = true; });
  try {
    await tick();
    const offer = negotiatedOffer("draining");
    calls[0].reply(offer);
    await tick();
    stop.abort();
    await tick();
    expect(forwardedSignal?.aborted).toBe(true);
    expect(stopped).toBe(false);
    cleanup.resolve(negotiatedDeliveryResult(offer));
    await expect(loop).resolves.toBe("relay-stopping");
    expect(calls.some(call => call.result)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally { stop.abort(); cleanup.resolve(negotiatedDeliveryResult(negotiatedOffer("draining"))); await loop; }
});


it("stops opening holds near the negotiated ID limit and drains the last result", async () => {
  const { calls, stop, loop } = negotiatedDriver(async (_origin, operation) => negotiatedDeliveryResult(operation as LinkDelivery));
  let done = false;
  void loop.then(() => { done = true; });
  try {
    await tick();
    // Fill the generation to 4080 IDs, leaving room for exactly one full reply.
    let hold = calls[0];
    let cursor = 1;
    for (let base = 0; base < 4096 - RELAY_MAX_SLOTS; base += RELAY_MAX_SLOTS) {
      hold.reply(...Array.from({ length: RELAY_MAX_SLOTS }, (_, i) => negotiatedOffer(`m-${base + i}`)));
      let returned = 0;
      while (returned < RELAY_MAX_SLOTS) {
        await tick();
        const next = calls.slice(cursor);
        expect(next.length).toBeGreaterThan(0);
        cursor = calls.length;
        for (const call of next) {
          if (call.holdMs) hold = call;
          else { call.reply(); returned++; }
        }
      }
    }
    hold.reply(negotiatedOffer("last"));
    await tick();
    expect(calls.slice(cursor).map(call => call.holdMs)).toEqual([0]);
    expect(done).toBe(false);
    expect(calls[cursor].result?.operationId).toBe("last");
    calls[cursor].reply();
    await expect(loop).resolves.toBe("changed");
  } finally { stop.abort(); await loop; }
});

it("refuses an operation ID repeated in a later reply after its result was sent", async () => {
  const forward = vi.fn<NegotiatedRelayPollOptions["forward"]>(async (_origin, operation) =>
    negotiatedDeliveryResult(operation as LinkDelivery));
  const { calls, stop, loop } = negotiatedDriver(forward);
  try {
    await tick();
    calls[0].reply(negotiatedOffer("once"));
    await tick();
    const result = calls.find(call => call.result)!;
    expect(result.result?.operationId).toBe("once");
    result.reply();
    await tick();
    calls.filter(call => call.holdMs)[1].reply(negotiatedOffer("once"));
    await tick();
    expect(forward).toHaveBeenCalledTimes(1);
    await expect(loop).resolves.toBe("protocol-error");
  } finally { stop.abort(); await loop; }
});
