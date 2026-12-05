import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished } from "vitest";
import { readTodoReviewContext } from "../review-context";

function fixture() {
  const { db, close } = createReplica("worktree", "11111111-1111-4111-8111-111111111111");
  onTestFinished(close);
  // Leave FTS empty: retrieval must work on the ledger itself.
  const insert = db.prepare("INSERT INTO todos (session_id, seq, text, done, created_at) VALUES (?, ?, ?, ?, 1)");
  const seed = (session: string, seq: number, text: string, done = 0) => insert.run(session, seq, text, done);
  const shortlist = (text: string) => {
    const result = readTodoReviewContext(db, "current", text);
    expect(result.kind).toBe("shortlist");
    if (result.kind !== "shortlist") throw new Error("Expected a shortlist");
    return result.entries.map(r => [r.sessionId, r.seq]);
  };
  return { db, seed, shortlist };
}

it("exact_prefers_current_and_ignores_done", () => {
  const { db, seed } = fixture();
  seed("current", 1, "Fix Café index", 1);
  seed("A-other", 1, "Fix Café index");
  seed("current", 3, "Fix Café index");
  seed("current", 2, "Fix Café index");
  expect(readTodoReviewContext(db, "current", "  Fix\tCafe\u0301\nindex  ")).toMatchObject({
    kind: "exact", target: { sessionId: "current", seq: 2, text: "Fix Café index" },
  });
  expect(readTodoReviewContext(db, "absent", "Fix Café index", false)).toMatchObject({
    kind: "exact", target: { sessionId: "A-other", seq: 1 },
  });
});

it("rank_has_two_buckets", () => {
  const { seed, shortlist } = fixture();
  for (let seq = 9; seq >= 1; seq--) seed("current", seq, "Repair manifest trailer note");
  for (let seq = 5; seq >= 1; seq--) seed("other", seq, "Repair manifest trailer note");
  expect(shortlist("Repair manifest trailer")).toEqual([
    ["current", 1], ["current", 2], ["current", 3], ["current", 4],
    ["current", 5], ["current", 6], ["current", 7], ["current", 8],
    ["other", 1], ["other", 2], ["other", 3], ["other", 4],
  ]);
});

it("rank_backfills_and_prefers_related_text", () => {
  const { db, seed, shortlist } = fixture();
  seed("current", 1, "Repair unrelated report");
  seed("current", 2, "Repair manifest");
  seed("current", 3, "Repair manifest trailer", 1);
  seed("current", 4, "and symlink");
  const longText = "Repair manifest trailer ".padEnd(2001, "x");
  seed("current", 5, longText);
  for (let seq = 1; seq <= 11; seq++) seed("other", seq, "Repair manifest trailer notes");
  expect(shortlist("Repair manifest and trailer")).toEqual([
    ["current", 2], ["current", 1],
    ["other", 1], ["other", 2], ["other", 3], ["other", 4], ["other", 5],
    ["other", 6], ["other", 7], ["other", 8], ["other", 9], ["other", 10],
  ]);
  expect(readTodoReviewContext(db, "current", longText)).toMatchObject({
    kind: "exact", target: { sessionId: "current", seq: 5, text: longText },
  });
});

it("backfills from the current session when the other bucket is empty", () => {
  const { seed, shortlist } = fixture();
  for (let seq = 1; seq <= 9; seq++) seed("current", seq, "Check manifest trailer");
  expect(shortlist("Check manifest")).toEqual([
    ["current", 1], ["current", 2], ["current", 3], ["current", 4],
    ["current", 5], ["current", 6], ["current", 7], ["current", 8], ["current", 9],
  ]);
});

it("caps_query_terms", () => {
  const { seed, shortlist } = fixture();
  seed("current", 1, "t24 here");
  seed("current", 2, "t25 here");
  const terms = Array.from({ length: 25 }, (_, i) => `t${i + 1}`).join(" ");
  expect(shortlist(`t1 t1 and ${terms}`)).toEqual([["current", 1]]);
});

it("preserves case in exact keys and does not consult a second store", () => {
  const { db, seed, shortlist } = fixture();
  seed("current", 1, "Check Foo.ts");
  fixture().seed("current", 1, "Check foo.ts");
  expect(shortlist("Check foo.ts")).toEqual([["current", 1]]);
  expect(readTodoReviewContext(db, "current", "Check foo.ts", false)).toEqual({
    kind: "shortlist", entries: [],
  });
});
