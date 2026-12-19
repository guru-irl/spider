import { expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import childProcess, { execFileSync, type SpawnSyncOptions } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { probeLaunch, type DependencyDigest, type LaunchInput } from "../preflight-launch.js";
const require = createRequire(import.meta.url);
const moduleRoot = dirname(dirname(dirname(require.resolve("better-sqlite3"))));
const platformPackage = `sqlite-vec-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
const suffix = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";
const help = 'if (process.argv[2] !== "--help" || process.env.NODE_OPTIONS || process.env.NODE_PATH) process.exit(1); process.stdout.write("x".repeat(6000));';
function pack(source: string, archive: string, format = "ustar"): string {
  execFileSync("/usr/bin/tar", [`--format=${format}`, "-czf", archive, "-C", dirname(source), "package"],
    { env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" } });
  return createHash("sha256").update(readFileSync(archive)).digest("hex");
}
function fixture(pax = false): { root: string; input: LaunchInput; deps: string; files: { path: string; sha256: string }[]; evidence: DependencyDigest[] } {
  const root = mkdtempSync(join(tmpdir(), "launch-probe-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source", "package");
  const deps = join(root, "install", "node_modules");
  const stageDir = join(deps, "@guru-irl", "spider");
  mkdirSync(join(source, "dist", "roam"), { recursive: true });
  writeFileSync(join(source, "package.json"), '{"name":"fixture","type":"module"}');
  writeFileSync(join(source, "dist", "roam", "cli.mjs"), help);
  writeFileSync(join(source, "dist", "roam", "supervisor.mjs"), help);
  writeFileSync(join(source, "dist", "extension.js"), "export default 1;");
  mkdirSync(dirname(stageDir), { recursive: true });
  cpSync(source, stageDir, { recursive: true });
  for (const part of ["package.json", "lib", "build/Release/better_sqlite3.node"]) {
    const dest = join(deps, "better-sqlite3", part); mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(moduleRoot, "better-sqlite3", part), dest, { recursive: true });
  }
  for (const name of ["bindings", "file-uri-to-path", "sqlite-vec", platformPackage]) cpSync(join(moduleRoot, name), join(deps, name), { recursive: true });
  const archivePath = join(root, "release.tgz");
  const archiveSha256 = pack(source, archivePath, pax ? "pax" : "ustar");
  const activeCli = join(root, "active.mjs");
  writeFileSync(activeCli, help);
  const files = [["dist", "extension.js"].join("/"), ["dist", "roam", "cli.mjs"].join("/"), ["dist", "roam", "supervisor.mjs"].join("/"), "package.json"].map(path => ({ path, sha256: createHash("sha256").update(readFileSync(join(source, path))).digest("hex") }));
  const pairs = [["better-sqlite3/build/Release/better_sqlite3.node", "better-sqlite3"], ["better-sqlite3/package.json", "better-sqlite3"],
    [`${platformPackage}/vec0.${suffix}`, platformPackage], [`${platformPackage}/package.json`, platformPackage], ["sqlite-vec/package.json", "sqlite-vec"]];
  const evidence = pairs.map(([path, name]) => ({ path, sha256: createHash("sha256").update(readFileSync(join(deps, path))).digest("hex"),
    version: JSON.parse(readFileSync(join(deps, name, "package.json"), "utf8")).version as string })).sort((a, b) => a.path < b.path ? -1 : 1);
  return { root, deps, files, evidence, input: { node: process.execPath, path: dirname(process.execPath),
    activeCli, stageDir, depsRoot: deps, archivePath, archiveSha256, role: "hub" } };
}
function repack(input: LaunchInput): LaunchInput {
  const parent = dirname(input.archivePath!);
  const source = join(parent, "repack", "package");
  mkdirSync(dirname(source), { recursive: true });
  cpSync(input.stageDir, source, { recursive: true });
  return { ...input, archiveSha256: pack(source, input.archivePath!) };
}
it("kills a help child that ignores SIGTERM and fails within the deadline", async () => {
  const { root, input } = fixture(), marker = join(root, "ready");
  writeFileSync(input.activeCli, `import {writeFileSync} from 'node:fs'; process.on('SIGTERM',()=>{}); writeFileSync(${JSON.stringify(marker)},'ready'); setTimeout(()=>process.exit(0),1800)`);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) =>
    spawn(command, args, args[0] === input.activeCli ? { ...options, timeout: 400 } : options)) as typeof spawn);
  syncBuiltinESMExports();
  const start = performance.now(), result = await probeLaunch(input), elapsed = performance.now() - start;
  expect(readFileSync(marker, "utf8")).toBe("ready");
  // test-lessons-allow T6: real elapsed time is the timeout contract; a fake clock cannot bound spawnSync.
  expect.soft(elapsed).toBeLessThan(1200);
  expect.soft(result).toEqual({ ok: false, reason: "cli" });
});

it.each([
  ["runtime", "timeout", "runtime"], ["runtime", "error", "runtime"], ["runtime", "signal", "runtime"],
  ["cli", "timeout", "cli"], ["cli", "error", "cli"], ["cli", "signal", "cli"],
  ["native", "timeout", "native"], ["native", "error", "native"], ["native", "signal", "native"],
] as const)("rejects a %s child reporting %s despite status zero", async (phase, fault, reason) => {
  const { input } = fixture(), spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    const result = spawn(command, args, options);
    const selected = phase === "cli" ? args[0] === input.activeCli :
      args[0] === "-e" && args.length === (phase === "runtime" ? 2 : 4);
    if (!selected) return result;
    return fault === "signal" ? { ...result, signal: "SIGTERM" as const } :
      { ...result, error: Object.assign(new Error("fixture failure"), { code: fault === "timeout" ? "ETIMEDOUT" : "EACCES" }) };
  }) as typeof spawn);
  syncBuiltinESMExports();
  expect(await probeLaunch(input)).toEqual({ ok: false, reason });
});

it("rejects a service PATH that cannot find node even when the parent can", async () => {
  const { root, input } = fixture();
  expect(await probeLaunch({ ...input, path: join(root, "missing") })).toEqual({ ok: false, reason: "service-path" });
});
it("rejects a different executable found on the service PATH", async () => {
  const { root, input } = fixture();
  const bin = join(root, "bin"); mkdirSync(bin);
  symlinkSync("/usr/bin/true", join(bin, "node"));
  expect(await probeLaunch({ ...input, path: bin })).toEqual({ ok: false, reason: "service-path" });
});
it("verifies the archive and returns the complete manifest in isolation", async () => {
  const { input, files, evidence } = fixture(true);
  vi.stubEnv("NODE_OPTIONS", "--require=/not-a-real-hook");
  vi.stubEnv("NODE_PATH", "/not-a-real-module-path");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(await probeLaunch({ ...input, role: "box" })).toEqual({ ok: true, files, deps: evidence });
});
it("reuses the saved manifest for installed readback and detects drift", async () => {
  const { input, files, evidence } = fixture();
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: true, files, deps: evidence });
  writeFileSync(join(input.stageDir, "dist", "extension.js"), "changed");
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "stage-digest" });
});
it("rejects installed readback without the saved dependency evidence", async () => {
  const { input, files } = fixture();
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files })).toEqual({ ok: false, reason: "deps-digest" });
});
it.each(["better-sqlite3/build/Release/better_sqlite3.node", `${platformPackage}/vec0.${suffix}`, "sqlite-vec/package.json"])("rejects changed dependency evidence for %s", async path => {
  const { input, files, evidence } = fixture();
  const expectedDeps = evidence.map(file => file.path === path ? { ...file, sha256: "0".repeat(64) } : file);
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps })).toEqual({ ok: false, reason: "deps-digest" });
});
it("rejects a package version changed since the staged check", async () => {
  const { input, deps, files, evidence } = fixture();
  const pkg = join(deps, "sqlite-vec", "package.json"), json = JSON.parse(readFileSync(pkg, "utf8"));
  json.version = "0.0.0"; writeFileSync(pkg, JSON.stringify(json));
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-digest" });
});
it("compares dependency versions even when the file digests match", async () => {
  const { input, files, evidence } = fixture();
  const expectedDeps = evidence.map(file => file.path === "sqlite-vec/package.json" ? { ...file, version: "0.0.0" } : file);
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps })).toEqual({ ok: false, reason: "deps-digest" });
});
it("rejects a different dependency root from the one used by the stage", async () => {
  const { input } = fixture();
  expect(await probeLaunch({ ...input, depsRoot: moduleRoot })).toEqual({ ok: false, reason: "native" });
});
it.each(["archive", "changed", "extra", "extra-directory", "missing-proof"] as const)("rejects %s evidence", async kind => {
  const { input } = fixture();
  if (kind === "archive") input.archiveSha256 = "0".repeat(64);
  if (kind === "changed") writeFileSync(join(input.stageDir, "dist", "extension.js"), "changed");
  if (kind === "extra") writeFileSync(join(input.stageDir, "extra"), "unexpected");
  if (kind === "extra-directory") mkdirSync(join(input.stageDir, "extra"));
  if (kind === "missing-proof") input.archivePath = undefined;
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "stage-digest" });
});
it.each(["active", "staged", "supervisor"] as const)("rejects a failing %s help command", async kind => {
  const { input } = fixture();
  if (kind === "active") writeFileSync(input.activeCli, "process.exit(1)");
  else writeFileSync(join(input.stageDir, "dist", "roam", kind === "staged" ? "cli.mjs" : "supervisor.mjs"), "process.exit(1)");
  const request = kind === "active" ? input : repack(input);
  expect(await probeLaunch({ ...request, role: kind === "supervisor" ? "box" : "hub" })).toEqual({ ok: false, reason: "cli" });
});
it("rejects a missing SQLite native binding even if the parent has one", async () => {
  const { input, deps } = fixture();
  rmSync(join(deps, "better-sqlite3", "build"), { recursive: true });
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "native" });
});
it("rejects a stage changed by the active CLI", async () => {
  const { input } = fixture();
  writeFileSync(input.activeCli, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(input.stageDir, "dist", "extension.js"))}, 'changed')`);
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "stage-digest" });
});
it("rejects a native package linked outside the staged installation", async () => {
  const { input, deps } = fixture();
  rmSync(join(deps, "better-sqlite3"), { recursive: true });
  symlinkSync(join(moduleRoot, "better-sqlite3"), join(deps, "better-sqlite3"));
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "native" });
});
it("rejects a launcher whose actual Node executable differs from the pin", async () => {
  const { root, input } = fixture();
  const bin = join(root, "bin"); mkdirSync(bin);
  const node = join(bin, "node");
  writeFileSync(node, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o700 });
  expect(await probeLaunch({ ...input, node, path: bin })).toEqual({ ok: false, reason: "runtime" });
});
it("rejects a vector table creation failure after loading the real extension", async () => {
  const { input, deps } = fixture();
  writeFileSync(join(deps, "better-sqlite3", "lib", "index.js"),
    'const D=require("./database"); D.prototype.exec=function(){throw Error("denied")}; module.exports=D;');
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "vector" });
});
it("rejects a staged symlink even when its target has the expected bytes", async () => {
  const { input, root } = fixture();
  const file = join(input.stageDir, "dist", "extension.js"), copy = join(root, "extension.js");
  cpSync(file, copy); rmSync(file); symlinkSync(copy, file);
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "stage-digest" });
});
it("rejects a native binding changed immediately after loading", async () => {
  const { input, deps } = fixture(), file = join(deps, "better-sqlite3", "build", "Release", "better_sqlite3.node");
  writeFileSync(join(deps, "better-sqlite3", "lib", "index.js"), `const D=require('./database'),fs=require('node:fs'); module.exports=function(...a){const db=new D(...a); fs.appendFileSync(${JSON.stringify(file)},Buffer.from([0])); return db}`);
  expect((await probeLaunch(input)).ok).toBe(false);
});
it("rejects a vector extension linked outside the staged installation", async () => {
  const { input, deps } = fixture(), name = `vec0.${suffix}`;
  const file = join(deps, platformPackage, name); rmSync(file); symlinkSync(join(moduleRoot, platformPackage, name), file);
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "vector" });
});
it("rejects a missing vector extension", async () => {
  const { input, deps } = fixture();
  rmSync(join(deps, platformPackage), { recursive: true });
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "vector" });
});
