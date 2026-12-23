import { describe, expect, it } from "vitest";
import { scrubSecrets, scrubToolText } from "../credentials.js";

describe("credential checks", () => {
  it.each([
    ["PASSWORD=fixture-secret psql --dbname appdb", "fixture-secret", "psql --dbname appdb"],
    ["mysql --password fixture-secret --host prod1", "fixture-secret", "--host prod1"],
    ["export TOKEN=fixture-secret; npm publish", "fixture-secret", "npm publish"],
    ['x API_KEY=ab"fixture secret"cd next', "fixture secret", "next"],
    [String.raw`x TOKEN=ab\ fixtureSecret cmd`, "fixtureSecret", "cmd"],
    ["DISCORD_TOKEN=MTk4.Cl2FMQ.Zq9Secret", "MTk4.Cl2FMQ.Zq9Secret", "DISCORD_TOKEN"],
  ])("uses the live tool rules for %s", (input, hidden, kept) => {
    const result = scrubToolText(input).text;
    expect(result).not.toContain(hidden);
    expect(result).toContain(kept);
  });

  it.each([
    ['{"accessToken":"fixture secret","keep":"ordinary"}', "fixture secret", "ordinary"],
    ["Authorization: Bearer fixture-secret-123456\nkeep", "fixture-secret-123456", "keep"],
    ["https://username:fixture-secret@host/path next", "fixture-secret", "host/path next"],
    ["password: fixture-secret\nkeep: true", "fixture-secret", "keep: true"],
  ])("uses the live structured rules for %s", (input, hidden, kept) => {
    const result = scrubSecrets(input).text;
    expect(result).not.toContain(hidden);
    expect(result).toContain(kept);
  });

  it("keeps npm's own settings and store options, but not an npm key", () => {
    const settings = "npm_config_offline=true npm_config_cache npm_package_version --password-store=basic";
    expect(scrubSecrets(settings).text).toBe(settings);
    for (const key of ["npm" + "_" + "A1".repeat(18), "npm" + "_config" + "A1".repeat(15), "npm" + "_config_" + "A1".repeat(15)]) expect(scrubSecrets(`Use ${key} here`).text).not.toContain(key);
  });

  it("hides a quoted value that looks like code, but not the code itself", () => {
    const dotted = ["SG", "fixture" + "Value", "part" + "Two"].join(".");
    for (const name of ["pwd", "auth", "api" + "Key", "access" + "Token"]) {
      for (const text of [`${name}: "${dotted}"`, `{"${name}": "${dotted}"}`, `${name} = '${dotted}'`, `${name}: "fixture()"`]) {
        expect(scrubSecrets(text).text, text).not.toMatch(/SG|fixture/);
      }
      for (const text of [`${name}: config.auth.value`, `${name} = readValue()`, `${name}: "$NAME"`, `${name}: "string"`]) expect(scrubSecrets(text).text).toBe(text);
    }
  });

  it("hides a value in a variable or map that ends in store", () => {
    const value = "fixture" + "Value123";
    for (const text of [`TOKEN_STORE=${value}`, `token` + `Store = { alice: "${value}" }`, `{"password_store": "${value}"}`]) expect(scrubSecrets(text).text).not.toContain(value);
  });

  it("keeps the prefix when a long bracketed credential is incomplete", () => {
    const result = scrubSecrets("prefix\ntokens = {" + "sensitive".repeat(1_000));
    expect(result.text).toContain("prefix\n");
    expect(result.text).not.toContain("sensitive");
  });

  it.each([scrubSecrets, scrubToolText])("checks the whole input and refuses over 4 MiB", check => {
    const token = "ghp_" + "z".repeat(20);
    expect(check("x".repeat(70_000) + "\n" + token).text).not.toContain(token);
    expect(() => check("🙂".repeat(1_048_577))).toThrow(/4 MiB/);
  });
});
