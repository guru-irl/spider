import { expect, it } from "vitest";
import { redactCredentials } from "../conversations/redact.js";

const join = (...parts: string[]) => parts.join("");
const jwt = [join("ey", "J", "h".repeat(17)), join("ey", "J", "i".repeat(20)), "j".repeat(43)].join(".");
const keyBody = "k".repeat(24);
const passphrase = join("sample", " passphrase");
const secretWord = join("hunter", "22");
const sshBlock = `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----\n${keyBody}\n-----END OPENSSH ${"PRIVATE"} KEY-----`;

const secrets: Array<[description: string, input: string, hidden: string]> = [
  ["OpenAI key", `key ${join("sk", "-", "a".repeat(26))}`, "a".repeat(26)],
  ["GitHub personal token", join("gh", "p_", "b".repeat(20)), "b".repeat(20)],
  ["GitHub OAuth token", join("gh", "o_", "C".repeat(36)), "C".repeat(36)],
  ["GitHub installation token", join("gh", "s_", "L".repeat(36)), "L".repeat(36)],
  ["GitHub refresh token", join("gh", "r_", "M".repeat(36)), "M".repeat(36)],
  ["GitHub fine-grained token", join("github", "_pat_", "11", "D".repeat(40)), "D".repeat(40)],
  ["npm token", join("np", "m_", "e".repeat(36)), "e".repeat(36)],
  ["AWS access key", join("AK", "IA", "F".repeat(16)), "F".repeat(16)],
  ["bearer token", `${join("Authorization", ": Bearer ")}${"g".repeat(32)}`, "g".repeat(32)],
  ["JSON web token", jwt, "j".repeat(43)],
  ["JSON web token with empty claims", [jwt.split(".")[0], Buffer.from("{}").toString("base64url"), "j".repeat(43)].join("."), "j".repeat(43)],
  ["OpenSSH private key block", sshBlock, keyBody],
  ["untyped private key block", sshBlock.replaceAll("OPENSSH ", ""), keyBody],
  ["JSON-escaped private key block", JSON.stringify({ content: sshBlock }), keyBody],
  ["shell token assignment", `${join("GITHUB", "_TOKEN", "=")}${"z".repeat(20)}`, "z".repeat(20)],
  ["shell password flag", `db --${join("pass", "word")} ${secretWord} -h db`, secretWord],
  ["shell API key flag", `service --${join("api", "-key")} ${secretWord}`, secretWord],
  ["key assignment", `SIGNING_KEY = '${passphrase}'`, passphrase],
  ["credential assignment", `APP_CREDENTIAL_FILE="${passphrase}"`, passphrase],
  ["JSON token field", JSON.stringify({ accessToken: passphrase }), passphrase],
  ["JSON secret field", JSON.stringify({ clientSecret: passphrase }), passphrase],
  ["JSON password field", JSON.stringify({ password: passphrase }), passphrase],
  ["JSON passwd field", JSON.stringify({ passwd: passphrase }), passphrase],
  ["JSON credential field", JSON.stringify({ credentials: passphrase }), passphrase],
  ["JSON key field", JSON.stringify({ signingKey: passphrase }), passphrase],
  ["hyphenated JSON key field", JSON.stringify({ "api-key": passphrase }), passphrase],
];

it.each(secrets)("removes a %s", (_description, input, hidden) => {
  const out = redactCredentials(input);
  expect(out).not.toContain(hidden);
  expect(out).toMatch(/\[REDACTED:[a-z_]+\]/);
});

it.each([join("hunter", "2pass"), join("gh", "p_", "n".repeat(20))])(
  "keeps the URL scheme, username, host and path when redacting a password",
  hidden => {
    const out = redactCredentials(`git clone https://me:${hidden}@example.com/r.git`);
    expect(out).toMatch(/^git clone https:\/\/me:\[REDACTED:[a-z_]+\]@example\.com\/r\.git$/);
  },
);

it("redacts a URL password with an empty username", () => {
  expect(redactCredentials(`redis://:${secretWord}@example.com:6379`))
    .toMatch(/^redis:\/\/:\[REDACTED:[a-z_]+\]@example\.com:6379$/);
});

it("redacts a known token used as a URL username", () => {
  const username = join("gh", "p_", "n".repeat(20));
  expect(redactCredentials(`https://${username}:${secretWord}@example.com`))
    .toMatch(/^https:\/\/\[REDACTED:[a-z_]+\]:\[REDACTED:[a-z_]+\]@example\.com$/);
});

it("redacts adjacent JSON credential fields without leaking part of a quoted value", () => {
  const input = JSON.stringify({ accessToken: join("gh", "p_", "n".repeat(20)), password: 'a "quoted" phrase' });
  const out = JSON.parse(redactCredentials(input));
  expect(out.accessToken).toMatch(/^\[REDACTED:[a-z_]+\]$/);
  expect(out.password).toMatch(/^\[REDACTED:[a-z_]+\]$/);
});

it.each([
  "The tokenizer splits words; the key idea is simple.",
  '{"key":"conversations.enabled","value":false}',
  'git commit -m "fix: rotate keys"',
  "const maxTokens = 4096;",
  "https://example.com/path?x=1",
])("leaves %s unchanged", text => expect(redactCredentials(text)).toBe(text));
