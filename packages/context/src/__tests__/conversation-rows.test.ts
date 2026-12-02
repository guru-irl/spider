import { expect, it } from "vitest";
import { entryRows, rowKey } from "../conversations/rows.js";

const at = "2026-10-02T17:27:00.000Z";
const entryId = "a1b2c3d4";
const metadata = { id: entryId, timestamp: at, parentId: null };
const rowMetadata = { entryAt: at, entryId };
const text = (value: string) => ({ type: "text", text: value });
const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const message = (role: string, content: unknown) => ({ ...metadata, type: "message", message: { role, content } });
const toolCall = (name: string, args: object) => ({ type: "toolCall", id: `call-${name}`, name, arguments: args });

it.each([[" Fix CI "], [[text(" Fix CI "), image]]])("keeps user text: %j", content => {
  expect(entryRows(message("user", content))).toEqual({
    rows: [{ ...rowMetadata, part: 0, kind: "user", label: null, text: "Fix CI" }],
  });
});

const calls = [toolCall("bash", { command: "ls" }), toolCall("read", { path: "a.ts" })];
const callRows = [
  { ...rowMetadata, part: 1, kind: "tool", label: "bash", text: 'bash {"command":"ls"}' },
  { ...rowMetadata, part: 2, kind: "tool", label: "read", text: 'read {"path":"a.ts"}' },
];

it("stores assistant text and each tool call separately, without thinking", () => {
  const content = [{ type: "thinking", thinking: "Not transcript text" }, text("Done."), ...calls];
  expect(entryRows(message("assistant", content))).toEqual({
    rows: [{ ...rowMetadata, part: 0, kind: "assistant", label: null, text: "Done." }, ...callRows],
  });
});

it("reserves part zero even when the assistant only makes tool calls", () => {
  expect(entryRows(message("assistant", calls))).toEqual({ rows: callRows });
});

it("stores only the command from a shell execution", () => {
  const shell = {
    role: "bashExecution", command: "npm test", output: "not stored", exitCode: 0,
    cancelled: false, truncated: false, timestamp: Date.parse(at),
  };
  expect(entryRows({ ...metadata, type: "message", message: shell })).toEqual({
    rows: [{ ...rowMetadata, part: 0, kind: "tool", label: "shell", text: "! npm test" }],
  });
});

const custom = {
  ...metadata, type: "custom_message", customType: "spider.subagent_done",
  content: [text(" First "), image, text(" Second ")],
};

it("stores a shown custom message with a short label and newline-separated text", () => {
  expect(entryRows({ ...custom, display: true })).toEqual({
    rows: [{ ...rowMetadata, part: 0, kind: "message", label: "subagent_done", text: "First\nSecond" }],
  });
});

it("omits hidden custom messages", () => {
  expect(entryRows({ ...custom, display: false })).toEqual({ rows: [] });
});

it.each([
  [{ name: " Fix CI " }, "Fix CI"],
  [{ name: " \n " }, null],
  [{}, null],
] as const)("sets the session name without creating a row for %j", (fields, name) => {
  expect(entryRows({ ...metadata, type: "session_info", ...fields })).toEqual({ rows: [], name });
});

it.each([
  "compaction", "branch_summary", "custom", "model_change", "thinking_level_change",
  "label", "context_edit", "usage", "unknown",
])("ignores a %s entry", type => {
  expect(entryRows({ ...metadata, type, content: "Not transcript text" })).toEqual({ rows: [] });
});

it.each(["toolResult", "system", "unknown"])("ignores a %s message", role => {
  expect(entryRows(message(role, [text("Not transcript text")]))).toEqual({ rows: [] });
});

it.each(["id", "timestamp"] as const)("ignores an entry without %s", field => {
  const entry: Partial<typeof metadata> = message("user", "Missing metadata");
  delete entry[field];
  expect(entryRows(entry)).toEqual({ rows: [] });
});

it.each([null, 42, { ...metadata, type: "message", message: null }, message("user", [null, text(" \n ")])])(
  "ignores malformed or blank text in %j",
  entry => expect(entryRows(entry)).toEqual({ rows: [] }),
);

it("limits tool lines to 300 characters", () => {
  const { rows } = entryRows(message("assistant", [toolCall("read", { path: "x".repeat(500) })]));
  expect(rows[0]?.text).toHaveLength(300);
});

it("limits message text to 65,536 characters", () => {
  const { rows } = entryRows(message("user", "x".repeat(70_000)));
  expect(rows[0]?.text).toHaveLength(65_536);
});

it("keys each row by the entry timestamp, ID and part", () => {
  expect(rowKey({ ...rowMetadata, part: 2 })).toBe(`${at}:a1b2c3d4:2`);
});

it("redacts a token that crosses the message text cut", () => {
  const { rows } = entryRows(message("user", "a".repeat(65_530) + " gh" + "p_" + "x".repeat(30)));
  expect(rows[0]?.text.length).toBeLessThanOrEqual(65_536);
  expect(rows[0]?.text.slice(65_530)).toMatch(/^ \[REDA/);
});

it("redacts credential fields in tool arguments", () => {
  const hidden = ["hunter", "22"].join("");
  const { rows } = entryRows(message("assistant", [toolCall("connect", { password: hidden })]));
  expect(rows[0]?.text).not.toContain(hidden);
  expect(rows[0]?.text).toMatch(/\[REDACTED:[a-z_]+\]/);
});

it("redacts credentials in session names and labels too", () => {
  const hidden = "x".repeat(30);
  const token = ["gh", "p_", hidden].join("");
  const session = entryRows({ ...metadata, type: "session_info", name: token });
  expect(session.name).toMatch(/^\[REDACTED:[a-z_]+\]$/);
  const { rows } = entryRows({ ...custom, display: true, customType: `spider.${token}` });
  expect(rows[0]?.label).toMatch(/^\[REDACTED:[a-z_]+\]$/);
});
