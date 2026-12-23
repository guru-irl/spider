import { expect, it } from "vitest";
import { entryRows } from "../conversations/rows.js";

const join = (...parts: string[]) => parts.join("");
const jwt = [join("ey", "J", "h".repeat(17)), join("ey", "J", "i".repeat(20)), "j".repeat(43)].join(".");
const keyBody = "k".repeat(24);
const passphrase = join("sample", " passphrase");
const secretWord = join("hunter", "22");
const sshBlock = `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----\n${keyBody}\n-----END OPENSSH ${"PRIVATE"} KEY-----`;

const secrets: Array<[description: string, input: string, hidden: string, kind: string]> = [
  ["OpenAI key", `key ${join("sk", "-", "a".repeat(26))}`, "a".repeat(26), "openai_api_key"],
  ["GitHub personal token", join("gh", "p_", "b".repeat(20)), "b".repeat(20), "github_personal_token"],
  ["GitHub OAuth token", join("gh", "o_", "C".repeat(36)), "C".repeat(36), "github_token"],
  ["GitHub installation token", join("gh", "s_", "L".repeat(36)), "L".repeat(36), "github_token"],
  ["GitHub refresh token", join("gh", "r_", "M".repeat(36)), "M".repeat(36), "github_token"],
  ["GitHub fine-grained token", join("github", "_pat_", "11", "D".repeat(40)), "D".repeat(40), "github_token"],
  ["npm token", join("np", "m_", "e".repeat(36)), "e".repeat(36), "npm_token"],
  ["AWS access key", join("AK", "IA", "F".repeat(16)), "F".repeat(16), "aws_access_key"],
  ["bearer token", `${join("Authorization", ": Bearer ")}${"g".repeat(32)}`, "g".repeat(32), "authorization"],
  ["JSON web token", jwt, "j".repeat(43), "jwt"],
  ["JSON web token with empty claims", [jwt.split(".")[0], Buffer.from("{}").toString("base64url"), "j".repeat(43)].join("."), "j".repeat(43), "jwt"],
  ["OpenSSH private key block", sshBlock, keyBody, "private_key_block"],
  ["untyped private key block", sshBlock.replaceAll("OPENSSH ", ""), keyBody, "private_key_block"],
  ["JSON-escaped private key block", JSON.stringify({ content: sshBlock }), keyBody, "private_key_block"],
  ["shell token assignment", `${join("GITHUB", "_TOKEN", "=")}${"z".repeat(20)}`, "z".repeat(20), "assignment"],
  ["shell password flag", `db --${join("pass", "word")} ${secretWord} -h db`, secretWord, "cli_secret_value"],
  ["shell API key flag", `service --${join("api", "-key")} ${secretWord}`, secretWord, "cli_secret_value"],
  ["key assignment", `SIGNING_KEY = '${passphrase}'`, passphrase, "assignment"],
  ["credential assignment", `APP_FILE_CREDENTIAL="${passphrase}"`, passphrase, "assignment"],
  ["JSON token field", JSON.stringify({ accessToken: passphrase }), passphrase, "assignment"],
  ["JSON secret field", JSON.stringify({ clientSecret: passphrase }), passphrase, "assignment"],
  ["JSON password field", JSON.stringify({ password: passphrase }), passphrase, "assignment"],
  ["JSON passwd field", JSON.stringify({ passwd: passphrase }), passphrase, "assignment"],
  ["JSON credential field", JSON.stringify({ credentials: passphrase }), passphrase, "assignment"],
  ["JSON key field", JSON.stringify({ signingKey: passphrase }), passphrase, "assignment"],
  ["hyphenated JSON key field", JSON.stringify({ "api-key": passphrase }), passphrase, "assignment"],
];

it.each(secrets)("removes a %s", (_description, input, hidden, kind) => {
  const out = storedText(input);
  expect(out).not.toContain(hidden);
  expect(out).toContain(`[REDACTED:${kind}]`);
});

it.each([join("hunter", "2pass"), join("gh", "p_", "n".repeat(20))])(
  "keeps the URL scheme, username, host and path when redacting a password",
  hidden => {
    const out = storedText(`git clone https://me:${hidden}@example.com/r.git`);
    expect(out).not.toContain(hidden);
    expect(out).toBe("git clone https://me:[REDACTED:url_password]@example.com/r.git");
  },
);

it("redacts a URL password with an empty username", () => {
  const out = storedText(`redis://:${secretWord}@example.com:6379`);
  expect(out).not.toContain(secretWord);
  expect(out).toBe("redis://:[REDACTED:url_password]@example.com:6379");
});

it("redacts a known token used as a URL username", () => {
  const username = join("gh", "p_", "n".repeat(20));
  const out = storedText(`https://${username}:${secretWord}@example.com`);
  expect(out).not.toContain(username);
  expect(out).not.toContain(secretWord);
  expect(out).toBe("https://[REDACTED:github_personal_token]:[REDACTED:url_password]@example.com");
});

it("redacts adjacent JSON credential fields without leaking part of a quoted value", () => {
  const accessToken = join("gh", "p_", "n".repeat(20));
  const password = 'a "quoted" phrase';
  const out = storedText(JSON.stringify({ accessToken, password }));
  expect(out).not.toContain(accessToken);
  expect(out).not.toContain("quoted");
  expect(JSON.parse(out)).toEqual({ accessToken: "[REDACTED:assignment]", password: "[REDACTED:assignment]" });
});

it.each([
  "The tokenizer splits words; the key idea is simple.",
  '{"key":"conversations.enabled","value":false}',
  'git commit -m "fix: rotate keys"',
  "const maxTokens = 4096;",
  "https://example.com/path?x=1",
  'bypass: true, maxTokens: 4096, tokenizer: "cl100k"',
  'sortKey: "name", primaryKey: "id", PRIMARY_KEY=id, cacheKey: "a", hotkey: "b", monkey: "c"',
  'secretary: "Ann", sessionId: "abc123"',
  "the bearer of bad news",
  "Bearer authentication is described here",
  'password: true, passwd: false, token: null, secret: "", pwd=, pass=$REF; auth=process.env.REF',
  'token=$REF_2 password="${REF}"',
  "[REDACTED:password_assignment]}",
  "PASSWORD=[REDACTED:assignment]",
  "mysql -p -u root",
  "echo -pkeep-this; mysql -p; ls -pkeep-this",
])("leaves %s unchanged", text => expect(storedText(text)).toBe(text));

it("applies the memory scanner's environment-name rules to conversations", () => {
  expect(storedText("Set DATABASE_URL in the env file")).toBe("Set [REDACTED:env_database_url] in the env file");
  expect(storedText("Read OPENAI_API_KEY and GITHUB_TOKEN from the environment"))
    .toBe("Read [REDACTED:env_openai_key] and [REDACTED:env_github_token] from the environment");
});

const mixedValue = join("Zq9x", "W2pL", "7mN4", "rT8k");
it.each([
  [`DB_PASSWORD=$${mixedValue}`, mixedValue],
  [`https://api.example.com/v1?key=${mixedValue}`, mixedValue],
  [`https://app.example.com/cb?state=x&code=${mixedValue}`, mixedValue],
])("removes the value in %s", (input, hidden) => {
  const stored = storedText(input);
  expect(stored).not.toContain(hidden);
  expect(stored).toContain("[REDACTED:");
});

it.each([
  "pass=$ref_value",
  "password: $dbPassword",
  "secret: ${Mixed9}",
  "https://example.com/items?key=photos&code=abc",
  `https://example.com/items?key=${join("a1b2c3d4", "e5f6g7h8")}.json`,
])("leaves %s unchanged", text => expect(storedText(text)).toBe(text));

function storedText(content: string): string {
  return entryRows({ id: "entry", timestamp: "2026-01-01T00:00:00Z", type: "message", message: { role: "user", content } }).rows[0]!.text;
}

const sample = join("fixture", "4value");
const assignment = "[REDACTED:assignment]";
it.each([
  [`client_secret: ${sample}`, `client_secret: ${assignment}`],
  [`db_password: ${sample}`, `db_password: ${assignment}`],
  [`api_key: ${sample}`, `api_key: ${assignment}`],
  [`apiKey: ${sample}`, `apiKey: ${assignment}`],
  [`{'password': '${sample}'}`, `{'password': '${assignment}'}`],
  [`{'api_key': '${sample}'}`, `{'api_key': '${assignment}'}`],
  [`AccountName=fixtures;AccountKey=${sample};EndpointSuffix=example.com`, `AccountName=fixtures;AccountKey=${assignment};EndpointSuffix=example.com`],
  [`DB_PASS=${sample}`, `DB_PASS=${assignment}`],
  [`MYSQL_PWD=${sample}`, `MYSQL_PWD=${assignment}`],
  [`AUTH_HEADER=${sample}`, `AUTH_HEADER=${assignment}`],
  [`x.authorizationHeader=${sample}`, `x.authorizationHeader=${assignment}`],
  [`_auth=${sample}`, `_auth=${assignment}`],
  [`https://example.com/?sig=${sample}&keep=yes`, `https://example.com/?sig=${assignment}&keep=yes`],
  [`export GITHUB_TOKEN=${sample}`, `export [REDACTED:env_github_token]=${assignment}`],
  [`{"env":"X_TOKEN=${sample}","other":"keep me"}`, `{"env":"X_TOKEN=${assignment}","other":"keep me"}`],
  [`DATABASE_URL=${sample}`, `[REDACTED:env_database_url]=${assignment}`],
  [`OPENAI_API_KEY=${sample}`, `[REDACTED:env_openai_key]=${assignment}`],
  [`{token:${sample},secret:${sample};pass:${sample}&pwd:${sample}]auth:${sample})passphrase:${sample}}`,
    `{token:${assignment},secret:${assignment};pass:${assignment}&pwd:${assignment}]auth:${assignment})passphrase:${assignment}}`],
])("removes a value in %s without dropping neighboring text", (input, expected) => {
  const out = storedText(input);
  expect(out).not.toContain(sample);
  expect(out).toBe(expected);
});

it.each([
  ["Authorization: Basic ", "authorization"],
  ["aUtHoRiZaTiOn: bEaReR ", "authorization"],
  ["Authorization: Token ", "authorization"],
  ["Authorization: ", "authorization"],
  ["Proxy-Authorization: Basic ", "authorization"],
  ["x-Api-Key: ", "key_header"],
  ["Api-Key: ", "key_header"],
  ["X-Auth-Token: ", "key_header"],
  ["Cookie: sid=", "cookie_header"],
  ["Set-Cookie: sid=", "cookie_header"],
])("removes the value of the %s header", (prefix, kind) => {
  const hidden = kind === "cookie_header" ? `${sample}; x=another-fixture` : sample;
  const out = storedText(`${prefix}${hidden}\nKeep this`);
  expect(out).not.toContain(sample);
  expect(out).not.toContain("another-fixture");
  expect(out).toBe(`${prefix.replace(/sid=$/, "")}[REDACTED:${kind}]\nKeep this`);
});

it.each([join("alpha", "1".repeat(11)), join("a".repeat(15), "~"), "z".repeat(32)])(
  "removes a bare bearer value %s",
  hidden => {
    const out = storedText(`bEaReR ${hidden} remains`);
    expect(out).not.toContain(hidden);
    expect(out).toBe("bEaReR [REDACTED:bearer_auth_token] remains");
  },
);

it.each([
  [`service --client-secret '${sample} with spaces' --other yes`, `${sample} with spaces`, "service --client-secret '[REDACTED:cli_secret_value]' --other yes"],
  [`service --access-token=${sample}`, sample, "service --access-token=[REDACTED:cli_secret_value]"],
  [`service --external-apikey=${sample}`, sample, "service --external-apikey=[REDACTED:cli_secret_value]"],
  ...["mysql", "mysqldump", "mysqladmin", "mariadb"].map(tool => [
    `${tool} -u root -p${sample} fixtures`, sample, `${tool} -u root -p[REDACTED:cli_secret_value] fixtures`,
  ]),
  [`mysql -e 'SELECT 1;' -p${sample}`, sample, "mysql -e 'SELECT 1;' -p[REDACTED:cli_secret_value]"],
  [`curl -u sample:${sample} https://example.com`, sample, "curl -u sample:[REDACTED:cli_password] https://example.com"],
  [`curl --user 'sample:${sample}:more' https://example.com`, `${sample}:more`, "curl --user 'sample:[REDACTED:cli_password]' https://example.com"],
  [`machine example.com login alice password ${sample}`, sample, "machine example.com login alice password [REDACTED:cli_secret_value]"],
])("removes a command or .netrc credential in %s", (input, hidden, expected) => {
  const out = storedText(input!);
  expect(out).not.toContain(hidden);
  expect(out).toBe(expected);
});

it.each([
  ...["sk_live_", "sk_test_", "rk_live_", "rk_test_"].map(prefix => [join(prefix, "s".repeat(16)), "stripe_key"]),
  [join("AI", "za", "a_-0".repeat(8), "xYz"), "google_api_key"],
  ...["a", "p", "r", "s", "e"].map(prefix => [join("xox", prefix, "-", "12-abc_".repeat(3)), "slack_token"]),
  [join("gl", "pat-", "a0_-".repeat(5)), "gitlab_token"],
  [join("h", "f_", "a1".repeat(15)), "huggingface_token"],
])("removes the prefixed key %s without dropping the adjacent field", (hidden, kind) => {
  const out = storedText(`{"value":"${hidden}","keep":42}`);
  expect(out).not.toContain(hidden);
  expect(out).toBe(`{"value":"[REDACTED:${kind}]","keep":42}`);
});

it("removes a private key through the matching END, ignoring a different END", () => {
  const hidden = [keyBody, "fixture", keyBody].join("-");
  const input = `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----\n-----END RSA ${"PRIVATE"} KEY-----\ninline -----END OPENSSH ${"PRIVATE"} KEY-----\n${hidden}\n-----END OPENSSH ${"PRIVATE"} KEY-----\nkeep`;
  const out = storedText(input);
  expect(out).not.toContain(hidden);
  expect(out).toBe("[REDACTED:private_key_block]\nkeep");
});

it.each(["", "\r\n \r\nkeep"])("removes a private key with no matching END through EOF, across blank lines", suffix => {
  const out = storedText(`-----BEGIN RSA ${"PRIVATE"} KEY-----\r\n${keyBody}${suffix}`);
  expect(out).not.toContain(keyBody);
  expect(out).toBe("[REDACTED:private_key_block]");
});
