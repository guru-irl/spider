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

it("redacts a complete long quoted credential before cutting its preview", () => {
  const hidden = "fixture ".repeat(12_000) + "ENDVALUE";
  const { rows } = entryRows(message("user", 'before password="' + hidden + '" after'));
  expect(rows[0]?.text).toBe('before password="[REDACTED:assignment]" after');
});

it("omits an over-limit message instead of persisting an unchecked prefix", () => {
  const { rows } = entryRows(message("user", "🙂".repeat(1_048_577)));
  expect(rows[0]?.text).toMatch(/omitted/i);
  expect(rows[0]?.text).not.toContain("🙂");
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
  const content = ["keep", `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----`, ...keyLines, `-----END OPENSSH ${"PRIVATE"} KEY-----`, "keep after key"].join("\n");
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

it.each(["data:text/plain;base64," + hiddenValue, "m".repeat(256)])("omits embedded binary argument data", hidden => {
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


const userText = (content: string) => entryRows(message("user", content)).rows[0]!.text;
const shellText = (command: string) => entryRows({ ...metadata, type: "message", message: { role: "bashExecution", command } }).rows[0]!.text;
const toolText = (content: string) => preview("bash", { command: content }).text;
const writeText = (path: string, content: string) => preview("write", { path, content }).text;

function expectHidden(stored: string, ...hidden: string[]) {
  for (const value of hidden) expect(stored).not.toContain(value);
  expect(stored).toMatch(/\[REDACTED:[a-z_]+\]/);
}

it.each([
  ["Laravel env secret", `SECRET_KEY_BASE=${hiddenValue}`],
  ["Laravel YAML secret", `secret_key_base: ${hiddenValue}`],
  ["Laravel app key", `APP_KEY=base64:${hiddenValue}`],
  ["HMAC key", `HMAC_KEY=${hiddenValue}`],
  ["password confirmation", `password_confirmation: ${hiddenValue}`],
  ["camel-case name", `secretValue: ${hiddenValue}`],
  ["versioned password", `password1=${hiddenValue}`],
  ["plural password", `passwords: ["${hiddenValue}"]`],
])("redacts the %s in text and tool calls", (_name, input) => {
  for (const stored of [userText(input), toolText(input)]) expectHidden(stored, hiddenValue);
});

it("redacts PGPASSWORD in shell commands and tool env objects", () => {
  const shell = shellText(`PGPASSWORD=${hiddenValue} psql -h db`);
  expectHidden(shell, hiddenValue);
  expect(shell).toContain("psql -h db");
  expectHidden(preview("bash", { env: { PGPASSWORD: hiddenValue } }).text, hiddenValue);
  expectHidden(writeText(".env", `SECRET_KEY_BASE=${hiddenValue}`), hiddenValue);
});

it.each(["Basic", "Bearer", "Token"])("keeps the %s scheme in Authorization values", scheme => {
  const headers = { Authorization: `${scheme} ${hiddenValue}` };
  for (const stored of [userText(JSON.stringify(headers)), preview("bash", { headers }).text,
    writeText("headers.json", JSON.stringify(headers, null, 2)),
    userText(`headers = {'Authorization': '${scheme} ${hiddenValue}'}`),
    toolText(`headers = {'Authorization': '${scheme} ${hiddenValue}'}`),
    preview("bash", { headers: [["Authorization", headers.Authorization]] }).text]) {
    expectHidden(stored, hiddenValue);
    expect(stored).toContain(`${scheme} [REDACTED:`);
  }
});

it("redacts escaped JSON quotes in user text and a curl command", () => {
  const body = JSON.stringify(JSON.stringify({ password: hiddenValue }));
  for (const stored of [userText(`body was ${body}`), toolText(`curl -d ${body} https://x`)]) {
    expectHidden(stored, hiddenValue);
    expect(stored).toContain("password");
  }
});

const netrcAccount = ["fixture", "7account"].join("-");
it.each([
  ["login and password", `login me@example.com\n  password ${hiddenValue}`, [hiddenValue]],
  ["login, account and password", `login me@example.com\n  account ${netrcAccount}\n  password ${hiddenValue}`, [hiddenValue, netrcAccount]],
  ["password without login", `password ${hiddenValue}`, [hiddenValue]],
] as const)("redacts .netrc %s in user text and a write", (_name, fields, hidden) => {
  const content = `machine api.example.com\n  ${fields}\nmachine next.example.com`;
  for (const stored of [userText(content), writeText(".netrc", content)]) {
    expectHidden(stored, ...hidden);
    expect(stored).toContain("machine next.example.com");
  }
});

it.each([
  `az storage blob upload --account-name a --account-key ${hiddenValue} -f x`,
  `tool --secret-key ${hiddenValue}`,
  `tool --externalapp-key=${hiddenValue}`,
  `docker login -u me -p ${hiddenValue} registry.example.com`,
  `az login --service-principal -u app -p ${hiddenValue} --tenant t`,
  `sshpass -p ${hiddenValue} ssh me@h.invalid`,
])("redacts a credential flag in text and tool calls: %s", input => {
  for (const stored of [userText(input), toolText(input)]) expectHidden(stored, hiddenValue);
});

it.each([";", "&", ")"])("redacts the entire env value across %s", separator => {
  const suffix = ["suffix", "7hidden"].join("-");
  const stored = writeText(".env", `DB_PASSWORD=${hiddenValue}${separator}${suffix}\nUSER=keep`);
  expectHidden(stored, hiddenValue, suffix);
  expect(stored).toContain("USER=keep");
});

it("does not consume the next lines after a quote without a closing partner", () => {
  const prose = "First line\nSecond line\nThird line\nFourth line\nFifth line";
  const input = `Set the secret: 'it is in the vault\n${prose}`;
  expect(userText(input)).toBe(`Set the secret: '[REDACTED:assignment]\n${prose}`);
  expect(toolText(input)).toBe(`bash ${JSON.stringify({ command: `Set the secret: '[REDACTED:assignment]\n${prose}` })}`);
});

it("redacts a token-shaped URL username and keeps the host and path", () => {
  const username = ["ab", "C9", "x".repeat(20)].join("");
  const input = `git clone https://${username}@example.com/r.git`;
  for (const stored of [userText(input), toolText(input)]) {
    expectHidden(stored, username);
    expect(stored).toContain("https://[REDACTED:url_token]@example.com/r.git");
  }
});

it.each([
  ["JSON object", `{"token":{"value":"${hiddenValue}"},"keep":42}`],
  ["JSON array", `{"api_key":["${hiddenValue}"],"keep":42}`],
  ["JSON next line", `{"password":\n  "${hiddenValue}","keep":42}`],
  ...["|", ">", "|-"].map(style => [`YAML ${style}`, `password: ${style}\n  ${hiddenValue}\n  ${npmToken}\nkeep: 42`] as const),
] as const)("redacts a credential written as %s", (_name, input) => {
  for (const stored of [userText(input), toolText(input)]) {
    expectHidden(stored, hiddenValue, npmToken);
    expect(stored).toContain("keep");
  }
});

it("redacts an assignment that starts with a dollar but is not a variable reference", () => {
  const hidden = ["$a", "9!x"].join("");
  for (const stored of [userText(`DB_PASSWORD=${hidden}`), toolText(`DB_PASSWORD=${hidden}`)]) expectHidden(stored, hidden);
});

it("redacts an inline braced reference plus a literal suffix, not a standalone reference", () => {
  const reference = ["$", "{DB_REF}"].join("");
  const suffix = ["!suffix", "7hidden"].join("-");
  const input = `x=1;password=${reference}${suffix};token=${reference};keep=2`;
  for (const stored of [userText(input), toolText(input)]) {
    expectHidden(stored, suffix);
    expect(stored).toContain(`token=${reference};keep=2`);
  }
});

it("preserves counting and metadata keys in tool argument objects", () => {
  const args = { max_tokens: 4096, inputTokens: 12, token_type: "bearer", passwordPolicy: "strict", PASSWORD_LENGTH: 16 };
  expect(preview("read", args).text).toBe(`read ${JSON.stringify(args)}`);
});

it("redacts secrets in tool object keys", () => {
  const assignment = ["password", hiddenValue].join("=");
  const stored = preview("bash", { env: { [ghToken]: "keep", [assignment]: 42 } }).text;
  expectHidden(stored, ghToken, hiddenValue);
  expect(stored).toContain("keep");
  expect(stored).toContain("42");
});

it.each([
  ["legacy PEM without END", `-----BEGIN RSA ${"PRIVATE"} KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,fixture\n\n${hiddenValue}`],
  ["PuTTY key with MAC", `PuTTY-User-Key-File-3: ssh-rsa\nPrivate-Lines: 1\n${hiddenValue}\nPrivate-MAC: ${npmToken}`],
  ["PuTTY key without MAC", `PuTTY-User-Key-File-2: ssh-rsa\nPrivate-Lines: 1\n${hiddenValue}`],
])("redacts a %s", (_name, input) => {
  for (const stored of [userText(input), toolText(input)]) {
    expectHidden(stored, hiddenValue, npmToken);
    expect(stored).toBe(stored.startsWith("bash ") ? 'bash {"command":"[REDACTED:private_key_block]"}' : "[REDACTED:private_key_block]");
  }
});

it("redacts a long URL password after a large earlier credential shrinks", () => {
  const prefix = `Cookie: sid=${"x".repeat(16596)}\nhttps://me:`;
  const command = prefix + hiddenValue.padEnd(16684 - prefix.length, "Z");
  expect(command).toHaveLength(16684);
  for (const stored of [toolText(`${command}@example.com`), shellText(`${command}@example.com`)]) {
    expectHidden(stored, hiddenValue);
    expect(stored).toContain("https://me:[REDACTED:url_password]@example.com");
  }
});

it.each([
  "max_tokens: 4096", "inputTokens: 12", 'token_type: "bearer"',
  "auth_type: basic", "cookie_name: sid", "passwordPolicy: strict", "PASSWORD_LENGTH=16", "secret_file: ./s.txt",
  "docker run -p 8080:80 img", "mysql -P3306 -u root", "MYSQL -p plain", "--no-token build-all", "--no-token=true",
  "https://git@github.com/r.git", "ssh://me@example.com",
  "interface S { token: string }", "token: number", "token: boolean", "token: undefined", "token: unknown",
  "const token = getToken();", "const apiKey = config.apiKey;", "const password = getPassword()",
  "auth: none", "auth: off", "auth: on", "auth: yes", "auth: no", "token: required", "password: optional",
  "**Token:** use the CLI to sign in", "Authorization: the user must sign in first", "Cookie: we keep only the session",
  "data: {}\nkeep: true", "data:text/plain,plain text",
])("keeps ordinary text in user and tool rows: %s", input => {
  expect(userText(input)).toBe(input);
  expect(toolText(input)).toBe(`bash ${JSON.stringify({ command: input })}`);
});

it("redacts the full unquoted YAML scalar when a comma is part of the value", () => {
  const tail = ["fixture", "7tail"].join("-");
  const input = `password: ${hiddenValue},${tail}\nkeep: true`;
  for (const stored of [userText(input), toolText(input)]) {
    expectHidden(stored, hiddenValue, tail);
    expect(stored).toContain("keep: true");
  }
});

it("redacts long bracketed values without omitting the surrounding row", () => {
  const input = `{"token":["${"x".repeat(4096)}${hiddenValue}"]}`;
  for (const stored of [userText(input), toolText(input)]) {
    expect(stored).not.toContain(hiddenValue);
    expect(stored).toContain("[REDACTED:assignment]");
  }
});

it("ignores a backslash-prefixed escaped closing quote inside a credential", () => {
  const tail = ["fixture", "7tail"].join("-");
  const escapedQuote = '\\"';
  const escapedBackslashAndQuote = '\\'.repeat(3) + '"';
  const body = `{${escapedQuote}password${escapedQuote}:${escapedQuote}${hiddenValue}${escapedBackslashAndQuote}${tail}${escapedQuote}}`;
  for (const stored of [userText(body), toolText(body)]) {
    expectHidden(stored, hiddenValue, tail);
    expect(stored).toContain("password");
  }
});

it("keeps bare bearer prose but redacts an exact scheme-and-token tool value", () => {
  const word = "token-based-authentication-scheme";
  const input = `bearer ${word}`;
  expect(userText(input)).toBe(input);
  expect(toolText(`Use ${input} in this example`)).toBe(`bash {"command":"Use ${input} in this example"}`);
  expectHidden(toolText(input), word);
  expect(toolText(input)).toBe('bash {"command":"bearer [REDACTED:authorization]"}');
});
