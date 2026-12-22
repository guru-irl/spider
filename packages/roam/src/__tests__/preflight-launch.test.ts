import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import childProcess, { execFileSync, type SpawnSyncOptions } from "node:child_process";
import nodeFs, { chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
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
function fixtureParent(): string {
  const temp = realpathSync(process.env.RUNNER_TEMP ?? tmpdir());
  // Avoid inheriting the checkout's node_modules or a writable temporary ancestor.
  for (let dir = temp;;) {
    if ((nodeFs.lstatSync(dir).mode & 0o022) !== 0 || existsSync(join(dir, "node_modules"))) return realpathSync(dirname(process.cwd()));
    const parent = dirname(dir); if (parent === dir) return temp;
    dir = parent;
  }
}
let runtimeRoot: string | undefined;
let fixtureNode: string;
beforeAll(() => {
  runtimeRoot = mkdtempSync(join(fixtureParent(), "launch-node-test-"));
  fixtureNode = join(runtimeRoot, "node");
  copyFileSync(process.execPath, fixtureNode, constants.COPYFILE_FICLONE);
  chmodSync(fixtureNode, 0o700);
  // Validate the copied executable before tests measure child deadlines.
  execFileSync(fixtureNode, ["-e", ""], { env: { PATH: "/usr/bin:/bin", HOME: runtimeRoot, NODE_V8_COVERAGE: undefined }, stdio: "ignore" });
});
afterAll(() => { if (runtimeRoot) rmSync(runtimeRoot, { recursive: true, force: true }); });

function fixture(pax = false, installedOnly = false): { root: string; input: LaunchInput; deps: string; files: { path: string; sha256: string }[]; evidence: DependencyDigest[] } {
  const previousUmask = process.umask(0o077);
  onTestFinished(() => { process.umask(previousUmask); });
  const root = mkdtempSync(join(fixtureParent(), "launch-probe-test-"));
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
  const archiveSha256 = installedOnly ? "0".repeat(64) : pack(source, archivePath, pax ? "pax" : "ustar");
  const active = join(root, "active"); mkdirSync(active);
  writeFileSync(join(active, "package.json"), '{"type":"module"}');
  const activeCli = join(active, "active.mjs");
  writeFileSync(activeCli, help);
  const files = [["dist", "extension.js"].join("/"), ["dist", "roam", "cli.mjs"].join("/"), ["dist", "roam", "supervisor.mjs"].join("/"), "package.json"].map(path => ({ path, sha256: createHash("sha256").update(readFileSync(join(source, path))).digest("hex") }));
  const pairs = [["better-sqlite3/build/Release/better_sqlite3.node", "better-sqlite3"], ["better-sqlite3/package.json", "better-sqlite3"],
    [`${platformPackage}/vec0.${suffix}`, platformPackage], [`${platformPackage}/package.json`, platformPackage], ["sqlite-vec/package.json", "sqlite-vec"]];
  const jsPaths = ["index.js", "database.js", "util.js", "sqlite-error.js", ...["wrappers", "transaction", "pragma", "backup", "serialize", "function", "aggregate", "table", "inspect"].map(name => `methods/${name}.js`)].map(path => `better-sqlite3/lib/${path}`);
  jsPaths.push("bindings/bindings.js", "file-uri-to-path/index.js", "sqlite-vec/index.cjs");
  const digest = (path: string) => { const bytes = readFileSync(join(deps, path)); return { path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }; };
  const evidence: DependencyDigest[] = [...pairs.map(([path, name]) => ({ ...digest(path),
    version: JSON.parse(readFileSync(join(deps, name, "package.json"), "utf8")).version as string })), ...jsPaths.map(digest)].sort((a, b) => a.path < b.path ? -1 : 1);
  return { root, deps, files, evidence, input: { node: fixtureNode, path: dirname(fixtureNode),
    activeCli, stageDir, depsRoot: deps, archivePath, archiveSha256, role: "hub" } };
}
// The synthetic child loaded no modules, but still publishes the guard report.
function fakeChild(options: SpawnSyncOptions, stdout: string) {
  const config = JSON.parse(readFileSync(options.env!.SPIDER_PREFLIGHT_GUARD!, "utf8")) as { result: string };
  writeFileSync(config.result, JSON.stringify({ refused: false, records: [] }), { mode: 0o600, flag: "wx" });
  return { pid: 123, output: [], stdout, stderr: "", status: 0, signal: null };
}
// These readback cases exercise the real native child, not runtime and help startup.
function bypassHelpChildren(): void {
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (args[0] === "-e" && args.length === 4) return spawn(command, args, options);
    return fakeChild(options, args[0] === "-e" ? JSON.stringify([command, process.versions.node]) : "");
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
}
function repack(input: LaunchInput): LaunchInput {
  const parent = dirname(input.archivePath!);
  const source = join(parent, "repack", "package");
  mkdirSync(dirname(source), { recursive: true });
  cpSync(input.stageDir, source, { recursive: true });
  return { ...input, archiveSha256: pack(source, input.archivePath!) };
}
it("kills a help child that outlives the deadline", async () => {
  const { root, input } = fixture(), marker = join(root, "ready"), pending = `${marker}.tmp`;
  writeFileSync(input.activeCli, `import {writeFileSync,renameSync} from 'node:fs'; writeFileSync(${JSON.stringify(pending)},'ready'); renameSync(${JSON.stringify(pending)},${JSON.stringify(marker)}); setInterval(()=>{},1000)`);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let helpResult: ReturnType<typeof spawn> | undefined;
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    const result = spawn(command, args, args[0] === input.activeCli ? { ...options, timeout: 400 } : options);
    if (args[0] === input.activeCli) helpResult = result;
    return result;
  }) as typeof spawn);
  syncBuiltinESMExports();
  const start = performance.now(), result = await probeLaunch(input), elapsed = performance.now() - start;
  expect(helpResult).toMatchObject({ status: null, signal: "SIGKILL", error: { code: "ETIMEDOUT" } });
  expect(helpResult?.pid ?? 0).toBeGreaterThan(0);
  if (existsSync(marker)) expect(readFileSync(marker, "utf8")).toBe("ready");
  // test-lessons-allow T6: real elapsed time is the timeout contract; a fake clock cannot bound spawnSync.
  expect.soft(elapsed).toBeLessThan(1200);
  expect.soft(result).toEqual({ ok: false, reason: "cli" });
});

it("receives SIGTERM in the help child after it is ready", async () => {
  const child = childProcess.spawn(fixtureNode, ["-e", `process.on('SIGTERM',()=>process.stdout.write('SIGTERM '+process.pid+'\\n')); process.stdout.write('ready '+process.pid+'\\n'); setInterval(()=>{},1000)`], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" },
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout }), output = lines[Symbol.asyncIterator]();
  child.on("error", () => { /* An early spawn failure closes stdout and fails the readiness assertion. */ });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    lines.close();
  });
  expect(child.pid ?? 0).toBeGreaterThan(0);
  expect(await output.next()).toEqual({ value: `ready ${child.pid}`, done: false });
  const signal = output.next();
  expect(child.kill("SIGTERM")).toBe(true);
  expect(await signal).toEqual({ value: `SIGTERM ${child.pid}`, done: false });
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

it("uses a private runtime while rejecting a group-writable runtime ancestor", async () => {
  const { root, input, files, evidence } = fixture(false, true);
  const dir = join(root, "unsafe-runtime"); mkdirSync(dir);
  const node = join(dir, "node");
  copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
  chmodSync(node, 0o700); chmodSync(dir, 0o775);
  const request = { ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence };
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => ({
    pid: 0, output: [], stdout: "", stderr: "", status: 1, signal: null,
  }));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await probeLaunch({ ...request, node, path: dir })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
  expect(await probeLaunch(request)).toEqual({ ok: false, reason: "runtime" });
  expect(spy).toHaveBeenCalledTimes(1);
});

it("accepts a separate installed CLI and its sibling module closure", async () => {
  const { input } = fixture();
  const dir = join(dirname(input.activeCli), "dist", "roam");
  mkdirSync(dir, { recursive: true });
  input.activeCli = join(dir, "cli.mjs");
  writeFileSync(input.activeCli, 'await import("./cli-main.mjs");');
  writeFileSync(join(dir, "cli-main.mjs"), 'import "./helper.mjs";\n' + help);
  writeFileSync(join(dir, "helper.mjs"), "export const value = 1;");
  const staged = await probeLaunch(input);
  expect(staged.ok).toBe(true);
  if (!staged.ok) throw new Error("staging failed");
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps })).toMatchObject({ ok: true });
});

it.each(["changed", "unsealed"] as const)("refuses an installed CLI sibling when %s before execution", async kind => {
  const { root, input } = fixture();
  const dir = join(dirname(input.activeCli), "dist", "roam"), marker = join(root, "loaded");
  mkdirSync(dir, { recursive: true });
  input.activeCli = join(dir, "cli.mjs");
  const sibling = join(dir, "cli-main.mjs");
  writeFileSync(input.activeCli, 'await import("./cli-main.mjs");');
  if (kind === "changed") writeFileSync(sibling, help);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let attempted = false;
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (args[0] === input.activeCli) {
      attempted = true;
      writeFileSync(sibling, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'loaded');` + help);
    }
    return spawn(command, args, options);
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-digest" });
  expect(attempted).toBe(true);
  expect(existsSync(marker)).toBe(false);
});

it("refuses an installed CLI sibling changed while its help runs", async () => {
  const { input } = fixture();
  const dir = join(dirname(input.activeCli), "dist", "roam");
  mkdirSync(dir, { recursive: true });
  input.activeCli = join(dir, "cli.mjs");
  const sibling = join(dir, "cli-main.mjs");
  writeFileSync(input.activeCli, 'await import("./cli-main.mjs");');
  writeFileSync(sibling, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(sibling)}, 'changed');` + help);
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-digest" });
});

it("does not allow a staged CLI to load a separately sealed installed sibling", async () => {
  const { root, input } = fixture(), marker = join(root, "loaded");
  const sibling = join(dirname(input.activeCli), "sibling.mjs");
  writeFileSync(sibling, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'loaded');`);
  writeFileSync(join(input.stageDir, "dist", "roam", "cli.mjs"), `await import(${JSON.stringify(sibling)});` + help);
  expect(await probeLaunch(repack(input))).toEqual({ ok: false, reason: "deps-digest" });
  expect(existsSync(marker)).toBe(false);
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
it("starts every probe without inherited NODE variables", async () => {
  const { root, input, files, evidence } = fixture(false, true);
  const marker = join(root, "child-env.json");
  writeFileSync(input.activeCli, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, JSON.stringify(Object.keys(process.env).filter(key => key.startsWith('NODE_'))));`);
  for (const [key, value] of Object.entries({
    NODE_OPTIONS: "--require=/not-a-real-hook", NODE_PATH: "/not-a-real-module-path",
    NODE_V8_COVERAGE: join(root, "coverage"), NODE_COMPILE_CACHE: join(root, "cache"),
    NODE_EXTRA_CA_CERTS: join(root, "no-cert.pem"), NODE_REPL_EXTERNAL_MODULE: "not-a-real-module",
  })) vi.stubEnv(key, value);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  const seen: { args: readonly string[]; nodeVariables: string[] }[] = [];
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    seen.push({ args, nodeVariables: Object.entries(options.env ?? {}).filter(([key, value]) => key.startsWith("NODE_") && value !== undefined).map(([key]) => key) });
    return spawn(command, args, options);
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { vi.unstubAllEnvs(); spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: true, files, deps: evidence });
  expect.soft(JSON.parse(readFileSync(marker, "utf8"))).toEqual([]);
  expect.soft(seen.some(child => child.args[0] === input.activeCli)).toBe(true);
  expect.soft(seen.some(child => child.args[0] === "-e" && child.args.length === 4)).toBe(true);
  // The only Node option is the private verification preload; the child
  // removes it before running the requested entry.
  expect(seen.every(child => child.nodeVariables.length === 1 && child.nodeVariables[0] === "NODE_OPTIONS")).toBe(true);
});

it("refuses to start a child when Node would propagate permission flags", async () => {
  const { input, files, evidence } = fixture(false, true);
  const previous = Object.getOwnPropertyDescriptor(process, "permission");
  Object.defineProperty(process, "permission", { configurable: true, value: { has: () => true } });
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => {
    if (previous) Object.defineProperty(process, "permission", previous);
    else Reflect.deleteProperty(process, "permission");
    spy.mockRestore(); syncBuiltinESMExports();
  });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "runtime" });
  expect(spy).not.toHaveBeenCalled();
});

it("reuses the saved manifest for installed readback and detects drift", async () => {
  const { input, files, evidence } = fixture();
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: true, files, deps: evidence });
  writeFileSync(join(input.stageDir, "dist", "extension.js"), "changed");
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "stage-digest" });
});
it.each(["better-sqlite3/build/Release/better_sqlite3.node", "better-sqlite3/package.json", `${platformPackage}/vec0.${suffix}`, `${platformPackage}/package.json`, "sqlite-vec/package.json"])("does not launch the native probe when installed %s is tampered", async path => {
  const { input, deps, files, evidence } = fixture(false, true);
  writeFileSync(join(deps, path), "tampered");
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let nativeAttempts = 0;
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (args.includes(deps)) {
      nativeAttempts++;
      return { pid: 0, output: [], stdout: "native", stderr: "", status: 1, signal: null };
    }
    return spawn(command, args, options);
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-digest" });
  expect(nativeAttempts).toBe(0);
});

it("does not launch the native probe if a help child changes a verified dependency", async () => {
  const { input, deps, files, evidence } = fixture(false, true);
  const binding = join(deps, "better-sqlite3", "build", "Release", "better_sqlite3.node");
  writeFileSync(input.activeCli, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(binding)}, 'tampered')`);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let nativeAttempts = 0, stageAttempts = 0;
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (args[0] === join(input.stageDir, "dist", "roam", "cli.mjs")) stageAttempts++;
    if (args.includes(deps)) {
      nativeAttempts++;
      return { pid: 0, output: [], stdout: "native", stderr: "", status: 1, signal: null };
    }
    return spawn(command, args, options);
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-digest" });
  expect.soft(nativeAttempts).toBe(0);
  expect(stageAttempts).toBe(0);
});

async function stageForReadback(input: LaunchInput) {
  const staged = await probeLaunch(input);
  expect(staged).toMatchObject({ ok: true });
  if (!staged.ok) throw new Error("staging failed");
  return staged;
}

it("refuses a dependency changed inside the probe before the native load", async () => {
  const { root, input, deps } = fixture();
  bypassHelpChildren();
  const binding = join(deps, "better-sqlite3", "build", "Release", "better_sqlite3.node"), activate = join(root, "activate");
  const wrapper = join(deps, "better-sqlite3", "lib", "index.js"), original = readFileSync(wrapper, "utf8");
  writeFileSync(wrapper, `if (require('node:fs').existsSync(${JSON.stringify(activate)})) require('node:fs').writeFileSync(${JSON.stringify(binding)}, 'tampered');\n` + original);
  const staged = await stageForReadback(input);
  writeFileSync(activate, "go");
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps })).toEqual({ ok: false, reason: "deps-digest" });
});

it("refuses an unrecorded SQLite binding before loading it", async () => {
  const { root, input, deps } = fixture();
  bypassHelpChildren();
  const alternate = join(deps, "better-sqlite3", "other", "better_sqlite3.node"), activate = join(root, "activate");
  mkdirSync(dirname(alternate)); writeFileSync(alternate, "unrecorded");
  const wrapper = join(deps, "better-sqlite3", "lib", "index.js"), original = readFileSync(wrapper, "utf8");
  writeFileSync(wrapper, original + `\nif (require('node:fs').existsSync(${JSON.stringify(activate)})) {const D=module.exports; module.exports=function(file){return new D(file,{nativeBinding:${JSON.stringify(alternate)}})}}`);
  const staged = await stageForReadback(input);
  writeFileSync(activate, "go");
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps })).toEqual({ ok: false, reason: "deps-digest" });
});

it("refuses an unrecorded vector extension before loading it", async () => {
  const { root, input, deps } = fixture();
  bypassHelpChildren();
  const alternate = join(deps, platformPackage, "other", `vec0.${suffix}`), activate = join(root, "activate");
  mkdirSync(dirname(alternate)); writeFileSync(alternate, "unrecorded");
  const wrapper = join(deps, "sqlite-vec", "index.cjs"), original = readFileSync(wrapper, "utf8");
  writeFileSync(wrapper, original + `\nif (require('node:fs').existsSync(${JSON.stringify(activate)})) module.exports.getLoadablePath=()=>${JSON.stringify(alternate)};`);
  const staged = await stageForReadback(input);
  writeFileSync(activate, "go");
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps })).toEqual({ ok: false, reason: "deps-digest" });
});

it("does not launch the native probe for a dependency linked outside the install", async () => {
  const { root, input, deps, files, evidence } = fixture(false, true);
  const path = `${platformPackage}/vec0.${suffix}`, file = join(deps, path), copy = join(root, `vec0.${suffix}`);
  cpSync(file, copy); rmSync(file); symlinkSync(copy, file);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let nativeAttempts = 0;
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (args.includes(deps)) {
      nativeAttempts++;
      return { pid: 0, output: [], stdout: "native", stderr: "", status: 1, signal: null };
    }
    return spawn(command, args, options);
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-digest" });
  expect(nativeAttempts).toBe(0);
});

it("refuses a modified JavaScript wrapper before starting any readback child", async () => {
  const { input, deps } = fixture();
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let readback = false, attempts = 0;
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (readback) attempts++;
    if (args[0] === "-e" && args.length === 4) return spawn(command, args, options);
    return fakeChild(options, args[0] === "-e" ? JSON.stringify([command, process.versions.node]) : "");
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const staged = await probeLaunch(input);
  expect(staged.ok).toBe(true);
  if (!staged.ok) throw new Error("staging failed");
  const wrapper = join(deps, "better-sqlite3", "lib", "index.js");
  const original = readFileSync(wrapper, "utf8");
  expect(staged.deps).toContainEqual({ path: "better-sqlite3/lib/index.js", size: Buffer.byteLength(original), sha256: createHash("sha256").update(original).digest("hex") });
  const changed = original.replace("'use strict'", '"use strict"');
  expect(changed).not.toBe(original);
  writeFileSync(wrapper, changed);
  readback = true;
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps })).toEqual({ ok: false, reason: "deps-digest" });
  expect(attempts).toBe(0);
});

it("refuses an extra JavaScript dependency loaded only during readback", async () => {
  const { root, input, deps } = fixture();
  bypassHelpChildren();
  const wrapper = join(deps, "better-sqlite3", "lib", "index.js");
  const activate = join(root, "activate"), loaded = join(root, "loaded");
  writeFileSync(join(deps, "better-sqlite3", "lib", "readback-only.js"),
    `require('node:fs').writeFileSync(${JSON.stringify(loaded)}, 'loaded')`);
  writeFileSync(wrapper, `if (require('node:fs').existsSync(${JSON.stringify(activate)})) require('./readback-only');\n` + readFileSync(wrapper, "utf8"));
  const staged = await probeLaunch(input);
  expect(staged.ok).toBe(true);
  if (!staged.ok) throw new Error("staging failed");
  expect(existsSync(loaded)).toBe(false);
  writeFileSync(activate, "go");
  const result = await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps });
  expect.soft(existsSync(loaded)).toBe(false);
  expect(result).toEqual({ ok: false, reason: "deps-digest" });
});

it("blocks an unrecorded dynamic import before it executes", async () => {
  const { root, input, deps } = fixture();
  bypassHelpChildren();
  const activate = join(root, "activate"), loaded = join(root, "loaded");
  const wrapper = join(deps, "better-sqlite3", "lib", "index.js");
  writeFileSync(join(deps, "better-sqlite3", "lib", "readback-only.mjs"),
    `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(loaded)}, 'loaded')`);
  writeFileSync(wrapper, `if (require('node:fs').existsSync(${JSON.stringify(activate)})) import('./readback-only.mjs').catch(()=>{});\n` + readFileSync(wrapper, "utf8"));
  const staged = await stageForReadback(input);
  writeFileSync(activate, "go");
  const result = await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps });
  expect.soft(existsSync(loaded)).toBe(false);
  expect(result).toEqual({ ok: false, reason: "deps-digest" });
});

it.each([
  ["active", "esm"], ["stage", "esm"], ["supervisor", "esm"], ["stage", "commonjs"],
] as const)("refuses an unrecorded %s help child %s module before execution", async (entry, format) => {
  const { root, input, deps, files, evidence } = fixture(false, true);
  const activate = join(root, "activate"), loaded = join(root, "loaded");
  const extra = join(deps, "better-sqlite3", "lib", `help-only.${format === "esm" ? "mjs" : "cjs"}`);
  writeFileSync(extra, format === "esm"
    ? `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(loaded)}, 'loaded')`
    : `require('node:fs').writeFileSync(${JSON.stringify(loaded)}, 'loaded')`);
  const target = entry === "active" ? input.activeCli : join(input.stageDir, "dist", "roam", entry === "stage" ? "cli.mjs" : "supervisor.mjs");
  const load = format === "esm" ? `await import(${JSON.stringify(extra)}).catch(()=>{})`
    : `try { createRequire(import.meta.url)(${JSON.stringify(extra)}) } catch {}`;
  writeFileSync(target, `import {existsSync} from 'node:fs'; import {createRequire} from 'node:module'; if (existsSync(${JSON.stringify(activate)})) { ${load} }\n` + help);
  const expectedFiles = files.map(file => join(input.stageDir, file.path) === target
    ? { ...file, sha256: createHash("sha256").update(readFileSync(target)).digest("hex") } : file);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (args[0] === target) return spawn(command, args, options);
    return fakeChild(options, args[0] === "-e" ? JSON.stringify([command, process.versions.node]) : "");
  }) as typeof spawn);
  syncBuiltinESMExports(); onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  writeFileSync(activate, "go");
  const result = await probeLaunch({ ...input, archivePath: undefined, expectedFiles, expectedDeps: evidence, role: "box" });
  expect.soft(existsSync(loaded)).toBe(false);
  expect(result).toEqual({ ok: false, reason: "deps-digest" });
});

it.each([
  ["runtime", "esm"], ["runtime", "commonjs"], ["native", "esm"], ["native", "commonjs"],
] as const)("refuses an unrecorded %s child %s module before execution", async (phase, format) => {
  const { root, input, deps, files, evidence } = fixture(false, true);
  const loaded = join(root, "loaded");
  const extra = join(deps, "better-sqlite3", "lib", `probe-only.${format === "esm" ? "mjs" : "cjs"}`);
  writeFileSync(extra, format === "esm"
    ? `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(loaded)}, 'loaded')`
    : `require('node:fs').writeFileSync(${JSON.stringify(loaded)}, 'loaded')`);
  const load = format === "esm" ? `import(${JSON.stringify(extra)}).catch(()=>{})`
    : `try { require(${JSON.stringify(extra)}) } catch {}`;
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    const selected = args[0] === "-e" && args.length === (phase === "runtime" ? 2 : 4);
    if (selected) return spawn(command, ["-e", load], options);
    const output = args[0] === "-e" ? args.length === 4 ? JSON.stringify(evidence) : JSON.stringify([command, process.versions.node]) : "";
    return fakeChild(options, output);
  }) as typeof spawn);
  syncBuiltinESMExports(); onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const result = await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence });
  expect.soft(existsSync(loaded)).toBe(false);
  expect(result).toEqual({ ok: false, reason: "deps-digest" });
});

it("records help-only dependencies and accepts them during readback", async () => {
  const { input, deps, evidence } = fixture();
  const extra = join(deps, "better-sqlite3", "lib", "help-only.mjs");
  writeFileSync(extra, "export const value = 1;");
  const target = join(input.stageDir, "dist", "roam", "cli.mjs");
  writeFileSync(target, `import ${JSON.stringify(extra)};\n` + help);
  const stageInput = repack(input);
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (args[0] === target) return spawn(command, args, options);
    const output = args[0] === "-e" ? args.length === 4 ? JSON.stringify(evidence) : JSON.stringify([command, process.versions.node]) : "";
    return fakeChild(options, output);
  }) as typeof spawn);
  syncBuiltinESMExports(); onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const staged = await stageForReadback(stageInput);
  expect(staged.deps).toContainEqual({ path: "better-sqlite3/lib/help-only.mjs", size: 23, sha256: createHash("sha256").update("export const value = 1;").digest("hex") });
  expect(await probeLaunch({ ...stageInput, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps })).toEqual({ ok: true, files: staged.files, deps: staged.deps });
});

it("refuses a successful child without a verification report", async () => {
  const { input, files, evidence } = fixture(false, true);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => ({
    pid: 123, output: [], stdout: JSON.stringify([input.node, process.versions.node]), stderr: "", status: 0, signal: null,
  }));
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-digest" });
  expect(spy).toHaveBeenCalledTimes(1);
});

it("refuses an incorrect recorded size before starting any readback child", async () => {
  const { input } = fixture();
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let readback = false, attempts = 0;
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (readback) attempts++;
    if (args[0] === "-e" && args.length === 4) return spawn(command, args, options);
    return fakeChild(options, args[0] === "-e" ? JSON.stringify([command, process.versions.node]) : "");
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const staged = await probeLaunch(input);
  expect(staged.ok).toBe(true);
  if (!staged.ok) throw new Error("staging failed");
  const expectedDeps = staged.deps.map(file => file.path === "sqlite-vec/package.json" ? { ...file, size: 0 } : file);
  readback = true;
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps })).toEqual({ ok: false, reason: "deps-digest" });
  expect(attempts).toBe(0);
});

it.each(["staged tree", "active CLI directory"] as const)("refuses a writable %s before starting any child", async kind => {
  const { input } = fixture();
  if (kind === "staged tree") {
    const stage = join(dirname(input.depsRoot), "package");
    cpSync(input.stageDir, stage, { recursive: true });
    input.stageDir = stage;
    chmodSync(stage, 0o775);
  } else {
    chmodSync(dirname(input.activeCli), 0o757);
  }
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it.each(["active file", "active dependency", "node directory", "node file"] as const)("refuses an unsafe %s before starting any child", async kind => {
  const { root, input } = fixture();
  let target: string;
  if (kind === "active dependency") {
    target = join(root, "node_modules", "fixture", "index.js");
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, "");
  } else target = kind === "active file" ? input.activeCli : kind === "node directory" ? dirname(input.node) : input.node;
  const actual = nodeFs.lstatSync, fileSpy = vi.spyOn(nodeFs, "lstatSync");
  fileSpy.mockImplementation(((path: Parameters<typeof actual>[0], ...args: unknown[]) => {
    const stat = actual(path, ...(args as []));
    return path === target ? new Proxy(stat, { get: (object, key) => key === "mode" ? stat.mode | 0o020 : Reflect.get(object, key) }) : stat;
  }) as typeof actual);
  const childSpy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { fileSpy.mockRestore(); childSpy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
  expect(childSpy).not.toHaveBeenCalled();
});

it.each(["staged file", "active package file"] as const)("refuses a writable %s before starting any child", async kind => {
  const { input } = fixture();
  const file = kind === "staged file" ? join(input.stageDir, "dist", "roam", "cli.mjs") : join(dirname(input.activeCli), "dependency.js");
  if (kind === "active package file") writeFileSync(file, "");
  chmodSync(file, 0o664);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it("accepts a root-owned Node binary and directory", async () => {
  const { input, files, evidence } = fixture(false, true);
  const actual = nodeFs.lstatSync, fileSpy = vi.spyOn(nodeFs, "lstatSync");
  fileSpy.mockImplementation(((path: Parameters<typeof actual>[0], ...args: unknown[]) => {
    const stat = actual(path, ...(args as []));
    return path === input.node || path === dirname(input.node) ? new Proxy(stat, { get: (object, key) => key === "uid" ? 0 : Reflect.get(object, key) }) : stat;
  }) as typeof actual);
  syncBuiltinESMExports();
  onTestFinished(() => { fileSpy.mockRestore(); syncBuiltinESMExports(); });
  bypassHelpChildren();
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: true, files, deps: evidence });
});

it("refuses an unsafe staged ancestor dependency before starting any child", async () => {
  const { root, input } = fixture();
  const outer = join(root, "staged"), install = join(outer, "install");
  mkdirSync(install, { recursive: true });
  cpSync(input.stageDir, join(install, "package"), { recursive: true });
  cpSync(input.depsRoot, join(install, "node_modules"), { recursive: true });
  input.stageDir = join(install, "package"); input.depsRoot = join(install, "node_modules");
  const dependency = join(outer, "node_modules", "fixture"); mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, "index.js"), ""); chmodSync(dependency, 0o775);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it.each(["stage file", "active file", "node file"] as const)("refuses a foreign-owned %s before starting any child", async kind => {
  const { input } = fixture();
  const target = kind === "stage file" ? join(input.stageDir, "dist", "roam", "cli.mjs") : kind === "active file" ? input.activeCli : input.node;
  const actual = nodeFs.lstatSync, fileSpy = vi.spyOn(nodeFs, "lstatSync");
  fileSpy.mockImplementation(((path: Parameters<typeof actual>[0], ...args: unknown[]) => {
    const stat = actual(path, ...(args as []));
    return path === target ? new Proxy(stat, { get: (object, key) => key === "uid" ? (process.getuid!() || 1) + 1 : Reflect.get(object, key) }) : stat;
  }) as typeof actual);
  const childSpy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { fileSpy.mockRestore(); childSpy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
  expect(childSpy).not.toHaveBeenCalled();
});

it.each(["package parent", "outer ancestor"] as const)("refuses an unsafe active CLI %s node_modules before any child", async kind => {
  const { root, input, files, evidence } = fixture(false, true);
  const parent = join(root, "active"), packageRoot = join(parent, "nested"), cliDir = join(packageRoot, "dist");
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), '{"type":"module"}');
  input.activeCli = join(cliDir, "cli.mjs"); writeFileSync(input.activeCli, help);
  const dependency = join(kind === "package parent" ? parent : root, "node_modules/fixture");
  mkdirSync(dependency, { recursive: true }); writeFileSync(join(dependency, "index.js"), "");
  chmodSync(dependency, 0o775);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it.each(["active", "stage", "dependency"] as const)("rechecks %s bytes after checking permissions and before starting any child", async kind => {
  const { input, files, evidence } = fixture(false, true);
  const target = kind === "active" ? input.activeCli : kind === "stage" ? join(input.stageDir, "dist", "roam", "cli.mjs") : join(input.depsRoot, "better-sqlite3/lib/index.js");
  const actual = nodeFs.lstatSync, fileSpy = vi.spyOn(nodeFs, "lstatSync");
  let changed = false;
  fileSpy.mockImplementation(((path: Parameters<typeof actual>[0], ...args: unknown[]) => {
    const stat = actual(path, ...(args as []));
    if (!changed && path === input.node) { changed = true; writeFileSync(target, "changed"); }
    return stat;
  }) as typeof actual);
  const childSpy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { fileSpy.mockRestore(); childSpy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: kind === "active" ? "cli" : kind === "stage" ? "stage-digest" : "deps-digest" });
  expect.soft(changed).toBe(true);
  expect(childSpy).not.toHaveBeenCalled();
});

it("does not start a help child when the runtime makes the active CLI directory writable", async () => {
  const { input, files, evidence } = fixture(false, true);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(((_command: string, _args: readonly string[], options: SpawnSyncOptions) => {
    chmodSync(dirname(input.activeCli), 0o777);
    return fakeChild(options, JSON.stringify([input.node, process.versions.node]));
  }) as unknown as typeof childProcess.spawnSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).toHaveBeenCalledTimes(1);
});

it("does not start a help child when the runtime changes the staged tree", async () => {
  const { input, files, evidence } = fixture(false, true);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(((_command: string, _args: readonly string[], options: SpawnSyncOptions) => {
    writeFileSync(join(input.stageDir, "dist", "roam", "cli.mjs"), "changed");
    return fakeChild(options, JSON.stringify([input.node, process.versions.node]));
  }) as unknown as typeof childProcess.spawnSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "stage-digest" });
  expect(spy).toHaveBeenCalledTimes(1);
});

it("refuses a writable dependency tree before starting a staged child", async () => {
  const { input, deps } = fixture();
  chmodSync(join(deps, "better-sqlite3"), 0o775);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it("refuses a plantable conditional import before it can execute", async () => {
  const { root, input, deps } = fixture();
  const wrapper = join(deps, "better-sqlite3/lib/index.js"), activate = join(root, "activate"), loaded = join(root, "loaded");
  writeFileSync(wrapper, `if (require('node:fs').existsSync(${JSON.stringify(activate)})) require('./planted');\n` + readFileSync(wrapper, "utf8"));
  const spawn = childProcess.spawnSync, spy = vi.spyOn(childProcess, "spawnSync");
  let readback = false, attempts = 0;
  spy.mockImplementation(((command: string, args: readonly string[], options: SpawnSyncOptions) => {
    if (readback) attempts++;
    if (args[0] === "-e" && args.length === 4) return spawn(command, args, options);
    return fakeChild(options, args[0] === "-e" ? JSON.stringify([command, process.versions.node]) : "");
  }) as typeof spawn);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const staged = await stageForReadback(input);
  writeFileSync(join(deps, "better-sqlite3/lib/planted.js"), `require('node:fs').writeFileSync(${JSON.stringify(loaded)}, 'loaded')`);
  chmodSync(join(deps, "better-sqlite3"), 0o775);
  writeFileSync(activate, "go");
  readback = true;
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: staged.files, expectedDeps: staged.deps })).toEqual({ ok: false, reason: "deps-permissions" });
  expect.soft(existsSync(loaded)).toBe(false);
  expect(attempts).toBe(0);
});

it.each([
  ["group-writable package directory", "better-sqlite3", 0o775],
  ["other-writable dependency root ancestor", "../", 0o777],
  ["group-writable dependency root", ".", 0o775],
  ["other-writable nested directory", "better-sqlite3/lib", 0o757],
  ["group-writable dependency file", "better-sqlite3/lib/index.js", 0o664],
] as const)("refuses a %s before starting a readback child", async (_name, path, mode) => {
  const { input, deps, files, evidence } = fixture(false, true);
  chmodSync(join(deps, path), mode);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
    throw new Error("readback child started");
  });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it("refuses an unrecorded writable file and an unrecorded symlink before readback", async () => {
  const { input, deps, files, evidence } = fixture(false, true);
  const extra = join(deps, "better-sqlite3", "lib", "extra.js");
  writeFileSync(extra, "", { mode: 0o666 }); chmodSync(extra, 0o666);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  const request = { ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence };
  expect(await probeLaunch(request)).toEqual({ ok: false, reason: "deps-permissions" });
  rmSync(extra); symlinkSync(input.activeCli, extra);
  expect(await probeLaunch(request)).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it.each(["ancestor", "sticky ancestor", "dependency file"] as const)("refuses a foreign-owned %s before readback", async kind => {
  const { input, deps, files, evidence } = fixture(false, true);
  const parent = realpathSync(dirname(deps));
  if (kind === "sticky ancestor") chmodSync(parent, 0o1777);
  const target = kind === "dependency file" ? realpathSync(join(deps, "better-sqlite3/lib/index.js")) : parent;
  const lstat = nodeFs.lstatSync, fileSpy = vi.spyOn(nodeFs, "lstatSync");
  fileSpy.mockImplementation(((path: Parameters<typeof lstat>[0], ...args: unknown[]) => {
    const stat = lstat(path, ...(args as []));
    return path === target ? new Proxy(stat, { get: (object, key) => key === "uid" ? (process.getuid!() || 1) + 1 : Reflect.get(object, key) }) : stat;
  }) as typeof lstat);
  const childSpy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { fileSpy.mockRestore(); childSpy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(childSpy).not.toHaveBeenCalled();
});

it("refuses a link that leaves the dependency root and returns", async () => {
  const { input, deps, files, evidence } = fixture(false, true);
  const target = join(deps, "better-sqlite3/lib/index.js");
  mkdirSync(join(deps, "outside")); mkdirSync(join(dirname(deps), "outside"));
  symlinkSync(target, join(deps, "outside/bridge"));
  symlinkSync(target, join(dirname(deps), "outside/bridge"));
  symlinkSync(deps, join(deps, "hop"));
  symlinkSync("hop/../outside/bridge", join(deps, "tricky"));
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it("refuses a group- or other-writable sticky ancestor before any child", async () => {
  const { input, deps, files, evidence } = fixture(false, true);
  chmodSync(dirname(deps), 0o1777);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { throw new Error("child started"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect.soft(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).not.toHaveBeenCalled();
});

it("accepts an owned link whose target stays inside the dependency root", async () => {
  const { input, deps, files, evidence } = fixture(false, true);
  symlinkSync(join(deps, "better-sqlite3/lib/index.js"), join(deps, "safe-link"));
  bypassHelpChildren();
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: true, files, deps: evidence });
});

it("does not start a help child when the runtime makes dependencies writable", async () => {
  const { input, deps, files, evidence } = fixture(false, true);
  const spy = vi.spyOn(childProcess, "spawnSync").mockImplementation(((_command: string, _args: readonly string[], options: SpawnSyncOptions) => {
    chmodSync(join(deps, "better-sqlite3"), 0o777);
    return fakeChild(options, JSON.stringify([input.node, process.versions.node]));
  }) as unknown as typeof childProcess.spawnSync);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  expect(await probeLaunch({ ...input, archivePath: undefined, expectedFiles: files, expectedDeps: evidence })).toEqual({ ok: false, reason: "deps-permissions" });
  expect(spy).toHaveBeenCalledTimes(1);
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
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
});
it("rejects a launcher whose actual Node executable differs from the pin", async () => {
  const { root, input } = fixture();
  const bin = join(root, "bin"); mkdirSync(bin);
  const node = join(bin, "node");
  writeFileSync(node, `#!/bin/sh\nexec '${input.node}' "$@"\n`, { mode: 0o700 });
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
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "deps-permissions" });
});
it("rejects a missing vector extension", async () => {
  const { input, deps } = fixture();
  rmSync(join(deps, platformPackage), { recursive: true });
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "vector" });
});
