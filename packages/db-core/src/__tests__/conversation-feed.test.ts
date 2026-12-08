import { afterEach, expect, it } from "vitest";
import { createReplica } from "../testutil";
import {
  applyConversationPage, beginConversationFeed, conversationFeedHead, conversationFeedPosition, decodeConversationPage, exportConversationPage,
  type ConversationFeedIdentity,
} from "../roam/conversation-feed";
import { legacyFeedCases, legacySession, preBackfillConversations, siblingSession } from "./fixtures/pre-backfill-conversations";

const hubId = "11111111-1111-4111-8111-111111111111";
const boxId = "22222222-2222-4222-8222-222222222222";
const sourceStream = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const targetStream = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const stamp = "2026-10-02T17:27:00.000Z";
const replicas: ReturnType<typeof createReplica>[] = [];
afterEach(() => { for (const replica of replicas.splice(0)) replica.close(); });
function setup() {
  const hub = createReplica("repo", hubId), box = createReplica("repo", boxId);
  replicas.push(hub, box);
  return { hub: hub.db, box: box.db };
}
function message(db: ReturnType<typeof setup>["hub"], seq: number, entry: string, session = "moved", text = entry, index = false) {
  const id = db.prepare(`INSERT INTO conversation_messages(seq,row_key,session_id,entry_at,entry_id,part,kind,label,text)
    VALUES(?,?,?,?,?,0,'user',NULL,?)`).run(seq, `${stamp}:${entry}:0`, session, stamp, entry, text).lastInsertRowid;
  if (index) db.prepare("INSERT INTO conversation_fts(rowid,text) VALUES(?,?)").run(id, text);
  return id;
}
function metadata(db: ReturnType<typeof setup>["hub"], rev: number, name: string) {
  db.prepare(`INSERT INTO conversation_sessions(session_id,rev,started_at,name,first_words) VALUES('moved',?,?,?,NULL)
    ON CONFLICT(session_id) DO UPDATE SET rev=excluded.rev,name=excluded.name`).run(rev, stamp, name);
}
function offer(db: ReturnType<typeof setup>["hub"], scope: string | null = "moved") {
  return { sourceStream, targetStream, ...conversationFeedHead(db, scope), scope } satisfies ConversationFeedIdentity;
}
function page(db: ReturnType<typeof setup>["hub"], identity: ReturnType<typeof offer>, after: number) {
  return decodeConversationPage(exportConversationPage(db, identity, after).bytes, identity, after);
}

it("pages one scoped stream and resumes from a committed cursor rather than an acknowledgment", () => {
  const f = setup();
  metadata(f.hub, 1, "Before");
  message(f.hub, 2, "unrelated", "other");
  const text = "🌲".repeat(16_000);
  for (let seq = 3; seq <= 20; seq++) message(f.hub, seq, `entry-${seq}`, "moved", text);
  const first = offer(f.hub);
  expect(first.head).toBe(20);
  const position = beginConversationFeed(f.box, first);
  expect(position).toEqual({ cursor: 0, head: 20, collision: null });
  const part = page(f.hub, first, position.cursor);
  expect(part.through).toBeGreaterThan(3);
  expect(part.through).toBeLessThan(20);
  applyConversationPage(f.box, first, part); // The caller never receives this receipt.
  metadata(f.hub, 21, "After");
  const next = offer(f.hub);
  const resume = beginConversationFeed(f.box, next);
  expect(resume).toEqual({ cursor: part.through, head: 21, collision: null });
  expect(applyConversationPage(f.box, next, page(f.hub, next, resume.cursor))).toEqual({ cursor: 21, head: 21, collision: null });
  expect(f.box.prepare("SELECT count(*) FROM conversation_messages").pluck().get()).toBe(18);
  expect(f.box.prepare("SELECT count(*) FROM conversation_messages WHERE session_id='other'").pluck().get()).toBe(0);
  expect(f.box.prepare("SELECT name FROM conversation_sessions WHERE session_id='moved'").pluck().get()).toBe("After");
});

it("adopts an exact stopgap row and uses a local ID and the same ID in FTS for inserts", () => {
  const f = setup();
  message(f.hub, 1, "new");
  message(f.hub, 2, "legacy");
  const legacyId = message(f.box, 2, "legacy", "moved", "legacy", true);
  const head = offer(f.hub);
  beginConversationFeed(f.box, head);
  expect(applyConversationPage(f.box, head, page(f.hub, head, 0)).cursor).toBe(2);
  expect(f.box.prepare("SELECT id,seq FROM conversation_messages ORDER BY seq").all()).toEqual([
    { id: 2, seq: 1 }, { id: legacyId, seq: 2 },
  ]);
  expect(f.box.prepare(`SELECT m.seq FROM conversation_fts f JOIN conversation_messages m ON m.id=f.rowid
    WHERE conversation_fts MATCH 'new'`).pluck().all()).toEqual([1]);
  expect(f.box.prepare(`SELECT rowid FROM conversation_fts WHERE conversation_fts MATCH 'legacy'`).pluck().all()).toEqual([legacyId]);
});

it.each(["sequence", "row key", "payload"])("blocks the whole page on a %s collision", kind => {
  const f = setup();
  message(f.hub, 1, "would-be-inserted");
  message(f.hub, 2, "canonical");
  for (let seq = 3; seq <= 257; seq++) message(f.hub, seq, `pending-${seq}`);
  message(f.box, kind === "row key" ? 999 : 2, kind === "sequence" ? "different" : "canonical", "moved", "local", true);
  const head = offer(f.hub);
  beginConversationFeed(f.box, head);
  const blocked = { cursor: 0, head: 257, collision: { seq: 2, through: 256 } };
  expect(applyConversationPage(f.box, head, page(f.hub, head, 0))).toEqual(blocked);
  expect(beginConversationFeed(f.box, head)).toEqual(blocked);
  expect(f.box.prepare("SELECT seq,text FROM conversation_messages").all()).toEqual([{ seq: kind === "row key" ? 999 : 2, text: "local" }]);
  expect(f.box.prepare("SELECT rowid FROM conversation_fts WHERE conversation_fts MATCH 'inserted'").all()).toEqual([]);
});

it("reopens at zero under a new generation without clearing or renumbering received rows", () => {
  const f = setup();
  message(f.hub, 6, "keep");
  metadata(f.hub, 8, "Old generation title");
  const first = offer(f.hub, null);
  beginConversationFeed(f.box, first);
  applyConversationPage(f.box, first, page(f.hub, first, 0));
  f.hub.prepare("UPDATE conversation_meta SET generation='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'").run();
  message(f.hub, 3, "earlier");
  metadata(f.hub, 5, "New generation title");
  const next = offer(f.hub, null);
  expect(next.generation).not.toBe(first.generation);
  expect(beginConversationFeed(f.box, next)).toEqual({ cursor: 0, head: 6, collision: null });
  expect(() => applyConversationPage(f.box, first, page(f.hub, next, 0))).toThrow();
  expect(applyConversationPage(f.box, next, page(f.hub, next, 0)).cursor).toBe(6);
  expect(f.box.prepare("SELECT seq,text FROM conversation_messages ORDER BY id").all()).toEqual([{ seq: 6, text: "keep" }, { seq: 3, text: "earlier" }]);
  expect(f.box.prepare("SELECT rev,name FROM conversation_sessions WHERE session_id='moved'").get()).toEqual({ rev: 5, name: "New generation title" });
});

it("does not rewrite an unchanged active receipt", () => {
  const f = setup();
  message(f.hub, 1, "ready");
  const head = offer(f.hub);
  beginConversationFeed(f.box, head);
  const ready = applyConversationPage(f.box, head, page(f.hub, head, 0));
  expect(ready).toEqual({ cursor: 1, head: 1, collision: null });
  const changes = () => f.box.prepare("SELECT total_changes()").pluck().get();
  const before = changes();
  expect(beginConversationFeed(f.box, head)).toEqual(ready);
  expect(changes()).toBe(before);
});

it("keeps the searchable copy when a new generation assigns an existing key a different sequence", () => {
  const f = setup();
  message(f.hub, 6, "retained");
  const first = offer(f.hub);
  beginConversationFeed(f.box, first);
  expect(applyConversationPage(f.box, first, page(f.hub, first, 0)).cursor).toBe(6);

  f.hub.exec(`UPDATE conversation_meta SET generation='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    UPDATE conversation_messages SET seq=3 WHERE seq=6;`);
  const next = offer(f.hub);
  expect(beginConversationFeed(f.box, next)).toEqual({ cursor: 0, head: 3, collision: null });
  const blocked = { cursor: 0, head: 3, collision: { seq: 3, through: 3 } };
  expect(applyConversationPage(f.box, next, page(f.hub, next, 0))).toEqual(blocked);
  expect(beginConversationFeed(f.box, next)).toEqual(blocked);
  expect(f.box.prepare(`SELECT m.seq FROM conversation_fts JOIN conversation_messages m ON m.id=conversation_fts.rowid
    WHERE conversation_fts MATCH 'retained'`).pluck().all()).toEqual([6]);
});

it.each(legacyFeedCases)("keeps the scoped feed authoritative with $name", ({ divergence, rejectedAt }) => {
  const f = preBackfillConversations(divergence);
  const messages = () => f.owner.prepare("SELECT id,seq,row_key,session_id,text FROM conversation_messages ORDER BY seq").all();
  const hits = () => f.owner.prepare(`SELECT m.seq, conversation_fts.rowid AS id FROM conversation_fts
    JOIN conversation_messages m ON m.id=conversation_fts.rowid
    WHERE conversation_fts MATCH 'spruce OR cedar OR fern OR moss OR iris OR violet OR poppy' ORDER BY m.seq`).all();
  const sqliteWrites = () => Number(f.owner.prepare("SELECT total_changes()").pluck().get());
  const before = { messages: messages(), hits: hits(), content: f.contentHits() };
  expect(before.content).toEqual([{ id: 1, path: null, chunk: "nebula chunk" }]);

  beginConversationFeed(f.owner, f.prefix);
  const beforeAdoption = sqliteWrites();
  expect(applyConversationPage(f.owner, f.prefix, f.page(f.prefix, 0))).toEqual({ cursor: 3, head: 3, collision: null });
  expect(sqliteWrites()).toBe(beforeAdoption + 1); // Only the receipt changes, not a base or FTS row.
  expect(messages()).toEqual(before.messages);
  expect(hits()).toEqual(before.hits);
  expect(hits()).toEqual(expect.arrayContaining([{ id: 1, seq: 1 }, { id: 2, seq: 3 }]));

  const position = f.receive(f.next);
  if (rejectedAt === null) {
    expect(position).toEqual({ cursor: 8, head: 8, collision: null });
    expect(hits()).toEqual([...before.hits, { id: 4, seq: 5 }, { id: 5, seq: 6 }, { id: 6, seq: 7 }, { id: 7, seq: 8 }]);
  } else {
    expect(position).toEqual({ cursor: 3, head: 8, collision: { seq: rejectedAt, through: 8 } });
    expect(messages()).toEqual(before.messages);
    expect(hits()).toEqual(before.hits);
  }
  expect(conversationFeedPosition(f.owner, legacySession)).toEqual(position);
  expect(f.owner.prepare("SELECT seq FROM conversation_messages WHERE session_id=?").pluck().all(siblingSession)).toEqual([4]);
  expect(f.contentHits()).toEqual(before.content);
});

it("does not advance past an oversized row or accept data for another scope", () => {
  const f = setup();
  message(f.hub, 1, "giant", "moved", "é".repeat(600_000));
  expect(() => exportConversationPage(f.hub, offer(f.hub), 0)).toThrow(/limit/i);
  message(f.hub, 2, "not mine", "other");
  const repository = offer(f.hub, null);
  const frame = { type: "message", seq: 2, row_key: `${stamp}:not mine:0`, session_id: "other", entry_at: stamp,
    entry_id: "not mine", part: 0, kind: "user", label: null, text: "not mine" };
  const wire = (row: typeof frame) => Buffer.from(JSON.stringify({ after: 0, through: 2, rows: [row] }));
  expect(() => decodeConversationPage(wire(frame), { ...repository, scope: "moved" }, 0)).toThrow();
  expect(() => decodeConversationPage(wire({ ...frame, row_key: "wrong key" }), repository, 0)).toThrow();
});
