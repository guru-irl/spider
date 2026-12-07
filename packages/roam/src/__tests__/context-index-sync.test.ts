// Register the fixture's /proc descriptor adapter before loading the v0 agent.
import { contextRelocateFixture, id, mac, destination } from "./fixtures/stopped-relocate";
import { renameSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { Db } from "@spider/db-core";
import { conversationHits, runSessionSearch } from "@spider/context";
import { conversationFeedPosition } from "@spider/db-core/roam/conversation-feed";
import { readLocal } from "@spider/db-core/roam/local-state";
import { readConversationCoverage } from "../conversation-feed-status";
import { createConversationSender } from "../conversation-feed-send";
import { parseConfig } from "../config";
import { ARTIFACT_PEER_SLOT_BUSY } from "../artifacts";
import { DEFAULT_LIMITS, type Operation } from "../contracts";
import { handleRelocateAgent, type RelocateAgentRequest } from "../relocate/remote";
import type { SessionId } from "../relocate/types";
import * as staging from "../staging";
import { validateManifest, validateStagingHeader } from "../staging";

const stamp = "2026-12-01T09:00:00.000Z";
const isRefusal = (reply: unknown) => !!reply && typeof reply === "object" && "ok" in reply && reply.ok === false;
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function message(db: Db, seq: number, entry: string, sessionId = id as string, body = `${entry} needle`) {
  db.prepare(`INSERT INTO conversation_messages(seq,row_key,session_id,entry_at,entry_id,part,kind,label,text)
    VALUES(?,?,?,?,?,0,'user',NULL,?)`).run(seq, `${stamp}:${entry}:0`, sessionId, stamp, entry, body);
}
async function away() {
  const f = await contextRelocateFixture({ stopped: true, siblingAgent: true });
  Object.assign(f.target.options, { readConversationFeedLoad: () => 0 });
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "stopped" } } });
  return f;
}
async function syncOnce(f: Awaited<ReturnType<typeof away>>) {
  expect(await f.runtime.services.sync({ machineId: destination })).toMatchObject({ code: 0 });
  await f.runtime.sync.drain();
}

it("bounds conversation artifact manifests as well as payload bytes", () => {
  const sha256 = "a".repeat(64), artifact = {
    id: "conversation-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", kind: "conversation-feed" as const, sha256, byteLength: 65,
  };
  expect(() => validateManifest({ ...artifact, chunks: Array.from({ length: 65 }, (_, index) => ({ index, rawLength: 1, sha256 })) }, DEFAULT_LIMITS)).toThrow();
  expect(() => validateStagingHeader({ artifact, pageCount: 65, head: sha256, manifestDigest: sha256 }, DEFAULT_LIMITS)).toThrow();
});

it("allows only a boolean hub opt-in for repo conversations", () => {
  const hub = { role: "hub", enabled: true, machineId: mac, hubMachineId: mac, peers: [], discoveryRoots: [], coreUnit: "fixture" };
  expect(parseConfig(hub).shareRepoConversations).not.toBe(true);
  expect(parseConfig({ ...hub, shareRepoConversations: true }).shareRepoConversations).toBe(true);
  expect(() => parseConfig({ ...hub, shareRepoConversations: "yes" })).toThrow();
  expect(() => parseConfig({ ...hub, role: "box", machineId: destination, shareRepoConversations: true })).toThrow();
});

it("resumes a committed page after a lost apply reply", async () => {
  const f = await away();
  expect(f.calls.some(call => call.input.kind === "conversation-feed")).toBe(false);
  message(f.repo, 1, "other", "other-session");
  for (let seq = 2; seq <= 258; seq++) message(f.repo, seq, `entry-${seq}`);
  f.repo.prepare("INSERT INTO conversation_sessions(session_id,rev,started_at,name) VALUES(?,259,?,'Shared title')").run(id, stamp);
  expect((await f.runtime.sync.sync(destination)).every(result => result.code === 0)).toBe(true);
  expect(f.calls.some(call => call.input.kind === "conversation-feed")).toBe(false);
  let lost = false;
  // The fixture shares process.env across machines. A real box can handle
  // overlapping calls from the regular Stop observer and background round.
  let boxCalls = Promise.resolve();
  f.hooks(async (input, run) => {
    const call = boxCalls.then(run);
    boxCalls = call.then(() => undefined, () => undefined);
    const result = await call;
    if (input.kind === "conversation-feed" && input.action === "apply" && !lost) {
      lost = true;
      throw new Error("fixture dropped the reply after commit");
    }
    return result;
  });
  const scheduled = f.calls.length;
  f.runtime.sync.start();
  try {
    // The fixture puts a zero-delay clock callback in this immediate queue.
    await setImmediate();
    await f.runtime.sync.drain();
  } finally { f.runtime.sync.stop(); }
  const steps = f.calls.slice(scheduled).map(({ input }) => input.kind === "conversation-feed" ? `${input.kind}:${input.action}` : input.kind);
  expect(lost, steps.join(", ")).toBe(true);
  f.withPiStores(true, (_wt, db) => {
    expect(conversationFeedPosition(db, id)).toEqual({ cursor: 257, head: 259, collision: null });
    expect(conversationHits(db, { query: "needle", limit: 1 })).toHaveLength(1);
  });
  await syncOnce(f);
  f.withPiStores(true, (_wt, db) => {
    expect(conversationFeedPosition(db, id)).toEqual({ cursor: 259, head: 259, collision: null });
    expect(db.prepare("SELECT count(*) FROM conversation_messages").pluck().get()).toBe(257);
    expect(db.prepare("SELECT count(*) FROM conversation_messages WHERE session_id='other-session'").pluck().get()).toBe(0);
    expect(conversationHits(db, { query: "entry 258", limit: 10 }).some(hit => hit.id === `conv:${id}:258`)).toBe(true);
  });
  expect(f.artifactKinds()).toContain("conversation-feed");
  const offer = f.calls.map(call => call.input).find(input => input.kind === "conversation-feed" && input.action === "offer");
  expect(offer).toBeDefined();
  expect(await handleRelocateAgent({ ...offer, sourceMachine: destination }, f.runtime.options)).toMatchObject({ ok: false });
  expect(readConversationCoverage(f.hub.db, f.config, id)).toEqual({ sessionId: id, state: "ready", position: { cursor: 259, head: 259, collision: null } });
  expect(readConversationCoverage(f.box.db, f.target.options.config, id)).toEqual({ sessionId: id, state: "ready", position: { cursor: 259, head: 259, collision: null } });
});

function feedArtifact(input: RelocateAgentRequest) {
  if (input.kind !== "artifact") return;
  const artifact = input.input as { action: string; operation: Operation };
  return artifact.operation.args.kind === "conversation-feed" ? artifact : undefined;
}

it("pushes a move transcript while a backfill RPC to the same box is still in flight", async () => {
  const f = await away(), second = "second-session" as SessionId;
  await f.addStoppedSession(second);
  message(f.repo, 1, "first-backfill");
  const dispatched = gate(), deliver = gate(), feedReplied = gate();
  const busy: string[] = [];
  const feedReleased = gate();
  f.onClose(deliver.resolve);
  const hubStaging = join(f.hub.root, "roam", "staging");
  const acquire = staging.acquireTransferLease;
  let waiting = false, held = false;
  vi.spyOn(staging, "acquireTransferLease").mockImplementation((root, peer, max, priority) => {
    const release = acquire(root, peer, max, priority);
    if (!release && priority && root === hubStaging && peer === destination) {
      busy.push(ARTIFACT_PEER_SLOT_BUSY);
      waiting = true;
      deliver.resolve();
    }
    return !release ? null : () => {
      release();
      if (held && !priority && root === hubStaging && peer === destination) feedReleased.resolve();
    };
  });
  const { clock } = f.runtime.options, later = clock.later;
  vi.spyOn(clock, "later").mockImplementation((ms, fn) => {
    const cancel = later(ms, fn);
    if (waiting && ms > 0) {
      waiting = false;
      void feedReleased.promise.then(() => f.advance(ms));
    }
    return cancel;
  });
  let boxCalls = Promise.resolve(), transcriptPushed = false, rejectedFeed: unknown;
  const serialized = (run: () => Promise<unknown>) => {
    const call = boxCalls.then(run);
    boxCalls = call.then(() => undefined, () => undefined);
    return call;
  };
  f.hooks(async (input, run) => {
    const artifact = feedArtifact(input);
    if (artifact?.action === "begin" && !held) {
      held = true;
      dispatched.resolve();
      try { return rejectedFeed = await deliver.promise.then(() => serialized(run)); }
      finally { feedReplied.resolve(); }
    }
    if (input.kind === "artifact" && input.move && !input.move.storeKey) {
      deliver.resolve();
      await feedReplied.promise;
      const reply = await serialized(run);
      if ((reply as { value?: { wire?: { reason?: string; state?: string } } })?.value?.wire?.reason === ARTIFACT_PEER_SLOT_BUSY)
        busy.push(ARTIFACT_PEER_SLOT_BUSY);
      if ((reply as { value?: { wire?: { state?: string } } })?.value?.wire?.state === "done") transcriptPushed = true;
      return reply;
    }
    return serialized(run);
  });
  const backfill = syncOnce(f);
  try {
    expect(await Promise.race([dispatched.promise.then(() => "dispatched"), backfill.then(() => "finished")])).toBe("dispatched");
    const after = f.calls.length;
    const moving = f.relocate(destination, second);
    const result = await moving;
    expect(busy).toEqual([]);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { sessionId: second, machineId: destination } } });
    expect(transcriptPushed).toBe(true);
    expect(rejectedFeed).toMatchObject({ ok: true, value: { wire: { code: 3 } } });
    expect(f.calls.slice(after).filter(({ input }) => input.kind === "conversation-feed" || feedArtifact(input))).toEqual([]);
  } finally { deliver.resolve(); await backfill; }
});

it("pauses manual and scheduled feed continuations for the source of a queued return", async () => {
  const f = await away();
  for (let seq = 1; seq <= 257; seq++) message(f.repo, seq, `entry-${seq}`);
  const release = gate();
  f.runtime.sync.start();
  try {
    await setImmediate();
    await f.runtime.sync.drain();
    f.withPiStores(true, (_wt, db) => expect(conversationFeedPosition(db, id)).toMatchObject({ cursor: 256, head: 257 }));
    const after = f.calls.length;
    const held = f.runtime.operations.enqueue(id, () => release.promise);
    const moving = f.relocate(mac);
    try {
      f.advance(1_000);
      await f.runtime.sync.drain();
      await syncOnce(f);
      expect(f.calls.slice(after).filter(({ input }) => input.kind === "conversation-feed" || feedArtifact(input))).toEqual([]);
    } finally { f.runtime.sync.stop(); release.resolve(); await held; await moving; }
  } finally { f.runtime.sync.stop(); }
});

it("a box with a reserved move holder refuses both offers and staged feed RPCs", async () => {
  const f = await away();
  message(f.repo, 1, "backfill");
  f.hooks((input, run) => input.kind === "conversation-feed" && input.action === "apply"
    ? Promise.reject(new Error("fixture drops the apply before it reaches the box")) : run());
  await syncOnce(f);
  const offer = f.calls.map(call => call.input).find(input => input.kind === "conversation-feed" && input.action === "offer");
  const artifact = f.calls.map(call => call.input).find(input => feedArtifact(input)?.action === "begin");
  if (!offer || !artifact) throw new Error("The fixture needs an active offer and artifact");
  const lease = staging.acquireTransferLease(join(f.box.root, "roam", "staging"), mac, f.config.limits.peerConcurrency, true);
  if (!lease) throw new Error("Could not take the move slot");
  try {
    expect(await f.boxCall(artifact)).toMatchObject({ ok: true, value: { wire: { code: 3 } } });
    expect(await f.boxCall(offer)).toMatchObject({ ok: false });
  } finally { lease(); }
  expect(await f.boxCall(offer)).toMatchObject({ ok: true, value: { position: { cursor: 0, head: 1 } } });
});

it("stops offering a blocked range until the source generation changes", async () => {
  const f = await away();
  message(f.repo, 1, "canonical");
  f.withPiStores(true, (_wt, db) => message(db, 1, "conflict"), true);
  const feedCalls = () => f.calls.filter(({ input }) => input.kind === "conversation-feed" || feedArtifact(input)).length;
  await syncOnce(f);
  const blocked = { sessionId: id, state: "blocked", position: { cursor: 0, head: 1, collision: { seq: 1, through: 1 } } };
  const initial = readConversationCoverage(f.hub.db, f.config, id);
  expect(readConversationCoverage(f.box.db, f.target.options.config, id)).toEqual(initial);
  const calls = feedCalls();
  expect(calls).toBeGreaterThan(0);
  message(f.repo, 2, "next");
  await syncOnce(f);
  await syncOnce(f);
  expect(feedCalls()).toBe(calls);
  expect(initial).toEqual(blocked);
  expect(readConversationCoverage(f.hub.db, f.config, id)).toMatchObject({ state: "blocked", position: { cursor: 0, head: 2 } });

  f.repo.raw.transaction(() => {
    f.repo.prepare("UPDATE conversation_meta SET generation=? WHERE id=1").run("a".repeat(32));
    f.repo.prepare("UPDATE conversation_messages SET seq=3 WHERE seq=1").run();
  }).immediate();
  await syncOnce(f);
  expect(feedCalls()).toBeGreaterThan(calls);
  expect(readConversationCoverage(f.hub.db, f.config, id)).toEqual({ sessionId: id, state: "ready", position: { cursor: 3, head: 3, collision: null } });
  f.withPiStores(true, (_wt, db) => expect(db.prepare("SELECT entry_id FROM conversation_messages ORDER BY seq").pluck().all())
    .toEqual(["conflict", "next", "canonical"]));
});

it("reasserts the session mode after a lost mode-changing offer with a cached collision", async () => {
  const f = await away(), other = "other-session";
  message(f.repo, 1, "canonical");
  f.withPiStores(true, (_wt, db) => message(db, 1, "conflict"), true);
  const position = (session: string) => f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, session));
  const offers = () => f.calls.map(call => call.input).filter(input => input.kind === "conversation-feed" && input.action === "offer");
  await syncOnce(f);
  expect(position(id)).toEqual({ cursor: 0, head: 1, collision: { seq: 1, through: 1 } });

  f.config.shareRepoConversations = true;
  let lost = false;
  f.hooks(async (input, run) => {
    const reply = await run();
    if (!lost && input.kind === "conversation-feed" && input.action === "offer" && input.offer.scope === null) {
      lost = true;
      throw new Error("fixture lost the reply after the box switched to repo scope");
    }
    return reply;
  });
  await syncOnce(f);
  expect(lost).toBe(true);
  expect(position(other)).toEqual({ cursor: 0, head: 1, collision: null });
  const before = offers().length;
  f.config.shareRepoConversations = false;
  await syncOnce(f);
  expect(offers().slice(before).map(input => input.offer.scope)).toEqual([id]);
  expect(position(other)).toBeUndefined();
  expect(position(id)).toEqual({ cursor: 0, head: 1, collision: { seq: 1, through: 1 } });
  expect(readConversationCoverage(f.box.db, f.target.options.config, id)).toMatchObject({ state: "blocked" });
});

it("keeps a confirmed collision blocked without another offer as the cached head advances", async () => {
  const f = await away();
  message(f.repo, 1, "canonical");
  f.withPiStores(true, (_wt, db) => message(db, 1, "conflict"), true);
  await syncOnce(f);
  const feedCalls = () => f.calls.filter(({ input }) => input.kind === "conversation-feed" || feedArtifact(input)).length;
  const before = feedCalls();
  expect(readConversationCoverage(f.hub.db, f.config, id)).toMatchObject({ state: "blocked", position: { head: 1 } });
  message(f.repo, 2, "new-row");
  await syncOnce(f);
  expect(feedCalls()).toBe(before);
  expect(readConversationCoverage(f.hub.db, f.config, id)).toEqual({ sessionId: id, state: "blocked",
    position: { cursor: 0, head: 2, collision: { seq: 1, through: 1 } } });
});

it("a fresh sender confirms a cached collision once before shortcutting", async () => {
  const f = await away();
  message(f.repo, 1, "canonical");
  f.withPiStores(true, (_wt, db) => message(db, 1, "conflict"), true);
  await syncOnce(f);
  const peer = f.config.peers.find(item => item.machineId === destination);
  if (!peer) throw new Error("The fixture needs an enrolled box");
  const send = createConversationSender(f.runtime.options, f.moveJournal, f.runtime.options.transport,
    join(f.hub.root, "roam", "staging"), () => false);
  const offers = () => f.calls.map(call => call.input).filter(input => input.kind === "conversation-feed" && input.action === "offer");
  const before = offers().length;
  await send(peer);
  expect(offers().slice(before).map(input => input.offer.scope)).toEqual([id]);
  expect(f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, id)))
    .toEqual({ cursor: 0, head: 1, collision: { seq: 1, through: 1 } });
  await send(peer);
  expect(offers().length).toBe(before + 1);
});

it("refuses an offer at load 6 without writing, then accepts it at 5.9", async () => {
  const f = await away();
  message(f.repo, 1, "canonical");
  let load = 6, refused: unknown;
  Object.assign(f.target.options, { readConversationFeedLoad: () => load });
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind === "conversation-feed" && input.action === "offer" && load === 6) refused = reply;
    return reply;
  });
  const state = () => ({
    position: f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, id)),
    coverage: readConversationCoverage(f.box.db, f.target.options.config, id),
    pending: readLocal(f.box.db, "conversation-feed-offer", mac),
    rows: f.withPiStores(true, (_wt, db) => db.prepare("SELECT count(*) FROM conversation_messages").pluck().get()),
  });
  const before = state();
  await syncOnce(f);
  expect(refused).toMatchObject({ ok: false, refusal: { message: "Conversation feed paused: load 6 is at or above 6" } });
  expect(state()).toEqual(before);
  load = 5.9;
  await syncOnce(f);
  expect(state().position).toEqual({ cursor: 1, head: 1, collision: null });
  expect(state().rows).toBe(1);
});

it("refuses an apply at load 6 without writing, then applies at 5.9", async () => {
  const f = await away();
  message(f.repo, 1, "canonical");
  let load = 5.9, refused: unknown, before: unknown, after: unknown;
  Object.assign(f.target.options, { readConversationFeedLoad: () => load });
  const state = () => ({
    position: f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, id)),
    coverage: readConversationCoverage(f.box.db, f.target.options.config, id),
    pending: readLocal(f.box.db, "conversation-feed-offer", mac),
    rows: f.withPiStores(true, (_wt, db) => db.prepare("SELECT count(*) FROM conversation_messages").pluck().get()),
  });
  f.hooks(async (input, run) => {
    if (input.kind === "conversation-feed" && input.action === "apply" && !refused) {
      load = 6;
      before = state();
      refused = await run();
      after = state();
      return refused;
    }
    return run();
  });
  await syncOnce(f);
  expect(refused).toMatchObject({ ok: false, refusal: { message: "Conversation feed paused: load 6 is at or above 6" } });
  expect(before).toMatchObject({ position: { cursor: 0, head: 1, collision: null }, rows: 0 });
  expect(after).toEqual(before);
  load = 5.9;
  await syncOnce(f);
  expect(state().position).toEqual({ cursor: 1, head: 1, collision: null });
  expect(state().rows).toBe(1);
});

it("does not requeue a load-refused feed after one second", async () => {
  const f = await away();
  message(f.repo, 1, "canonical");
  let load = 6, refused: unknown;
  Object.assign(f.target.options, { readConversationFeedLoad: () => load });
  f.hooks(async (input, run) => {
    const reply = await run();
    if (input.kind === "conversation-feed" && input.action === "offer" && load === 6) refused = reply;
    return reply;
  });
  const offers = () => f.calls.filter(({ input }) => input.kind === "conversation-feed" && input.action === "offer").length;
  f.runtime.sync.start();
  try {
    await setImmediate();
    await f.runtime.sync.drain();
    expect(refused).toMatchObject({ ok: false, refusal: { message: "Conversation feed paused: load 6 is at or above 6" } });
    const count = offers();
    expect(count).toBe(1);
    f.advance(1_000);
    await f.runtime.sync.drain();
    expect(offers()).toBe(count);
    load = 5.9;
    f.advance(f.config.syncMs);
    await f.runtime.sync.drain();
    expect(offers()).toBe(count + 1);
    expect(f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, id))).toEqual({ cursor: 1, head: 1, collision: null });
  } finally { f.runtime.sync.stop(); }
});

it("never sends feed data to an agent without the hello capability", async () => {
  const f = await away();
  message(f.repo, 1, "own");
  f.oldBox();
  await syncOnce(f);
  expect(f.calls.some(call => call.input.kind === "conversation-feed")).toBe(false);
  expect(f.artifactKinds()).not.toContain("conversation-feed");
  f.withPiStores(true, (_wt, db) => expect(db.prepare("SELECT count(*) FROM conversation_messages").pluck().get()).toBe(0));
});

it("resumes after a lost offer and picks up a session revision above the first head", async () => {
  const f = await away();
  for (let seq = 1; seq <= 258; seq++) message(f.repo, seq, `entry-${seq}`);
  f.repo.prepare("INSERT INTO conversation_sessions(session_id,rev,started_at,name) VALUES(?,259,?,'Original title')").run(id, stamp);
  let lost = false;
  f.hooks(async (input, run) => {
    const reply = await run();
    if (!lost && input.kind === "conversation-feed" && input.action === "offer") {
      lost = true;
      throw new Error("fixture dropped the reply after accepting the offer");
    }
    return reply;
  });
  const position = () => f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, id));
  await syncOnce(f);
  expect(lost).toBe(true);
  expect(f.artifactKinds()).not.toContain("conversation-feed");
  expect(position()).toEqual({ cursor: 0, head: 259, collision: null });
  await syncOnce(f);
  expect(position()).toEqual({ cursor: 256, head: 259, collision: null });
  f.repo.prepare("UPDATE conversation_sessions SET rev=260,name='Revised title' WHERE session_id=?").run(id);
  await syncOnce(f);
  expect(position()).toEqual({ cursor: 260, head: 260, collision: null });
  f.withPiStores(true, (_wt, db) => {
    expect(db.prepare("SELECT count(*) FROM conversation_messages WHERE session_id=?").pluck().get(id)).toBe(258);
    expect(db.prepare("SELECT rev,name FROM conversation_sessions WHERE session_id=?").get(id)).toEqual({ rev: 260, name: "Revised title" });
  });
});

it("switches scope mid-backfill without losing rows or reporting the old scope as syncing", async () => {
  const f = await away(), other = "other-session";
  message(f.repo, 1, "shared-early", other);
  for (let seq = 2; seq <= 258; seq++) message(f.repo, seq, `entry-${seq}`);
  message(f.repo, 259, "shared-late", other);
  const search = (session: string) => f.withPiStores(true, (wt, db) =>
    runSessionSearch({ session, query: "needle", kinds: ["conversation"] }, undefined, wt, db));
  const position = () => f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, id));
  f.config.shareRepoConversations = true;
  await syncOnce(f);
  expect(position()).toEqual({ cursor: 256, head: 259, collision: null });
  expect(search(other).text).toMatch(/still syncing/i);

  f.config.shareRepoConversations = false;
  await syncOnce(f);
  expect(position()).toEqual({ cursor: 257, head: 258, collision: null });
  expect(search(id).text).toMatch(/still syncing/i);
  expect(search(other)).toMatchObject({ details: [{ snippet: "shared-early needle" }] });
  expect(search(other).text).not.toMatch(/still syncing/i);

  f.config.shareRepoConversations = true;
  await syncOnce(f);
  expect(position()).toEqual({ cursor: 259, head: 259, collision: null });
  expect(search(other).details.map(row => row.snippet).sort()).toEqual(["shared-early needle", "shared-late needle"]);
  expect(search(other).text).not.toMatch(/still syncing/i);
  f.withPiStores(true, (_wt, db) => expect(db.prepare("SELECT count(*) FROM conversation_messages").pluck().get()).toBe(259));
});

it("skips ready offers but reasserts scope after a lost mode-changing reply", async () => {
  const f = await away(), other = "other-session";
  message(f.repo, 1, "own");
  message(f.repo, 2, "not-yet-shared", other);
  const position = (session: string) => f.withPiStores(true, (_wt, db) => conversationFeedPosition(db, session));
  const requests = () => f.calls.filter(({ input }) => input.kind === "conversation-feed" || feedArtifact(input)).length;
  await syncOnce(f);
  expect(position(id)).toEqual({ cursor: 1, head: 1, collision: null });
  const ready = requests();
  await syncOnce(f);
  expect(requests()).toBe(ready);

  f.config.shareRepoConversations = true;
  let lostWide = false;
  f.hooks(async (input, run) => {
    const reply = await run();
    if (!lostWide && input.kind === "conversation-feed" && input.action === "offer" && input.offer.scope === null) {
      lostWide = true;
      throw new Error("fixture lost the reply after the box switched to repo scope");
    }
    return reply;
  });
  await syncOnce(f);
  expect(lostWide).toBe(true);
  expect(position(other)).toEqual({ cursor: 0, head: 2, collision: null });

  f.config.shareRepoConversations = false;
  await syncOnce(f);
  expect(position(other)).toBeUndefined();
  expect(position(id)).toEqual({ cursor: 1, head: 1, collision: null });
  message(f.repo, 3, "new-own");
  await syncOnce(f);
  expect(position(id)).toEqual({ cursor: 3, head: 3, collision: null });
});

it("does not resolve an unreachable peer again for feed work after store sync", async () => {
  const f = await away();
  message(f.repo, 1, "offer-after-reconnect");
  const resolve = vi.spyOn(f.runtime.options.transport, "resolve");
  f.hooks((input, run) => {
    if (input.kind === "data" && input.operation.kind === "stores")
      return Promise.reject(Object.assign(new Error("fixture link unavailable"), { code: "ECONNREFUSED" }));
    return run();
  });
  expect(await f.runtime.sync.syncBackground(destination)).toMatchObject([{ code: 3 }]);
  await f.runtime.sync.drain();
  expect(resolve.mock.calls.filter(([, options]) => options?.timeoutMs === f.config.limits.controlMs)).toEqual([]);
  expect(f.artifactKinds()).not.toContain("conversation-feed");
  f.hooks(undefined);
  await syncOnce(f);
  expect(f.artifactKinds()).toContain("conversation-feed");
});

it("widens only when the hub opts into repository sharing", async () => {
  const f = await away();
  message(f.repo, 1, "unrelated", "other-session");
  message(f.repo, 2, "own");
  await syncOnce(f);
  f.withPiStores(true, (_wt, db) => expect(db.prepare("SELECT seq FROM conversation_messages").pluck().all()).toEqual([2]));
  f.config.shareRepoConversations = true;
  await syncOnce(f);
  f.withPiStores(true, (_wt, db) => expect(db.prepare("SELECT seq FROM conversation_messages ORDER BY seq").pluck().all()).toEqual([1, 2]));
  f.config.shareRepoConversations = false;
  message(f.repo, 3, "another unrelated", "other-session");
  await syncOnce(f);
  f.withPiStores(true, (_wt, db) => expect(db.prepare("SELECT seq FROM conversation_messages ORDER BY seq").pluck().all()).toEqual([1, 2]));
});

it("rejects a bad digest or oversized expansion without advancing the box cursor", async () => {
  const f = await away();
  message(f.repo, 1, "own");
  let refusedDigest = false, refusedExpansion = false;
  f.hooks(async (input, run) => {
    if (input.kind !== "conversation-feed" || input.action !== "apply") return run();
    const expected = input.rawBytes;
    input.rawBytes = 1;
    try { refusedExpansion = isRefusal(await run()); } finally { input.rawBytes = expected; }
    input.rawSha256 = "0".repeat(64);
    const result = await run();
    refusedDigest = isRefusal(result);
    return result;
  });
  await syncOnce(f);
  expect({ refusedExpansion, refusedDigest }).toEqual({ refusedExpansion: true, refusedDigest: true });
  f.withPiStores(true, (_wt, db) => {
    expect(conversationFeedPosition(db, id)).toEqual({ cursor: 0, head: 1, collision: null });
    expect(db.prepare("SELECT count(*) FROM conversation_messages").pluck().get()).toBe(0);
  });
  f.hooks(undefined);
  await syncOnce(f);
  f.withPiStores(true, (_wt, db) => expect(conversationHits(db, { query: "needle", limit: 1 })).toHaveLength(1));
});

it("refuses to apply a staged page after the home or linked stream changes", async () => {
  const f = await away();
  message(f.repo, 1, "own");
  const home = await f.target.homes.read(id);
  if (!home || home.state !== "stopped") throw new Error("The fixture did not settle the receiving home");
  const link = f.box.db.prepare("SELECT store_key,stream_id FROM roam_store_links WHERE store_key LIKE 'repo:%'")
    .get() as { store_key: string; stream_id: string };
  let refusedHome = false, refusedLink = false;
  f.hooks(async (input, run) => {
    if (input.kind !== "conversation-feed" || input.action !== "apply") return run();
    f.writeBoxHome({ ...home, epoch: home.epoch + 1 });
    try { refusedHome = isRefusal(await run()); } finally { f.writeBoxHome(home); }
    const stream = f.box.db.prepare("UPDATE roam_store_links SET stream_id=? WHERE store_key=?");
    try {
      stream.run("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", link.store_key);
      const result = await run();
      refusedLink = isRefusal(result);
      return result;
    } finally { stream.run(link.stream_id, link.store_key); }
  });
  await syncOnce(f);
  expect({ refusedHome, refusedLink }).toEqual({ refusedHome: true, refusedLink: true });
  f.withPiStores(true, (_wt, db) => {
    expect(conversationFeedPosition(db, id)).toEqual({ cursor: 0, head: 1, collision: null });
    expect(db.prepare("SELECT count(*) FROM conversation_messages").pluck().get()).toBe(0);
  });
});

it("indexes a verified stopped return on the hub without starting Pi or indexing on the box", async () => {
  const f = await away();
  const returned = JSON.stringify({ type: "message", id: "box-entry", parentId: "entry", timestamp: stamp,
    message: { role: "user", content: "offline unique phrase" } });
  const newFile = `${f.boxTranscript}.new`;
  writeFileSync(newFile, readFileSync(f.boxTranscript, "utf8") + returned + "\n", { mode: 0o600, flag: "wx" });
  renameSync(newFile, f.boxTranscript);
  // The old indexed prefix must be adopted by row key when the verified return is read.
  f.repo.prepare(`INSERT INTO conversation_messages(seq,row_key,session_id,entry_at,entry_id,part,kind,label,text)
    VALUES(1,?,?,?,'entry',0,'user',NULL,'same session history')`).run("2020-01-01T00:00:00Z:entry:0", id, "2020-01-01T00:00:00Z");
  f.repo.prepare("UPDATE conversation_meta SET next_seq=2 WHERE id=1").run();
  const result = await f.relocate(mac);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "stopped" } } });
  expect(f.repo.prepare("SELECT count(*) FROM conversation_messages WHERE entry_id='box-entry'").pluck().get()).toBe(0);
  expect(f.launches).toEqual([]);
  await syncOnce(f);
  expect(conversationHits(f.repo, { query: "offline", limit: 10 }).map(row => row.snippet)).toContain("offline unique phrase");
  expect(f.repo.prepare("SELECT seq FROM conversation_messages WHERE entry_id='entry'").pluck().all()).toEqual([1]);
  f.withPiStores(true, (_wt, db) => expect(db.prepare("SELECT count(*) FROM conversation_messages WHERE entry_id='box-entry'").pluck().get()).toBe(0));
  await syncOnce(f);
  expect(f.repo.prepare("SELECT count(*) FROM conversation_messages WHERE entry_id='box-entry'").pluck().get()).toBe(1);
  expect(f.launches).toEqual([]);
});
