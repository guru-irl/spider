import { once } from "node:events";
import { createHash } from "node:crypto";
import net from "node:net";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { linkDelivery, machineId, remoteEndpoint, scopeId, useLinkBroker, waitingSignal } from "./roam-link-fixture.js";

import { createMessageReader, writeMessage } from "./framing.js";
import { waitForLinkReply } from "./roam-link-client.js";

const fx = useLinkBroker("hub", { pauseRows: true });
const sessionId = "resident";
const fence = (fenceId = "move-token") => fx.request({ kind: "fenceResident", sessionId, fenceId });
const unfence = (fenceId = "move-token") => fx.request({ kind: "unfenceResident", sessionId, fenceId });
const ack = (ok = true, fenceId = "move-token") => ({ kind: "residentFence", sessionId, fenceId, ok });
const marker = () => join(fx.intercomDir, "resident-fences", createHash("sha256").update(sessionId).digest("hex") + ".json");
const result = (outcome: unknown) => ({ kind: "delivery", outcome });

it("an acknowledged fence survives a broker restart before the first home write", async () => {
  await fx.register(sessionId);
  expect(await fence()).toEqual(ack());
  expect(statSync(join(fx.intercomDir, "resident-fences")).mode & 0o777).toBe(0o700);
  expect(statSync(marker()).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(marker(), "utf8"))).toEqual({ version: 1, sessionId, fenceId: "move-token" });
  await fx.stop();
  await fx.start();
  const watcher = await fx.register("control");
  const peer = await fx.register(sessionId);
  const notice = await watcher.take("session_joined");
  const endpointEpoch = (notice.session as { endpointEpoch: string }).endpointEpoch;
  expect(await unfence("wrong-token")).toEqual(ack(false, "wrong-token"));
  expect(await fx.request({ kind: "lookup", scopeId, selector: { by: "id", value: sessionId } })).toEqual({ kind: "matches", rows: [] });
  expect(await fx.request({ kind: "rosterPage", scopeId })).toMatchObject({ rows: [{ sessionId: "control" }], complete: true });
  const fresh = { machineId, scopeId, sessionId, endpointEpoch, pin: { kind: "resident" as const } };
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(fresh, "fenced") }))
    .toEqual(result({ kind: "refused", code: "changed", id: "fenced" }));
  expect(peer.frames.filter(frame => frame.type === "message")).toEqual([]);
});

it("writes accept-before-fence to the live socket and never writes fence-before-accept", async () => {
  const peer = await fx.register(sessionId);
  const pin = await fx.lookup(sessionId);
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(pin, "accepted") }))
    .toEqual(result({ kind: "socket_delivered", id: "accepted" }));
  expect(await fence()).toEqual(ack());
  expect((await peer.take("message")).message).toMatchObject({ id: "accepted" });
  expect(await fx.request({ kind: "recheck", endpoint: pin })).toEqual({ kind: "refused", code: "changed" });
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(pin, "blocked") }))
    .toEqual(result({ kind: "refused", code: "changed", id: "blocked" }));
  expect(peer.frames.filter(frame => frame.type === "message")).toEqual([]);
});

it("refuses a delivery if its resident fence is acknowledged during admission", async () => {
  const peer = await fx.register(sessionId);
  const pin = await fx.lookup(sessionId);
  const gate = await fx.pauseLinkRow();
  const pending = fx.request({ kind: "deliver", delivery: linkDelivery(pin, "racing-fence") });
  await gate.paused;
  try { expect(await fence()).toEqual(ack()); }
  finally { gate.release(); }
  expect(await pending).toEqual(result({ kind: "refused", code: "changed", id: "racing-fence" }));
  // Read through a later frame on the same socket before checking for writes.
  peer.send({ type: "health", requestId: "after-fence" });
  await peer.take("health_ok");
  expect(peer.frames.filter(frame => frame.type === "message")).toEqual([]);
});

it("replacing a token keeps admission closed and only the new token clears it", async () => {
  await fx.register(sessionId);
  expect(await fence()).toEqual(ack());
  expect(await fence("replacement")).toEqual(ack(true, "replacement"));
  expect(await unfence()).toEqual(ack(false));
  expect(await unfence("replacement")).toEqual(ack(true, "replacement"));
  await fx.stop();
  await fx.start();
  await fx.register(sessionId);
  expect((await fx.lookup(sessionId)).pin).toEqual({ kind: "resident" });
});

it("reads active and absent fences when the private directory is read-only", async () => {
  await fx.register(sessionId);
  const fenced = await fx.lookup(sessionId);
  await fx.register("ordinary");
  const open = await fx.lookup("ordinary");
  expect(await fence()).toEqual(ack());
  const dir = join(fx.intercomDir, "resident-fences");
  chmodSync(dir, 0o500);
  try {
    expect(await fx.request({ kind: "recheck", endpoint: open })).toEqual({ kind: "checked" });
    expect(await fx.request({ kind: "recheck", endpoint: fenced })).toEqual({ kind: "refused", code: "changed" });
  } finally { chmodSync(dir, 0o700); }
});

it("refuses an unsafe directory and a damaged marker without acknowledging a write", async () => {
  await fx.register(sessionId);
  const pin = await fx.lookup(sessionId);
  const dir = join(fx.intercomDir, "resident-fences");
  mkdirSync(dir, { mode: 0o755 });
  expect(await fence()).toEqual({ kind: "refused", code: "unreachable" });
  expect(await fx.request({ kind: "recheck", endpoint: pin })).toEqual({ kind: "refused", code: "changed" });
  chmodSync(dir, 0o700);
  writeFileSync(marker(), "partial", { mode: 0o600 });
  expect(await fx.request({ kind: "recheck", endpoint: pin })).toEqual({ kind: "refused", code: "changed" });
  expect(await unfence()).toEqual({ kind: "refused", code: "unreachable" });
  expect(await fence()).toEqual({ kind: "refused", code: "unreachable" });
});

it("allows an admitted homed endpoint while its old resident fence remains", async () => {
  await fx.register(sessionId);
  const resident = await fx.lookup(sessionId);
  expect(await fence()).toEqual(ack());
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 2, 'running', 1)").run(sessionId, machineId);
  const peer = await fx.register(sessionId, 2);
  const homed = await fx.lookup(sessionId);
  expect(homed.pin).toEqual({ kind: "homed", homeEpoch: 2 });
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(resident, "resident-stale") }))
    .toEqual(result({ kind: "refused", code: "changed", id: "resident-stale" }));
  expect(await fx.request({ kind: "deliver", delivery: linkDelivery(homed, "homed") }))
    .toEqual(result({ kind: "socket_delivered", id: "homed" }));
  expect((await peer.take("message")).message).toMatchObject({ id: "homed" });
});


it("settles a resident asker before acknowledging its fence and does not restore the waiter on clear", async () => {
  const abort = new AbortController();
  onTestFinished(() => { abort.abort(); });
  try {
    await fx.register(sessionId);
    const asker = await fx.lookup(sessionId);
    const recipient = remoteEndpoint("recipient");
    const waiting = waitingSignal();
    expect(waitForLinkReply).toBeTypeOf("function");
    const pending = waitForLinkReply(fx.agentDir, { generation: "fixture-generation", askId: "pending", asker, recipient, timeoutMs: 60_000 }, waiting.ready, abort.signal);
    expect(await Promise.race([waiting.promise, pending])).toBe("waiting");
    expect(await fence()).toEqual(ack());
    expect(await pending).toEqual({ kind: "askResult", outcome: { kind: "unknown", id: "pending" } });
    expect(await unfence()).toEqual(ack());
    expect(await fx.request({ kind: "deliver", delivery: { ...linkDelivery(asker, "late-reply", recipient), delivery: "reply", replyTo: "pending" } }))
      .toEqual(result({ kind: "refused", code: "asker-no-longer-waiting", id: "late-reply" }));
  } finally { abort.abort(); }
});

it("removes a resident recipient's reply grant instead of letting it survive fence and clear", async () => {
  const abort = new AbortController();
  onTestFinished(() => { abort.abort(); });
  try {
    const peer = await fx.register(sessionId);
    const recipient = await fx.lookup(sessionId);
    const asker = remoteEndpoint("asker");
    expect(await fx.request({ kind: "deliver", delivery: { ...linkDelivery(recipient, "incoming-ask", asker), delivery: "ask", timeoutMs: 60_000 } }, abort.signal))
      .toEqual(result({ kind: "socket_delivered", id: "incoming-ask" }));
    expect((await peer.take("message")).message).toMatchObject({ id: "incoming-ask", expectsReply: true });
    const getGrant = () => fx.request({ kind: "getReplyGrant", askId: "incoming-ask", recipient });
    expect(await getGrant()).toMatchObject({ kind: "replyGrant", asker, recipient, remainingMs: expect.any(Number) });
    expect(await fence()).toEqual(ack());
    expect(await unfence()).toEqual(ack());
    expect(await getGrant()).toEqual({ kind: "refused", code: "changed" });
  } finally { abort.abort(); }
});

it("does not process a fence before private negotiation", async () => {
  await fx.register(sessionId);
  const pin = await fx.lookup(sessionId);
  const peer = fx.connect();
  const closed = once(peer.socket, "close");
  peer.send({ type: "roam_link", requestId: "unnegotiated", kind: "fenceResident", sessionId, fenceId: "move-token", deadlineMs: 1000 });
  await closed;
  expect(peer.frames).toEqual([]);
  expect(await fx.request({ kind: "recheck", endpoint: pin })).toEqual({ kind: "checked" });
});


it("does not trust an acknowledgement for a different fence token", async () => {
  await fx.stop();
  const path = join(fx.intercomDir, "broker.sock");
  const server = net.createServer(socket => {
    socket.on("data", createMessageReader(raw => {
      const request = raw as { type: string; requestId: string };
      if (request.type === "health") {
        writeMessage(socket, { type: "health_ok", requestId: request.requestId, protocol: "pi-intercom", version: 1,
          implementation: "spider", features: ["intercom-link-v1"], brokerInstanceId: "instance" });
      } else {
        writeMessage(socket, { type: "roam_link_result", requestId: request.requestId,
          kind: "residentFence", ok: true, sessionId, fenceId: "different-token" });
      }
    }, () => socket.destroy()));
  });
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o600);
  try { expect(await fence()).toEqual({ kind: "refused", code: "invalid" }); }
  finally { await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); }
});
