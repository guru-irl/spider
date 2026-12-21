import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error The release script is an untyped JavaScript module.
import { buildV14Sync } from "../../../../scripts/release/build-v14-sync.mjs";

function git(source: string, ...args: string[]) {
  return execFileSync("git", ["-C", source, ...args], { encoding: "utf8", env: {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: source, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  } }).trim();
}

function fixture() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "pinned-git-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source"), out = join(dir, "sync.mjs");
  mkdirSync(join(source, "packages/roam/src/relocate"), { recursive: true });
  mkdirSync(join(source, "packages/db-core/src"), { recursive: true });
  writeFileSync(join(source, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(source, "packages/db-core/src/index.ts"), "export const SCHEMA_VERSION = 14;\n");
  writeFileSync(join(source, "packages/roam/src/relocate/runtime.ts"), "export function createV0Runtime() {}\n");
  writeFileSync(join(source, "packages/roam/src/local-identity.ts"), "export function readLocalRoamIdentity() {}\n");
  writeFileSync(join(source, "packages/roam/src/provision-input.ts"), "export function parseEnrollmentReservation() {}\n");
  git(source, "init", "-q");
  git(source, "add", ".");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const revision = git(source, "rev-parse", "HEAD");
  const node = { sha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
    version: process.versions.node, abi: process.versions.modules, platform: process.platform, arch: process.arch };
  writeFileSync(join(dir, "v14-fleet-pins.json"), JSON.stringify({ version: 1, revision, protocol: 1,
    installedBuilds: [{ machine: "00000000-0000-4000-8000-000000000001", core: "fixture", tree: "a".repeat(64), handler: "b".repeat(64), node }] }), { mode: 0o600 });
  return { dir, source, out, revision, config: join(source, ".git/config") };
}

it("accepts a clean pinned synthetic checkout", async () => {
  const { source, out, revision } = fixture();
  expect(await buildV14Sync(source, out, revision)).toMatch(/^[a-f0-9]{64}$/);
});

it("refuses a configured filesystem monitor without running it", async () => {
  const { dir, source, out, revision, config } = fixture();
  const marker = join(dir, "monitor-ran"), script = join(dir, "monitor.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`); chmodSync(script, 0o700);
  appendFileSync(config, `\n[core]\n fsmonitor = ${script}\n`);
  const error = await buildV14Sync(source, out, revision).then(() => null, error => error);
  expect(existsSync(marker)).toBe(false);
  expect(error).toBeInstanceOf(Error);
  expect(existsSync(out)).toBe(false);
});

it("refuses a configured hooks path", async () => {
  const { dir, source, out, revision, config } = fixture();
  appendFileSync(config, `\n[core]\n hooksPath = ${dir}/hooks\n`);
  await expect(buildV14Sync(source, out, revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});

it("refuses a configured filter without running its clean command", async () => {
  const { dir, source, out, revision, config } = fixture();
  const marker = join(dir, "filter-ran"), script = join(dir, "filter.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`); chmodSync(script, 0o700);
  writeFileSync(join(source, ".git/info/attributes"), "*.ts filter=fixture\n");
  const tracked = join(source, "packages/db-core/src/index.ts");
  writeFileSync(tracked, readFileSync(tracked));
  appendFileSync(config, `\n[filter "fixture"]\n clean = ${script}\n`);
  const error = await buildV14Sync(source, out, revision).then(() => null, error => error);
  expect(existsSync(marker)).toBe(false);
  expect(error).toBeInstanceOf(Error);
  expect(existsSync(out)).toBe(false);
});

it.each([
  ["assume-unchanged", "--assume-unchanged"],
  ["skip-worktree", "--skip-worktree"],
])("refuses a modified source hidden by %s", async (_label, flag) => {
  const { source, out, revision } = fixture();
  const file = "packages/db-core/src/index.ts";
  git(source, "update-index", flag, file);
  writeFileSync(join(source, file), "export const SCHEMA_VERSION = 15;\n");
  await expect(buildV14Sync(source, out, revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});

it.each([
  ["include", '[include]\n path = /nonexistent\n'],
  ["conditional include", '[includeIf "gitdir:~/example/"]\n path = /nonexistent\n'],
  ["alias", '[alias]\n status = !touch /nonexistent\n'],
  ["text converter", '[diff "example"]\n textconv = false\n'],
  ["ssh command", '[core]\n sshCommand = false\n'],
])("refuses checkout-local %s configuration", async (_label, contents) => {
  const { source, out, revision, config } = fixture();
  appendFileSync(config, `\n${contents}`);
  await expect(buildV14Sync(source, out, revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});

it("refuses a hidden modification to a resolution manifest", async () => {
  const { source, out, revision } = fixture();
  git(source, "update-index", "--assume-unchanged", "package.json");
  writeFileSync(join(source, "package.json"), '{"type":"commonjs"}\n');
  await expect(buildV14Sync(source, out, revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});

it("refuses an index flag even on an otherwise unchanged file", async () => {
  const { source, out, revision } = fixture();
  git(source, "update-index", "--assume-unchanged", "package.json");
  await expect(buildV14Sync(source, out, revision)).rejects.toThrow();
  expect(existsSync(out)).toBe(false);
});
