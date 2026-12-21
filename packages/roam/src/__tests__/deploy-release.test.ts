import { piSessionId } from "./deploy-session-fixture";
import { checkLoaderCapabilities, loaderProofFor } from "../deploy-loader-capability";
import { inertNotice } from "../deploy-legacy-shim";
import { parseDeployPolicy } from "../deploy-ledger-policy";
import { canonicalJson } from "../deploy-wire";
import { saveDeployApproval, saveCutInput } from "../deploy-approve";
import { describeCutScope } from "../deploy-cut-approval";
import { nativeFixture } from "./deploy-native-fixture";
import { helperPins } from "./deploy-helper-fixture";
import { idleRestarters } from "./deploy-restarter-fixture";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it, onTestFinished } from "vitest";
import { inspectArchive, manifestInventorySha256, sourceInventory, writeDeployManifest as writeManifest } from "../../../../scripts/release/deploy-manifest.mjs";
// @ts-expect-error The packaging entry is an untyped JavaScript module.
import { checkLegacyTools, checkPackageFiles, pinnedSource, preparePackedFile, sealAssumingVerifiedPackage as sealPackage } from "../../../../scripts/release/pack-deploy.mjs";
import { parseReleaseManifest, readApproval, readRelease } from "../deploy-release";
import { recordRelease } from "../release-record";
import { RELEASE_ENTRIES } from "../release-request";
import { SCHEMA_VERSION } from "@spider/db-core";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const writeDeployManifest = (tgz: string, time: number, source = join(dirname(tgz), "source/package")) => writeManifest(tgz, time, source);
const sealAssumingVerifiedPackage = (tgz: string, root: string, time: number, expected: Record<string, unknown> = {}) =>
  sealPackage(tgz, root, time, { ...expected, sourceRoot: join(root, "source/package") });
const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error("Fixture revision unavailable");
function fixture(options: { builtAt?: string; dirty?: boolean; ready?: string; commit?: string; packageJson?: string; pi?: string } = {}) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "deploy-release-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "source", "package"), tgz = join(root, "release.tgz");
  const commit = options.commit ?? head.stdout.trim();
  const marker = `SPIDER_BUILD_ID=${commit.slice(0, 7)}${options.dirty ? "-dirty" : ""}@${options.builtAt ?? "2026-01-01T00:00:00.000Z"} v1.2.3`;
  const files: Record<string, string> = {
    "package.json": options.packageJson ?? JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3" }),
    "npm-shrinkwrap.json": JSON.stringify({ name: "@guru-irl/spider", version: "1.2.3", lockfileVersion: 3, packages: {} }),
    "scripts/release/legacy-inert.mjs": readFileSync("scripts/release/legacy-inert.mjs", "utf8"),
    "scripts/release/legacy-wrapper.mjs": "export default function guarded() {}\n",
    "dist/roam/legacy-binding.mjs": "export async function bindLegacyFile() {}\n",
    "dist/extension.js": `// ${marker}\n// SPIDER_BUILD_COMMIT=${commit}\n`,
    "dist/extension.js.ready": `${options.ready ?? marker}\n`,
    "dist/roam/cli-main.mjs": options.pi ?? 'const pin = "spider-box-pi-pin:1.6.0";\n',
  };
  for (const entry of RELEASE_ENTRIES) files[entry] ??= `fixture ${entry}\n`;
  for (const [path, content] of Object.entries(files)) {
    const file = join(pkg, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content);
  }
  const packed = spawnSync("tar", ["--format", "ustar", "-czf", tgz, "-C", join(root, "source"), "package"], { encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  expect(packed.status, packed.stderr).toBe(0);
  chmodSync(tgz, 0o600);
  return { root, tgz, pkg };
}
function approve(root: string, tgz: string, archiveSha: string) {
  const dir = join(root, "roam", "deploy", "approvals"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const releases = join(root, "roam", "deploy", "releases"); mkdirSync(releases, { recursive: true, mode: 0o700 });
  const manifest = JSON.parse(readFileSync(`${tgz}.deploy.json`, "utf8")), { readyAt } = manifest;
  const entriesSha256 = manifestInventorySha256(manifest.entries);
  try { writeFileSync(join(releases, `${archiveSha}.json`), JSON.stringify({ version: 1, archiveSha256: archiveSha, readyAt, entriesSha256 }), { mode: 0o600, flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const platforms = Buffer.from('{"version":1,"platforms":[]}');
  writeFileSync(`${tgz}.deploy.platforms.json`, platforms, { mode: 0o600 });
  writeFileSync(join(dir, `${archiveSha}.json`), JSON.stringify({ version: 1, attempt: "00000000-0000-4000-8000-000000000003", archiveSha256: archiveSha,
    manifestSha256: digest(readFileSync(`${tgz}.deploy.json`)), platformsSha256: digest(platforms),
    hub: "00000000-0000-4000-8000-000000000001", peers: [{ uuid: "00000000-0000-4000-8000-000000000002", core: "core-2" }],
    controller: piSessionId(1),
  }), { mode: 0o600 });
}
async function attempt(tgz: string, root: string): Promise<string> {
  try { await readRelease(tgz, root); return "accepted"; }
  catch (error) { return error instanceof Error ? error.message : "unknown"; }
}

it("parses the approved manifest without trusting duplicate or missing fields", async () => {
  const {tgz} = fixture(); await writeDeployManifest(tgz,123);
  const bytes = readFileSync(`${tgz}.deploy.json`), raw = JSON.parse(bytes.toString());
  expect(parseReleaseManifest(bytes)).toEqual({archiveSha256:raw.archiveSha256,releaseSha256:raw.releaseSha256,build:raw.build,pi:raw.pi,lockSha256:raw.lockSha256,readyAt:123,schema:raw.schema});
  expect(()=>parseReleaseManifest(Buffer.from(bytes.toString().replace('"version":1','"version":1,"version":1')))).toThrow();
  delete raw.entries[0].exec;
  expect(()=>parseReleaseManifest(Buffer.from(JSON.stringify(raw)))).toThrow();
});

it("records each packed source file's executable flag in the base manifest", async () => {
  const { root, tgz, pkg } = fixture();
  chmodSync(join(pkg, "dist/roam/cli.mjs"), 0o711);
  chmodSync(join(pkg, "dist/extension.js"), 0o600);
  const write = writeDeployManifest as (tgz: string, time: number, source: string) => Promise<void>;
  await write(tgz, 123, pkg);
  const manifest = JSON.parse(readFileSync(`${tgz}.deploy.json`, "utf8"));
  const cli = manifest.entries?.find((row: { path: string }) => row.path === "dist/roam/cli.mjs");
  const extension = manifest.entries?.find((row: { path: string }) => row.path === "dist/extension.js");
  expect(cli).toEqual({ path: "dist/roam/cli.mjs", size: readFileSync(join(pkg, "dist/roam/cli.mjs")).length,
    sha256: digest(readFileSync(join(pkg, "dist/roam/cli.mjs"))), exec: true });
  expect(extension?.exec).toBe(false);
  approve(root, tgz, digest(readFileSync(tgz)));
  expect((await readRelease(tgz, root)).archiveSha256).toBe(digest(readFileSync(tgz)));
});

it("rejects malformed or incomplete mode entries even when the approval is updated", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123);
  const path = `${tgz}.deploy.json`, original = JSON.parse(readFileSync(path, "utf8"));
  const variants = [
    (rows: Record<string, unknown>[]) => { delete rows[0].exec; },
    (rows: Record<string, unknown>[]) => { rows[0].exec = "true"; },
    (rows: Record<string, unknown>[]) => { rows[0].extra = false; },
    (rows: Record<string, unknown>[]) => { rows.pop(); },
    (rows: Record<string, unknown>[]) => { rows[0].sha256 = "f".repeat(64); },
  ];
  for (const change of variants) {
    const manifest = structuredClone(original); change(manifest.entries);
    writeFileSync(path, JSON.stringify(manifest)); approve(root, tgz, archiveSha);
    await expect(readRelease(tgz, root)).rejects.toThrow(/^manifest-(invalid|mismatch)$/);
  }
});

it("accepts the minimal approval and preserves its pinned scope", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const path = join(root, "roam", "deploy", "approvals", `${archiveSha}.json`);
  const approval = { version: 1, attempt: "00000000-0000-4000-8000-000000000003", archiveSha256: archiveSha,
    manifestSha256: digest(readFileSync(`${tgz}.deploy.json`)), platformsSha256: "a".repeat(64),
    hub: "00000000-0000-4000-8000-000000000001", peers: [{ uuid: "00000000-0000-4000-8000-000000000002", core: "core.example:42" }], controller: piSessionId(1) };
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

it("binds the packed legacy wrapper to the approved manifest", async () => {
  const {root,tgz} = fixture(), path = "scripts/release/legacy-wrapper.mjs";
  const bytes = readFileSync(tgz), files = inspectArchive(bytes).files;
  await writeDeployManifest(tgz,123);
  const manifest = JSON.parse(readFileSync(`${tgz}.deploy.json`,"utf8"));
  const row = manifest.entries.find((entry:{path:string}) => entry.path === path);
  expect(row.sha256).toBe(digest(files.get(path)!));
  const helper = "dist/roam/legacy-binding.mjs";
  expect(manifest.entries.find((entry:{path:string}) => entry.path === helper).sha256).toBe(digest(files.get(helper)!));
  row.sha256 = digest(Buffer.from("changed"));
  writeFileSync(`${tgz}.deploy.json`, JSON.stringify(manifest));
  approve(root,tgz,digest(bytes));
  await expect(readRelease(tgz,root)).rejects.toThrow(/manifest-(mismatch|invalid)/);
});

it("refuses a deployment archive missing any Ledger utility", () => {
  const {tgz} = fixture(), files = inspectArchive(readFileSync(tgz)).files;
  const paths = ["scripts/release/legacy-selection-probe.mjs", "scripts/release/ledger-readiness.mjs", "scripts/release/legacy-inert.mjs", "scripts/release/legacy-wrapper.mjs", "dist/roam/legacy-binding.mjs"];
  expect(() => checkLegacyTools(files)).toThrow("release-entry-missing");
  for (const path of paths) files.set(path,Buffer.from("fixture"));
  expect(() => checkLegacyTools(files)).not.toThrow();
  for (const path of paths) {
    const bytes = files.get(path)!;
    files.delete(path);
    expect(() => checkLegacyTools(files)).toThrow("release-entry-missing");
    files.set(path,bytes);
  }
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
  expect(result.stderr.trim()).toBe("pack-deploy: unsafe-state-path");
});

it("reuses first readiness across archive copies before approval", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  const copyDir = join(root, "copy"); mkdirSync(copyDir, { mode: 0o700 });
  const copy = join(copyDir, "package.tgz"); copyFileSync(tgz, copy); chmodSync(copy, 0o600);
  await sealAssumingVerifiedPackage(tgz, root, 123);
  await sealAssumingVerifiedPackage(copy, root, 456);
  expect(JSON.parse(readFileSync(`${tgz}.deploy.json`, "utf8")).readyAt).toBe(123);
  expect(JSON.parse(readFileSync(`${copy}.deploy.json`, "utf8")).readyAt).toBe(123);
  expect(readFileSync(copy).equals(readFileSync(tgz))).toBe(true);
  await expect(readRelease(copy, root)).rejects.toThrow("approval-missing");
  approve(root, copy, archiveSha);
  expect((await readRelease(copy, root)).readyAt).toBe(123);
});

it("does not reuse readiness for different source executable flags on the same archive", async () => {
  const { root, tgz, pkg } = fixture(), copy = join(root, "copy.tgz");
  copyFileSync(tgz, copy); chmodSync(copy, 0o600);
  await sealAssumingVerifiedPackage(tgz, root, 123);
  chmodSync(join(pkg, "dist/roam/cli.mjs"), 0o700);
  await expect(sealAssumingVerifiedPackage(copy, root, 456)).rejects.toThrow("readiness-conflict");
  expect(() => readFileSync(`${copy}.deploy.json`)).toThrow();
});

it("keeps a sealed sidecar immutable across repeated packaging", async () => {
  const { root, tgz } = fixture();
  await sealAssumingVerifiedPackage(tgz, root, 123);
  const path = `${tgz}.deploy.json`, original = readFileSync(path);
  await sealAssumingVerifiedPackage(tgz, root, 456);
  expect(readFileSync(path).equals(original)).toBe(true);
  const changed = JSON.parse(original.toString("utf8")); changed.readyAt = 456;
  writeFileSync(path, JSON.stringify(changed));
  await expect(sealAssumingVerifiedPackage(tgz, root, 789)).rejects.toThrow("package-conflict");
  expect(JSON.parse(readFileSync(path, "utf8")).readyAt).toBe(456);
});

it("rejects a package with a different shrinkwrap from the pinned input", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await expect(sealAssumingVerifiedPackage(tgz, root, 123, { lockSha256: "b".repeat(64) })).rejects.toThrow("lock-mismatch");
  expect(() => readFileSync(join(root, "roam", "deploy", "releases", `${archiveSha}.json`))).toThrow();
});

it("does not record readiness for a rejected package", async () => {
  const { root, tgz } = fixture({ dirty: true }), archiveSha = digest(readFileSync(tgz));
  await expect(sealAssumingVerifiedPackage(tgz, root, 123)).rejects.toThrow("release-build-identity-unavailable");
  expect(() => readFileSync(join(root, "roam", "deploy", "releases", `${archiveSha}.json`))).toThrow();
});

it("reuses a valid first-readiness record with different JSON formatting", async () => {
  const { root, tgz, pkg } = fixture(), archive = readFileSync(tgz), archiveSha = digest(archive);
  const directory = join(root, "roam", "deploy", "releases"); mkdirSync(directory, { recursive: true, mode: 0o700 });
  const entriesSha256 = manifestInventorySha256(sourceInventory(pkg, inspectArchive(archive).files));
  const path = join(directory, `${archiveSha}.json`), record = JSON.stringify({ readyAt: 123, archiveSha256: archiveSha, entriesSha256, version: 1 }, null, 2);
  writeFileSync(path, record, { mode: 0o600 });
  await sealAssumingVerifiedPackage(tgz, root, 456);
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
    await expect(sealAssumingVerifiedPackage(tgz, root, 456)).rejects.toThrow("readiness-invalid");
    expect(readFileSync(path, "utf8")).toBe(record);
  }
});

it("rejects first-readiness records that are exposed or multiply linked", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await sealAssumingVerifiedPackage(tgz, root, 123);
  const record = join(root, "roam", "deploy", "releases", `${archiveSha}.json`);
  const copy = join(root, "copy.tgz"); copyFileSync(tgz, copy); chmodSync(copy, 0o600);
  chmodSync(record, 0o644);
  await expect(sealAssumingVerifiedPackage(copy, root, 456)).rejects.toThrow("unsafe-input");
  chmodSync(record, 0o600); linkSync(record, join(root, "linked.json"));
  await expect(sealAssumingVerifiedPackage(copy, root, 456)).rejects.toThrow("unsafe-input");
});

it("refuses an approved archive with no first-readiness record", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  unlinkSync(join(root, "roam", "deploy", "releases", `${archiveSha}.json`));
  await expect(readRelease(tgz, root)).rejects.toThrow("readiness-missing");
});

it("rejects a later handoff before the first approved read", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await sealAssumingVerifiedPackage(tgz, root, 123);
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

it("approved sidecar with a different pi is refused", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123);
  const path = `${tgz}.deploy.json`, manifest = JSON.parse(readFileSync(path, "utf8"));
  for (const change of [{ pi: "9.9.9" }, { build: `${manifest.build}-other` }, { lockSha256: "f".repeat(64) }]) {
    writeFileSync(path, JSON.stringify({ ...manifest, ...change }));
    approve(root, tgz, archiveSha);
    expect(await attempt(tgz, root)).toBe("manifest-mismatch");
  }
});
it("an existing different cached archive conflicts", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const directory = join(root, "roam", "deploy", "releases", archiveSha);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "package.tgz"), "other bytes", { mode: 0o600 });
  expect(await attempt(tgz, root)).toBe("archive-conflict");
});
it("writeDeployManifest never rewrites an existing sidecar", async () => {
  const { tgz } = fixture();
  await writeDeployManifest(tgz, 123);
  const before = readFileSync(`${tgz}.deploy.json`);
  await expect(writeDeployManifest(tgz, 456)).rejects.toThrow();
  expect(readFileSync(`${tgz}.deploy.json`).equals(before)).toBe(true);
});
it("oversized approval is refused", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const path = join(root, "roam", "deploy", "approvals", `${archiveSha}.json`);
  const a = JSON.parse(readFileSync(path, "utf8")); a.controller = "x".repeat(200); writeFileSync(path, JSON.stringify(a) + " ".repeat(1024 * 1024));
  expect(await attempt(tgz, root)).toBe("unsafe-input");
});
it("approval naming another archive is refused", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const path = join(root, "roam", "deploy", "approvals", `${archiveSha}.json`);
  const a = JSON.parse(readFileSync(path, "utf8")); a.archiveSha256 = "c".repeat(64); writeFileSync(path, JSON.stringify(a));
  await expect(readApproval(root, archiveSha)).rejects.toThrow("approval-invalid");
});
it("symlink tar entry is refused", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "probe-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { tgz } = fixture();
  const src = join(root, "s"); mkdirSync(join(src, "package"), { recursive: true });
  spawnSync("tar", ["-xzf", tgz, "-C", src]);
  symlinkSync("/etc/passwd", join(src, "package", "evil"));
  const out = join(root, "out.tgz");
  const r = spawnSync("tar", ["--format", "ustar", "-czf", out, "-C", src, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  expect(r.status).toBe(0); chmodSync(out, 0o600);
  await expect(writeDeployManifest(out, 1)).rejects.toThrow("invalid-archive");
});
it("readRelease surfaces missing sidecar reason", async () => {
  const { root, tgz } = fixture();
  expect(await attempt(tgz, root)).toBe("manifest-missing");
});

it("rejects an unsupported approval version", async () => {
  const { root, tgz } = fixture(), archiveSha = digest(readFileSync(tgz));
  await writeDeployManifest(tgz, 123); approve(root, tgz, archiveSha);
  const path = join(root, "roam", "deploy", "approvals", `${archiveSha}.json`);
  const approval = JSON.parse(readFileSync(path, "utf8")); approval.version = 2;
  writeFileSync(path, JSON.stringify(approval));
  await expect(readApproval(root, archiveSha)).rejects.toThrow("approval-invalid");
});

it("rejects an archive without an embedded Pi pin", async () => {
  const { tgz } = fixture({ pi: 'const pin = "missing";\n' });
  await expect(writeDeployManifest(tgz, 123)).rejects.toThrow("release-pi-unavailable");
});

it("ignores non-UTF-8 padding after a tar header name", async () => {
  const { tgz } = fixture();
  const tar = gunzipSync(readFileSync(tgz));
  const end = tar.indexOf(0, 0);
  expect(end).toBeLessThan(98);
  tar[end + 1] = 0xff;
  tar.fill(0x20, 148, 156);
  const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
  tar.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  writeFileSync(tgz, gzipSync(tar));
  await expect(writeDeployManifest(tgz, 123)).resolves.toBeUndefined();
});

it.each(["complete","missing shim","missing channel","missing launch","unlisted Mac reference"])("the packaged CLI checks the production hub before consuming an eight-site approval (%s)", async scenario => {
  const {root,tgz}=fixture();
  await writeDeployManifest(tgz,123);
  const manifest=readFileSync(`${tgz}.deploy.json`), release=parseReleaseManifest(manifest);
  const archive=release.archiveSha256, base=join(root,"roam/deploy");
  approve(root,tgz,archive);
  unlinkSync(join(base,"approvals",`${archive}.json`));
  const machines=Array.from({length:8},(_,i)=>({id:`00000000-0000-4000-8000-${String(i+1).padStart(12,"0")}`,core:`core-${i}`,build:"1".repeat(64)}));
  const hub=machines[0].id, peers=machines.slice(1).map(({id:uuid,core})=>({uuid,core}));
  const restarters=idleRestarters();
  if(scenario==="missing channel") Reflect.deleteProperty(restarters.channels,"keep");
  const policy=Buffer.from(canonicalJson({v:2,machines:Object.fromEntries(machines.map(({id,core},i)=>[id,{
    ...(scenario==='unlisted Mac reference' && !i ? {legacy:{treeSha256:'1'.repeat(64),version:'1.0.0',nodeVersion:'v22.0.0',
      nodeSha256:'1'.repeat(64),entrySha256:'1'.repeat(64)}}:{}),
    platform:i?"linux":"darwin",arch:i?"x64":"arm64",nodePath:"/node",native:nativeFixture(!i),reserveBytes:1024,
    ...(scenario!=="missing launch" || i!==7 ? {launches:i<2?[{session:piSessionId(i),sha256:digest(Buffer.from(id)),router:i===1}]:[]} : {}),
    ...(scenario!=="missing shim" || i!==7 ? {shim:{path:join(root,"extensions/spider.ts"),sha256:digest(Buffer.from(id))}} : {}),
    roots:{approved:[root],transcripts:[],formerWriters:[],state:[]},restarters:i<2 && scenario!=="missing channel"?
      {channels:{...restarters.channels,keep:[{id:`pane-${i}`,owner:501,definitionSha256:digest(Buffer.from(id)),action:"inhibit"}]}}:restarters,
    managers:[{kind:i?"systemd":"launchd",id:i?"spider-roam-supervisor.service":"com.spider.roam.hub",owner:501,route:{coreId:core,socket:"/fixture/socket"}}],
  }]))}));
  const scope={machines,controller:piSessionId(0),router:piSessionId(1),command:"2".repeat(64),successor:null,policy:digest(policy),
    release:release.releaseSha256,helperManifestSha256:"3".repeat(64),helper:helperPins(machines.map(m=>m.id),"4".repeat(64)),environment:"isolated" as const,
    limits:Object.fromEntries(machines.map(({id})=>[id,{partBytes:1234,planBytes:5678}]))};
  const window={start:0,end:Number.MAX_SAFE_INTEGER};
  const {scopeSha256,contextSha256,environment}=describeCutScope(scope,window);
  const migration={scopeSha256,contextSha256,environment,window,mode:"trial" as const};
  const source=join(root,"scope.json");writeFileSync(source,canonicalJson(scope),{mode:0o600});
  saveCutInput(root,source,migration);
  const approval=await saveDeployApproval(root,{hub,peers,controller:piSessionId(0),operation:"trial",migration,cohort:machines.map(m=>m.core),
    archiveSha256:archive,manifestSha256:digest(manifest),releaseSha256:release.releaseSha256,platformsSha256:digest(readFileSync(`${tgz}.deploy.platforms.json`))});
  const used=join(base,"approval-attempts",`${approval.attempt}.json`);
  function run(reason:string|RegExp) {
    const result=spawnSync(process.execPath,["dist/roam/cli.mjs","roam","deploy","--release",tgz,"--migration","ledger-v15","--trial",
      "--scope-sha256",scopeSha256,"--context-sha256",contextSha256,"--environment",environment,"--window-start","0","--window-end",String(window.end)],
      {encoding:"utf8",timeout:5000,env:{HOME:root,SPIDER_GLOBAL_ROOT:root}});
    expect(result.status,result.stderr).toBe(1);
    if(typeof reason==="string")expect(result.stderr.trim()).toBe(reason);else expect(result.stderr.trim()).toMatch(reason);
    expect(result.stdout).toBe("");
    expect(existsSync(used)).toBe(false);
    expect(existsSync(join(base,"active.json"))).toBe(false);
  }
  run("trial-policy-invalid");
  writeFileSync(join(base,"cut-inputs",`${scope.policy}.json`),policy,{flag:"wx",mode:0o600});
  if(scenario==='unlisted Mac reference'){
    writeFileSync(join(root,'.zshrc'),'source resume.sh "$HOME/.local/share/spider.legacy-123456789abc/dist/herdr/cli.mjs"',{mode:0o600});
    run(/^mac-switch-unverified: .*\.zshrc/);return;
  }
  if (scenario==="missing shim") {run("trial-shim-missing");return;}
  if (scenario==="missing channel") {run("trial-restarters-missing");return;}
  if (scenario==="missing launch") {run("trial-launch-unavailable");return;}
  // This phase does not read a site, close admission or ask for a stop receipt.
  const parsed=parseDeployPolicy(policy), ids=machines.map(m=>m.id);
  const template=inspectArchive(readFileSync(tgz)).files.get("scripts/release/legacy-inert.mjs")!;
  const verify=(candidate=parsed,bytes=template,provider:typeof loaderProofFor=loaderProofFor)=>
    checkLoaderCapabilities(ids,candidate,"trial",provider,approval,manifest,bytes);
  expect(verify()).toEqual(digest(inertNotice(approval.attempt)));
  expect(()=>checkLoaderCapabilities(ids,parsed,"trial",loaderProofFor,approval,manifest,undefined)).toThrow("trial-inert-shim-missing");
  expect(()=>verify(parsed,template,id=>id===ids[7]?undefined:loaderProofFor(id))).toThrow("trial-loader-provider-missing");
  expect(()=>verify(parsed,Buffer.from("wrong"))).toThrow("trial-inert-shim-invalid");
  const channels=structuredClone(parsed);
  Reflect.deleteProperty(channels.machines[hub].restarters.channels,"keep");
  expect(()=>verify(channels)).toThrow("trial-restarters-missing");
  run("trial-admission-unavailable");
  writeFileSync(join(root,"roam/config.json"),"{}",{flag:"wx",mode:0o600});
  run("trial-hub-identity-unverified");
});
