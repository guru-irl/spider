import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { openDbAt, paths, type Db } from "@spider/db-core";
import { beginConversationFeed } from "@spider/db-core/roam/conversation-feed";
import { seedConversation } from "./helpers/conversations";
import { ContentStore } from "../content-store";
import { conversationHits, readAround } from "../conversations/search";
import { unifiedSearch } from "../search";
import { runSearch, runSessionSearch } from "../actions/search";

let fixture: { db: Db; repoDb: Db };
const date = "2026-10-02T17:27:00.000Z";
function setup(count = 5, sessionId = "session-alpha") {
  const dir = mkdtempSync(join(paths.scratch("worktree", process.cwd()), "conversation-search-"));
  let db: Db | undefined;
  let repoDb: Db | undefined;
  onTestFinished(() => {
    db?.close();
    repoDb?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db = openDbAt(join(dir, "worktree.db"), "worktree");
  repoDb = openDbAt(join(dir, "repo.db"), "repo");
  fixture = { db, repoDb };
  seedConversation(fixture.repoDb, {
    sessionId, startedAt: date, name: "Fix CI",
    messages: Array.from({ length: count }, (_, i) => ({
      entryAt: date, entryId: `entry-${i}`, part: 0, kind: "user" as const, text: `needle message ${i + 1}`,
    })),
  });
  return { worktreeDb: fixture.db, repoDb: fixture.repoDb };
}
function actionCtx() { return { db: fixture.db, repoDb: fixture.repoDb, cwd: "." }; }
function lines(text: string) { return text.split("\n").slice(1); }
afterEach(() => vi.unstubAllEnvs());

describe("conversation search", () => {
  it("keeps equally ranked content and memory ahead of sessions and conversations", async () => {
    const ctx = setup(1);
    new ContentStore(ctx.worktreeDb).indexContent({ content: "needle content", source: "note:fixture" });
    ctx.repoDb.prepare("INSERT INTO memory (uuid, category, content, status, source, created_at) VALUES ('m1', 'insight', 'needle memory', 'active', 'user', 1)").run();
    ctx.repoDb.prepare("INSERT INTO memory_fts (uuid, category, content) VALUES ('m1', 'insight', 'needle memory')").run();
    ctx.worktreeDb.prepare("INSERT INTO sessions_fts (id, name, summary) VALUES ('s1', 'session', 'needle session')").run();
    const hits = await unifiedSearch(ctx, { query: "needle", limit: 4 });
    expect(hits.map(hit => hit.kind)).toEqual(["content", "memory", "session", "conversation"]);
  });

  it("caps conversation hits at three in a default search", async () => {
    const ctx = setup();
    const hits = (await unifiedSearch(ctx, { query: "needle" })).filter(row => row.kind === "conversation");
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits.length).toBeLessThanOrEqual(3);
  });

  it("returns up to limit hits for a conversations-only search", async () => {
    const ctx = setup();
    const hits = await unifiedSearch(ctx, { query: "needle", kinds: ["conversation"], limit: 4 });
    expect(hits).toHaveLength(4);
    expect(hits.every(row => row.kind === "conversation")).toBe(true);
  });

  it.each([[-1, 10], [1e9, 31], [2.5, 10], [NaN, 10], [0, 10]])(
    "returns up to the safe conversation search limit for %s",
    async (limit, expected) => {
      const ctx = setup(31);
      expect(await unifiedSearch(ctx, { query: "needle", kinds: ["conversation"], limit })).toHaveLength(expected);
    },
  );

  it("caps a large conversation search limit at 100 hits", async () => {
    const ctx = setup(131);
    expect(await unifiedSearch(ctx, { query: "needle", kinds: ["conversation"], limit: 1e9 })).toHaveLength(100);
  });

  it("keeps other results when the conversation index cannot be queried", async () => {
    const ctx = setup();
    ctx.repoDb.raw.exec("DROP TABLE conversation_fts; CREATE TABLE conversation_fts (text TEXT)");
    new ContentStore(ctx.worktreeDb).indexContent({ content: "needle content", source: "note:fixture" });
    expect(await unifiedSearch(ctx, { query: "needle", kinds: ["conversation", "content"] })).toMatchObject([
      { kind: "content", snippet: "needle content" },
    ]);
  });

  it("uses the requested limit for an explicit mixed-kind search", async () => {
    const ctx = setup();
    const hits = await unifiedSearch(ctx, { query: "needle", kinds: ["conversation", "memory"], limit: 4 });
    expect(hits.filter(row => row.kind === "conversation")).toHaveLength(4);
  });

  it("filters hits to one session", () => {
    setup();
    seedConversation(fixture.repoDb, { sessionId: "session-beta", startedAt: date, messages: [
      { entryAt: date, entryId: "other", part: 0, kind: "assistant", text: "needle elsewhere" },
    ] });
    const hits = conversationHits(fixture.repoDb, { query: "needle", limit: 10, sessionId: "session-beta" });
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toMatch(/^conv:session-beta:/);
    expect(hits[0].snippet).toContain("needle elsewhere");
  });

  describe("bounded ranking", () => {
    function seed(sessionId: string, texts: string[]) {
      seedConversation(fixture.repoDb, { sessionId, startedAt: date, messages: texts.map((text, i) => ({
        entryAt: date, entryId: `${sessionId}-${i}`, part: 0, kind: "user", text,
      })) });
    }
    function hits(query: string, cap: number, sessionId?: string) {
      const opts = { query, cap, sessionId, limit: 3 };
      return conversationHits(fixture.repoDb, opts).map(hit => hit.snippet);
    }

    it("keeps BM25 order at the cap, including tied rows", () => {
      setup(0);
      seed("target", ["cobalt filler", "cobalt cobalt", "cobalt suffix", "violet"]);
      expect(hits("cobalt violet", 4)).toEqual(["violet", "cobalt cobalt", "cobalt filler"]);
    });

    it.each([undefined, "target"])("puts the newest all-word hits before any-word hits (session %s)", sessionId => {
      setup(0);
      seed("target", ["cobalt violet early", "cobalt violet later", "violet newer", "cobalt latest"]);
      seed("other", ["cobalt violet elsewhere"]);
      expect(hits("cobalt violet missing", 3, sessionId)).toEqual(sessionId
        ? ["cobalt violet later", "cobalt violet early", "cobalt latest"]
        : ["cobalt violet elsewhere", "cobalt violet later", "cobalt violet early"]);
    });

    it("finds all-word session hits in older spans after collecting enough newer any-word hits", () => {
      setup(0);
      seed("target", ["cobalt violet old"]);
      seed("other", [...Array<string>(9).fill("cobalt violet elsewhere"), "cobalt earlier", "cobalt newer", "violet latest"]);
      fixture.repoDb.prepare("UPDATE conversation_messages SET session_id = ? WHERE entry_id IN (?, ?, ?)")
        .run("target", "other-9", "other-10", "other-11");
      expect(hits("cobalt violet", 7, "target")).toEqual(["cobalt violet old", "violet latest", "cobalt newer"]);
    });

    it.each([undefined, "target"])("orders received hits by canonical sequence, not local ID (session %s)", sessionId => {
      setup(0);
      seed("target", ["cobalt violet oldest", "cobalt middle", "violet newer", "cobalt violet newest"]);
      const db = fixture.repoDb;
      const targetStream = db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
      beginConversationFeed(db, { sourceStream: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", targetStream,
        generation: "b".repeat(32), scope: "target", head: 5 });
      db.exec(`UPDATE conversation_messages SET id = -id;
        UPDATE conversation_messages SET id = 5 + id;
        INSERT INTO conversation_fts(conversation_fts) VALUES('rebuild');`);
      expect(hits("cobalt violet", 2, sessionId)).toEqual([
        "cobalt violet newest", "cobalt violet oldest", "violet newer",
      ]);
      expect(hits("cobalt", 2, sessionId)).toEqual([
        "cobalt violet newest", "cobalt middle", "cobalt violet oldest",
      ]);
      expect(readAround(db, "conv:target:4", 3).details.map(row => row.id)).toEqual([
        "conv:target:3", "conv:target:4", "conv:target:5",
      ]);
    });

    it.each([undefined, "target"])("keeps the hub's rowid window despite gaps in sequence allocation (session %s)", sessionId => {
      setup(0);
      seed("target", ["cobalt first", "cobalt violet within row window", "violet earlier", "cobalt newer", "violet newest"]);
      fixture.repoDb.exec("UPDATE conversation_messages SET seq = 100 * seq");
      expect(hits("cobalt violet", 2, sessionId)).toEqual([
        "cobalt violet within row window", "violet newest", "cobalt newer",
      ]);
    });

    it("drives a hub common-term intersection from FTS postings", () => {
      const { repoDb: db } = setup(0);
      db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<12000)
        INSERT INTO conversation_messages(seq,row_key,session_id,entry_at,entry_id,part,kind,text)
        SELECT 4*n,'row-'||n,'hub','2026-10-02T17:27:00.000Z','entry-'||n,0,'user',
          CASE WHEN n=11998 THEN 'cobalt violet overlap' WHEN n%2=0 THEN 'cobalt' ELSE 'violet' END FROM ids;
        INSERT INTO conversation_fts(conversation_fts) VALUES('rebuild');`);
      const prepare = vi.spyOn(db, "prepare");
      try {
        expect(conversationHits(db, { query: "cobalt violet", limit: 1, cap: 128 }).map(row => row.snippet))
          .toEqual(["cobalt violet overlap"]);
        const sql = prepare.mock.calls.map(([statement]) => statement).find(statement =>
          statement.includes("snippet(conversation_fts") && statement.includes("max(") && statement.includes(" DESC LIMIT"));
        if (!sql) throw new Error("Expected a bounded newest lookup");
        const match = '"cobalt" AND "violet"';
        const binding = sql.includes("@match") ? [{ match, width: 256, limit: 1 }] : [match, 256, 1];
        const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...binding) as { detail: string }[];
        expect(plan[0]?.detail).toMatch(/^SCAN conversation_fts VIRTUAL TABLE INDEX/);
      } finally { prepare.mockRestore(); }
    });

    it("fills with recent matches when the only all-word hit is outside the search window", () => {
      setup(0);
      seed("target", ["cobalt violet old", "cobalt first", "violet first", "cobalt earlier", "violet earlier", "cobalt new", "violet latest"]);
      expect(hits("cobalt violet", 2)).toEqual(["violet latest", "cobalt new", "violet earlier"]);
    });

    it("ranks the shorter rare-phrase hit first even without the common word", () => {
      setup(0);
      seed("target", ["ship parcel", "cobalt shipping parcel", "parcel shipping", "cobalt earlier", "cobalt latest"]);
      expect(hits("cobalt ship,parcel", 2)).toEqual(["ship parcel", "cobalt shipping parcel", "cobalt latest"]);
    });

    it.each([undefined, "target"])("ranks only the selective phrase, then fills without duplicates (session %s)", sessionId => {
      setup(0);
      seed("target", ["amber older", "azure amber", "cobalt newer", "azure amber cobalt"]);
      seed("other", ["amber cobalt elsewhere"]);
      expect(hits("azure amber cobalt", 2, sessionId)).toEqual([
        "azure amber", "azure amber cobalt", sessionId ? "cobalt newer" : "amber cobalt elsewhere",
      ]);
    });

    it("fills from phrases whose counts would exceed the cap in total", () => {
      setup(0);
      seed("target", ["cobalt", "cobalt again", "violet"]);
      expect(hits("cobalt violet", 2)).toEqual(["violet", "cobalt again", "cobalt"]);
    });

    it("filters BM25 hits to the session before taking the limit", () => {
      setup(0);
      seed("other", ["violet violet", "violet violet", "violet violet"]);
      seed("target", ["violet filler", "violet violet"]);
      expect(hits("violet", 5, "target")).toEqual(["violet violet", "violet filler"]);
    });

    it("returns the newest matching rows from only the requested session", () => {
      setup(0);
      seed("target", ["violet violet", "violet earlier"]);
      seed("other", [...Array<string>(8).fill("violet elsewhere"), "violet latest", "violet newest"]);
      // Make the session's last message land after a gap of unrelated rows.
      fixture.repoDb.prepare("UPDATE conversation_messages SET session_id = ? WHERE text = ?")
        .run("target", "violet latest");
      expect(hits("violet", 2, "target")).toEqual(["violet latest", "violet earlier", "violet violet"]);
      expect(hits("violet", 2, "missing")).toEqual([]);
    });
  });

  it("titles a hit with the name, local time and speaker", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    setup(1);
    seedConversation(fixture.repoDb, { sessionId: "session-beta", startedAt: date, firstWords: "First words", messages: [
      { entryAt: date, entryId: "tool", part: 0, kind: "tool", label: "shell", text: "needle tool" },
    ] });
    seedConversation(fixture.repoDb, { sessionId: "session-gamma", startedAt: date, messages: [
      { entryAt: date, entryId: "agent", part: 0, kind: "assistant", text: "needle assistant" },
    ] });
    const hits = conversationHits(fixture.repoDb, { query: "needle", limit: 10 });
    expect(hits.find(h => h.id.startsWith("conv:session-alpha:"))?.title).toBe("Fix CI · 2026-10-02 10:27 -07:00 · you");
    expect(hits.find(h => h.id.startsWith("conv:session-beta:"))?.title).toBe("First words · 2026-10-02 10:27 -07:00 · shell");
    expect(hits.find(h => h.id.startsWith("conv:session-gamma:"))?.title).toBe("session- · 2026-10-02 10:27 -07:00 · agent");
    expect(hits[0].key).toBe(`conversation:${hits[0].id.slice(5)}`);
  });

  it("reads around a hit and fills from the other side at the edges", () => {
    setup(20);
    const middle = readAround(fixture.repoDb, "conv:session-alpha:11", 5);
    expect(middle.text.split("\n")[0]).toBe("Fix CI · session-alpha");
    expect(lines(middle.text).map(line => line.match(/message \d+$/)?.[0])).toEqual(["message 8", "message 9", "message 10", "message 11", "message 12"]);
    expect(lines(middle.text)[2]).toMatch(/^> /);
    expect(lines(readAround(fixture.repoDb, "conv:session-alpha:2", 5).text).map(line => line.match(/message \d+$/)?.[0])).toEqual(["message 1", "message 2", "message 3", "message 4", "message 5"]);
    expect(lines(readAround(fixture.repoDb, "conv:session-alpha:21", 5).text).map(line => line.match(/message \d+$/)?.[0])).toEqual(["message 16", "message 17", "message 18", "message 19", "message 20"]);
  });

  it("clamps the read-around size", () => {
    setup(50);
    for (const limit of [undefined, 0, -3, 2.5, "x"]) expect(lines(readAround(fixture.repoDb, "conv:session-alpha:26", limit).text)).toHaveLength(11);
    expect(lines(readAround(fixture.repoDb, "conv:session-alpha:26", 100).text)).toHaveLength(41);
  });

  it("reports an unknown hit", () => {
    setup();
    for (const id of ["conv:nope:1", "conv:nope:2", "bad"]) {
      expect(readAround(fixture.repoDb, id)).toEqual({ text: `No conversation message ${id} in this repository.`, details: [] });
    }
  });

  it("returns no hits for operator-only queries, stopwords or missing tables", () => {
    setup();
    seedConversation(fixture.repoDb, { sessionId: "stopwords", startedAt: date, messages: [
      { entryAt: date, entryId: "stopwords", part: 0, kind: "user", text: "the and for" },
    ] });
    for (const query of ["", '" AND OR NOT * "', "the and for", "the, for.", "' * '"]) expect(conversationHits(fixture.repoDb, { query, limit: 10 })).toEqual([]);
    expect(conversationHits(fixture.db, { query: "needle", limit: 10 })).toEqual([]);
  });

  it("says when nothing is stored", async () => {
    setup(0);
    expect((await runSearch({ query: "x", kinds: ["conversation"] }, actionCtx())).text).toBe("No conversations stored for this repository yet.");
  });

  it("reports a syncing conversation index and keeps available rows", async () => {
    setup(0);
    const db = fixture.repoDb;
    const targetStream = db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
    beginConversationFeed(db, { sourceStream: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", targetStream,
      generation: "b".repeat(32), scope: "moved", head: 10 });
    const args = { query: "needle", kinds: ["conversation"] };
    const empty = await runSearch(args, actionCtx());
    expect(empty.text).toMatch(/conversation index is still syncing/i);
    expect(empty.text).not.toContain("No conversations stored");
    seedConversation(db, { sessionId: "moved", startedAt: date, messages: [
      { entryAt: date, entryId: "partial", part: 0, kind: "user", text: "needle from the shared prefix" },
    ] });
    const partial = runSessionSearch({ ...args, session: "moved" }, undefined, fixture.db, db);
    expect(partial.details).toMatchObject([{ kind: "conversation", snippet: "needle from the shared prefix" }]);
    expect(partial.text).toMatch(/still syncing/i);
    expect((await runSearch({ ...args, kinds: ["memory"] }, actionCtx())).text).not.toMatch(/still syncing/i);
    expect((await runSearch({ ...args, session: "not-moved" }, actionCtx())).text).not.toMatch(/still syncing/i);
  });

  it("shows available rows and a manual repair notice when a feed is blocked", async () => {
    const { repoDb: db } = setup(1, "moved");
    const targetStream = db.prepare("SELECT stream_id FROM roam_meta WHERE id=1").pluck().get() as string;
    beginConversationFeed(db, { sourceStream: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", targetStream,
      generation: "b".repeat(32), scope: "moved", head: 8 });
    db.prepare("UPDATE conversation_feed SET cursor=2,collision=5,blocked_through=6").run();
    const result = await runSearch({ query: "needle", kinds: ["conversation"] }, actionCtx());
    expect(result.details).toMatchObject([{ snippet: "needle message 1" }]);
    expect(result.text).toMatch(/blocked.*manual repair.*spider roam status/i);
    expect(result.text).not.toMatch(/still syncing/i);
  });

  it("finds a session that exists only in stored conversations", () => {
    setup();
    const result = runSessionSearch({ query: "needle", session: "session-alpha" }, undefined, fixture.db, fixture.repoDb);
    expect(result.details).toHaveLength(3);
    expect(result.details.every(row => row.kind === "conversation")).toBe(true);
  });

  it("appends conversation hits to a known session and respects the explicit limit", async () => {
    setup();
    fixture.db.prepare("INSERT INTO sessions(id, name, started_at) VALUES (?, ?, 1)").run("session-alpha", "needle session");
    const result = await runSearch({ query: "needle", session: "session-alpha", kinds: ["session", "conversation"], limit: 4 }, actionCtx());
    expect(result.details.filter(row => row.kind === "session")).toHaveLength(1);
    expect(result.details.filter(row => row.kind === "conversation")).toHaveLength(4);
  });

  it("around wins over query and session", async () => {
    setup();
    const result = await runSearch({ query: "absent", session: "other", around: "conv:session-alpha:2", limit: 1 }, actionCtx());
    expect(result.text).toContain("> ");
    expect(result.text).toContain("needle message 1");
    expect(lines(result.text)).toHaveLength(1);
  });

  it("reads colon-containing session IDs and truncates collapsed text", () => {
    setup(0);
    seedConversation(fixture.repoDb, { sessionId: "scope:session", startedAt: date, firstWords: "Topic", messages: [
      { entryAt: date, entryId: "long", part: 0, kind: "message", label: "notice", text: `needle\n  ${"x".repeat(2100)}` },
    ] });
    const result = readAround(fixture.repoDb, "conv:scope:session:3", 1);
    expect(result.text.split("\n")[0]).toBe("Topic · scope:session");
    const body = lines(result.text)[0].split(": ").slice(1).join(": ");
    expect(body).toBe(`needle ${"x".repeat(1993)}`);
    expect(result.details).toHaveLength(1);
  });

  it("reports no results rather than an empty store when rows exist", async () => {
    setup();
    expect((await runSearch({ query: "absent", kinds: ["conversation"] }, actionCtx())).text).toBe("(no results)");
  });

  it("returns no conversation hits when conversations are off", async () => {
    const ctx = setup();
    expect((await unifiedSearch(ctx, { query: "needle", conversations: false })).filter(r => r.kind === "conversation")).toEqual([]);
    expect(await unifiedSearch(ctx, { query: "needle", kinds: ["conversation"], conversations: false })).toEqual([]);
    expect((await runSearch({ query: "needle" }, { ...actionCtx(), conversations: false })).details.filter(row => row.kind === "conversation")).toEqual([]);
    expect((await runSearch({ query: "needle", session: "session-alpha" }, { ...actionCtx(), conversations: false })).details).toEqual([]);
    expect((await runSearch({ around: "conv:session-alpha:2", limit: 1 }, { ...actionCtx(), conversations: false })).text).toContain("needle message 1");
  });
});
