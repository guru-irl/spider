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
  const { rows } = entryRows(message("assistant", [toolCall("read", { path: "x.".repeat(250) })]));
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
  const hidden = ["gh", "p_", "x".repeat(64)].join("");
  const prefix = "a".repeat(65_490) + " ";
  const { rows } = entryRows(message("user", prefix + hidden));
  expect(rows[0]?.text).not.toContain(hidden.slice(0, 20));
  expect(rows[0]?.text).toBe(prefix + "[REDACTED:github_personal_token]");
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


const preview = (name: string, args: object) => entryRows(message("assistant", [toolCall(name, args)])).rows[0]!;
const hiddenValue = ["fixture", "4secret"].join("-");
const ghToken = ["gh", "p_", "g".repeat(36)].join("");
const npmToken = ["np", "m_", "n".repeat(36)].join("");

it.each([
  ["two-line env file", "write", { content: `X=keep\nAPP_SECRET=${hiddenValue}` }, hiddenValue, "assignment"],
  ["two-line YAML file", "write", { content: `user: keep\npassword: ${hiddenValue}` }, hiddenValue, "assignment"],
  ["here-document", "bash", { command: `printf '%s' <<'EOF'\n${ghToken}\nEOF` }, ghToken, "github_personal_token"],
  ["compact JSON", "write", { content: JSON.stringify({ password: hiddenValue }) }, hiddenValue, "assignment"],
  ["pretty JSON", "write", { content: JSON.stringify({ password: hiddenValue }, null, 2) }, hiddenValue, "assignment"],
  ["token after a tab", "bash", { command: `printf\t${npmToken}` }, npmToken, "npm_token"],
] as const)("removes a credential from a %s before JSON encoding", (_case, name, args, hidden, kind) => {
  const row = preview(name, args);
  expect(row.text).not.toContain(hidden);
  expect(row.text).toContain(`[REDACTED:${kind}]`);
});

it("does not store any visible line of a private key that extends past the tool line cut", () => {
  const keyLines = Array.from({ length: 10 }, (_, index) => `fixture-body-${index}-${"u".repeat(50)}`);
  const content = ["keep", "-----BEGIN OPENSSH PRIVATE KEY-----", ...keyLines, "-----END OPENSSH PRIVATE KEY-----", "keep after key"].join("\n");
  const row = preview("write", { content });
  for (const hidden of keyLines) expect(row.text).not.toContain(hidden);
  expect(row.text).not.toContain("fixture-body-");
  expect(row.text).toContain("[REDACTED:private_key_block]");
  expect(row.text).toContain("keep after key");
});

it("preserves neighboring fields when redacting an env assignment", () => {
  const row = preview("bash", { command: `export X_TOKEN=${hiddenValue}`, timeout: 30 });
  expect(row.text).not.toContain(hiddenValue);
  expect(row.text).toBe('bash {"command":"export X_TOKEN=[REDACTED:assignment]","timeout":30}');
});

it("redacts headers in both curl previews and shell rows", () => {
  const command = `curl -H 'Authorization: Basic ${hiddenValue}' -H 'Cookie: sid=${hiddenValue}; other=keep' https://example.com`;
  const tool = preview("bash", { command });
  const [shell] = entryRows({ ...metadata, type: "message", message: { role: "bashExecution", command } }).rows;
  for (const row of [tool, shell!]) {
    expect(row.text).not.toContain(hiddenValue);
    expect(row.text).toContain("Authorization: Basic [REDACTED:authorization]");
    expect(row.text).toContain("Cookie: [REDACTED:cookie_header]");
    expect(row.text).toContain("https://example.com");
  }
});

it("walks nested objects and arrays and replaces credential fields regardless of type", () => {
  const row = preview("write", { body: [{ ApiKey: [hiddenValue], dbPassword: { inner: hiddenValue }, token: true, pass: null }, `AUTH=${hiddenValue}`, 42] });
  expect(row.text).not.toContain(hiddenValue);
  expect(row.text).toBe('write {"body":[{"ApiKey":"[REDACTED:assignment]","dbPassword":"[REDACTED:assignment]","token":"[REDACTED:assignment]","pass":"[REDACTED:assignment]"},"AUTH=[REDACTED:assignment]",42]}');
});

it.each(["data:text/plain," + hiddenValue, "m".repeat(256)])("omits embedded binary argument data", hidden => {
  const row = preview("read", { args: [hidden], keep: 42 });
  expect(row.text).not.toContain(hidden);
  expect(row.text).toBe('read {"args":["[binary data]"],"keep":42}');
});

it("keeps base64-shaped strings shorter than the binary threshold", () => {
  const value = "m".repeat(255);
  expect(preview("read", { value }).text).toBe(`read {"value":"${value}"}`);
});

it("does not split an emoji at the message row cut", () => {
  const prefix = "a".repeat(65_535);
  expect(entryRows(message("user", `${prefix}🙂b`)).rows[0]?.text).toBe(prefix);
});

it("does not split an emoji at the tool preview cut", () => {
  const prefix = "a.".repeat(142) + "a";
  expect(preview("read", { path: `${prefix}🙂b` }).text).toBe(`read {"path":"${prefix}`);
});

it("does not split an emoji at the session name cut", () => {
  const prefix = "a".repeat(199);
  const row = entryRows({ ...metadata, type: "session_info", name: `${prefix}🙂b` });
  expect(row.name).toBe(prefix);
});

it("does not split an emoji at the label cut", () => {
  const prefix = "a".repeat(199);
  expect(preview(`${prefix}🙂b`, {}).label).toBe(prefix);
  expect(entryRows({ ...custom, display: true, customType: `spider.${prefix}🙂b` }).rows[0]?.label).toBe(prefix);
});
