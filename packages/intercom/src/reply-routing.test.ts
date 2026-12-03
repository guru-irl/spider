import test from "./test-support.js";
import assert from "node:assert/strict";
import { ReplyTracker } from "./reply-tracker.js";
import type { Message, RemoteSessionInfo, SessionInfo } from "./types.js";

function createSession(id: string, name: string): SessionInfo {
  return {
    id,
    name,
    cwd: "/workspace",
    model: "test-model",
    pid: 1,
    startedAt: 1,
    lastActivity: 1,
  };
}

function createMessage(id: string, text: string, expectsReply = true): Message {
  return {
    id,
    timestamp: 1,
    expectsReply,
    content: { text },
  };
}

test("an explicit reply accepts the printed remote sender address", () => {
  const tracker = new ReplyTracker();
  const from: RemoteSessionInfo = {
    remote: true, id: "logical-peer", address: { sessionId: "peer/session id", scopeId: null },
    machineId: "11111111-1111-4111-8111-111111111111", machineAlias: "box.invalid", homeEpoch: 1,
    activationEpoch: "activation", endpointEpoch: "endpoint", name: "helper", cwd: "/workspace",
    model: "test-model", startedAt: 1, lastActivity: 1,
  };
  tracker.recordIncomingMessage(from, createMessage("ask-1", "Question"), 1000);

  const address = "11111111-1111-4111-8111-111111111111/peer%2Fsession%20id";
  assert.equal(tracker.resolveReplyTarget({ to: address, replyTo: "ask-1" }, 1001).from.id, "logical-peer");
  assert.throws(() => tracker.resolveReplyTarget({ to: "other/peer%2Fsession%20id", replyTo: "ask-1" }, 1001), /is not from/);
  assert.throws(() => tracker.resolveReplyTarget({ to: "11111111-1111-4111-8111-111111111111/other", replyTo: "ask-1" }, 1001), /is not from/);
});

for (const [label, target] of [["ID", "local-session-id"], ["name", "local-helper"], ["ID prefix", "local-session"]] as const) {
  test(`bare ${label} cannot select a remote pending ask`, () => {
    const tracker = new ReplyTracker();
    const local = createSession("local-session-id", "local-helper");
    const remote: RemoteSessionInfo = {
      remote: true, id: local.id, name: local.name, cwd: local.cwd, model: local.model,
      startedAt: 1, lastActivity: 1, address: { sessionId: "remote-session", scopeId: null },
      machineId: "machine-id", machineAlias: "box.invalid", homeEpoch: 1,
      activationEpoch: "activation", endpointEpoch: "endpoint",
    };
    tracker.recordIncomingMessage(remote, createMessage("remote-ask", "Question"), 1000);
    assert.throws(() => tracker.resolveReplyTarget({ to: target }, 1001), /No pending ask from/);
    tracker.recordIncomingMessage(local, createMessage("local-ask", "Question"), 1000);
    assert.equal(tracker.resolveReplyTarget({ to: target }, 1001).message.id, "local-ask");
  });
}

test("remote pending asks resolve by qualified address or message ID", () => {
  const tracker = new ReplyTracker();
  const remote: RemoteSessionInfo = {
    remote: true, id: "peer-id", name: "helper", cwd: "/workspace", model: "test-model",
    startedAt: 1, lastActivity: 1, address: { sessionId: "peer/session", scopeId: null },
    machineId: "machine-id", machineAlias: "box.invalid", homeEpoch: 1,
    activationEpoch: "activation", endpointEpoch: "endpoint",
  };
  tracker.recordIncomingMessage(remote, createMessage("remote-ask", "Question"), 1000);
  assert.equal(tracker.resolveReplyTarget({ to: "machine-id/peer%2Fsession" }, 1001).message.id, "remote-ask");
  assert.equal(tracker.resolveReplyTarget({ to: "box.invalid/helper" }, 1001).message.id, "remote-ask");
  assert.equal(tracker.resolveReplyTarget({ replyTo: "remote-ask" }, 1001).message.id, "remote-ask");
  assert.throws(() => tracker.resolveReplyTarget({ to: "peer-id", replyTo: "remote-ask" }, 1001), /is not from/);
});

test("reply ignores answered asks when selecting the next message in the same run", () => {
  const tracker = new ReplyTracker();
  tracker.recordIncomingMessage(createSession("planner-id", "planner"), createMessage("ask-1", "First"), 1000);
  tracker.observePrompt(new Set(["ask-1"]), "ask-1");
  assert.equal(tracker.resolveReplyTarget({}, 1001).message.id, "ask-1");
  tracker.markReplied("ask-1");
  tracker.recordIncomingMessage(createSession("reviewer-id", "reviewer"), createMessage("ask-2", "Second"), 1002);
  tracker.observePrompt(new Set(["ask-1", "ask-2"]), "ask-1");

  assert.equal(tracker.resolveReplyTarget({}, 1003).message.id, "ask-2");
});

test("reply in a later user turn resolves the only unanswered ask", () => {
  const tracker = new ReplyTracker();
  tracker.recordIncomingMessage(createSession("planner-id", "planner"), createMessage("ask-1", "First"), 1000);
  tracker.observePrompt(new Set(["ask-1"]), "ask-1");
  tracker.endTurn();
  tracker.observePrompt(new Set());

  assert.equal(tracker.resolveReplyTarget({}, 1001).message.id, "ask-1");
});

test("reply in a later user turn refuses multiple unanswered asks", () => {
  const tracker = new ReplyTracker();
  tracker.recordIncomingMessage(createSession("planner-id", "planner"), createMessage("ask-1", "First"), 1000);
  tracker.recordIncomingMessage(createSession("reviewer-id", "reviewer"), createMessage("ask-2", "Second"), 1001);
  tracker.endTurn();
  tracker.observePrompt(new Set());

  assert.throws(() => tracker.resolveReplyTarget({}, 1002), /Multiple pending asks .*`to`.*`replyTo`/);
});

test("a current plain message takes precedence over an older unanswered ask", () => {
  const tracker = new ReplyTracker();
  tracker.recordIncomingMessage(createSession("planner-id", "planner"), createMessage("ask-1", "First"), 1000);
  tracker.endTurn();
  tracker.recordIncomingMessage(createSession("reviewer-id", "reviewer"), createMessage("message-2", "Second", false), 1001);
  tracker.observePrompt(new Set(["message-2"]));

  assert.equal(tracker.resolveReplyTarget({}, 1002).message.id, "message-2");
});

test("an ambiguous current prompt never falls back to an older ask", () => {
  const tracker = new ReplyTracker();
  tracker.recordIncomingMessage(createSession("planner-id", "planner"), createMessage("ask-1", "First"), 1000);
  tracker.endTurn();
  tracker.recordIncomingMessage(createSession("reviewer-id", "reviewer"), createMessage("message-2", "Second", false), 1001);
  tracker.recordIncomingMessage(createSession("other-id", "other"), createMessage("message-3", "Third", false), 1002);
  tracker.observePrompt(new Set(["message-2", "message-3"]));

  assert.throws(() => tracker.resolveReplyTarget({}, 1003), /specify the message ID with `replyTo`/);
});
