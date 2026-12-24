import { expect, it, onTestFinished, vi } from "vitest";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FEDERATION_FEATURE, type FederationBridge } from "../protocol.js";
import { authorizeTestBridge } from "../test-support.js";
import { IntercomClient, IntercomFederationClient } from "./client.js";
import { machineId, originId, useLinkBroker } from "./roam-link-fixture.js";

const fx = useLinkBroker();

const registration = { cwd: "/fixture", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 };

it.each([
  { selector: "returned", ask: false }, { selector: "Returned Agent", ask: false },
  { selector: "returned", ask: true }, { selector: "Returned Agent", ask: true },
])("delivers a local $ask ask or send to a returned agent by $selector", async ({ selector, ask }) => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("returned", machineId);
  expect(await fx.request({ kind: "fenceResident", sessionId: "returned", fenceId: "first-move" })).toMatchObject({ ok: true });
  await sender.connect(registration, "sender");
  await recipient.connect({ ...registration, name: "Returned Agent", address: { sessionId: "returned", scopeId: null }, v0HomeEpoch: 3 }, "returned");
  const received = once(recipient, "message");
  const result = await sender.send(selector, { messageId: "returned-message", text: "hello", expectsReply: ask });
  expect(result, JSON.stringify(result)).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "returned-message", expectsReply: ask })]));
  if (ask) {
    const reply = once(sender, "message");
    expect(await recipient.send("sender", { messageId: "returned-reply", text: "answer", replyTo: "returned-message" })).toMatchObject({ delivered: true });
    expect(await reply).toEqual(expect.arrayContaining([expect.objectContaining({ id: "returned-reply", replyTo: "returned-message" })]));
    const question = once(sender, "message");
    expect(await recipient.send("sender", { messageId: "return-question", text: "question", expectsReply: true })).toMatchObject({ delivered: true });
    await question;
    const returningReply = once(recipient, "message");
    expect(await sender.send(selector, { messageId: "reply-to-returned", text: "answer", replyTo: "return-question" })).toMatchObject({ delivered: true });
    expect(await returningReply).toEqual(expect.arrayContaining([expect.objectContaining({ id: "reply-to-returned", replyTo: "return-question" })]));
  }
});

it("continues delivering to an unfenced current homed session", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("homed", machineId);
  await sender.connect(registration, "sender");
  await recipient.connect({ ...registration, address: { sessionId: "homed", scopeId: null }, v0HomeEpoch: 3 }, "homed");
  const received = once(recipient, "message");
  expect(await sender.send("homed", { messageId: "unfenced-homed", text: "hello" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "unfenced-homed" })]));
});

it("accepts a raw local ask addressed to the returned agent's name", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const recipient = new IntercomClient(), sender = fx.connect();
  onTestFinished(async () => { try { await recipient.disconnect(); } finally { vi.unstubAllEnvs(); } });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("returned", machineId);
  expect(await fx.request({ kind: "fenceResident", sessionId: "returned", fenceId: "first-move" })).toMatchObject({ ok: true });
  sender.send({ type: "register", sessionId: "raw-sender", session: registration });
  await sender.take("registered");
  await recipient.connect({ ...registration, name: "Returned Agent", address: { sessionId: "returned", scopeId: null }, v0HomeEpoch: 3 }, "returned");
  const question = once(recipient, "message");
  sender.send({ type: "send", to: "Returned Agent", message: { id: "raw-question", timestamp: 1, content: { text: "hello" }, expectsReply: true } });
  expect(await sender.take("delivered")).toMatchObject({ messageId: "raw-question" });
  expect(await question).toEqual(expect.arrayContaining([expect.objectContaining({ id: "raw-question", expectsReply: true })]));
  expect(await recipient.send("raw-sender", { messageId: "raw-reply", text: "answer", replyTo: "raw-question" })).toMatchObject({ delivered: true });
  expect((await sender.take("message")).message).toMatchObject({ id: "raw-reply", replyTo: "raw-question" });
});

it.each([
  { fenced: true, machine: originId, epoch: 4 }, { fenced: false, machine: originId, epoch: 4 },
  { fenced: true, machine: machineId, epoch: 4 }, { fenced: false, machine: machineId, epoch: 4 },
  { fenced: true, machine: originId, epoch: 3 }, { fenced: false, machine: originId, epoch: 3 },
])("refuses a stale connected session with fence $fenced, current machine $machine and epoch $epoch", async ({ fenced, machine, epoch }) => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("stale", machineId);
  if (fenced) expect(await fx.request({ kind: "fenceResident", sessionId: "stale", fenceId: "first-move" })).toMatchObject({ ok: true });
  await sender.connect(registration, "sender");
  await recipient.connect({ ...registration, name: "Stale Agent", address: { sessionId: "stale", scopeId: null }, v0HomeEpoch: 3 }, "stale");
  const messages: string[] = [];
  recipient.on("message", (_from, message) => messages.push(message.id));
  fx.db.prepare("UPDATE session_homes SET machine_id=?, epoch=? WHERE session_id=?").run(machine, epoch, "stale");
  for (const selector of ["stale", "Stale Agent"]) {
    expect(await sender.send(selector, { messageId: `stale-${selector}`, text: "not here" }))
      .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  }
  await recipient.listSessions();
  expect(messages).toEqual([]);
});

it("refuses a stale homed socket even when a bridge is connected", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const bridge = new IntercomFederationClient(), recipient = new IntercomClient(), sender = fx.connect();
  onTestFinished(async () => { try { await Promise.all([bridge.close(), recipient.disconnect()]); } finally { vi.unstubAllEnvs(); } });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("stale", machineId);
  await bridge.connect({ feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true }, {
    async dispatch() { throw new Error("Unexpected bridge dispatch"); }, receipt() {}, control() {},
    async intake(_action, fence) { return fence.generation; },
  });
  sender.send({ type: "register", sessionId: "raw-sender", session: registration });
  await sender.take("registered");
  await recipient.connect({ ...registration, address: { sessionId: "stale", scopeId: null }, v0HomeEpoch: 3 }, "stale");
  fx.db.prepare("UPDATE session_homes SET machine_id=?, epoch=4 WHERE session_id=?").run(originId, "stale");
  sender.send({ type: "send", to: "stale", message: { id: "stale-with-bridge", timestamp: 1, content: { text: "not here" } } });
  sender.send({ type: "list", requestId: "barrier" });
  await sender.take("sessions");
  expect(sender.frames.filter(frame => frame.type === "delivery_failed")).toEqual([
    expect.objectContaining({ messageId: "stale-with-bridge", code: "E_FEDERATION_REFUSED" }),
  ]);
  expect(sender.frames.filter(frame => frame.type === "delivered")).toEqual([]);
});

it.each(["moving", "stopped", "missing", "unavailable"] as const)("refuses homed delivery when its home is %s", async state => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("homed", machineId);
  expect(await fx.request({ kind: "fenceResident", sessionId: "homed", fenceId: "first-move" })).toMatchObject({ ok: true });
  await sender.connect(registration, "sender");
  await recipient.connect({ ...registration, address: { sessionId: "homed", scopeId: null }, v0HomeEpoch: 3 }, "homed");
  const first = once(recipient, "message");
  expect(await sender.send("homed", { messageId: "before-change", text: "hello" })).toMatchObject({ delivered: true });
  await first;
  if (state === "moving") fx.db.prepare("UPDATE session_homes SET state='moving', destination=?, move_id=? WHERE session_id=?")
    .run(originId, "v0-33333333-3333-4333-8333-333333333333", "homed");
  if (state === "stopped") fx.db.prepare("UPDATE session_homes SET state='stopped' WHERE session_id=?").run("homed");
  if (state === "missing") fx.db.prepare("DELETE FROM session_homes WHERE session_id=?").run("homed");
  if (state === "unavailable") fx.db.prepare("UPDATE roam_meta SET machine_id=? WHERE id=1").run(originId);
  expect(await sender.send("homed", { messageId: `home-${state}`, text: "not here" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
});

it("refuses a homed session when an away marker exists before its catalog changes", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("away", machineId);
  expect(await fx.request({ kind: "fenceResident", sessionId: "away", fenceId: "first-move" })).toMatchObject({ ok: true });
  await sender.connect(registration, "sender");
  await recipient.connect({ ...registration, address: { sessionId: "away", scopeId: null }, v0HomeEpoch: 3 }, "away");
  const database = fx.db.prepare("PRAGMA database_list").get() as { file: string };
  const directory = join(dirname(database.file), "roam", "away-homes");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, createHash("sha256").update("away").digest("hex") + ".json"), "damaged", { mode: 0o600 });
  expect(await sender.send("away", { messageId: "away-message", text: "not here" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
});

it.each([true, false])("does not queue or hand over disconnected homed mail with fence %s", async fenced => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), departed = new IntercomClient(), namesake = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), departed.disconnect(), namesake.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 3, 'running', 1)").run("departed", machineId);
  if (fenced) expect(await fx.request({ kind: "fenceResident", sessionId: "departed", fenceId: "first-move" })).toMatchObject({ ok: true });
  await sender.connect(registration, "sender");
  await departed.connect({ ...registration, name: "Helper", address: { sessionId: "departed", scopeId: null }, v0HomeEpoch: 3 }, "departed");
  await departed.disconnect();
  fx.db.prepare("UPDATE session_homes SET machine_id=?, epoch=4 WHERE session_id=?").run(originId, "departed");
  expect(await sender.send("departed", { messageId: "departed-queued", text: "not here" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  await namesake.connect({ ...registration, name: "Helper" }, "different-id");
  const messages: string[] = [];
  namesake.on("message", (_from, message) => messages.push(message.id));
  expect(await sender.send("departed", { messageId: "departed-handover", text: "not here" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  await namesake.listSessions();
  expect(messages).toEqual([]);
});

it.each([true, false])("does not flush queued mail to a stale resident with bridge %s", async withBridge => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const bridge = new IntercomFederationClient();
  const sender = new IntercomClient(), resident = new IntercomClient(), stale = new IntercomClient(), staleHomed = new IntercomClient(), namesake = new IntercomClient(), returned = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([bridge.close(), sender.disconnect(), resident.disconnect(), stale.disconnect(), staleHomed.disconnect(), namesake.disconnect(), returned.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  await sender.connect(registration, "sender");
  await resident.connect({ ...registration, name: "Helper" }, "resident");
  await resident.disconnect();
  expect(await sender.send("resident", { messageId: "queued-before-move", text: "queued" })).toMatchObject({ delivered: true, delivery: "queued" });
  expect(await fx.request({ kind: "fenceResident", sessionId: "resident", fenceId: "first-move" })).toMatchObject({ ok: true });
  fx.db.prepare("INSERT INTO session_homes (session_id, machine_id, epoch, state, updated_at) VALUES (?, ?, 2, 'running', 1)").run("resident", originId);
  if (withBridge) await bridge.connect({ feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true }, {
    async dispatch() { throw new Error("Unexpected bridge dispatch"); }, receipt() {}, control() {},
    async intake(_action, fence) { return fence.generation; },
  });
  const namesakeMessages: string[] = [];
  namesake.on("message", (_from, message) => namesakeMessages.push(message.id));
  await namesake.connect({ ...registration, name: "Helper" }, "different-id");
  await namesake.listSessions();
  expect(namesakeMessages).toEqual([]);
  await namesake.disconnect();
  const staleHomedMessages: string[] = [];
  staleHomed.on("message", (_from, message) => staleHomedMessages.push(message.id));
  await staleHomed.connect({ ...registration, name: "Helper", address: { sessionId: "resident", scopeId: null }, v0HomeEpoch: 1 }, "resident");
  await staleHomed.listSessions();
  expect(staleHomedMessages).toEqual([]);
  await staleHomed.disconnect();
  const staleMessages: string[] = [];
  stale.on("message", (_from, message) => staleMessages.push(message.id));
  await stale.connect({ ...registration, name: "Helper" }, "resident");
  await stale.listSessions();
  expect(staleMessages).toEqual([]);
  await stale.disconnect();
  fx.db.prepare("UPDATE session_homes SET machine_id=?, epoch=3 WHERE session_id=?").run(machineId, "resident");
  const received = once(returned, "message");
  await returned.connect({ ...registration, name: "Helper", address: { sessionId: "resident", scopeId: null }, v0HomeEpoch: 3 }, "resident");
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "queued-before-move" })]));
});

it("delivers to local session IDs unsupported by resident fences without a bridge", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  const longId = "a".repeat(300);
  const registration = { cwd: "/fixture", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 };
  await sender.connect(registration, "sender");
  await recipient.connect(registration, longId);
  const received = once(recipient, "message");
  expect(await sender.send(longId, { messageId: "long-local", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "long-local" })]));
});

it("refuses local delivery when a supported resident fence marker is damaged", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([sender.disconnect(), recipient.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  const sessionId = "b".repeat(256);
  const registration = { cwd: "/fixture", model: "fixture", pid: process.pid, startedAt: 1, lastActivity: 1 };
  await sender.connect(registration, "sender");
  await recipient.connect(registration, sessionId);
  const directory = join(fx.intercomDir, "resident-fences");
  mkdirSync(directory, { mode: 0o700 });
  const name = createHash("sha256").update(sessionId).digest("hex") + ".json";
  writeFileSync(join(directory, name), "damaged", { mode: 0o600 });
  expect(await sender.send(sessionId, { messageId: "damaged-fence", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
});

it("delivers between connected residents after the bridge goes away but keeps its move fence", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const bridge = new IntercomFederationClient();
  const sender = new IntercomClient(), open = new IntercomClient(), fenced = new IntercomClient();
  const moved = new IntercomClient(), homed = new IntercomClient();
  onTestFinished(async () => {
    await Promise.all([bridge.close(), sender.disconnect(), open.disconnect(), fenced.disconnect(), moved.disconnect(), homed.disconnect()]);
    vi.unstubAllEnvs();
  });
  await bridge.connect({ feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true }, {
    async dispatch() { throw new Error("Expected direct local delivery after disconnect"); }, receipt() {}, control() {},
    async intake(_action, fence) { return fence.generation; },
  });
  const address = (sessionId: string) => ({ sessionId, scopeId: null });
  for (const [client, sessionId] of [[sender, "sender"], [open, "open-recipient"], [fenced, "fenced-recipient"], [moved, "moved-recipient"]] as const) {
    await client.connect({ address: address(sessionId), cwd: "/fixture", model: "fixture", pid: process.pid,
      startedAt: 1, lastActivity: 1, activationEpoch: `${sessionId}-activation` }, sessionId);
  }
  await homed.connect({ address: address("homed-recipient"), homeEpoch: 1, cwd: "/fixture", model: "fixture",
    pid: process.pid, startedAt: 1, lastActivity: 1, activationEpoch: "homed-activation" }, "homed-recipient");
  const homedTarget = (await sender.listSessions()).find(session => session.id === "homed-recipient");
  if (!homedTarget?.endpointEpoch) throw new Error("Missing pinned recipient");
  expect(await bridge.intake("close", { address: address("fenced-recipient"), moveId: "fixture-move", expectedEpoch: 1,
    generation: "fence-generation" })).toBe("fence-generation");
  expect(await fx.request({ kind: "fenceResident", sessionId: "moved-recipient", fenceId: "first-home-move" }))
    .toMatchObject({ kind: "residentFence", ok: true });
  await bridge.close();
  expect(await sender.send("moved-recipient", { messageId: "outage-moved", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  expect(await sender.send("moved-recipient", { messageId: "outage-moved-ask", text: "question", expectsReply: true }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  expect(await sender.send("open-recipient", { messageId: "outage-pinned", text: "local message",
    exactTarget: { id: homedTarget.id, endpointEpoch: homedTarget.endpointEpoch } }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });
  const received = once(open, "message");
  expect(await sender.send("open-recipient", { messageId: "outage-local", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "outage-local" })]));
  expect(await sender.send("fenced-recipient", { messageId: "outage-frozen", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_INTERCOM_FROZEN" });
});

it("keeps acknowledged intake closed across a broker restart and bridge disconnect", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  const bridge = new IntercomFederationClient();
  const sender = new IntercomClient(), recipient = new IntercomClient();
  onTestFinished(async () => {
    await Promise.all([bridge.close(), sender.disconnect(), recipient.disconnect()]);
    vi.unstubAllEnvs();
  });
  const fence = { address: { sessionId: "recipient", scopeId: null }, moveId: "fixture-move", expectedEpoch: 1,
    generation: "fence-generation" };
  const registration = { feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true } as const;
  let bridgeIntake: "unset" | "closed" | "open" = "unset";
  const survivingBridge: FederationBridge = {
    async dispatch() { throw new Error("Expected direct local delivery after disconnect"); }, receipt() {}, control() {},
    async intake(action, requested) {
      if (requested.address.sessionId !== fence.address.sessionId || requested.address.scopeId !== fence.address.scopeId ||
          requested.moveId !== fence.moveId || requested.expectedEpoch !== fence.expectedEpoch || requested.generation !== fence.generation) return null;
      if (action === "check") return bridgeIntake === "closed" ? requested.generation : null;
      if (action === "open" && bridgeIntake === "unset") return null;
      bridgeIntake = action === "close" ? "closed" : "open";
      return requested.generation;
    },
  };
  await bridge.connect(registration, survivingBridge);
  expect(await bridge.intake("close", fence)).toBe(fence.generation);
  const disconnected = once(bridge, "disconnected");
  await fx.stop();
  await disconnected;
  await fx.start();
  for (const [client, sessionId] of [[sender, "sender"], [recipient, "recipient"]] as const) {
    await client.connect({ address: { sessionId, scopeId: null }, cwd: "/fixture", model: "fixture", pid: process.pid,
      startedAt: 1, lastActivity: 1, activationEpoch: `${sessionId}-activation` }, sessionId);
  }

  expect(await sender.send("recipient", { messageId: "while-closed", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_INTERCOM_FROZEN" });

  await bridge.connect(registration, survivingBridge);
  expect(await bridge.intake("check", fence)).toBeNull();
  expect(await bridge.intake("open", fence)).toBeNull();
  expect(await bridge.intake("close", { ...fence, generation: "stale" })).toBeNull();
  expect(await bridge.intake("close", fence)).toBe(fence.generation);
  expect(await bridge.intake("check", fence)).toBe(fence.generation);
  expect(await bridge.intake("open", fence)).toBe(fence.generation);
  await bridge.close();
  const received = once(recipient, "message");
  expect(await sender.send("recipient", { messageId: "after-open", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "after-open" })]));
});

it("delivers local mail without a POSIX uid and still enforces live move fences", async () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", fx.agentDir);
  // Keep the real local socket, but start the broker without the uid API that Windows lacks.
  vi.stubEnv("NODE_OPTIONS", `${process.env.NODE_OPTIONS ?? ""} --import=data:text/javascript,delete%20process.getuid`.trim());
  const bridge = new IntercomFederationClient();
  const sender = new IntercomClient(), recipient = new IntercomClient(), homed = new IntercomClient();
  onTestFinished(async () => {
    try { await Promise.all([bridge.close(), sender.disconnect(), recipient.disconnect(), homed.disconnect()]); }
    finally { vi.unstubAllEnvs(); }
  });
  await fx.stop();
  await fx.start();
  for (const [client, sessionId, homeEpoch] of [[sender, "sender", undefined], [recipient, "recipient", undefined], [homed, "homed", 1]] as const) {
    await client.connect({ address: { sessionId, scopeId: null }, cwd: "/fixture", model: "fixture", pid: process.pid,
      startedAt: 1, lastActivity: 1, activationEpoch: `${sessionId}-activation`, homeEpoch }, sessionId);
  }

  const received = once(recipient, "message");
  expect(await sender.send("recipient", { messageId: "no-uid-local", text: "local message" })).toMatchObject({ delivered: true });
  expect(await received).toEqual(expect.arrayContaining([expect.objectContaining({ id: "no-uid-local" })]));
  expect(await sender.send("homed", { messageId: "no-uid-homed", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_FEDERATION_REFUSED", reason: "bridge-unavailable" });

  await bridge.connect({ feature: FEDERATION_FEATURE, agentDir: fx.agentDir,
    credential: authorizeTestBridge(fx.agentDir, "machine-fixture"), machineId: "machine-fixture", machineAlias: "local.invalid", moveFences: true }, {
    async dispatch() { throw new Error("Expected direct local delivery after disconnect"); }, receipt() {}, control() {},
    async intake(_action, fence) { return fence.generation; },
  });
  expect(await bridge.intake("close", { address: { sessionId: "recipient", scopeId: null }, moveId: "fixture-move", expectedEpoch: 1,
    generation: "no-uid-generation" })).toBe("no-uid-generation");
  await bridge.close();
  expect(await sender.send("recipient", { messageId: "no-uid-frozen", text: "local message" }))
    .toMatchObject({ delivered: false, code: "E_INTERCOM_FROZEN" });
});
