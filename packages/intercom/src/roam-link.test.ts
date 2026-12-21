import { describe, expect, it, vi } from "vitest";
import * as relayProtocol from "./relay-protocol.js";
import {
  decodeBoxToHubLinkOperation as decodeLinkOperation, decodeHubToBoxLinkOperation,
  decodeLinkOperation as decodeDirectedLinkOperation, decodeHubLinkDelivery, decodeLinkFrame, decodeLinkProbe, decodeLinkProbeReady,
  INTERCOM_LINK_FEATURE, linkDeliveryFits,
  type LinkDelivery, type LinkProbe, type LinkProbeReady, type LinkResult, type PinnedEndpoint,
} from "./roam-link.js";

const source = {
  machineId: "machine-a", scopeId: "scope", sessionId: "session-a", endpointEpoch: "endpoint-a", pin: { kind: "resident" },
} as const satisfies PinnedEndpoint;
const target = {
  machineId: "machine-b", scopeId: "scope", sessionId: "session-b", endpointEpoch: "endpoint-b", pin: { kind: "homed", homeEpoch: 7 },
} as const satisfies PinnedEndpoint;
const header = { toMachineId: "machine-b", generation: "generation-1", operationId: "operation-1" } as const;
const responseHeader = { machineId: "machine-b", generation: "generation-1", operationId: "operation-1" } as const;
const delivery = {
  kind: "deliver", ...header, from: source, target, delivery: "send", fromName: "Sender",
  message: { id: "message-1", timestamp: 123, text: "hello" },
} as const satisfies LinkDelivery;
const lookup = { kind: "lookup", ...header, from: source, selector: { by: "name", value: "Recipient" } } as const;
const roster = { kind: "roster", ...header, from: source } as const;
const row = { sessionId: "session-b", name: "Recipient", endpointEpoch: "endpoint-b", pin: { kind: "homed", homeEpoch: 7 } } as const;
const result = { kind: "result", ...responseHeader, for: "deliver", outcome: { kind: "socket_delivered", id: "message-1" } } as const;
const textLimit = 248 * 1024;
const frameLimit = 256 * 1024;

function frame(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value)}\n`);
}

describe("negotiated intercom wire contract", () => {
  it("rejects_unpinned_and_oversize_link_operations", () => {
    const extraOriginLabel = { ...delivery, originLabel: "not-from-the-hub" };
    const { pin: _pin, ...sourceWithoutPin } = source;
    const oldHomeEpochOnly = { ...delivery, from: { ...sourceWithoutPin, homeEpoch: 7 } };
    const escapedTextAtLimit = "\\".repeat(textLimit / 2);
    const escapedTextOneByteOver248KiB = { ...delivery, message: { ...delivery.message, text: escapedTextAtLimit + "x" } };
    expect(decodeLinkOperation(extraOriginLabel)).toBeNull();
    expect(decodeLinkOperation(oldHomeEpochOnly)).toBeNull();
    expect(decodeLinkOperation(escapedTextOneByteOver248KiB)).toBeNull();
    expect(decodeLinkOperation({ ...delivery, message: { ...delivery.message, text: escapedTextAtLimit } })).not.toBeNull();
    expect(decodeLinkOperation({ ...delivery, delivery: "ask", timeoutMs: 540_001 })).toBeNull();
    expect(decodeLinkOperation({ ...delivery, delivery: "ask", timeoutMs: 540_000 })).not.toBeNull();
    expect(decodeLinkOperation(delivery)).toEqual(delivery);
  });

  it.each([
    ["V0_INTERCOM_BYTES", 256 * 1024],
    ["V0_ASK_MAX_MS", 540_000],
  ])("exposes the shared relay limit %s", (name, value) => {
    expect(relayProtocol).toHaveProperty(name, value);
  });

  it.each([["multibyte", "é"], ["escaped", "\n"]])("counts %s text in its JSON encoding", (_description, character) => {
    const text = character.repeat(textLimit / 2);
    const atLimit = { ...delivery, message: { ...delivery.message, text } };
    const overLimit = { ...delivery, message: { ...delivery.message, text: text + "x" } };
    expect(decodeLinkOperation(atLimit)).toEqual(atLimit);
    expect(decodeLinkOperation(overLimit)).toBeNull();
  });

  it("uses the relay module's frame and ask limits", async () => {
    vi.resetModules();
    vi.doMock("./relay-protocol.js", () => ({ V0_INTERCOM_BYTES: 16 * 1024, V0_ASK_MAX_MS: 200 }));
    try {
      // test-lessons-allow T5: Reload the codec after installing the mocked relay limits.
      const codec = await import("./roam-link.js");
      const ask = { ...delivery, delivery: "ask", timeoutMs: 200 };
      expect(codec.decodeBoxToHubLinkOperation(ask)).toEqual(ask);
      expect(codec.decodeBoxToHubLinkOperation({ ...ask, timeoutMs: 201 })).toBeNull();
      const json = JSON.stringify(delivery);
      const atLimit = Buffer.from(json.padEnd(16 * 1024 - 1, " ") + "\n");
      const overLimit = Buffer.from(json.padEnd(16 * 1024, " ") + "\n");
      expect(codec.decodeLinkFrame(atLimit, codec.decodeBoxToHubLinkOperation)).toEqual(delivery);
      expect(codec.decodeLinkFrame(overLimit, codec.decodeBoxToHubLinkOperation)).toBeNull();
    } finally {
      vi.doUnmock("./relay-protocol.js");
      vi.resetModules();
    }
  });

  it("keeps the capability separate from route and poll versions", () => {
    expect(INTERCOM_LINK_FEATURE).toBe("intercom-link-v1");
    expect(decodeLinkOperation({ ...delivery, version: 1 })).toBeNull();
  });

  it("accepts resident and homed pins, including an unscoped registration", () => {
    const resident = { ...delivery, target: { ...target, pin: { kind: "resident" } } };
    const unscoped = { ...delivery, from: { ...source, scopeId: null }, target: { ...target, scopeId: null } };
    expect(decodeLinkOperation(resident)).toEqual(resident);
    expect(decodeLinkOperation(unscoped)).toEqual(unscoped);
    for (const pin of [{ kind: "resident", homeEpoch: 1 }, { kind: "homed" }, { kind: "homed", homeEpoch: 0 },
      { kind: "homed", homeEpoch: -1 }, { kind: "homed", homeEpoch: 1.5 },
      { kind: "homed", homeEpoch: Number.MAX_SAFE_INTEGER + 1 }, { kind: "other" }, null]) {
      expect(decodeLinkOperation({ ...delivery, target: { ...target, pin } })).toBeNull();
    }
  });

  it("requires exact fields and existing identifier and name bounds", () => {
    for (const invalid of [
      { ...delivery, extra: true },
      { ...delivery, from: { ...source, originLabel: "forged" } },
      { ...delivery, target: { ...target, pid: 123 } },
      { ...delivery, message: { ...delivery.message, attachment: "x" } },
      { ...delivery, message: { ...delivery.message, retryOf: "x" } },
      { ...delivery, fromName: " " },
      { ...delivery, fromName: "x".repeat(257) },
      { ...delivery, fromName: "bad\u0000name" },
      { ...delivery, from: { ...source, sessionId: "x".repeat(257) } },
      { ...delivery, from: { ...source, endpointEpoch: "\n" } },
      { ...delivery, from: { ...source, scopeId: "x".repeat(1025) } },
      { ...delivery, generation: " " },
      { ...delivery, operationId: "bad\u007fid" },
      { ...delivery, message: { ...delivery.message, timestamp: -1 } },
      { ...delivery, message: { ...delivery.message, timestamp: 1.1 } },
      { ...delivery, message: { ...delivery.message, text: null } },
    ]) expect(decodeLinkOperation(invalid)).toBeNull();
    const boundary = { ...delivery, from: { ...source, sessionId: "x".repeat(256), scopeId: "s".repeat(1024) },
      target: { ...target, scopeId: "s".repeat(1024) }, fromName: "n".repeat(256) };
    expect(decodeLinkOperation(boundary)).toEqual(boundary);
  });

  it("requires well-formed UTF-16 in IDs, names, and labels", () => {
    for (const bad of ["name-\ud800", "name-\udc00"]) {
      const badId = { ...delivery, from: { ...source, sessionId: bad } };
      expect(decodeLinkFrame(frame(badId), decodeLinkOperation)).toBeNull();
      expect(decodeLinkOperation({ ...lookup, selector: { by: "name", value: bad } })).toBeNull();
      expect(decodeHubLinkDelivery({ ...delivery, originLabel: bad })).toBeNull();
    }
    const valid = { ...delivery, from: { ...source, sessionId: "name-😀" }, fromName: "Sender 😀" };
    const labelled = { ...valid, originLabel: "Machine 😀" };
    expect(decodeLinkOperation(valid)).toEqual(valid);
    expect(decodeHubLinkDelivery(labelled)).toEqual(labelled);
  });

  it.each([
    ["C0", "\u0001"], ["DEL", "\u007f"], ["C1", "\u0085"],
    ["line separator", "\u2028"], ["paragraph separator", "\u2029"], ["Arabic letter mark", "\u061c"],
    ["left-to-right mark", "\u200e"], ["right-to-left mark", "\u200f"],
    ["left-to-right embedding", "\u202a"], ["right-to-left embedding", "\u202b"],
    ["pop directional formatting", "\u202c"], ["left-to-right override", "\u202d"], ["right-to-left override", "\u202e"],
    ["left-to-right isolate", "\u2066"], ["right-to-left isolate", "\u2067"],
    ["first strong isolate", "\u2068"], ["pop directional isolate", "\u2069"],
  ])("rejects %s in names and labels", (_description, character) => {
    const bad = `before${character}after`;
    expect(decodeLinkOperation({ ...delivery, fromName: bad })).toBeNull();
    expect(decodeLinkOperation({ ...lookup, selector: { by: "name", value: bad } })).toBeNull();
    expect(decodeHubLinkDelivery({ ...delivery, originLabel: bad })).toBeNull();
    const grouped = { kind: "result", ...responseHeader, for: "roster", outcome: { kind: "roster",
      groups: [{ machineId: "machine-b", label: bad, rows: [row] }], issues: [], partial: false } };
    expect(decodeHubToBoxLinkOperation(grouped)).toBeNull();
  });

  it.each([["zero-width space", "\u200b"], ["tag character", "\u{e0061}"]])("rejects a link sender name containing a %s", (_label, character) => {
    expect(decodeLinkOperation({ ...delivery, fromName: `Sen${character}der` })).toBeNull();
  });

  it.each([["zero-width space", "\u200b"], ["tag character", "\u{e0061}"]])("rejects a link message ID containing a %s", (_label, character) => {
    expect(decodeLinkOperation({ ...delivery, message: { ...delivery.message, id: `message${character}-1` } })).toBeNull();
  });

  it("does not route a pinned target through a different machine or scope", () => {
    expect(decodeLinkOperation({ ...delivery, toMachineId: "machine-c" })).toBeNull();
    expect(decodeLinkOperation({ ...delivery, target: { ...target, scopeId: "other" } })).toBeNull();
    expect(decodeLinkOperation({ ...delivery, target: { ...target, scopeId: null } })).toBeNull();
  });

  it("distinguishes send, ask and pinned reply fields", () => {
    const ask = { ...delivery, delivery: "ask", timeoutMs: 540_000 };
    const reply = { ...delivery, ...{ toMachineId: source.machineId, from: target, target: source },
      delivery: "reply", replyTo: delivery.message.id, message: { id: "reply-1", timestamp: 456, text: "answer" } };
    expect(decodeLinkOperation(ask)).toEqual(ask);
    expect(decodeLinkOperation(reply)).toEqual(reply);
    for (const invalid of [
      { ...delivery, delivery: "send", timeoutMs: 1 },
      { ...delivery, delivery: "ask" },
      { ...delivery, delivery: "ask", timeoutMs: 0 },
      { ...delivery, delivery: "ask", timeoutMs: 2.5 },
      { ...delivery, delivery: "ask", timeoutMs: 540_001 },
      { ...delivery, delivery: "reply" },
      { ...reply, replyTo: "" },
      { ...reply, target: { ...source, pin: undefined } },
      { ...reply, from: { ...target, pin: undefined } },
      { ...reply, retryOf: "message-1" },
      { ...delivery, delivery: "other" },
    ]) expect(decodeLinkOperation(invalid)).toBeNull();
  });

  it("keeps lookup and roster requests read-only and pinned", () => {
    const paged = { ...roster, cursor: "session-a" };
    expect(decodeLinkOperation(lookup)).toEqual(lookup);
    expect(decodeLinkOperation(roster)).toEqual(roster);
    expect(decodeLinkOperation(paged)).toEqual(paged);
    for (const invalid of [
      { ...lookup, message: delivery.message },
      { ...lookup, from: { ...source, pin: undefined } },
      { ...lookup, selector: { by: "name", value: "" } },
      { ...lookup, selector: { by: "id", value: "x", originLabel: "spoof" } },
      { ...roster, message: delivery.message },
      { ...roster, cursor: "" },
      { ...roster, cursor: undefined },
    ]) expect(decodeLinkOperation(invalid)).toBeNull();
  });

  it("keeps roster rows limited to the exact advertised fields", () => {
    const named = { kind: "result", ...responseHeader, for: "roster", outcome: { kind: "page", rows: [row], nextCursor: null, complete: true } };
    const unnamedRow = { sessionId: "unnamed", endpointEpoch: "endpoint-2", pin: { kind: "resident" } };
    const partial = { ...named, outcome: { kind: "page", rows: [unnamedRow], nextCursor: "unnamed", complete: false } };
    const budgetStopped = { ...named, outcome: { kind: "page", rows: [], nextCursor: null, complete: false } };
    const match = { kind: "result", ...responseHeader, for: "lookup", outcome: { kind: "matches", rows: [row] } };
    expect(decodeLinkOperation(named)).toEqual(named);
    expect(decodeLinkOperation(partial)).toEqual(partial);
    expect(decodeLinkOperation(budgetStopped)).toEqual(budgetStopped);
    expect(decodeLinkOperation(match)).toEqual(match);
    const inheritedName = Object.assign(Object.create({ name: "not-an-encoded-field" }), unnamedRow);
    expect(decodeLinkOperation({ ...named, outcome: { ...named.outcome, rows: [inheritedName] } })).toBeNull();
    for (const invalidRow of [
      { ...row, cwd: "/extra" }, { ...row, name: "" }, { ...row, name: undefined },
      { ...row, machineId: "machine-b" }, { ...row, endpointEpoch: "" },
      { ...row, pin: { kind: "resident", homeEpoch: 1 } },
    ]) expect(decodeLinkOperation({ ...named, outcome: { ...named.outcome, rows: [invalidRow] } })).toBeNull();
    expect(decodeLinkOperation({ ...named, outcome: { ...named.outcome, nextCursor: "session-b" } })).toBeNull();
    expect(decodeLinkOperation({ ...named, outcome: { ...named.outcome, nextCursor: "" } })).toBeNull();
  });

  it("accepts detailed machine pages without accepting legacy pages from the hub", () => {
    const result = { kind: "result", ...responseHeader, for: "roster", outcome: { kind: "page", machine: true,
      rows: [{ ...row, cwd: "/work", model: "fixture", status: "idle" }], nextCursor: null, complete: true } };
    expect(decodeHubToBoxLinkOperation(result)).toEqual(result);
    expect(decodeLinkOperation(result)).toEqual(result);
    expect(decodeHubToBoxLinkOperation({ ...result, outcome: { ...result.outcome, rows: [] } })).not.toBeNull();
    const { model: _model, ...incomplete } = result.outcome.rows[0];
    expect(decodeHubToBoxLinkOperation({ ...result, outcome: { ...result.outcome, rows: [incomplete] } })).toBeNull();
    expect(decodeHubToBoxLinkOperation({ ...result, outcome: { ...result.outcome, machine: false } })).toBeNull();
    expect(decodeHubToBoxLinkOperation({ ...result, outcome: { ...result.outcome, extra: true } })).toBeNull();
  });

  it("uses no-match rather than an empty matches result", () => {
    const empty = { kind: "result", ...responseHeader, for: "lookup", outcome: { kind: "matches", rows: [] } };
    const noMatch = { ...empty, outcome: { kind: "refused", code: "no-match" } };
    const found = { ...empty, outcome: { kind: "matches", rows: [row] } };
    for (const decode of [decodeLinkOperation, decodeHubToBoxLinkOperation]) {
      expect(decode(empty)).toBeNull();
      expect(decode(noMatch)).toEqual(noMatch);
      expect(decode(found)).toEqual(found);
    }
  });

  it("keeps cross-box routing metadata on the leg that uses it", () => {
    const selected = { kind: "result", ...responseHeader, for: "lookup", outcome: { kind: "matches", rows: [row],
      target: { machineId: "machine-b", label: "Box B", generation: "generation-2" } } };
    const suggested = { ...selected, outcome: { kind: "refused", code: "no-match", suggestion: "box-b.invalid/Recipient" } };
    expect(decodeHubToBoxLinkOperation(selected)).toEqual(selected);
    expect(decodeHubToBoxLinkOperation(suggested)).toEqual(suggested);
    expect(decodeLinkOperation(selected)).toBeNull();
    expect(decodeLinkOperation(suggested)).toBeNull();
    expect(decodeHubToBoxLinkOperation({ ...suggested, outcome: { ...suggested.outcome, code: "changed" } })).toBeNull();
    const relayed = { ...delivery, targetGeneration: "generation-2" };
    expect(decodeLinkOperation(relayed)).toEqual(relayed);
    expect(decodeLinkOperation({ ...relayed, targetGeneration: "" })).toBeNull();
    expect(decodeLinkOperation({ ...relayed, delivery: "reply", replyTo: "ask" })).toBeNull();
    expect(decodeHubToBoxLinkOperation({ ...relayed, originLabel: "Box A" })).toBeNull();
  });

  it("carries grouped partial rosters without adding fields to rows", () => {
    const listed = { kind: "result", ...responseHeader, for: "roster", outcome: { kind: "roster",
      groups: [{ machineId: "machine-b", label: "Box B", rows: [row] }],
      issues: [{ machine: "box-c.invalid", reason: "unreachable" }], partial: true } } satisfies LinkResult;
    expect(decodeHubToBoxLinkOperation(listed)).toEqual(listed);
    for (const invalid of [
      { ...listed, outcome: { ...listed.outcome, groups: [{ machineId: "machine-b", label: "Box B", rows: [{ ...row, machineId: "machine-b" }] }] } },
      { ...listed, outcome: { ...listed.outcome, groups: [{ machineId: "machine-b", label: "Box B", rows: [row], extra: true }] } },
      { ...listed, outcome: { ...listed.outcome, issues: [{ machine: "box-c.invalid", reason: "unreachable", extra: true }] } },
      { ...listed, outcome: { ...listed.outcome, groups: [{ machineId: "machine-b", label: " Box B ", rows: [row] }] } },
      { ...listed, outcome: { ...listed.outcome, issues: [{ machine: "box-c.invalid", reason: "invented" }] } },
      { ...listed, outcome: { ...listed.outcome, partial: false } },
      { ...listed, outcome: { ...listed.outcome, partial: "yes" } },
    ]) expect(decodeHubToBoxLinkOperation(invalid)).toBeNull();
  });

  it("bounds both the encoded operation and the original frame including its newline", () => {
    const namedRow = { sessionId: "row", name: "n".repeat(256), endpointEpoch: "epoch", pin: { kind: "resident" } };
    const oversized = { kind: "result", ...responseHeader, for: "roster",
      outcome: { kind: "page", rows: Array.from({ length: 1_000 }, () => namedRow), nextCursor: null, complete: true } };
    expect(frame(oversized).byteLength).toBeGreaterThan(frameLimit);
    expect(decodeLinkOperation(oversized)).toBeNull();
    const json = JSON.stringify(delivery);
    const exactlyFull = Buffer.from(json.padEnd(frameLimit - 1, " ") + "\n");
    const oneByteOver = Buffer.from(json.padEnd(frameLimit, " ") + "\n");
    expect(exactlyFull.byteLength).toBe(frameLimit);
    expect(oneByteOver.byteLength).toBe(frameLimit + 1);
    expect(decodeLinkFrame(exactlyFull, decodeLinkOperation)).toEqual(delivery);
    expect(decodeLinkFrame(oneByteOver, decodeLinkOperation)).toBeNull();
    expect(decodeLinkFrame(frame(delivery).subarray(0, -1), decodeLinkOperation)).toBeNull();
    expect(decodeLinkFrame(Buffer.concat([frame(delivery), frame(delivery)]), decodeLinkOperation)).toBeNull();
    expect(decodeLinkFrame(Buffer.from(`${json}\n   \n`), decodeLinkOperation)).toBeNull();
    const invalidUtf8 = frame(delivery);
    invalidUtf8[invalidUtf8.indexOf("hello")] = 0xff;
    expect(decodeLinkFrame(invalidUtf8, decodeLinkOperation)).toBeNull();
  });

  it("reserves the maximum origin label before accepting a delivery", () => {
    const scope = "\\".repeat(1024);
    const targetMachine = "m".repeat(256);
    const base = {
      ...delivery, toMachineId: targetMachine, generation: "g".repeat(256), operationId: "o".repeat(256),
      from: { machineId: "a".repeat(256), scopeId: scope, sessionId: "a".repeat(256), endpointEpoch: "e".repeat(256), pin: { kind: "resident" } },
      target: { machineId: targetMachine, scopeId: scope, sessionId: "b".repeat(256), endpointEpoch: "e".repeat(256), pin: { kind: "resident" } },
      fromName: "\\".repeat(256), message: { id: "i".repeat(256), timestamp: 123, text: "" },
    };
    const senderLimit = frameLimit - Buffer.byteLength(',"originLabel":""') - 6 * 255;
    const text = "x".repeat(senderLimit - frame(base).byteLength);
    expect(text.length).toBeLessThanOrEqual(textLimit);
    const atLimit = { ...base, message: { ...base.message, text } };
    const overLimit = { ...base, message: { ...base.message, text: text + "x" } };
    const forwarded = { ...atLimit, originLabel: "界".repeat(255) };
    expect(frame(atLimit).byteLength).toBe(senderLimit);
    expect(frame(overLimit).byteLength).toBe(senderLimit + 1);
    expect(frame(forwarded).byteLength).toBeLessThanOrEqual(frameLimit);
    expect(decodeLinkOperation(atLimit)).toEqual(atLimit);
    expect(decodeHubLinkDelivery(forwarded)).toEqual(forwarded);
    expect(decodeLinkOperation(overLimit)).toBeNull();
    expect(linkDeliveryFits(atLimit)).toBe(true);
    expect(linkDeliveryFits(overLimit)).toBe(false);
  });

  it("only accepts an origin label in a hub-to-box delivery envelope", () => {
    const labelled = { ...delivery, originLabel: "Enrolled machine" };
    expect(decodeLinkOperation(labelled)).toBeNull();
    expect(decodeHubLinkDelivery(labelled)).toEqual(labelled);
    expect(decodeLinkFrame(frame(labelled), decodeHubLinkDelivery)).toEqual(labelled);
    const inheritedLabel = Object.assign(Object.create({ originLabel: "Enrolled machine" }), delivery);
    expect(decodeHubLinkDelivery(inheritedLabel)).toBeNull();
    for (const invalid of [
      delivery, { ...delivery, originLabel: "" }, { ...delivery, originLabel: " bad " },
      { ...delivery, originLabel: "x".repeat(256) }, { ...delivery, originLabel: "bad\nlabel" },
      { ...lookup, originLabel: "Enrolled machine" }, { ...result, originLabel: "Enrolled machine" },
      { ...delivery, originLabel: "Enrolled machine", other: true },
    ]) expect(decodeHubLinkDelivery(invalid)).toBeNull();
  });

  it("preserves message IDs for every wire delivery outcome including refusals", () => {
    for (const kind of ["socket_delivered", "unknown"] as const) {
      const value = { ...result, outcome: { kind, id: "message-1" } };
      expect(decodeLinkOperation(value)).toEqual(value);
      expect(decodeLinkOperation({ ...value, outcome: { kind } })).toBeNull();
    }
    const expired = { ...result, outcome: { kind: "refused", id: "message-1", code: "handoff-expired" } };
    const refused = { ...result, outcome: { kind: "refused", id: "message-1", code: "rate-limited" } };
    expect(decodeLinkOperation(expired)).toEqual(expired);
    expect(decodeLinkOperation(refused)).toEqual(refused);
    expect(decodeLinkOperation({ ...expired, outcome: { kind: "refused", code: "handoff-expired" } })).toBeNull();
    expect(decodeLinkOperation({ ...result, outcome: { kind: "socket_delivered", id: "" } })).toBeNull();
    expect(decodeLinkOperation({ ...refused, outcome: { ...refused.outcome, code: "made-up" } })).toBeNull();
  });

  it.each([
    { kind: "replied", id: "message-1", replyId: "reply-1", text: "answer" },
    { kind: "no_reply", id: "message-1" },
  ])("rejects $kind as a wire delivery result", outcome => {
    expect(decodeLinkFrame(frame({ ...result, outcome }), decodeLinkOperation)).toBeNull();
  });

  it("binds every request and response to a machine, generation and operation", () => {
    expect(decodeLinkOperation(result)).toEqual(result);
    for (const invalid of [
      { ...delivery, toMachineId: "" }, { ...delivery, generation: "" }, { ...delivery, operationId: "" },
      { ...result, machineId: "" }, { ...result, generation: "" }, { ...result, operationId: "" },
      { ...result, for: "lookup" }, { ...result, for: "unknown" },
      { ...result, outcome: { ...result.outcome, id: "", extra: true } },
    ]) expect(decodeLinkOperation(invalid)).toBeNull();
  });

  it("correlates fences and their acknowledgements without accepting message text", () => {
    for (const kind of ["fence", "unfence"] as const) {
      const request = { kind, ...header, sessionId: "session-a", fenceId: "fence-1" };
      const response = { kind: "result", ...responseHeader, for: kind, outcome: { kind: "ack", sessionId: "session-a", fenceId: "fence-1" } };
      const refusal = { ...response, outcome: { kind: "refused", code: "unreachable" } };
      expect(decodeHubToBoxLinkOperation(request)).toEqual(request);
      expect(decodeLinkOperation(response)).toEqual(response);
      expect(decodeLinkOperation(refusal)).toEqual(refusal);
      expect(decodeHubToBoxLinkOperation({ ...request, message: delivery.message })).toBeNull();
      expect(decodeHubToBoxLinkOperation({ ...request, fenceId: "" })).toBeNull();
      expect(decodeLinkOperation({ ...response, outcome: { ...response.outcome, fenceId: "" } })).toBeNull();
    }
  });

  it("rejects hub-only frames arriving from a box", () => {
    const fence = { kind: "fence", ...header, sessionId: "session-a", fenceId: "fence-1" };
    const unfence = { ...fence, kind: "unfence" };
    const grouped = { kind: "result", ...responseHeader, for: "roster",
      outcome: { kind: "roster", groups: [], issues: [], partial: false } };
    const page = { kind: "result", ...responseHeader, for: "roster",
      outcome: { kind: "page", rows: [row], nextCursor: null, complete: true } };
    const ack = { kind: "result", ...responseHeader, for: "fence",
      outcome: { kind: "ack", sessionId: "session-a", fenceId: "fence-1" } };
    for (const hubOnly of [fence, unfence, grouped, { ...delivery, originLabel: "Hub" }]) {
      expect(decodeLinkOperation(hubOnly)).toBeNull();
      expect(decodeDirectedLinkOperation(hubOnly, "box-to-hub")).toBeNull();
    }
    for (const boxFrame of [delivery, page, ack]) {
      expect(decodeLinkOperation(boxFrame)).toEqual(boxFrame);
      expect(decodeDirectedLinkOperation(boxFrame, "box-to-hub")).toEqual(boxFrame);
    }
    expect(decodeLinkFrame(frame(grouped), decodeLinkOperation)).toBeNull();
    expect(Reflect.apply(decodeDirectedLinkOperation, undefined, [fence])).toBeNull();
  });

  it("rejects box-only frames arriving from the hub", () => {
    const fence = { kind: "fence", ...header, sessionId: "session-a", fenceId: "fence-1" };
    const ack = { kind: "result", ...responseHeader, for: "fence",
      outcome: { kind: "ack", sessionId: "session-a", fenceId: "fence-1" } };
    const refusal = { ...ack, for: "unfence", outcome: { kind: "refused", code: "unreachable" } };
    const page = { kind: "result", ...responseHeader, for: "roster",
      outcome: { kind: "page", rows: [row], nextCursor: null, complete: true } };
    const grouped = { ...page, outcome: { kind: "roster", groups: [], issues: [], partial: false } };
    const labelled = { ...delivery, originLabel: "Hub" };
    for (const boxOnly of [ack, refusal, page, delivery]) {
      expect(decodeHubToBoxLinkOperation(boxOnly)).toBeNull();
      expect(decodeDirectedLinkOperation(boxOnly, "hub-to-box")).toBeNull();
    }
    for (const hubFrame of [fence, grouped, labelled, lookup, roster, result]) {
      expect(decodeHubToBoxLinkOperation(hubFrame)).toEqual(hubFrame);
      expect(decodeDirectedLinkOperation(hubFrame, "hub-to-box")).toEqual(hubFrame);
    }
    expect(decodeLinkFrame(frame(page), decodeHubToBoxLinkOperation)).toBeNull();
  });

  it("probes the helper and broker without submitting or picking up work", () => {
    const probe = { kind: "probe", ...header } as const satisfies LinkProbe;
    const ready = { kind: "probe-ready", ...responseHeader, helperFeature: "intercom-link-v1", brokerFeature: "intercom-link-v1",
      brokerInstanceId: "broker-1" } as const satisfies LinkProbeReady;
    const probeWithRoster = { ...probe, roster: true } as const satisfies LinkProbe;
    expect(decodeLinkProbe(probe)).toEqual(probe);
    expect(decodeLinkProbe(probeWithRoster)).toEqual(probeWithRoster);
    expect(decodeLinkProbe({ ...probe, roster: false })).toBeNull();
    expect(decodeLinkProbeReady(ready)).toEqual(ready);
    expect(decodeLinkProbeReady({ ...ready, roster: true })).toBeNull();
    expect(decodeLinkOperation(probe)).toBeNull();
    for (const extra of [{ submission: delivery }, { results: [result] }, { result }, { fence: "session-a" }, { pickup: true }]) {
      expect(decodeLinkProbe({ ...probe, ...extra })).toBeNull();
      expect(decodeLinkProbeReady({ ...ready, ...extra })).toBeNull();
    }
    expect(decodeLinkProbeReady({ ...ready, helperFeature: "roam-intercom-v0" })).toBeNull();
    expect(decodeLinkProbeReady({ ...ready, brokerFeature: "roam-intercom-v0" })).toBeNull();
    expect(decodeLinkProbeReady({ ...ready, brokerInstanceId: "" })).toBeNull();
  });
});
