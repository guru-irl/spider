import { expect, it } from "vitest";
import { createCursors } from "../cursor.js";
import { fitReply, type ToolReply } from "../pages.js";

const scope = { reader: "parent", project: "one", authority: "binding:3", filters: "history:item", revision: 7 };
const first = { sortKey: "same", id: "a", text: "first" };
const second = { sortKey: "same", id: "b", text: "second" };

function bounded(reply: ToolReply, budget = 8192) {
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(budget);
  const text = reply.content[0].text;
  if (reply.details.cursor) expect(text).toContain(reply.details.cursor);
  return text;
}

it("advances across a long first field without splitting escaped or astral text", () => {
  const cursors = createCursors()(scope);
  const original = '𐐷\n"\\\u0000漢e\u0301'.repeat(900);
  const info = { link: "https://example.org/a", version: 2 };
  const chunks: string[] = [];
  let offset = 0;
  for (let i = 0; i < 20; i++) {
    const text = Array.from(original).slice(offset).join("");
    const reply = fitReply({ cursors, rows: [{ ...first, info, text, offset }, second] });
    const rendered = bounded(reply);
    const { rows, cursor } = reply.details;
    expect(rows[0]).toMatchObject({ id: "a", info });
    const chunk = rows[0].text;
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(rendered).toContain(chunk);
    chunks.push(chunk);
    offset += Array.from(chunk).length;
    if (!cursor) {
      expect(rows.map(row => row.id)).toEqual(["a", "b"]);
      break;
    }
    expect(rows).toHaveLength(1);
    expect(cursors.open(cursor)).toEqual({ sortKey: "same", id: "a", offset });
  }
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join("")).toBe(original);
});

it("continues a bounded storage projection before moving to the next row", () => {
  const cursors = createCursors()(scope);
  const reply = fitReply({ cursors, rows: [{ ...first, text: "𐐷x", offset: 3, moreText: true }, second] });
  bounded(reply);
  expect(reply.details.rows.map(row => row.text)).toEqual(["𐐷x"]);
  expect(cursors.open(reply.details.cursor!)).toEqual({ sortKey: "same", id: "a", offset: 5 });
});

it("defaults to five, caps at twenty and resumes after the last complete tie", () => {
  const cursors = createCursors()(scope);
  const rows = Array.from({ length: 21 }, (_, i) => ({ ...first, id: String(i + 10) }));
  for (const [limit, count] of [[undefined, 5], [2, 2], [1e9, 20]] as const) {
    const reply = fitReply({ cursors, rows, limit });
    bounded(reply);
    expect(reply.details.rows).toHaveLength(count);
    expect(cursors.open(reply.details.cursor!)).toEqual({ sortKey: "same", id: String(count + 9), offset: 0 });
  }
});

it("charges receipt details and continuation against the smaller requested budget", () => {
  const cursors = createCursors()(scope);
  const info = { receipt: '"'.repeat(260) };
  const reply = fitReply({ cursors, rows: [{ ...first, info }, { ...second, info }] }, 1024);
  bounded(reply, 1024);
  expect(reply.details.rows).toMatchObject([{ id: "a", info }]);
  expect(cursors.open(reply.details.cursor!)).toEqual({ sortKey: "same", id: "a", offset: 0 });
});

it("bounds errors and refuses unpageable metadata without exposing the raw input", () => {
  const error = "Invalid: " + "𐐷\u0001".repeat(1000);
  const reply = fitReply({ error }, 100_000);
  expect(reply.isError).toBe(true);
  expect(bounded(reply)).toMatch(/^Invalid:/);
  expect(reply.content[0].text).not.toMatch(/[\uD800-\uDFFF]/u);
  const cursors = createCursors()(scope);
  const large = fitReply({ cursors, rows: [{ ...first, info: { link: error } }] });
  expect(large.isError).toBe(true);
  expect(bounded(large)).not.toContain("Invalid:");
  expect(large.details.cursor).toBeUndefined();
});

it("marks even an empty partial result as incomplete", () => {
  const reply = fitReply({ cursors: createCursors()(scope), rows: [], incomplete: true });
  expect(bounded(reply)).toMatch(/incomplete/i);
  expect(reply.details.incomplete).toBe(true);
});

it("asks for refresh on changes to reader, authority, project, filters, revision or token", () => {
  const bind = createCursors();
  const cursors = bind(scope);
  const { cursor } = fitReply({ cursors, rows: [first, second], limit: 1 }).details;
  expect(cursor).toBeTruthy();
  const changed = cursor![0] === "A" ? "B" : "A";
  const invalid = [
    ...[{ reader: "worker" }, { authority: "binding:4" }, { project: "two" }, { filters: "view:item" }, { revision: 8 }]
      .map(change => bind({ ...scope, ...change }).open(cursor!)),
    createCursors()(scope).open(cursor!), cursors.open(changed + cursor!.slice(1)),
    cursors.open(cursor + "="), cursors.open(""), cursors.open("x".repeat(9000)),
  ];
  for (const result of invalid) {
    if (!("error" in result)) throw new Error("Invalid cursor accepted");
    const reply = fitReply(result);
    expect(reply.isError).toBe(true);
    expect(bounded(reply, 256)).toMatch(/refresh/i);
    expect(reply.details.rows).toEqual([]);
  }
});

it("drops a long goal from the card context when the budget is too small", () => {
  const cursors = createCursors()(scope);
  const reply = fitReply({ cursors, rows: [{ ...first, text: "Done" }],
    work: { displayNumber: 7, goal: "Ship widgets ".repeat(20), state: "ongoing", done: 0, total: 1 } }, 128);
  bounded(reply, 128);
  expect(reply.details).not.toHaveProperty("work");
});
