import nodeFs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {checkPinnedHandler} from '../deploy-sync-process';
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { hashNativeClosure, nativeClosureRelPaths } from "../deploy-v14-native-closure";
// @ts-expect-error The release script is an untyped JavaScript module.
import { buildV14Helper } from "../../../../scripts/release/build-v14-sync.mjs";

const OTHER_MACHINE = "00000000-0000-4000-8000-000000000003";
const PEER = "00000000-0000-4000-8000-000000000002";
const MACHINE = "00000000-0000-4000-8000-000000000001";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
}
function fixture(nativeBody = "module.exports = 14;\n", staticNative = false, earlyRequire = false, realDatabase = false, earlyBuiltin = false, processShim = false, changedShim = false) {
  const dir = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "neutral-loader-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source"), tree = join(dir, "native"), root = join(dir, "root"), out = join(dir, "helper.mjs");
  mkdirSync(join(source, "packages/roam/src/relocate"), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, "packages/db-core/src"), { recursive: true, mode: 0o700 });
  mkdirSync(tree, { mode: 0o700 }); mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(source, "package.json"), '{"type":"module"}');
  writeFileSync(join(source, "packages/db-core/src/index.ts"), processShim
    ? "import {processFromShim} from './sqlite-native'; export const SCHEMA_VERSION = processFromShim === globalThis.process ? 14 : 15;\n"
    : "export const SCHEMA_VERSION = 14;\n");
  if (processShim) writeFileSync(join(source, "packages/db-core/src/sqlite-native.ts"), `import { createRequire } from 'node:module';
const requireFromHere = createRequire(import.meta.url);
const process: NodeJS.Process = requireFromHere(${changedShim ? "'node:process'" : '"node:process"'});
export const processFromShim = process;\n`);
  writeFileSync(join(source, "packages/roam/src/local-diagnostics.ts"), `
    import {readFileSync} from 'node:fs';
    import {join} from 'node:path';
    export function runLocalStatus({root}) { return JSON.parse(readFileSync(join(root,'health.json'),'utf8')); }
  `);
  writeFileSync(join(source, "packages/roam/src/local-identity.ts"), "export function readLocalRoamIdentity() {}\n");
  writeFileSync(join(source, "packages/roam/src/provision-input.ts"), "export function parseEnrollmentReservation() {}\n");
  writeFileSync(join(source, "packages/roam/src/relocate/runtime.ts"), `
    ${staticNative ? "import native from 'better-sqlite3';" : "import {createRequire} from 'node:module'; const local = createRequire(import.meta.url);"}
    ${earlyRequire ? "local('better-sqlite3');" : ""}
    ${earlyBuiltin ? "local('node:path');" : ""}
    export function createV0Runtime() {
      const schema = ${staticNative ? "native" : "local('better-sqlite3')"};
      ${realDatabase ? "const db = new schema(':memory:'); db.loadExtension(local('sqlite-vec').getLoadablePath()); db.exec('PRAGMA user_version=14; CREATE VIRTUAL TABLE vectors USING vec0(embedding float[4]);');" : ""}
      return { options: {globalDb:{pragma:()=>${realDatabase ? "db.pragma('user_version',{simple:true})" : "schema"}},config:{peers:[{machineId:'${PEER}'}]}},
        sync:{ async sync(){return [{code:0,value:{batchId:'b',stream:'s',through:1,sha256:'a'.repeat(64),applyMs:0}}]}, async drain(){} }, async close(){${realDatabase ? "db.close();" : ""}} };
    }\n`);
  git(source, "init", "-q"); git(source, "add", ".");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const revision = git(source, "rev-parse", "HEAD");
  const paths = nativeClosureRelPaths(process.platform, process.arch);
  for (const path of paths) {
    const file = join(tree, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, path === "node_modules/better-sqlite3/lib/index.js" ? nativeBody : path.endsWith("/package.json") ? "{}" : "", { mode: 0o600 });
  }
  const nodePath = realpathSync(process.execPath), nodeSha256 = sha(readFileSync(nodePath));
  const native = { tree, files: hashNativeClosure(tree, paths) };
  const node = { sha256: nodeSha256, version: process.versions.node, abi: process.versions.modules, platform: process.platform, arch: process.arch };
  const installedBuilds = [{ machine: MACHINE, core: "fixture-core", tree: "a".repeat(64), handler: "b".repeat(64), node },
    { machine: PEER, core: "peer-core", tree: "c".repeat(64), handler: "d".repeat(64), node }];
  return { dir, source, root, out, revision, native, nodePath, nodeSha256, installedBuilds };
}
async function built(f: ReturnType<typeof fixture>) {
  await buildV14Helper(f.source, f.out, f.revision);
  // The generated module's loader is the behavior being tested.
  return import(pathToFileURL(f.out).href);
}
function options(f: ReturnType<typeof fixture>) {
  return { machine: MACHINE, nodePath: f.nodePath, nodeSha256: f.nodeSha256, native: f.native, installedBuilds: f.installedBuilds };
}

it("uses the approved tree even when a competing package exists beside the helper", async () => {
  const f = fixture();
  const competing = join(f.dir, "node_modules/better-sqlite3/index.js"), marker = join(f.dir, "unapproved-loaded");
  mkdirSync(dirname(competing), { recursive: true, mode: 0o700 });
  writeFileSync(competing, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad'); module.exports = 15;`);
  const entry = await built(f);
  const helper = entry.loadV14Helper(options(f));
  const rows = await helper.runV14Sync(f.root, [PEER], join(f.root, "outcome.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 0 })]);
  expect(existsSync(marker)).toBe(false);
});

it("ignores NODE_PATH when resolving the native package in a fresh process", async () => {
  const f = fixture(), marker = join(f.dir, "node-path-loaded"), evil = join(f.dir, "foreign/better-sqlite3/index.js");
  mkdirSync(dirname(evil), { recursive: true, mode: 0o700 });
  writeFileSync(evil, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad'); module.exports = 15;`);
  await buildV14Helper(f.source, f.out, f.revision);
  const script = `const h=await import(${JSON.stringify(pathToFileURL(f.out).href)}); const x=h.loadV14Helper(${JSON.stringify(options(f))}); await x.runV14Sync(${JSON.stringify(f.root)},[${JSON.stringify(PEER)}],${JSON.stringify(join(f.root, "node-path.json"))});`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, NODE_PATH: join(f.dir, "foreign") } });
  expect(child.status, child.stderr).toBe(0);
  expect(existsSync(marker)).toBe(false);
});

it("loads the installed SQLite addon and vector extension through the approved tree", async () => {
  const f = fixture("", false, false, true), paths = nativeClosureRelPaths(process.platform, process.arch);
  for (const path of paths) copyFileSync(join(process.cwd(), path), join(f.native.tree, path));
  f.native.files = hashNativeClosure(f.native.tree, paths);
  await buildV14Helper(f.source, f.out, f.revision);
  const script = `const h=await import(${JSON.stringify(pathToFileURL(f.out).href)}); const x=h.loadV14Helper(${JSON.stringify(options(f))}); await x.runV14Sync(${JSON.stringify(f.root)},[${JSON.stringify(PEER)}],${JSON.stringify(join(f.root, "native.json"))});`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, NODE_PATH: "" } });
  expect(child.status, child.stderr).toBe(0);
});

it("rejects a native require during module initialization", async () => {
  const f = fixture("globalThis.__v14EarlyNativeExecuted = true; module.exports = 14;", false, true);
  await buildV14Helper(f.source, f.out, f.revision);
  // Import is the behavior under test: qualification has not happened yet.
  await expect(import(pathToFileURL(f.out).href)).rejects.toThrow("v14-native-not-configured");
  expect((globalThis as Record<string, unknown>).__v14EarlyNativeExecuted).toBeUndefined();
});

it("binds the pinned process shim without an early require", async () => {
  const f = fixture("module.exports = 14;", false, false, false, false, true), entry = await built(f);
  const helper = entry.loadV14Helper(options(f));
  const rows = await helper.runV14Sync(f.root, [PEER], join(f.root, "process-shim.json"));
  expect(rows).toEqual([expect.objectContaining({ machine: PEER, code: 0 })]);
});

it("refuses an unexpected SQLite process shim", async () => {
  const f = fixture("", false, false, false, false, true, true);
  await expect(buildV14Helper(f.source, f.out, f.revision)).rejects.toThrow("v14-sqlite-shim-changed");
  expect(existsSync(f.out)).toBe(false);
});

it("rejects even a built-in require before policy verification", async () => {
  const f = fixture("", false, false, false, true);
  await buildV14Helper(f.source, f.out, f.revision);
  // Import is the behavior under test: qualification has not happened yet.
  await expect(import(pathToFileURL(f.out).href)).rejects.toThrow("v14-native-not-configured");
});

it("holds on a changed native file before requiring it", async () => {
  const marker = "globalThis.__v14UnapprovedNativeExecuted = true; module.exports = 14;";
  const f = fixture(marker), entry = await built(f), helper = entry.loadV14Helper(options(f));
  writeFileSync(join(f.native.tree, "node_modules/better-sqlite3/lib/index.js"), marker + " // swapped");
  await expect(helper.runV14Sync(f.root, [PEER], join(f.root, "outcome.json"))).rejects.toThrow("native-closure-mismatch");
  expect((globalThis as Record<string, unknown>).__v14UnapprovedNativeExecuted).toBeUndefined();
});

it("holds when the native policy section or node pin is missing", async () => {
  const f = fixture(), entry = await built(f);
  expect(() => entry.loadV14Helper({ ...options(f), native: undefined })).toThrow();
  expect(() => entry.loadV14Helper({ ...options(f), native: { ...f.native, files: f.native.files.slice(1) } })).toThrow("native-policy-invalid");
  expect(() => entry.loadV14Helper({ ...options(f), nodeSha256: "0".repeat(64) })).toThrow("node-pin-mismatch");
  expect(typeof entry.loadV14Helper(options(f)).runV14Sync).toBe("function");
});

it("does not publish an artifact with a static native import", async () => {
  const f = fixture("module.exports = 14;", true);
  await expect(buildV14Helper(f.source, f.out, f.revision)).rejects.toThrow("v14-static-native-import");
  expect(existsSync(f.out)).toBe(false);
});

it("rejects a node pin belonging to a different machine", async () => {
  const f = fixture(), entry = await built(f);
  expect(() => entry.loadV14Helper({ ...options(f), machine: OTHER_MACHINE })).toThrow("fleet-pins-required");
});

it("rejects a pre-existing SQLite selection", async () => {
  const f = fixture(), entry = await built(f), key = Symbol.for("spider.sqlite-native-unmanaged.v1");
  expect(Object.hasOwn(process, key)).toBe(false);
  Object.defineProperty(process, key, { value: Object.freeze({ abi: process.versions.modules }), configurable: true });
  try { expect(() => entry.loadV14Helper(options(f))).toThrow("v14-native-already-selected"); }
  finally { delete (process as unknown as Record<symbol, unknown>)[key]; }
});

it("rejects a native file that was cached before policy verification", async () => {
  const f = fixture(), local = createRequire(f.out), path = join(f.native.tree, "node_modules/better-sqlite3/lib/index.js");
  local(path);
  try {
    const entry = await built(f);
    expect(() => entry.loadV14Helper(options(f))).toThrow("v14-native-already-selected");
  } finally { delete local.cache[path]; }
});

it("rejects an unapproved transitive module even inside the installed tree", async () => {
  const f = fixture("module.exports = require('extra-package');\n");
  const extra = join(f.native.tree, "node_modules/extra-package/index.js"), marker = join(f.dir, "extra-loaded");
  mkdirSync(dirname(extra), { recursive: true, mode: 0o700 });
  writeFileSync(extra, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad'); module.exports = 14;`);
  const entry = await built(f), helper = entry.loadV14Helper(options(f));
  await expect(helper.runV14Sync(f.root, [PEER], join(f.root, "outcome.json"))).rejects.toThrow("v14-dependency-escape");
  expect(existsSync(marker)).toBe(false);
});

it('rejects an unsafe Node ancestor in both the parent and the bundled neutral loader',async()=>{
  const f=fixture(),entry=await built(f),nodeParent=dirname(dirname(f.nodePath));
  const grant={file:f.out,sha256:sha(readFileSync(f.out)),options:options(f)};
  const stat=nodeFs.lstatSync;
  const probe=vi.spyOn(nodeFs,'lstatSync').mockImplementation(((path:nodeFs.PathLike,opts?:nodeFs.StatOptions)=>{
    const row=stat(path,opts);
    if(path===nodeParent && row){
      if(typeof row.mode==='bigint')row.mode|=0o020n;
      else row.mode|=0o020;
    }
    return row;
  }) as typeof nodeFs.lstatSync);
  syncBuiltinESMExports();
  try{
    expect.soft(()=>checkPinnedHandler(grant,join(f.root,'journal.db'))).toThrow('sync-helper-node');
    expect(()=>entry.loadV14Helper(options(f))).toThrow('node-pin-mismatch');
  }finally{probe.mockRestore();syncBuiltinESMExports();}
},30000);
