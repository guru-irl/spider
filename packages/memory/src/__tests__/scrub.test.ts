import { describe, it, expect } from "vitest";
import { scrubSecrets, INJECTION_NOTE, SECRET_PATTERNS } from "../scanner";

describe("scrubSecrets", () => {
  it("redacts the full structured value before applying the memory patterns", () => {
    const value = 'fixture value with spaces and 123';
    const input = JSON.stringify({ accessToken: value, keep: 42 });
    const result = scrubSecrets(input);
    expect(JSON.parse(result.text)).toEqual({ accessToken: "[REDACTED:assignment]", keep: 42 });
    expect(result.flagged).toContain("assignment");
  });

  it("reports a structured finding even when its value contains an existing marker", () => {
    const value = 'hidden [REDACTED:assignment] suffix';
    const result = scrubSecrets(JSON.stringify({ accessToken: value }));
    expect(JSON.parse(result.text)).toEqual({ accessToken: "[REDACTED:assignment]" });
    expect(result.flagged).toContain("assignment");
  });

  it("withholds a token tail appended directly to an existing marker", () => {
    const input = 'Bearer [REDACTED:bearer_auth_token]' + 'tail-that-must-not-leak';
    const result = scrubSecrets(input);
    expect(result.text).not.toContain('tail-that-must-not-leak');
    expect(result.flagged.length).toBeGreaterThan(0);
    expect(scrubSecrets(result.text).text).toBe(result.text);
  });

  it("withholds a recognized credential continuation after an existing marker", () => {
    const tail = 'unseen-sensitive-tail'.repeat(2);
    const input = 'Bearer [REDACTED:bearer_auth_token] ' + tail;
    const result = scrubSecrets(input);
    expect(result.text).not.toContain(tail);
    expect(result.flagged).toContain('bearer_auth_token');
    expect(scrubSecrets(result.text).text).toBe(result.text);
  });

  it("preserves already-redacted assignments across repeated passes", () => {
    const original = 'password=' + "[REDACTED:assignment]";
    expect(scrubSecrets(original).text).toBe(original);
    expect(scrubSecrets(scrubSecrets(original).text).text).toBe(original);
  });

  it("redacts an unbounded quoted value spanning the old 64K scan limit", () => {
    const hidden = 'word '.repeat(15_000) + 'TAIL';
    const input = 'accessToken="' + hidden + '"';
    const result = scrubSecrets(input);
    expect(result.text).toBe('accessToken="[REDACTED:assignment]"');
    expect(result.text).not.toContain('TAIL');
    expect(scrubSecrets(result.text).text).toBe(result.text);
  });

  it.each([
    [["sk", "-", "q".repeat(24)].join(""), "openai_api_key"],
    [["gh", "p_", "q".repeat(24)].join(""), "github_personal_token"],
    [["xo", "xb-", "q".repeat(24)].join(""), "slack_bot_token"],
    [["AK", "IA", "Q".repeat(16)].join(""), "aws_access_key"],
  ])("retains the original finding ID %s", (value, id) => {
    const result = scrubSecrets(`before ${value} after`);
    expect(result.text).not.toContain(value);
    expect(result.flagged).toContain(id);
  });

  it("removes a punctuated token tail inside JSON without losing the next field", () => {
    const value = ["gh", "p_", "q".repeat(24), "/tail,still-secret"].join("");
    const result = scrubSecrets(JSON.stringify({ value, keep: 42 }));
    expect(JSON.parse(result.text)).toEqual({ value: "[REDACTED:github_personal_token]", keep: 42 });
  });

  it("does not leave an extended legacy token tail after structured matching", () => {
    const value = ["gh", "p_", "a".repeat(24), "/tail.with+punctuation"].join("");
    const result = scrubSecrets(`before ${value} after`);
    expect(result.text).not.toContain("tail.with+punctuation");
    expect(result.flagged).toContain("github_personal_token");
    expect(scrubSecrets(result.text).text).toBe(result.text);
  });

  it("does not leave a bearer token tail after structured matching", () => {
    const value = "a".repeat(32) + "!sensitive-tail";
    const result = scrubSecrets(`Bearer ${value} after`);
    expect(result.text).not.toContain("sensitive-tail");
    expect(result.flagged).toContain("bearer_auth_token");
  });

  it("hides every line of an incomplete quoted credential", () => {
    const input = 'password="first part\nsecond sensitive line';
    const result = scrubSecrets(input);
    expect(result.text).not.toContain("second sensitive line");
    expect(result.text).toContain("[REDACTED:assignment]");
  });

  it("keeps text at the exact 4 MiB UTF-8 limit", () => {
    const input = '🙂'.repeat(1_048_576);
    expect(Buffer.byteLength(input)).toBe(4 * 1024 * 1024);
    expect(scrubSecrets(input).text).toBe(input);
  });

  it("keeps following text after a complete multiline quoted credential", () => {
    const input = 'password="first\nsecond" after';
    const result = scrubSecrets(input);
    expect(result.text).toBe('password="[REDACTED:assignment]" after');
  });

  it("refuses input larger than 4 MiB in UTF-8 rather than returning a prefix", () => {
    expect(() => scrubSecrets('🙂'.repeat(1_048_577))).toThrow(/4 MiB/i);
  });

  it("refuses a credential structure when its bounded inspection is incomplete", () => {
    const input = JSON.stringify({ token: ['x'.repeat(5000)], keep: true });
    expect(() => scrubSecrets(input)).toThrow(/inspect/i);
  });

  it("refuses a result larger than 4 MiB after redaction", () => {
    const input = ('token=' + 'v1' + '\n').repeat(240_000);
    expect(Buffer.byteLength(input)).toBeLessThan(4 * 1024 * 1024);
    expect(() => scrubSecrets(input)).toThrow(/4 MiB/i);
  }, 30_000);

  it("redacts a GitHub token and reports the id", () => {
    const token = "ghp_" + "a".repeat(20);
    const r = scrubSecrets(`export TOKEN=${token}`);
    expect(r.text).not.toContain(token);
    expect(r.text).toContain("[REDACTED:");
    expect(r.flagged).toContain("github_personal_token");
  });

  it("leaves clean content untouched with no flags", () => {
    const r = scrubSecrets("total files: 42\nall green");
    expect(r.text).toBe("total files: 42\nall green");
    expect(r.flagged).toEqual([]);
  });

  it("redacts every occurrence (global), deduping the id list", () => {
    const token = "ghp_" + "b".repeat(20);
    const r = scrubSecrets(`${token} and again ${token}`);
    expect(r.text.match(/\[REDACTED:/g)).toHaveLength(2);
    expect(r.flagged).toEqual(["github_personal_token"]);
  });

  it("exposes SECRET_PATTERNS + INJECTION_NOTE constants", () => {
    expect(SECRET_PATTERNS.length).toBeGreaterThan(0);
    expect(INJECTION_NOTE).toMatch(/untrusted DATA/);
  });

  it("redacts a secret located BEYOND 64KB (no unscrubbed tail leaks) [P3 review M1]", () => {
    const token = "ghp_" + "z".repeat(20);
    const r = scrubSecrets("x".repeat(70_000) + "\n" + token + "\n" + "y".repeat(1000));
    expect(r.text).not.toContain(token);
    expect(r.text).toContain("[REDACTED:github_personal_token]");
    expect(r.flagged).toContain("github_personal_token");
  });
});
