import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error The release script is an untyped JavaScript module.
import { buildFleetV14 } from "../../../../scripts/release/build-fleet-v14.mjs";

const MACHINE = "00000000-0000-4000-8000-000000000001";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
}
function fixture() {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "v14-manifest-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source"), targets = join(dir, "targets.json"), target = join(dir, "output");
  mkdirSync(join(source, "packages/roam/src/relocate"), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, "packages/db-core/src"), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, "package.json"), '{"type":"module"}');
  writeFileSync(join(source, "packages/db-core/src/index.ts"), "export const SCHEMA_VERSION = 14;\n");
  writeFileSync(join(source, "packages/roam/src/relocate/runtime.ts"), "export function createV0Runtime() {}\n");
  writeFileSync(join(source, "packages/roam/src/local-diagnostics.ts"), "export function runLocalStatus() {}\n");
  writeFileSync(join(source, "packages/roam/src/local-identity.ts"), "export function readLocalRoamIdentity() {}\n");
  writeFileSync(join(source, "packages/roam/src/provision-input.ts"), "export function parseEnrollmentReservation() {}\n");
  git(source, "init", "-q"); git(source, "add", ".");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const revision = git(source, "rev-parse", "HEAD");
  const rows = [{ machine: MACHINE, platform: "darwin", arch: "arm64", nodePath: "/opt/node/bin/node", nodeSha256: "a".repeat(64) },
    { platform: "linux", arch: "x64", nodePath: "/usr/bin/node" }];
  writeFileSync(targets, JSON.stringify({ v: 1, revision, targets: rows }), { mode: 0o600 });
  return { dir, source, targets, target, revision, rows };
}

it("writes one JS digest and policy references for Mac and Linux", async () => {
  const f = fixture(), result = await buildFleetV14(f.source, f.target, f.revision, f.targets);
  expect(readdirSync(f.target).sort()).toEqual(["v14-helpers.json", "v14-sync.mjs"]);
  const manifestBytes = readFileSync(join(f.target, "v14-helpers.json"));
  const helper = readFileSync(join(f.target, "v14-sync.mjs")), manifest = JSON.parse(manifestBytes.toString());
  expect(manifest).toEqual({ v: 2, source: { revision: f.revision, treeSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    js: { file: "v14-sync.mjs", sha256: digest(helper), size: helper.length }, helpers: [
      { machine: MACHINE, platform: "darwin", arch: "arm64", nodePath: "/opt/node/bin/node", nativeFrom: "policy" },
      { platform: "linux", arch: "x64", nodePath: "/usr/bin/node", nativeFrom: "policy" },
    ] });
  const tracked = git(f.source, "ls-tree", "-r", "--full-tree", "HEAD").split("\n").map(line => {
    const match = /^(100644|100755) blob [a-f0-9]{40}\t(.+)$/.exec(line)!;
    return [match[2], match[1], digest(readFileSync(join(f.source, match[2])))];
  }).sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
  expect(manifest.source.treeSha256).toBe(digest(Buffer.from(JSON.stringify(tracked))));
  expect(result).toMatchObject({ manifestSha256: digest(manifestBytes), jsSha256: digest(helper), treeSha256: manifest.source.treeSha256 });
  expect(statSync(f.target).mode & 0o777).toBe(0o700);
  for (const file of ["v14-sync.mjs", "v14-helpers.json"]) {
    expect(statSync(join(f.target, file)).mode & 0o777).toBe(0o600);
    expect(statSync(join(f.target, file)).nlink).toBe(1);
  }
  expect(manifestBytes.toString()).not.toContain("nodeSha256");
  expect(existsSync(join(f.target, "v14-sync.mjs.closure"))).toBe(false);
});

it("produces identical helper and manifest bytes in separate output directories", async () => {
  const f = fixture(), other = join(f.dir, "other");
  await buildFleetV14(f.source, f.target, f.revision, f.targets);
  await buildFleetV14(f.source, other, f.revision, f.targets);
  for (const file of ["v14-sync.mjs", "v14-helpers.json"])
    expect(readFileSync(join(f.target, file))).toEqual(readFileSync(join(other, file)));
});

it.each(["wrong revision", "duplicate machine", "invalid node path", "invalid node hash", "unsupported platform", "native hashes", "duplicate key"])
("refuses %s without publishing a target", async kind => {
  const f = fixture(), data = { v: 1, revision: f.revision, targets: f.rows };
  if (kind === "wrong revision") data.revision = "0".repeat(40);
  if (kind === "duplicate machine") data.targets.push({ ...data.targets[0] });
  if (kind === "invalid node path") data.targets[1].nodePath = "../node";
  if (kind === "invalid node hash") data.targets[0].nodeSha256 = "invalid";
  if (kind === "unsupported platform") data.targets[1].platform = "windows";
  if (kind === "native hashes") Object.assign(data.targets[1], { native: { tree: "/foreign", files: [] } });
  const bytes = kind === "duplicate key" ? `{"v":1,"v":1,"revision":"${f.revision}","targets":[]}` : JSON.stringify(data);
  writeFileSync(f.targets, bytes, { mode: 0o600 });
  await expect(buildFleetV14(f.source, f.target, f.revision, f.targets)).rejects.toThrow();
  expect(existsSync(f.target)).toBe(false);
});

it("does not publish a target when the pinned source has changed", async () => {
  const f = fixture();
  appendFileSync(join(f.source, "packages/db-core/src/index.ts"), "// changed\n");
  await expect(buildFleetV14(f.source, f.target, f.revision, f.targets)).rejects.toThrow("source-tree-mismatch");
  expect(existsSync(f.target)).toBe(false);
  expect(readdirSync(f.dir).filter(name => name.startsWith(".v14-helper-"))).toEqual([]);
});

it("does not replace an existing target or follow a target-file link", async () => {
  const f = fixture();
  mkdirSync(f.target, { mode: 0o700 });
  await expect(buildFleetV14(f.source, f.target, f.revision, f.targets)).rejects.toThrow();
  expect(readdirSync(f.target)).toEqual([]);
  const link = join(f.dir, "targets-link.json"), other = join(f.dir, "other");
  symlinkSync(f.targets, link);
  await expect(buildFleetV14(f.source, other, f.revision, link)).rejects.toThrow();
  expect(existsSync(other)).toBe(false);
});

it("does not run checkout-configured Git commands before source qualification", () => {
  const f = fixture(), marker = join(f.dir, "monitor-ran"), script = join(f.dir, "monitor.sh");
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o700 }); chmodSync(script, 0o700);
  appendFileSync(join(f.source, ".git/config"), `\n[core]\n fsmonitor = ${script}\n`);
  const pinned = JSON.parse(readFileSync("packages/herdr/e2e/controls/ci-stories.json", "utf8")).fleetV14.revision;
  writeFileSync(f.targets, JSON.stringify({ v: 1, revision: pinned, targets: f.rows }));
  const result = spawnSync("bash", ["scripts/ci/build-fleet-v14.sh", f.source, f.target, f.targets],
    { cwd: process.cwd(), env: { ...process.env, CI: "true" }, encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("unsafe-git-config");
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(f.target)).toBe(false);
});

it("refuses the CI script outside CI without touching inputs", () => {
  const f = fixture();
  const result = spawnSync("bash", ["scripts/ci/build-fleet-v14.sh", f.source, f.target, f.targets],
    { cwd: process.cwd(), env: { ...process.env, CI: "false" }, encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("CI only");
  expect(existsSync(f.target)).toBe(false);
});
