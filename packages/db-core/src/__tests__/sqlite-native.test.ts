import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getEnvironmentData, setEnvironmentData, Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import { expect, test, type TestContext } from "vitest";
import { backupBeforeMigration, openDb, openDbReadOnly } from "../db";
import { openSqliteRaw } from "../sqlite-native";
import { stageSqliteDependencies } from "./fixtures/sqlite-test-package";

const HANDOFF = "spider.sqlite-native-pin.v1";
const key = Symbol.for(HANDOFF);
const host: typeof process & { [key]?: unknown } = process;
const source = new URL("../sqlite-native.ts", import.meta.url);
const require = createRequire(import.meta.url);

function fixtureRoot({ onTestFinished }: TestContext): string {
  const scratch = join(process.cwd(), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "sqlite-native-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function installedFiles() {
  const manifest = realpathSync(require.resolve("better-sqlite3/package.json"));
  const addon = realpathSync(join(dirname(manifest), "build/Release/better_sqlite3.node"));
  return { manifest, addon };
}

function useSelection(context: TestContext, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(host, key);
  context.onTestFinished(() => { if (previous) Object.defineProperty(host, key, previous); else delete host[key]; });
  host[key] = value;
}

function fileProof(path: string) {
  const { dev, ino } = statSync(path, { bigint: true });
  return { path, dev, ino, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

function makeProof(manifest: string, addon: string) {
  const lib = join(dirname(manifest), "lib");
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
  const files = readdirSync(lib, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".js"))
    .map(entry => join(entry.parentPath, entry.name)).sort();
  return {
    version: 1, nodeVersion: process.versions.node, abi: process.versions.modules, platform: process.platform, arch: process.arch,
    wrapperEntry: join(lib, "index.js"), wrapperVersion: pkg.version,
    wrapperManifest: fileProof(manifest), wrapperFiles: files.map(fileProof), addon: fileProof(addon),
  };
}

test("uses the selected binding for writable, read-only, backup and memory opens", context => {
  const root = fixtureRoot(context);
  const { manifest, addon } = installedFiles();
  const binding: unknown = require(addon);
  const calls: { file: string; options: Record<string, unknown> }[] = [];
  const wrapper = new Proxy(Database, {
    construct(target, [file, options]) {
      calls.push({ file, options });
      if (options.nativeBinding !== binding) throw new Error("Fixture wrapper refused automatic binding resolution");
      return new target(file, options);
    },
  });
  useSelection(context, { kind: "selected", proof: makeProof(manifest, addon), wrapper, binding });

  const file = join(root, "repo.db");
  const writer = openDb(file, { busyTimeoutMs: 123, checkpointOnClose: false });
  try {
    writer.exec("CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (42)");
    const reader = openDbReadOnly(file, { busyTimeoutMs: 456 });
    expect(reader).toBeDefined();
    try { expect(reader!.prepare("SELECT value FROM sample").get()).toEqual({ value: 42 }); }
    finally { reader?.close(); }
    const backup = backupBeforeMigration(writer, "repo", root);
    const foreignOptions = { timeout: 789, nativeBinding: "ignored.node" };
    const reference = openSqliteRaw(":memory:", foreignOptions);
    try { expect(reference.memory).toBe(true); } finally { reference.close(); }

    expect(calls.map(({ file, options: { nativeBinding: _, ...flags } }) => ({ file, flags }))).toEqual([
      { file, flags: { timeout: 123, fileMustExist: false } },
      { file, flags: { readonly: true, fileMustExist: true, timeout: 456 } },
      { file: `${backup}.lock`, flags: { fileMustExist: true, timeout: 30_000 } },
      { file: expect.stringMatching(/\.backup-.*\.tmp$/), flags: { readonly: true, fileMustExist: true } },
      { file: backup, flags: { readonly: true, fileMustExist: true } },
      { file: ":memory:", flags: { timeout: 789 } },
    ]);
    for (const { options } of calls) expect(options.nativeBinding).toBe(binding);
  } finally { writer.close(); }
});

test("a worker rejects changed proof before loading an addon", async context => {
  const root = fixtureRoot(context);
  const pkg = join(root, "node_modules", "better-sqlite3");
  const manifest = join(pkg, "package.json"), entry = join(pkg, "lib", "index.js");
  const addon = join(pkg, "build", "Release", "better_sqlite3.node");
  mkdirSync(dirname(entry), { recursive: true });
  mkdirSync(dirname(addon), { recursive: true });
  writeFileSync(manifest, JSON.stringify({ name: "better-sqlite3", version: "1.2.3", main: "lib/index.js" }));
  writeFileSync(entry, "module.exports = function () { this.close = () => {}; };\n");
  writeFileSync(addon, "fixture native bytes\n");
  const proof = makeProof(manifest, addon);
  writeFileSync(`${addon}.next`, readFileSync(addon));
  renameSync(`${addon}.next`, addon);
  expect(statSync(addon, { bigint: true }).ino).not.toBe(proof.addon.ino);

  expect(await openInWorker(context, root, proof)).toEqual({ opened: false, error: expect.stringMatching(/SQLite .*files changed/i), wrapperLoaded: false, addonLoaded: false });
});

test("a worker uses the proved wrapper and mapped addon", async context => {
  const root = fixtureRoot(context);
  const { manifest, addon } = installedFiles();
  // Establish the real process mapping before the new isolate receives the proof.
  require(addon);
  const proof = makeProof(manifest, addon);
  proof.wrapperFiles.reverse();
  expect(await openInWorker(context, root, proof)).toEqual({ opened: true, value: 42, wrapperLoaded: true, addonLoaded: true });
});

test("a refused or unknown managed record cannot fall back to the default addon", context => {
  useSelection(context, { kind: "refused", reason: "SQLite verification refused" });
  expect(() => openSqliteRaw(":memory:").close()).toThrow("SQLite verification refused");
  host[key] = { kind: "selected", proof: { version: 2 } };
  expect(() => openSqliteRaw(":memory:").close()).toThrow("Unknown managed SQLite selection");
});

const workerJob = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      let opened = false, error, value;
      try {
        // Load the selector in a fresh isolate with the cloned environment data.
        const { openSqliteRaw } = await import(workerData.url);
        const db = openSqliteRaw(':memory:');
        opened = true;
        try { value = db.prepare('SELECT 42 AS value').get().value; }
        finally { db.close(); }
      } catch (cause) { error = cause.message; }
      parentPort.postMessage({ opened, ...(error && { error }), ...(opened && { value }), wrapperLoaded: !!require.cache[workerData.entry], addonLoaded: !!require.cache[workerData.addon] });
    })();
  `;

test("native-only worker accepts a byte-identical inode swap", async context => {
  const root = fixtureRoot(context);
  const addon = stageSqliteDependencies(join(root, "node_modules"));
  const pkg = join(root, "node_modules", "better-sqlite3");
  const entry = join(pkg, "lib/index.js");
  writeFileSync(entry, readFileSync(entry, "utf8") + `
module.exports = new Proxy(module.exports, { construct(target, args) {
  if (!args[1]?.nativeBinding || args[1].nativeBinding !== require.cache[${JSON.stringify(addon)}]?.exports) {
    throw new Error("Selection did not pass the proved addon object");
  }
  return Reflect.construct(target, args);
}});
`);
  const proof = { ...makeProof(join(pkg, "package.json"), addon), filePolicy: "native-only" };
  const selector = join(root, "sqlite-native.mts");
  copyFileSync(source, selector);
  const serialized = JSON.stringify(proof, (_key, value) => typeof value === "bigint" ? String(value) : value);
  const probe = join(root, "probe.mjs");
  writeFileSync(probe, `import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, renameSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { setEnvironmentData, Worker } from "node:worker_threads";
const proof = JSON.parse(${JSON.stringify(serialized)}, (key, value) => key === "dev" || key === "ino" ? BigInt(value) : value);
const addon = proof.addon.path, load = createRequire(import.meta.url);
assert.equal(typeof load(addon).Database, "function");
for (const { path, ino } of [proof.addon, proof.wrapperManifest, ...proof.wrapperFiles]) {
  copyFileSync(path, path + ".next");
  renameSync(path + ".next", path);
  assert.notEqual(statSync(path, { bigint: true }).ino, ino);
}
setEnvironmentData(${JSON.stringify(HANDOFF)}, proof);
const worker = new Worker(${JSON.stringify(workerJob)}, { eval: true, execArgv: [],
  workerData: { url: ${JSON.stringify(pathToFileURL(selector).href)}, entry: proof.wrapperEntry, addon } });
const exit = once(worker, "exit");
const [result] = await once(worker, "message");
assert.equal((await exit)[0], 0);
console.log(JSON.stringify(result));
`);
  const controller = new AbortController();
  const run = promisify(execFile)(process.execPath, [probe], { cwd: root, env: { HOME: root }, signal: controller.signal });
  const closed = new Promise<void>(resolve => run.child.once("close", () => resolve()));
  context.onTestFinished(async () => { controller.abort(); await closed; });
  const { stdout } = await run;
  expect(JSON.parse(stdout)).toEqual({ opened: true, value: 42, wrapperLoaded: true, addonLoaded: true });
});

async function openInWorker(context: TestContext, root: string, proof: ReturnType<typeof makeProof>): Promise<unknown> {
  const selector = join(root, "sqlite-native.mts");
  copyFileSync(source, selector);
  const previous = getEnvironmentData(HANDOFF);
  context.onTestFinished(() => setEnvironmentData(HANDOFF, previous));
  setEnvironmentData(HANDOFF, proof);
  const worker = new Worker(workerJob, { eval: true, execArgv: [], workerData: { url: pathToFileURL(selector).href, entry: proof.wrapperEntry, addon: proof.addon.path } });
  const result = new Promise<unknown>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`Worker exited without a result (${code})`)));
  });
  const exited = new Promise<number>(resolve => worker.once("exit", resolve));
  context.onTestFinished(async () => { await worker.terminate(); });
  const [message, code] = await Promise.all([result, exited]);
  expect(code).toBe(0);
  return message;
}
