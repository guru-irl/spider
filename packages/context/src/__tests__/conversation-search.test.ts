import { afterEach, describe, expect, it, vi } from "vitest";
import { makeContentDb } from "./helpers/tmpdb";
import { seedConversation } from "./helpers/conversations";
import { ContentStore } from "../content-store";
import { conversationHits, readAround } from "../conversations/search";
import { unifiedSearch } from "../search";
import { runSearch, runSessionSearch } from "../actions/search";

let fixture: ReturnType<typeof makeContentDb>;
const date = "2026-10-02T17:27:00.000Z";
function setup(count = 5, sessionId = "session-alpha") {
  fixture = makeContentDb();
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
afterEach(() => { vi.unstubAllEnvs(); fixture?.cleanup(); });

describe("conversation search", () => {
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
    for (const query of ['" AND OR NOT * "', "the and for", "the, for.", "' * '"]) expect(conversationHits(fixture.repoDb, { query, limit: 10 })).toEqual([]);
    expect(conversationHits(fixture.db, { query: "needle", limit: 10 })).toEqual([]);
  });

  it("says when nothing is stored", async () => {
    setup(0);
    expect((await runSearch({ query: "x", kinds: ["conversation"] }, actionCtx())).text).toBe("No conversations stored for this repository yet.");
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
