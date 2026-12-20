import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error The release producer is an untyped JavaScript entry.
import { writeDeployManifest } from "../../../../scripts/release/deploy-manifest.mjs";
import { readRelease } from "../deploy-release";
import { recordRelease } from "../release-record";
import { RELEASE_ENTRIES } from "../release-request";
import { SCHEMA_VERSION } from "@spider/db-core";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error("Fixture revision unavailable");
function fixture(options: { builtAt?: string; dirty?: boolean; ready?: string; commit?: string; packageJson?: string } = {}) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "deploy-release-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "source", "package"), tgz = join(root, "release.tgz");
  const commit = options.commit ?? head.stdout.trim();
  const marker = `SPIDER_BUILD_ID=${commit.slice(0, 7)}${options.dirty ? "-dirty" : ""}@${options.builtAt ?? "2026-01-01T00:00:00.000Z"} v1.2.3`;
  const files: Record<string, string> = {
    "package.json": options.packageJson ?? JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }),
    "npm-shrinkwrap.json": JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3", lockfileVersion: 3, packages: {} }),
    "dist/extension.js": `// ${marker}\n// SPIDER_BUILD_COMMIT=${commit}\n`,
    "dist/extension.js.ready": `${options.ready ?? marker}\n`,
    "dist/roam/cli-main.mjs": 'const pin = "spider-box-pi-pin:1.6.0";\n',
  };
  for (const entry of RELEASE_ENTRIES) files[entry] ??= `fixture ${entry}\n`;
  for (const [path, content] of Object.entries(files)) {
    const file = join(pkg, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content);
  }
  const packed = spawnSync("tar", ["--format", "ustar", "-czf", tgz, "-C", join(root, "source"), "package"], { encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  expect(packed.status, packed.stderr).toBe(0);
  chmodSync(tgz, 0o600);
  return { root, tgz };
}
function approve(root: string, tgz: string, archiveSha: string) {
  const dir = join(root, "roam", "deploy", "approvals"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${archiveSha}.json`), JSON.stringify({ version: 1, archiveSha256: archiveSha,
    manifestSha256: digest(readFileSync(`${tgz}.deploy.json`)), migration: null,
    hub: "00000000-0000-4000-8000-000000000001", peers: [{ uuid: "00000000-0000-4000-8000-000000000002", core: "core-2" }],
    controller: "session-1", router: "session-2", window: { start: 100, end: 100000 },
    platformPolicy: { "darwin-arm64": { node: "26.4.0", abi: "137" } },
  }), { mode: 0o600 });
}
async function attempt(tgz: string, root: string): Promise<string> {
  try { await readRelease(tgz, root); return "accepted"; }
  catch (error) { return error instanceof Error ? error.message : "unknown"; }
}

it("does not let the existing release recorder accept a forged header", async () => {
  const { root } = fixture(), bytes = Buffer.from("not an archive");
  const header = `// SPIDER_BUILD_ID=${head.stdout.trim().slice(0, 7)}@2026-01-01T00:00:00.000Z v1.2.3\n// SPIDER_BUILD_COMMIT=${head.stdout.trim()}\n`;
  const call = recordRelease as (root: string, hash: string, bytes: Buffer, extra: string) => Promise<void>;
  await expect(call(root, digest(bytes), bytes, header)).rejects.toThrow("release-build-identity-unavailable");
});

it("rejects changed archive or later readiness", async () => {
  const { root, tgz } = fixture(), first = 123, original = readFileSync(tgz), archiveSha = digest(original);
  await writeDeployManifest(tgz, first); approve(root, tgz, archiveSha);
  const saved = await readRelease(tgz, root);
  writeFileSync(tgz, Buffer.concat([original, Buffer.from("changed")]));
  const archive = await attempt(tgz, root);
  writeFileSync(tgz, original);
  const manifestPath = `${tgz}.deploy.json`, manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.readyAt = first + 100; writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  approve(root, tgz, archiveSha);
  const later = await attempt(tgz, root);
  expect([archive, later]).toEqual(["archive-mismatch", "readiness-conflict"]);
  expect(saved.readyAt).toBe(first);
});

it("requires an independent approval of the exact handoff", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123);
  await expect(readRelease(tgz, root)).rejects.toThrow("approval-missing");
  approve(root, tgz, archiveSha);
  const path = `${tgz}.deploy.json`, bytes = readFileSync(path);
  writeFileSync(path, Buffer.concat([bytes, Buffer.from(" ")]));
  await expect(readRelease(tgz, root)).rejects.toThrow("manifest-mismatch");
  writeFileSync(path, bytes);
  expect((await readRelease(tgz, root)).archiveSha256).toBe(archiveSha);
});

it("reports malformed approval without exposing its contents", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  writeFileSync(join(root, "roam", "deploy", "approvals", `${archiveSha}.json`), '{"secret":"private text",');
  await expect(readRelease(tgz, root)).rejects.toThrow(/^approval-invalid$/);
});

it("rejects duplicate keys in the archived package manifest", async () => {
  const { tgz } = fixture({ packageJson: '{"name":"other","name":"@guru-irl/spider","version":"1.2.3"}' });
  await expect(writeDeployManifest(tgz, 123)).rejects.toThrow("release-json-invalid");
});

it("rejects data appended after the tar end marker", async () => {
  const { tgz } = fixture(), expanded = gunzipSync(readFileSync(tgz));
  writeFileSync(tgz, gzipSync(Buffer.concat([expanded, Buffer.from("hidden")])));
  await expect(writeDeployManifest(tgz, 123)).rejects.toThrow("invalid-archive");
});

it("rejects a release input in an exposed directory", async () => {
  const { root, tgz } = fixture();
  chmodSync(root, 0o755);
  await expect(writeDeployManifest(tgz, 123)).rejects.toThrow("unsafe-input");
});

it("rejects an approval without the required private mode", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  chmodSync(join(root, "roam", "deploy", "approvals", `${archiveSha}.json`), 0o400);
  await expect(readRelease(tgz, root)).rejects.toThrow("unsafe-input");
});

it("accepts an explicitly approved hub with no peers", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const path = join(root, "roam", "deploy", "approvals", `${archiveSha}.json`);
  const approval = JSON.parse(readFileSync(path, "utf8")); approval.peers = [];
  writeFileSync(path, JSON.stringify(approval), { mode: 0o600 });
  expect((await readRelease(tgz, root)).archiveSha256).toBe(archiveSha);
});

it("rejects an exposed release cache directory", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const directory = join(root, "roam", "deploy", "releases", archiveSha);
  mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o755);
  await expect(readRelease(tgz, root)).rejects.toThrow("unsafe-state-path");
});

it("rejects a cached archive with another hard link", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const directory = join(root, "roam", "deploy", "releases", archiveSha);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const other = join(root, "other.tgz"); copyFileSync(tgz, other); chmodSync(other, 0o600);
  linkSync(other, join(directory, "package.tgz"));
  await expect(readRelease(tgz, root)).rejects.toThrow("unsafe-input");
});

it("rejects a dirty build and a readiness stamp from another build", async () => {
  const dirty = fixture({ dirty: true });
  await expect(writeDeployManifest(dirty.tgz, 123)).rejects.toThrow("release-build-identity-unavailable");
  const stale = fixture({ ready: "SPIDER_BUILD_ID=abcdef0@2025-01-01T00:00:00.000Z v1.2.3" });
  await expect(writeDeployManifest(stale.tgz, 123)).rejects.toThrow("release-ready-mismatch");
});

it("refuses an archive from a different source revision", async () => {
  const other = fixture({ commit: "f".repeat(40) });
  await expect(writeDeployManifest(other.tgz, 123)).rejects.toThrow("release-source-mismatch");
});

it("records the source schema and distinguishes builds of the same commit", async () => {
  const a = fixture(), b = fixture({ builtAt: "2026-01-02T00:00:00.000Z" });
  await writeDeployManifest(a.tgz, 123); await writeDeployManifest(b.tgz, 123);
  approve(a.root, a.tgz, digest(readFileSync(a.tgz))); approve(b.root, b.tgz, digest(readFileSync(b.tgz)));
  const one = await readRelease(a.tgz, a.root), two = await readRelease(b.tgz, b.root);
  expect(one.schema).toBe(SCHEMA_VERSION);
  expect(two.schema).toBe(SCHEMA_VERSION);
  expect(one.build).not.toBe(two.build);
  expect(one.build).toContain("v1.2.3");
});
