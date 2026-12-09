import { expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stageProvisionRelease } from "../provision-cli";
import { recordRelease } from "../release-record";
import { createProductionProvisionPorts } from "../production-provision";
import * as adapters from "../provision-adapter";
import { bootstrapPeer } from "./bootstrap-fixture";
import type { Diagnostic } from "../contracts";

function fixture() {
  const scratch = process.env.SPIDER_GLOBAL_ROOT;
  if (!scratch) throw new Error("Missing fixture root");
  const root = mkdtempSync(join(scratch, "release-record-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const archive = (name: string, commit: string, builtAt: string, fullCommit?: string) => {
    const source = join(root, name), dist = join(source, "package", "dist"), file = join(root, `${name}.tgz`);
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "extension.js"), `// SPIDER_BUILD_ID=${commit}@${builtAt} v1.2.3\n${fullCommit ? `// SPIDER_BUILD_COMMIT=${fullCommit}\n` : ""}`);
    const tar = spawnSync("tar", ["-czf", file, "-C", source, "package"], { encoding: "utf8" });
    expect(tar.status, tar.stderr).toBe(0);
    return { file, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") };
  };
  const record = join(root, "roam", "releases.json");
  return { root, archive, record };
}

it("merges concurrent archive records, preserves existing entries, and never rewrites an entry", async () => {
  const f = fixture(), oldHash = "a".repeat(64), old = { commit: "1234567", builtAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-02T00:00:00.000Z" };
  mkdirSync(join(f.root, "roam"));
  writeFileSync(f.record, JSON.stringify({ version: 1, releases: { [oldHash]: old } }), { mode: 0o600 });
  const a = f.archive("one", "b".repeat(40), "2026-02-01T00:00:00.000Z"), b = f.archive("two", "c".repeat(7), "2026-02-02T00:00:00.000Z");
  await Promise.all([a, b].map(item => recordRelease(f.root, item.sha256, readFileSync(item.file))));
  const result = JSON.parse(readFileSync(f.record, "utf8"));
  expect(result.version).toBe(1);
  expect(result.releases[oldHash]).toEqual(old);
  expect(result.releases[a.sha256]).toEqual({ commit: "b".repeat(40), builtAt: "2026-02-01T00:00:00.000Z", recordedAt: expect.any(String) });
  expect(result.releases[b.sha256]).toEqual({ commit: "c".repeat(7), builtAt: "2026-02-02T00:00:00.000Z", recordedAt: expect.any(String) });
  expect(new Date(result.releases[a.sha256].recordedAt).toISOString()).toBe(result.releases[a.sha256].recordedAt);
  expect(statSync(f.record).mode & 0o777).toBe(0o600);
  await recordRelease(f.root, a.sha256, readFileSync(a.file));
  expect(JSON.parse(readFileSync(f.record, "utf8"))).toEqual(result);
});

it("records the full commit embedded beside a short build marker", async () => {
  const f = fixture(), full = "abcdef0123456789abcdef0123456789abcdef01", builtAt = "2026-02-01T00:00:00.000Z";
  const archive = f.archive("short", "abcdef0", builtAt, full);
  await recordRelease(f.root, archive.sha256, readFileSync(archive.file));
  expect(JSON.parse(readFileSync(f.record, "utf8")).releases[archive.sha256]).toMatchObject({ commit: full, builtAt });
});

it("rejects a full commit that does not match the short marker", async () => {
  const f = fixture(), archive = f.archive("mismatch", "abcdef0", "2026-02-01T00:00:00.000Z", "b".repeat(40));
  await expect(recordRelease(f.root, archive.sha256, readFileSync(archive.file))).rejects.toThrow("release-build-identity-unavailable");
  expect(() => readFileSync(f.record)).toThrow();
});

it("leaves malformed existing release records untouched", async () => {
  const f = fixture(), a = f.archive("one", "d".repeat(40), "2026-02-01T00:00:00.000Z");
  mkdirSync(join(f.root, "roam")); writeFileSync(f.record, "broken", { mode: 0o600 });
  await expect(recordRelease(f.root, a.sha256, readFileSync(a.file))).rejects.toThrow();
  expect(readFileSync(f.record, "utf8")).toBe("broken");
});

it("records a supplied archive when the production transfer sends it", async () => {
  const f = fixture(), a = f.archive("one", "e".repeat(40), "2026-03-01T00:00:00.000Z"), warnings: unknown[] = [];
  mkdirSync(join(f.root, "roam"), { mode: 0o700 });
  const installRelease = vi.fn(async () => ({ pi: "/box/pi", cli: "/box/cli", supervisor: "/box/supervisor" }));
  vi.spyOn(adapters, "createHcProvisionAdapter").mockReturnValue({ installRelease } as never);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const ports = createProductionProvisionPorts({ root: f.root, peer: bootstrapPeer, operationId: "op", transport: { transport: {} },
    source: { piProviders: [] }, report: async (rows: readonly Diagnostic[]) => { warnings.push(...rows); } } as never);
  const input = { bytes: readFileSync(a.file), sha256: a.sha256, npmPrefix: "/box", globalRoot: "/box/global", pi: "1.2.3", intercom: "spider-owned" as const };
  expect(await ports.transfer.installRelease(bootstrapPeer, input)).toMatchObject({ cli: "/box/cli" });
  expect(JSON.parse(readFileSync(f.record, "utf8")).releases[a.sha256]).toMatchObject({ commit: "e".repeat(40), builtAt: "2026-03-01T00:00:00.000Z" });
  expect(warnings).toEqual([]);
  writeFileSync(f.record, "broken", { mode: 0o600 });
  expect(await ports.transfer.installRelease(bootstrapPeer, input)).toMatchObject({ cli: "/box/cli" });
  expect(readFileSync(f.record, "utf8")).toBe("broken");
  expect(warnings).toContainEqual(expect.objectContaining({ severity: "warning", reason: expect.stringMatching(/record.*release/i) }));
});

it("records an archive built from the installed package", async () => {
  const f = fixture(), pkg = join(f.root, "installed"), commit = "f".repeat(40), builtAt = "2026-03-02T00:00:00.000Z";
  mkdirSync(pkg); writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }));
  for (const entry of ["dist/extension.js", "dist/intercom/broker.mjs", "dist/roam/cli.mjs", "dist/roam/supervisor.mjs",
    "scripts/intercom-switchover.mjs", "scripts/extension-shim.mjs", "scripts/package-extension.ts"]) {
    const file = join(pkg, entry); mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, entry === "dist/extension.js" ? `// SPIDER_BUILD_ID=${commit}@${builtAt} v1.2.3\n` : "fixture\n");
  }
  vi.stubEnv("HOME", f.root); vi.stubEnv("npm_config_cache", join(f.root, "npm-cache"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const staged = await stageProvisionRelease({ root: f.root, operationId: "build", maximum: 1024 * 1024,
    bundleUrl: pathToFileURL(join(pkg, "dist/roam/cli.mjs")) });
  expect(staged.sha256).toBe(createHash("sha256").update(readFileSync(staged.file)).digest("hex"));
  expect(JSON.parse(readFileSync(f.record, "utf8")).releases[staged.sha256]).toMatchObject({ commit, builtAt });
});

it("does not backfill a supplied archive merely because it was staged", async () => {
  const f = fixture(), a = f.archive("one", "d".repeat(40), "2026-02-01T00:00:00.000Z");
  await stageProvisionRelease({ root: f.root, operationId: "op", release: a.file, maximum: 1024 * 1024 });
  expect(() => readFileSync(f.record)).toThrow();
});
