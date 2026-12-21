import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

const nodePath = realpathSync(process.execPath);
const nodeSha256 = createHash("sha256").update(readFileSync(nodePath)).digest("hex");
const target = { platform: process.platform, arch: process.arch, nodePath, nodeSha256 };
const script = join(process.cwd(), "scripts/ci/build-fleet-v14.sh");
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
function git(source: string, ...args: string[]) {
  return execFileSync("git", ["-C", source, ...args], { encoding: "utf8", env: {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: source, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  } }).trim();
}
function fixture() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "v14-handoff-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source"), output = join(dir, "output"), list = join(dir, "targets.json"), fleet = join(dir, "fleet.json");
  mkdirSync(join(source, "packages/roam/src/relocate"), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, "packages/db-core/src"), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(source, "packages/db-core/src/index.ts"), "export const SCHEMA_VERSION = 14;\n");
  writeFileSync(join(source, "packages/roam/src/relocate/runtime.ts"), "export function createV0Runtime() {}\n");
  writeFileSync(join(source, "packages/roam/src/local-identity.ts"), "export function readLocalRoamIdentity() {}\n");
  writeFileSync(join(source, "packages/roam/src/provision-input.ts"), "export function parseEnrollmentReservation() {}\n");
  git(source, "init", "-q");
  git(source, "add", ".");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const revision = git(source, "rev-parse", "HEAD");
  const node = { sha256: nodeSha256, version: process.versions.node, abi: process.versions.modules, platform: process.platform, arch: process.arch };
  writeFileSync(fleet, JSON.stringify({ version: 1, revision, protocol: 1, installedBuilds: [
    { machine: "00000000-0000-4000-8000-000000000001", core: "fixture", tree: "a".repeat(64), handler: "b".repeat(64), node },
  ] }), { mode: 0o600 });
  return { dir, source, output, list, fleet, revision };
}
function run(f: ReturnType<typeof fixture>) {
  return spawnSync("bash", [script, f.source, f.output, f.list, f.fleet], { cwd: process.cwd(), encoding: "utf8", env: {
    ...process.env, CI: "true", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  } });
}
function saveList(f: ReturnType<typeof fixture>, targets: unknown[]) {
  writeFileSync(f.list, JSON.stringify({ v: 1, revision: f.revision, targets }), { mode: 0o600 });
}

it("builds one helper per distinct local target and writes a canonical private manifest", () => {
  const f = fixture();
  saveList(f, [target, target]);
  const result = run(f);
  expect(result.status, result.stderr).toBe(0);
  const path = join(f.output, "v14-helpers.json"), bytes = readFileSync(path), manifest = JSON.parse(bytes.toString());
  expect(lstatSync(path).mode & 0o7777).toBe(0o600);
  expect(manifest).toEqual({ v: 1, source: { revision: f.revision,
    treeSha256: "f3d591015c7aee17432f3becb717d723eb0452fd714c9a3c7253bb52f5874989" },
  helpers: [expect.objectContaining({ ...target, file: expect.any(String), sha256: expect.any(String), size: expect.any(Number) })] });
  const row = manifest.helpers[0];
  expect(Object.keys(row).sort()).toEqual(["arch", "file", "nodePath", "nodeSha256", "platform", "sha256", "size"]);
  expect(row.file).toMatch(/^[a-zA-Z0-9._-]+\.mjs$/);
  const helper = readFileSync(join(f.output, row.file));
  expect(row.sha256).toBe(digest(helper));
  expect(row.size).toBe(helper.length);
  expect(bytes.toString()).toBe(JSON.stringify({ helpers: [{ arch: row.arch, file: row.file, nodePath: row.nodePath,
    nodeSha256: row.nodeSha256, platform: row.platform, sha256: row.sha256, size: row.size }],
  source: { revision: f.revision, treeSha256: manifest.source.treeSha256 }, v: 1 }));
  expect(run(f).status).not.toBe(0);
  expect(readFileSync(path)).toEqual(bytes);
});

it("refuses an input with an unknown target property", () => {
  const f = fixture();
  saveList(f, [{ ...target, extra: true }]);
  expect(run(f).status).not.toBe(0);
  expect(existsSync(join(f.output, "v14-helpers.json"))).toBe(false);
});

it("refuses duplicate JSON keys in the target list", () => {
  const f = fixture();
  writeFileSync(f.list, `{"v":1,"revision":"${f.revision}","targets":[],"targets":${JSON.stringify([target])}}`, { mode: 0o600 });
  expect(run(f).status).not.toBe(0);
  expect(existsSync(join(f.output, "v14-helpers.json"))).toBe(false);
});

it("refuses duplicate JSON keys in fleet pins", () => {
  const f = fixture();
  saveList(f, [target]);
  const pins = readFileSync(f.fleet, "utf8").replace('{"version":1,', '{"version":1,"version":1,');
  writeFileSync(f.fleet, pins, { mode: 0o600 });
  expect(run(f).status).not.toBe(0);
  expect(existsSync(join(f.output, "v14-helpers.json"))).toBe(false);
});

it("refuses a target Node digest that does not match the binary", () => {
  const f = fixture();
  saveList(f, [{ ...target, nodeSha256: "0".repeat(64) }]);
  expect(run(f).status).not.toBe(0);
  expect(existsSync(join(f.output, "v14-helpers.json"))).toBe(false);
});

it("does not fabricate a helper for a different platform", () => {
  const f = fixture();
  const platform = process.platform === "darwin" ? "linux" : "darwin";
  saveList(f, [target, { ...target, platform }]);
  expect(run(f).status).not.toBe(0);
  expect(existsSync(join(f.output, "v14-helpers.json"))).toBe(false);
});
