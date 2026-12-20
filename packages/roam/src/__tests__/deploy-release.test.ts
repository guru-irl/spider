import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error The release producer is an untyped JavaScript entry.
import { writeDeployManifest } from "../../../../scripts/release/deploy-manifest.mjs";
// @ts-expect-error The packaging entry is an untyped JavaScript module.
import { checkPackageFiles, pinnedSource, preparePackedFile, sealVerifiedPackage } from "../../../../scripts/release/pack-deploy.mjs";
import { readApproval, readRelease } from "../deploy-release";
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
  const releases = join(root, "roam", "deploy", "releases"); mkdirSync(releases, { recursive: true, mode: 0o700 });
  const readyAt = JSON.parse(readFileSync(`${tgz}.deploy.json`, "utf8")).readyAt;
  try { writeFileSync(join(releases, `${archiveSha}.json`), JSON.stringify({ version: 1, archiveSha256: archiveSha, readyAt }), { mode: 0o600, flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const platforms = Buffer.from('{"version":1,"platforms":[]}');
  writeFileSync(`${tgz}.deploy.platforms.json`, platforms, { mode: 0o600 });
  writeFileSync(join(dir, `${archiveSha}.json`), JSON.stringify({ version: 1, attempt: "00000000-0000-4000-8000-000000000003", archiveSha256: archiveSha,
    manifestSha256: digest(readFileSync(`${tgz}.deploy.json`)), platformsSha256: digest(platforms),
    hub: "00000000-0000-4000-8000-000000000001", peers: [{ uuid: "00000000-0000-4000-8000-000000000002", core: "core-2" }],
    controller: "session-1",
  }), { mode: 0o600 });
}
async function attempt(tgz: string, root: string): Promise<string> {
  try { await readRelease(tgz, root); return "accepted"; }
  catch (error) { return error instanceof Error ? error.message : "unknown"; }
}

it("accepts the minimal approval and preserves its pinned scope", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const path = join(root, "roam", "deploy", "approvals", `${archiveSha}.json`);
  const approval = { version: 1, attempt: "00000000-0000-4000-8000-000000000003", archiveSha256: archiveSha,
    manifestSha256: digest(readFileSync(`${tgz}.deploy.json`)), platformsSha256: "a".repeat(64),
    hub: "00000000-0000-4000-8000-000000000001", peers: [{ uuid: "00000000-0000-4000-8000-000000000002", core: "core.example:42" }], controller: "session-1" };
  writeFileSync(path, JSON.stringify(approval), { mode: 0o600 });
  expect(await readApproval(root, archiveSha)).toEqual(approval);
});

it("does not let the existing release recorder accept a forged header", async () => {
  const { root } = fixture(), bytes = Buffer.from("not an archive");
  const header = `// SPIDER_BUILD_ID=${head.stdout.trim().slice(0, 7)}@2026-01-01T00:00:00.000Z v1.2.3\n// SPIDER_BUILD_COMMIT=${head.stdout.trim()}\n`;
  const call = recordRelease as (root: string, hash: string, bytes: Buffer, extra: string) => Promise<void>;
  await expect(call(root, digest(bytes), bytes, header)).rejects.toThrow("release-build-identity-unavailable");
});

it("does not change linked files when preparing the packed archive", () => {
  const { root, tgz } = fixture();
  chmodSync(tgz, 0o644);
  const symlink = join(root, "symbolic.tgz"), hardlink = join(root, "hard.tgz");
  symlinkSync(tgz, symlink); linkSync(tgz, hardlink);
  expect(() => preparePackedFile(symlink)).toThrow();
  expect(() => preparePackedFile(hardlink)).toThrow();
  expect(statSync(tgz).mode & 0o777).toBe(0o644);
  unlinkSync(hardlink);
  preparePackedFile(tgz);
  expect(statSync(tgz).mode & 0o777).toBe(0o600);
});

it("runs package-file checks away from the source checkout", () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "package-check-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source"), work = join(root, "work");
  mkdirSync(join(source, "scripts"), { recursive: true }); mkdirSync(work, { mode: 0o700 });
  for (const dir of ["packages/superpowers/skills", "packages/pstack/skills", "packages/intercom/skills", "skills/setup-spider", "packages/superpowers/spider-skills"]) {
    mkdirSync(join(source, dir), { recursive: true });
  }
  writeFileSync(join(source, "scripts/check-package-files.cjs"), 'require("node:fs").writeFileSync("checked.json", "checked")');
  checkPackageFiles(source, work, "[]");
  expect(readFileSync(join(work, "checked.json"), "utf8")).toBe("checked");
  expect(() => readFileSync(join(source, "checked.json"))).toThrow();
});

it("refuses untracked files in the pinned source checkout", () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "deploy-source-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, encoding: "utf8", env: { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(result.status, result.stderr).toBe(0);
  };
  git(["init", "-q"]);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "example", version: "1.0.0", files: [] }));
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
  writeFileSync(join(root, ".gitignore"), "npm-shrinkwrap.json\n");
  git(["add", "package.json", "package-lock.json", ".gitignore"]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "example", version: "1.0.0", files: ["npm-shrinkwrap.json"] }));
  writeFileSync(join(root, "npm-shrinkwrap.json"), JSON.stringify({ name: "example", version: "1.0.0", packages: { "": { name: "example", version: "1.0.0" } } }));
  expect(pinnedSource(root)).toMatch(/^[a-f0-9]{7,40}$/);
  writeFileSync(join(root, "untracked.js"), "changed");
  expect(() => pinnedSource(root)).toThrow("source-dirty");
});

it("refuses a relative state root at the packaging command boundary", () => {
  const result = spawnSync(process.execPath, ["scripts/release/pack-deploy.mjs", "--state-root", "relative"],
    { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } });
  expect(result.status).not.toBe(0);
});

it("reuses first readiness across archive copies before approval", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  const copyDir = join(root, "copy"); mkdirSync(copyDir, { mode: 0o700 });
  const copy = join(copyDir, "package.tgz"); copyFileSync(tgz, copy); chmodSync(copy, 0o600);
  await sealVerifiedPackage(tgz, root, 123);
  await sealVerifiedPackage(copy, root, 456);
  expect(JSON.parse(readFileSync(`${tgz}.deploy.json`, "utf8")).readyAt).toBe(123);
  expect(JSON.parse(readFileSync(`${copy}.deploy.json`, "utf8")).readyAt).toBe(123);
  expect(readFileSync(copy).equals(readFileSync(tgz))).toBe(true);
  await expect(readRelease(copy, root)).rejects.toThrow("approval-missing");
  approve(root, copy, archiveSha);
  expect((await readRelease(copy, root)).readyAt).toBe(123);
});

it("keeps a sealed sidecar immutable across repeated packaging", async () => {
  const { root, tgz } = fixture();
  await sealVerifiedPackage(tgz, root, 123);
  const path = `${tgz}.deploy.json`, original = readFileSync(path);
  await sealVerifiedPackage(tgz, root, 456);
  expect(readFileSync(path).equals(original)).toBe(true);
  const changed = JSON.parse(original.toString("utf8")); changed.readyAt = 456;
  writeFileSync(path, JSON.stringify(changed));
  await expect(sealVerifiedPackage(tgz, root, 789)).rejects.toThrow("package-conflict");
  expect(JSON.parse(readFileSync(path, "utf8")).readyAt).toBe(456);
});

it("rejects a package with a different shrinkwrap from the pinned input", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await expect(sealVerifiedPackage(tgz, root, 123, { lockSha256: "b".repeat(64) })).rejects.toThrow("lock-mismatch");
  expect(() => readFileSync(join(root, "roam", "deploy", "releases", `${archiveSha}.json`))).toThrow();
});

it("does not record readiness for a rejected package", async () => {
  const { root, tgz } = fixture({ dirty: true }), archiveSha = digest(readFileSync(tgz));
  await expect(sealVerifiedPackage(tgz, root, 123)).rejects.toThrow("release-build-identity-unavailable");
  expect(() => readFileSync(join(root, "roam", "deploy", "releases", `${archiveSha}.json`))).toThrow();
});

it("reuses a valid first-readiness record with different JSON formatting", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  const directory = join(root, "roam", "deploy", "releases"); mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${archiveSha}.json`), record = JSON.stringify({ readyAt: 123, archiveSha256: archiveSha, version: 1 }, null, 2);
  writeFileSync(path, record, { mode: 0o600 });
  await sealVerifiedPackage(tgz, root, 456);
  expect(JSON.parse(readFileSync(`${tgz}.deploy.json`, "utf8")).readyAt).toBe(123);
  expect(readFileSync(path, "utf8")).toBe(record);
});

it("refuses an invalid or mismatched first-readiness record", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  const directory = join(root, "roam", "deploy", "releases"); mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${archiveSha}.json`);
  for (const record of ['{', JSON.stringify({ version: 1, archiveSha256: "b".repeat(64), readyAt: 123 }),
    `{"version":1,"archiveSha256":"${archiveSha}","readyAt":123,"readyAt":456}`,
    `{"version":1,"archiveSha256":"${archiveSha}","readyAt":9007199254740991.1}`]) {
    writeFileSync(path, record, { mode: 0o600 });
    await expect(sealVerifiedPackage(tgz, root, 456)).rejects.toThrow("readiness-invalid");
    expect(readFileSync(path, "utf8")).toBe(record);
  }
});

it("rejects first-readiness records that are exposed or multiply linked", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await sealVerifiedPackage(tgz, root, 123);
  const record = join(root, "roam", "deploy", "releases", `${archiveSha}.json`);
  const copy = join(root, "copy.tgz"); copyFileSync(tgz, copy); chmodSync(copy, 0o600);
  chmodSync(record, 0o644);
  await expect(sealVerifiedPackage(copy, root, 456)).rejects.toThrow("unsafe-input");
  chmodSync(record, 0o600); linkSync(record, join(root, "linked.json"));
  await expect(sealVerifiedPackage(copy, root, 456)).rejects.toThrow("unsafe-input");
});

it("refuses an approved archive with no first-readiness record", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  unlinkSync(join(root, "roam", "deploy", "releases", `${archiveSha}.json`));
  await expect(readRelease(tgz, root)).rejects.toThrow("readiness-missing");
});

it("rejects a later handoff before the first approved read", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await sealVerifiedPackage(tgz, root, 123);
  const path = `${tgz}.deploy.json`, manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.readyAt = 456; writeFileSync(path, JSON.stringify(manifest));
  approve(root, tgz, archiveSha);
  await expect(readRelease(tgz, root)).rejects.toThrow("readiness-conflict");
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

it("rejects legacy, duplicate and malformed approval scope", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const path = join(root, "roam", "deploy", "approvals", `${archiveSha}.json`);
  const original = JSON.parse(readFileSync(path, "utf8"));
  for (const approval of [
    { ...original, router: "old" },
    { ...original, attempt: "not-a-uuid" },
    { ...original, platformsSha256: "bad" },
    { ...original, controller: "session\u0085other" },
    { ...original, controller: "session\u202eother" },
    { ...original, peers: [...original.peers, original.peers[0]] },
    { ...original, peers: [{ uuid: original.hub, core: "core" }] },
    { ...original, peers: [{ uuid: original.peers[0].uuid, core: "bad/core" }] },
  ]) {
    writeFileSync(path, JSON.stringify(approval));
    await expect(readApproval(root, archiveSha)).rejects.toThrow("approval-invalid");
  }
});

it("rejects a platform index that differs from its approval", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  writeFileSync(`${tgz}.deploy.platforms.json`, '{"version":1}', { mode: 0o600 });
  await expect(readRelease(tgz, root)).rejects.toThrow("platforms-mismatch");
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
