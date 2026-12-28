import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createServer, type Socket } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import type { Journal, Peer, Transport } from "../contracts";
import { DEFAULT_LIMITS } from "../contracts";
import { BOOTSTRAP_SCRIPT } from "../bootstrap-script";
import { main as roamMain } from "../cli";
import { copyPiAuth } from "../auth";
import { beginRelease, beginShortWrite, endShortWrite } from "../release-receipt";
import { installBoxEnrollment } from "../enrollment";
import { HerdrError, selectedSocket } from "../../../herdr/src/client/parse";
import { RELEASE_ENTRIES, releaseRequestDigest } from "../release-request";
import { inspectDestinationSettings, selectedSettingsDigests } from "../selected-files";
// @ts-expect-error The release shim is an executable JavaScript build helper.
import { extensionShim } from "../../../../scripts/extension-shim.mjs";
import { startTestBroker, stopTestBroker } from "@spider/intercom/test-support";
import * as adapterModule from "../provision-adapter";
import { UnsupportedProvisioningNodeError } from "../provision-remote-script";
import { stageSqliteDependencies } from "../../../db-core/src/__tests__/fixtures/sqlite-test-package";
import { switchPackage } from "../deploy-min-site";
import manifest from "../../../../package.json";

const roots: string[] = [];
type Factory = (input: unknown) => {
  enroll(peer: Peer, hubMachineId: string, coreUnit: string): Promise<void>;
  setEnabled(peer: Peer, hubMachineId: string, enabled: boolean): Promise<void>;
  installRelease(peer: Peer, input: { bytes: Buffer; sha256: string; npmPrefix: string; globalRoot: string; pi: string; intercom: "spider-owned"; allowRunningPi?: true; reportPiUsage?: (usage: { running: number; skipped: number; roamingEnabled: boolean }) => void }): Promise<{ pi: string; cli: string; supervisor: string }>;
  installFiles(peer: Peer, files: readonly { path: string; bytes: Buffer; mode: 0o600 | 0o700 }[], expectedSettingsFingerprint?: string): Promise<void>;
  installCredentialFiles(peer: Peer, files: readonly { path: string; bytes: Buffer; mode: 0o600 | 0o700 }[], providers: readonly string[], expectedSettingsFingerprint?: string): Promise<void>;
  auth(peer: Peer, operationId: string): import("../auth").AuthPorts;
  switchover(peer: Peer, operationId: string): Promise<{ status: string }>;
  verifyPeer(): Promise<import("../provision-contracts").ProvisionVerification>;
  cleanupSecrets(peer: Peer): Promise<void>;
  permissionTightening(peer: Peer): Promise<number>;
};
const create = (adapterModule as { createHcProvisionAdapter?: Factory }).createHcProvisionAdapter;
const remoteProgram = adapterModule.getProvisionRemoteScript();

const fixtureMarker = "SPIDER_BUILD_ID=abcdef1@2026-01-01T00:00:00.000Z v1.2.3";
const fixtureBundle = `// ${fixtureMarker}\nfixture\n`;
const fixtureManifest = { name: "@guru-irl/spider", version: "0.1.0", dependencies: { "better-sqlite3": "*", "sqlite-vec": "*", fastembed: "*", turndown: "*" } };
const fixtureDependencies = `{
  const files = ['better-sqlite3/index.js', 'better-sqlite3/build/Release/better_sqlite3.node', 'sqlite-vec/index.js', 'fastembed/index.js', 'turndown/index.js',
    'sqlite-vec-' + process.platform + '-' + process.arch + '/vec0.' + (process.platform === 'darwin' ? 'dylib' : 'so')];
  for (const file of files) { const target = path.join(prefix, 'node_modules', file); fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700}); fs.writeFileSync(target, 'fixture'); }
  fs.mkdirSync(path.join(prefix, 'node_modules/transitive'), {recursive:true, mode:0o700});
  for (const name of ['better-sqlite3', 'sqlite-vec', 'fastembed', 'turndown', 'transitive']) fs.writeFileSync(path.join(prefix, 'node_modules', name, 'package.json'), JSON.stringify({name,version:'1.0.0',...(name === 'fastembed' ? {dependencies:{transitive:'*'},optionalDependencies:{'optional-missing':'*'}} : {})}));
  fs.writeFileSync(path.join(prefix, 'node_modules/transitive/index.js'), 'fixture');
  fs.writeFileSync(path.join(prefix, 'node_modules/better-sqlite3/index.js'), "require('./required.js');module.exports=class {prepare(){return {get(){return {value:1}}}}loadExtension(){}exec(){}close(){}};");
  fs.writeFileSync(path.join(prefix, 'node_modules/better-sqlite3/required.js'), 'module.exports=true;');
  fs.writeFileSync(path.join(prefix, 'node_modules/sqlite-vec/index.js'), "exports.getLoadablePath=()=>require.resolve('sqlite-vec-' + process.platform + '-' + process.arch + '/vec0.' + (process.platform === 'darwin' ? 'dylib' : 'so'));");
  fs.writeFileSync(path.join(prefix, 'node_modules/@guru-irl/spider/package.json'), ${JSON.stringify(JSON.stringify(fixtureManifest))});
  fs.writeFileSync(path.join(prefix, 'node_modules/@guru-irl/spider/README.md'), 'fixture');
  fs.writeFileSync(path.join(prefix, 'node_modules/.package-lock.json'), '{}');
}`;

function releaseArchive(root: string, bundle = fixtureBundle, realScripts = false): Buffer {
  const source = mkdtempSync(join(root, "archive-")), file = join(source, "package/dist/extension.js");
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bundle);
  for (const relative of [...RELEASE_ENTRIES.filter(entry => entry !== "dist/extension.js"), "README.md", "package.json"]) {
    const path = join(source, "package", relative); mkdirSync(dirname(path), { recursive: true });
    const real = realScripts && ["scripts/intercom-switchover.mjs", "scripts/extension-shim.mjs"].includes(relative);
    writeFileSync(path, real ? readFileSync(join(process.cwd(), relative)) : relative === "package.json" ? JSON.stringify(fixtureManifest) : "fixture");
  }
  const result = spawnSync("/usr/bin/tar", ["-czf", "-", "-C", source, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (result.status !== 0) throw new Error(`cannot create test archive: ${result.stderr}`);
  return result.stdout;
}

function fixture({ short = false, chunkBytes = DEFAULT_LIMITS.chunkBytes, spawnCore = false, realScripts = false, prefixName = "prefix" }: {
  short?: boolean; chunkBytes?: number; spawnCore?: boolean; realScripts?: boolean; prefixName?: string;
} = {}) {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, short ? "pa-" : "provision-adapter-")); roots.push(root);
  const home = join(root, "home"), globalRoot = join(home, "global"), agentDir = join(home, "agent"), npmPrefix = join(home, prefixName), unitDir = join(home, "units"), bin = join(home, "bin");
  for (const dir of [home, globalRoot, agentDir, npmPrefix, unitDir, bin]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  symlinkSync("/usr/bin/nice", join(bin, "nice"));
  const npmRequire = createRequire(realpathSync(join(dirname(process.execPath), "npm")));
  mkdirSync(join(bin, "node_modules"), { mode: 0o700 });
  symlinkSync(dirname(npmRequire.resolve("tar/package.json")), join(bin, "node_modules/tar"));
  symlinkSync("/usr/bin/tar", join(bin, "tar"));
  mkdirSync(join(globalRoot, "roam"), { mode: 0o700 });
  writeFileSync(join(globalRoot, "roam", "machine.json"), JSON.stringify({ version: 1, machineId: "11111111-1111-4111-8111-111111111111", label: "box-1.fixture.invalid" }), { mode: 0o600 });
  const releaseBytes = releaseArchive(root, fixtureBundle, realScripts), releaseSha = createHash("sha256").update(releaseBytes).digest("hex");
  const installPrefix = join(npmPrefix, "spider-releases", releaseSha), releaseRoot = join(installPrefix, "node_modules", "@guru-irl", "spider");
  const peer: Peer = { machineId: "11111111-1111-4111-8111-111111111111", alias: "box-1.fixture.invalid", node: join(bin, "node"), pi: join(npmPrefix, "bin", "pi"),
    cli: join(releaseRoot, "dist", "roam", "cli.mjs"), core: join(bin, "hc"), globalRoot };
  const destination = { home, agentDir, npmPrefix, supervisor: join(releaseRoot, "dist", "roam", "supervisor.mjs") };
  const calls = join(root, "systemctl-calls"), writes: { path: string; bytes: Buffer }[] = [], requests: { action: string; argv: string[] }[] = [], launches: string[] = [];
  const launchIO: { stdout: string; stderr: string }[] = [];
  const launchState = { loseReply: false, dropBefore: 0, terminalOnly: false, prelude: "", workerPrelude: "" }, terminalFile = join(root, "release-terminals.json"), coreLists = join(root, "core-lists");
  // The executable and in-process core must return the same terminal evidence.
  const coreListReply = `function coreListReply(fs, args) {
  const file = ${JSON.stringify(terminalFile)};
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {terminals:[]};
  const filters = args.flatMap((arg, index) => arg === '--label' ? [args[index + 1]] : []);
  fs.appendFileSync(${JSON.stringify(coreLists)}, JSON.stringify(args) + '\\n');
  if (data.probeFailure && !filters.includes('spider.operation=op-1')) {
    if (data.probeFailure === 'exit') return {status:1, stdout:'', stderr:''};
    return {status:0, stdout:(data.probeFailure === 'json' ? 'invalid' : JSON.stringify({terminals:null})) + '\\n', stderr:''};
  }
  const matches = (item, filter) => {
    const split = filter.indexOf('=');
    return split > 0 && item.labels?.[filter.slice(0, split)] === filter.slice(split + 1);
  };
  const terminals = data.terminals.filter(item => data.filterMode === 'ignore' ||
    (data.filterMode === 'or' ? filters.some(filter => matches(item, filter)) : filters.every(filter => matches(item, filter)))).map(item => ({
    address:'box-1.fixture.invalid/t1', agent:'', cwd:'', state:item.state, turn:0,
    ...(item.state === 'finished' ? {exit_code:0, reason:'exit'} : {}),
    ...(Object.hasOwn(item, 'returnedLabels') ? {labels:item.returnedLabels} : {}),
  }));
  return {status:0, stdout:JSON.stringify({terminals}) + '\\n', stderr:''};
}`;
  const fakeCore = `#!${process.execPath}\nimport fs from 'node:fs';
${coreListReply}
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(root, "core-spawns"))}, JSON.stringify(args) + '\\n');
if (args[0] === 'server') console.log(JSON.stringify({core:{id:'fixture-core'},pid:4321,version:'0.1.16'}));
else {
  const reply = coreListReply(fs, args);
  process.stdout.write(reply.stdout); process.stderr.write(reply.stderr); process.exitCode = reply.status;
}\n`;
  const fakeCoreScript = join(bin, "hc-terminal.mjs");
  writeFileSync(fakeCoreScript, fakeCore, { mode: 0o700 });
  const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const fakeCoreLauncher = `#!/bin/sh
if [ "$1" = server ]; then
  printf '%s\\n' '{"core":{"id":"fixture-core"},"pid":4321,"version":"0.1.16"}'
else
  exec ${shellQuote(process.execPath)} ${shellQuote(fakeCoreScript)} "$@"
fi
`;
  writeFileSync(join(bin, "hc"), fakeCoreLauncher, { mode: 0o700 });
  writeFileSync(join(bin, "systemctl"), `#!${process.execPath}\nimport fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2))+'\\n');\n`, { mode: 0o700 });
  const transport: Transport = {
    async resolve(value) { return value; }, async bootstrapProbe() { throw new Error("unexpected probe"); },
    async exec() { throw new Error("unexpected exec"); }, async run() { throw new Error("unexpected run"); }, async read() { throw new Error("unexpected read"); },
    async write(_peer, path, bytes) {
      if (!path.startsWith(join(globalRoot, "roam", "provision") + "/")) throw new Error("outside fixture staging");
      writes.push({ path, bytes: Buffer.from(bytes) }); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, bytes);
    },
  };
  // Spawn the real launcher only when requested or when its binary changes.
  const corePrelude = spawnCore ? "" : `import paCp from 'node:child_process'; import paFs from 'node:fs'; import {syncBuiltinESMExports as paSync} from 'node:module';
${coreListReply}
{ const original = paCp.spawnSync; paCp.spawnSync = function(file, args, options) {
  const fixtureCore = file === ${JSON.stringify(peer.core)} &&
    paFs.existsSync(file) && paFs.readFileSync(file, 'utf8') === ${JSON.stringify(fakeCoreLauncher)};
  if (fixtureCore && args[0] === 'server') return {status:0, stdout:JSON.stringify({core:{id:'fixture-core'},pid:4321,version:'0.1.16'}), stderr:''};
  if (fixtureCore && args[0] === 'ls') return coreListReply(paFs, args);
  return original.apply(this, arguments);
}; paSync(); }
`;
  const remote = {
    transport,
    async claimIdentity() { throw new Error("unexpected identity bootstrap"); },
    async executeProvision(_peer: Peer, request: Record<string, unknown>) {
      const argv = ["--input-type=module", "-e", corePrelude + launchState.prelude + remoteProgram!];
      requests.push({ action: String(request.action), argv });
      const child = spawnSync(process.execPath, argv, { input: JSON.stringify({ ...request, core: peer.core, coreId: "fixture-core" }), encoding: "utf8",
        timeout: request.action === "verify" ? 4900 : 4000,
        env: { ...process.env, HOME: home, PATH: bin, SPIDER_GLOBAL_ROOT: globalRoot } });
      if (child.status !== 0) throw new Error("fixture remote program failed");
      const reply = JSON.parse(child.stdout) as { error?: string; operationId?: string; path?: string; recursive?: true; value?: unknown; details?: unknown; cause?: unknown };
      if (reply.error) throw Object.assign(new Error("remote request failed"), { code: reply.error,
        ...(reply.details ? { details: reply.details } : {}),
        ...(reply.cause ? { details: { cause: reply.cause } } : {}),
        ...(reply.operationId ? { details: { blockingOperationId: reply.operationId } } : {}),
        ...(reply.path ? { details: { path: reply.path, ...(reply.recursive ? { recursive: true } : {}) } } : {}) });
      return reply.value;
    },
    async launchRelease(_peer: Peer, _operationId: string, requestFile: string) {
      launches.push(requestFile);
      if (launchState.dropBefore > 0) { launchState.dropBefore--; throw Object.assign(new Error("reply lost"), { code: "cli-timeout" }); }
      if (launchState.terminalOnly) {
        writeFileSync(terminalFile, JSON.stringify({ terminals: [{ state: "live", labels: { "spider.operation": "op-1", "spider.machine": peer.machineId } }] }));
        throw Object.assign(new Error("reply lost"), { code: "cli-timeout" });
      }
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", corePrelude + launchState.workerPrelude + remoteProgram!, requestFile], {
        encoding: "utf8", timeout: 4000, env: { ...process.env, HOME: home, PATH: bin, SPIDER_GLOBAL_ROOT: globalRoot },
      });
      launchIO.push({ stdout: child.stdout, stderr: child.stderr });
      if (child.status !== 0) {
        // A terminated worker might already have written a receipt. Report the
        // same failure class as the transport so the adapter reconciles it.
        const errorCode = (child.error as NodeJS.ErrnoException | undefined)?.code;
        const code = errorCode === "ETIMEDOUT" ? "cli-timeout" : errorCode === "ENOBUFS" ? "reply-too-large"
          : child.status === null && !child.signal ? "spawn-error" : "cli-exit";
        throw new HerdrError(code, "Fixture background launch failed", { exitCode: child.status, signal: child.signal, errorCode });
      }
      if (launchState.loseReply) { launchState.loseReply = false; throw Object.assign(new Error("reply lost"), { code: "cli-timeout" }); }
      return { terminal: "box-1.fixture.invalid/t1" };
    },
  };
  const options = { peer, operationId: "op-1", destination, limits: { ...DEFAULT_LIMITS, chunkBytes }, transport: remote,
    piProviders: ["github-copilot"] };
  const input = { bytes: releaseBytes, sha256: releaseSha, npmPrefix, globalRoot, pi: "1.2.0" as const, intercom: "spider-owned" as const };
  return { root, home, globalRoot, agentDir, npmPrefix, unitDir, bin, releaseRoot, peer, destination, calls, writes, requests, launches, launchIO, launchState, terminalFile, coreLists, remote, options, input };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function publishExecutable(file: string, contents: string): void {
  const next = file + ".next";
  writeFileSync(next, contents, { mode: 0o700, flag: "wx" });
  renameSync(next, file);
}

function releaseNpm(f: ReturnType<typeof fixture>, requireCpu = false, output?: { stage: "global" | "release"; file: string; fail: boolean }, piVersion = "1.2.0") {
  const log = join(f.root, "npm-calls");
  const npm = `#!${process.execPath}\nimport fs from 'node:fs'; import path from 'node:path';\nconst a=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:a,root:process.env.SPIDER_GLOBAL_ROOT,cuda:process.env.npm_config_onnxruntime_node_install_cuda,color:process.env.npm_config_color,loglevel:process.env.npm_config_loglevel})+'\\n');\nif(${requireCpu} && process.env.npm_config_onnxruntime_node_install_cuda!=='skip') process.exit(1);\nconst output=${JSON.stringify(output ?? null)};\nif(output && a.includes('--global')===(output.stage==='global')){process.stdout.write('npm-stdout-fixture\\n');process.stderr.write(fs.readFileSync(output.file));if(output.fail) process.exitCode=1;}\nconst prefix=a[a.indexOf('--prefix')+1];\nif(a.includes('--global')){const dir=path.join(prefix,'bin');fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(path.join(dir,'pi'),${JSON.stringify(`#!${process.execPath}\nimport fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(join(f.root, "pi-release-calls"))},JSON.stringify(process.argv.slice(2))+'\\n'); console.log(${JSON.stringify(piVersion)});\n`)},{mode:0o700});}\nelse {const p=path.join(prefix,'node_modules','@guru-irl','spider');for(const file of ['dist/extension.js','dist/intercom/broker.mjs','dist/roam/cli.mjs','dist/roam/supervisor.mjs','scripts/intercom-switchover.mjs','scripts/extension-shim.mjs','scripts/package-extension.ts']){const out=path.join(p,file);fs.mkdirSync(path.dirname(out),{recursive:true,mode:0o700});fs.writeFileSync(out,'fixture',{mode:0o600});} const {createRequire: fakeRequire}=await import('node:module');const unpack=fakeRequire(import.meta.url)('tar');const bundleChunks=[];unpack.t({file:a.at(-1),sync:true,onReadEntry(e){e.on('data',part=>bundleChunks.push(part));}},['package/dist/extension.js']);const bundle=Buffer.concat(bundleChunks);fs.writeFileSync(path.join(p,'dist/extension.js'),bundle);fs.writeFileSync(path.join(p,'dist/extension.js.ready'),bundle.toString().split('\\n')[0].replace(/^\\/\\/ /,'')+'\\n');${fixtureDependencies}}\n`;
  publishExecutable(join(f.bin, "npm"), npm);
  return log;
}

it("reuses a release for a new operation without rewriting any files", async () => {
  const f = fixture(), log = releaseNpm(f);
  await create!(f.options).installRelease(f.peer, f.input);
  publishExecutable(f.peer.pi, `#!${process.execPath}\nimport { openSync } from 'node:fs';
if (process.argv[2] === '--version') console.log('1.2.0');
else { openSync(${JSON.stringify(join(f.releaseRoot, "dist/extension.js"))}, 'r'); console.log('ready'); process.stdin.resume(); }\n`);
  const runningPi = spawn(f.peer.pi, [], { cwd: f.releaseRoot, env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir }, stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise<void>(resolve => runningPi.once("close", () => resolve()));
  onTestFinished(async () => { if (runningPi.exitCode === null && runningPi.signalCode === null) runningPi.kill(); await closed; });
  await new Promise<void>((resolve, reject) => {
    runningPi.stdout.once("data", () => resolve()); runningPi.once("error", reject);
    runningPi.once("exit", () => reject(new Error("Pi fixture exited before reuse")));
  });
  const extra = join(f.releaseRoot, ".spider/state.json"); mkdirSync(dirname(extra), { recursive: true, mode: 0o700 }); writeFileSync(extra, "keep");
  const install = join(f.npmPrefix, "spider-releases", f.input.sha256);
  const snapshot = (root: string): Array<[string, number, number, number, number, string | null]> => {
    const info = lstatSync(root), hash = info.isFile() ? createHash("sha256").update(readFileSync(root)).digest("hex") : null;
    return [[root.slice(install.length), info.ino, info.mtimeMs, info.ctimeMs, info.mode, hash], ...(info.isDirectory()
      ? readdirSync(root).sort().flatMap(name => snapshot(join(root, name))) : [])];
  };
  const before = snapshot(install), calls = readFileSync(log, "utf8");
  await expect(create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input))
    .resolves.toMatchObject({ pi: f.peer.pi, cli: f.peer.cli });
  expect(snapshot(install)).toEqual(before);
  expect(runningPi.exitCode).toBeNull();
  expect(readFileSync(log, "utf8")).toBe(calls);
}, 10_000);

it("launches Pi and resolves npm's relative bin link after publishing the release", async () => {
  const f = fixture({ realScripts: true }), log = releaseNpm(f), executable = join(f.bin, "npm");
  const npm = readFileSync(executable, "utf8").replace("const bundleChunks=[];", `
    for (const name of ['intercom-switchover.mjs','extension-shim.mjs'])
      fs.copyFileSync(path.join(${JSON.stringify(process.cwd())},'scripts',name),path.join(p,'scripts',name));
    fs.mkdirSync(path.join(prefix,'node_modules/.bin'),{recursive:true});
    fs.symlinkSync('../@guru-irl/spider/dist/roam/cli.mjs',path.join(prefix,'node_modules/.bin/spider'));
    const bundleChunks=[];`);
  publishExecutable(executable, npm);
  symlinkSync(process.execPath, f.peer.node);
  const adapter = create!(f.options);
  await adapter.installRelease(f.peer, f.input);
  const temporary = JSON.parse(readFileSync(log, "utf8").split("\n")[0]).args[2];
  expect(temporary).not.toBe(join(f.npmPrefix, "spider-releases", f.input.sha256));
  expect(realpathSync(join(f.npmPrefix, "spider-releases", f.input.sha256, "node_modules/.bin/spider"))).toBe(f.peer.cli);
  await expect(adapter.switchover(f.peer, "op-1")).resolves.toMatchObject({ status: "migration-pending" });
  expect(JSON.parse(readFileSync(join(f.globalRoot, "roam/active-release.json"), "utf8"))).toBe(f.releaseRoot);
  const launcher = join(f.home, "bin/pi"), result = spawnSync(launcher, ["--version"], { encoding: "utf8" });
  expect(result.status).toBe(0); expect(result.stdout.trim()).toBe("1.2.0");
  expect(readFileSync(launcher, "utf8")).toContain(f.peer.pi);
  expect(readFileSync(join(f.agentDir, "extensions/spider.ts"), "utf8")).toBe(extensionShim(join(f.releaseRoot, "dist/extension.js")));
}, 10_000);

it("does not publish a release when npm fails and a new operation can retry", async () => {
  const f = fixture(), stderr = join(f.root, "npm-error"), final = join(f.npmPrefix, "spider-releases", f.input.sha256);
  writeFileSync(stderr, "npm ERR! code E404\n");
  releaseNpm(f, false, { stage: "release", file: stderr, fail: true });
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  expect(existsSync(final)).toBe(false);
  releaseNpm(f);
  await expect(create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input))
    .resolves.toMatchObject({ cli: f.peer.cli });
  expect(existsSync(f.peer.cli)).toBe(true);
}, 10_000);

it("leaves an existing final directory in place when npm fails", async () => {
  const f = fixture(), stderr = join(f.root, "npm-error"), final = join(f.npmPrefix, "spider-releases", f.input.sha256);
  mkdirSync(final, { recursive: true, mode: 0o700 }); writeFileSync(join(final, "unfinished"), "keep");
  const before = lstatSync(final); writeFileSync(stderr, "npm ERR! code E404\n");
  releaseNpm(f, false, { stage: "release", file: stderr, fail: true });
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  expect(lstatSync(final).ino).toBe(before.ino);
  expect(readdirSync(final)).toEqual(["unfinished"]);
  expect(readFileSync(join(final, "unfinished"), "utf8")).toBe("keep");
}, 10_000);

it.each(["before", "after"] as const)("retries an interruption %s release publication", async phase => {
  const f = fixture(), log = releaseNpm(f), final = join(f.npmPrefix, "spider-releases", f.input.sha256);
  f.launchState.workerPrelude = `{
    const rename = paFs.renameSync;
    paFs.renameSync = function(from, to) {
      if (to === ${JSON.stringify(final)}) {
        if (${JSON.stringify(phase)} === 'after') rename.apply(this, arguments);
        throw Object.assign(new Error('interrupted'), {code:'EIO'});
      }
      return rename.apply(this, arguments);
    };
    paSync();
  }`;
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-install-failed" });
  expect(existsSync(final)).toBe(phase === "after");
  const calls = readFileSync(log, "utf8").trim().split("\n").length;
  const before = phase === "after" ? lstatSync(join(f.releaseRoot, "dist/extension.js")) : undefined;
  f.launchState.workerPrelude = "";
  await expect(create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input))
    .resolves.toMatchObject({ cli: f.peer.cli });
  if (before) {
    const after = lstatSync(join(f.releaseRoot, "dist/extension.js"));
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(calls + 1);
  }
}, 10_000);

it.each(["prefix", "prefix.tmp-old"])("moves an old incomplete directory in %s aside without deleting its contents", async prefixName => {
  const f = fixture({ prefixName }), final = join(f.npmPrefix, "spider-releases", f.input.sha256);
  mkdirSync(final, { recursive: true, mode: 0o700 });
  writeFileSync(join(final, "unfinished"), "keep this", { mode: 0o600 });
  releaseNpm(f);
  await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  expect(existsSync(join(final, "unfinished"))).toBe(false);
  const retained = readdirSync(dirname(final)).filter(name => name !== f.input.sha256)
    .map(name => join(dirname(final), name, "unfinished")).filter(existsSync);
  expect(retained).toHaveLength(1);
  expect(readFileSync(retained[0], "utf8")).toBe("keep this");
}, 10_000);

it("puts an old incomplete directory back when the new release cannot be published", async () => {
  const f = fixture(), final = join(f.npmPrefix, "spider-releases", f.input.sha256);
  mkdirSync(final, { recursive: true, mode: 0o700 });
  writeFileSync(join(final, "unfinished"), "keep this", { mode: 0o600 });
  releaseNpm(f);
  f.launchState.workerPrelude = `{
    const rename = paFs.renameSync;
    paFs.renameSync = function(from, to) {
      if (to === ${JSON.stringify(final)} && from.includes('.tmp-')) throw Object.assign(new Error('interrupted'), {code:'EIO'});
      return rename.apply(this, arguments);
    };
    paSync();
  }`;
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-install-failed" });
  expect(readFileSync(join(final, "unfinished"), "utf8")).toBe("keep this");
  expect(readdirSync(dirname(final)).filter(name => name.startsWith(f.input.sha256))).toEqual([f.input.sha256]);
}, 10_000);

it("keeps an installed release whose npm record was deleted", async () => {
  const f = fixture(), log = releaseNpm(f);
  await create!(f.options).installRelease(f.peer, f.input);
  rmSync(join(f.npmPrefix, "spider-releases", f.input.sha256, "node_modules/.package-lock.json"));
  const file = join(f.releaseRoot, "dist/extension.js"), before = lstatSync(file), calls = readFileSync(log, "utf8");
  await expect(create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  expect([lstatSync(file).ino, lstatSync(file).mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  expect(readFileSync(log, "utf8")).toBe(calls);
}, 10_000);

it.each(["once", "node", "dependency"] as const)("keeps an installed release when a %s load check fails", async kind => {
  const f = fixture(), log = releaseNpm(f);
  await create!(f.options).installRelease(f.peer, f.input);
  if (kind === "once") {
    const stderr = join(f.root, "npm-error"); writeFileSync(stderr, "npm ERR! code ENOTFOUND\n");
    releaseNpm(f, false, { stage: "release", file: stderr, fail: true });
  }
  const file = join(f.releaseRoot, "dist/extension.js"), before = lstatSync(file), calls = readFileSync(log, "utf8");
  if (kind === "dependency") rmSync(join(f.npmPrefix, "spider-releases", f.input.sha256, "node_modules/transitive"), { recursive: true });
  else f.launchState.workerPrelude = `{ let n=0; const spawn = paCp.spawnSync; paCp.spawnSync = function(file, args, ...rest) {
    if (args?.includes('--input-type=module') && (${JSON.stringify(kind)} === 'once' ? ++n === 2 : String(args.at(-1)).includes('/spider-releases/') && !String(args.at(-1)).includes('.tmp-'))) return {status:1, signal:null};
    return spawn.call(this, file, args, ...rest); }; paSync(); }`;
  await expect(create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  const after = lstatSync(file);
  expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  expect(readFileSync(log, "utf8")).toBe(calls);
}, 10_000);

it("installs on a new box when sqlite-vec cannot load", async () => {
  const f = fixture(), executable = join(f.bin, "npm"); releaseNpm(f);
  publishExecutable(executable, readFileSync(executable, "utf8").replace("exports.getLoadablePath=()=>", "exports.getLoadablePath=()=>{throw new Error('incompatible')};exports.x=()=>"));
  await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  expect(existsSync(f.peer.cli)).toBe(true);
}, 10_000);

it("cleans a killed install and isolates its surviving npm child", async () => {
  const f = fixture({ spawnCore: true }), executable = join(f.bin, "npm"), releases = join(f.npmPrefix, "spider-releases");
  let socket!: Socket, connected!: (socket: Socket) => void;
  const connection = new Promise<Socket>(resolve => { connected = resolve; });
  const server = createServer(client => { socket = client; connected(client); });
  onTestFinished(() => { socket?.destroy(); if (server.listening) server.close(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing fixture listener");
  releaseNpm(f);
  publishExecutable(executable, readFileSync(executable, "utf8").replace("const prefix=a[a.indexOf('--prefix')+1];", `
    const prefix=a[a.indexOf('--prefix')+1];
    if (!a.includes('--global')) {
      fs.writeFileSync(path.join(prefix,'partial'),'partial'); process.kill(process.ppid,'SIGKILL');
      await new Promise((resolve,reject) => import('node:net').then(net => {
        const socket=net.connect(${address.port},'127.0.0.1'); socket.on('error',reject); socket.on('end',()=>reject(new Error('fixture closed')));
        socket.on('data',()=>{fs.mkdirSync(prefix,{recursive:true});fs.writeFileSync(path.join(prefix,'late'),'late');socket.end('done');resolve();});
      })); process.exit(0);
    }`));
  f.remote.launchRelease = async (_peer, _operationId, requestFile) => await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", remoteProgram!, requestFile], {
      env: { ...process.env, HOME: f.home, PATH: f.bin, SPIDER_GLOBAL_ROOT: f.globalRoot }, stdio: "ignore",
    });
    onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    child.on("error", reject); child.on("exit", code => code === 0 ? resolve({ terminal: "fixture" }) : reject(new HerdrError("consent-required", "Worker stopped")));
  });
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "consent-required" });
  socket = await connection;
  const stale = readdirSync(releases).filter(name => name.startsWith(f.input.sha256 + ".tmp-"));
  expect(stale).toHaveLength(1); expect(existsSync(join(releases, f.input.sha256))).toBe(false);
  releaseNpm(f);
  await create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input);
  expect(existsSync(join(releases, stale[0]))).toBe(false);
  const file = join(f.releaseRoot, "dist/extension.js"), before = lstatSync(file);
  const done = new Promise<void>(resolve => socket.once("data", () => resolve())); socket.write("go"); await done;
  expect([lstatSync(file).ino, lstatSync(file).mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  const late = readdirSync(releases).find(name => name.startsWith(f.input.sha256 + ".tmp-"));
  expect(late).toBeDefined(); expect(readFileSync(join(releases, late!, "late"), "utf8")).toBe("late");
  await create!({ ...f.options, operationId: "op-3" }).installRelease(f.peer, f.input);
  expect(existsSync(join(releases, late!))).toBe(false);
  expect(readdirSync(join(releases, ".install")).filter(name => name.endsWith(".lock"))).toEqual([]);
}, 15_000);

it("serializes two installers without replacing the first published release", async () => {
  const f = fixture({ spawnCore: true }), executable = join(f.bin, "npm"), log = releaseNpm(f);
  let socket!: Socket, connected!: () => void, secondStarted!: () => void;
  const connection = new Promise<void>(resolve => { connected = resolve; });
  const second = new Promise<void>(resolve => { secondStarted = resolve; });
  const server = createServer(client => { if (!socket) { socket = client; connected(); } else client.end("go"); });
  onTestFinished(() => { socket?.destroy(); if (server.listening) server.close(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing fixture listener");
  publishExecutable(executable, readFileSync(executable, "utf8").replace("const prefix=a[a.indexOf('--prefix')+1];", `
    const prefix=a[a.indexOf('--prefix')+1];
    if (!a.includes('--global')) await new Promise((resolve,reject) => import('node:net').then(net => {
      const socket=net.connect(${address.port},'127.0.0.1'); socket.on('data',resolve); socket.on('error',reject); socket.on('end',()=>reject(new Error('fixture closed')));
    }));`));
  let count = 0;
  f.remote.launchRelease = async (_peer, _operationId, requestFile) => await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", remoteProgram!, requestFile], {
      env: { ...process.env, HOME: f.home, PATH: f.bin, SPIDER_GLOBAL_ROOT: f.globalRoot }, stdio: "ignore",
    });
    if (++count === 2) child.once("spawn", secondStarted);
    onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    child.on("error", reject); child.on("exit", code => code === 0 ? resolve({ terminal: "fixture" }) : reject(new Error(`worker exited ${code}`)));
  });
  const first = create!(f.options).installRelease(f.peer, f.input);
  await connection;
  const other = create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input);
  await second; socket.end("go");
  await Promise.all([first, other]);
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).args as string[]);
  expect(calls.filter(args => !args.includes("--global"))).toHaveLength(1);
  expect(calls.filter(args => args.includes("--global"))).toHaveLength(1);
  expect(existsSync(f.peer.cli)).toBe(true);
}, 15_000);

it.each(["dist/extension.js", "dist/roam/cli.mjs"])("does not replace a fleet-deployed build with different %s", async relative => {
  const f = fixture(), log = releaseNpm(f);
  await create!(f.options).installRelease(f.peer, f.input);
  const dir = join(f.root, "deploy"), staged = join(dir, "package");
  mkdirSync(dir, { mode: 0o700 }); cpSync(f.releaseRoot, staged, { recursive: true });
  const marker = "SPIDER_BUILD_ID=abcdef2@2026-01-02T00:00:00.000Z v1.2.4", deployed = `// ${marker}\nnew build\n`;
  writeFileSync(join(staged, relative), deployed);
  if (relative === "dist/extension.js") writeFileSync(join(staged, "dist/extension.js.ready"), marker + "\n");
  if (relative === "dist/extension.js") writeFileSync(join(staged, "package.json"), JSON.stringify({ ...fixtureManifest, dependencies: { ...fixtureManifest.dependencies, missing: "*" } }));
  mkdirSync(join(f.agentDir, "extensions"), { mode: 0o700 });
  writeFileSync(join(f.agentDir, "extensions/spider.ts"), "old shim", { mode: 0o600 });
  await switchPackage({ pkg: f.releaseRoot, dir, run: "fixture", agentDir: f.agentDir, root: f.globalRoot,
    trial: true, machine: f.peer.machineId, alias: f.peer.alias, controller: "" }, false);
  const file = join(f.releaseRoot, relative), before = lstatSync(file), calls = readFileSync(log, "utf8");
  await expect(create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input))
    .rejects.toMatchObject({ code: "release-differs" });
  expect([lstatSync(file).ino, lstatSync(file).mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  expect(readFileSync(file, "utf8")).toBe(deployed);
  expect(readFileSync(log, "utf8")).toBe(calls);
}, 10_000);


it("reuses a matching package after fleet deploy", async () => {
  const f = fixture(), log = releaseNpm(f);
  await create!(f.options).installRelease(f.peer, f.input);
  const dir = join(f.root, "deploy"), staged = join(dir, "package");
  mkdirSync(dir, { mode: 0o700 }); cpSync(f.releaseRoot, staged, { recursive: true });
  mkdirSync(join(f.agentDir, "extensions"), { mode: 0o700 });
  writeFileSync(join(f.agentDir, "extensions/spider.ts"), "old shim", { mode: 0o600 });
  await switchPackage({ pkg: f.releaseRoot, dir, run: "fixture", agentDir: f.agentDir, root: f.globalRoot,
    trial: true, machine: f.peer.machineId, alias: f.peer.alias, controller: "" }, false);
  const file = join(f.releaseRoot, "dist/extension.js"), before = lstatSync(file), calls = readFileSync(log, "utf8");
  await expect(create!({ ...f.options, operationId: "op-2" }).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  expect([lstatSync(file).ino, lstatSync(file).mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  expect(readFileSync(log, "utf8")).toBe(calls);
}, 10_000);

it.each([
  { name: "enrollment process", running: 1, enabled: false, override: false, same: false, refused: true },
  { name: "enabled roaming", running: 0, enabled: true, override: false, same: false, refused: true },
  { name: "only another enrollment", running: 0, enabled: false, override: false, same: false, refused: false },
  { name: "explicit override", running: 1, enabled: true, override: true, same: false, refused: false },
  { name: "same version", running: 1, enabled: true, override: false, same: true, refused: false },
])("protects in-place pi changes: $name", async ({ running, enabled, override, same, refused }) => {
  const f = fixture(), oldPi = "#!/bin/sh\necho 1.2.0\n", version = same ? "1.2.0" : "2.3.4";
  const log = releaseNpm(f, false, undefined, version);
  mkdirSync(dirname(f.peer.pi), { mode: 0o700 });
  writeFileSync(f.peer.pi, oldPi, { mode: 0o700 });
  writeFileSync(join(f.globalRoot, "roam/config.json"), JSON.stringify({ enabled, role: "box", machineId: f.peer.machineId,
    hubMachineId: "22222222-2222-4222-8222-222222222222", peers: [], coreUnit: "fixture.service" }), { mode: 0o600 });
  // Substitute a procfs snapshot, without depending on the host's processes or names.
  const scoped = "PI_CODING_AGENT_DIR=" + f.agentDir;
  f.launchState.workerPrelude = `{
    const list = paFs.readdirSync, read = paFs.readFileSync;
    paFs.readdirSync = function(path) { return path === '/proc' ? ['21', '22', '23', '24', '25', '26', 'sys'] : list.apply(this, arguments); };
    paFs.readFileSync = function(path) {
      if (path === '/proc/21/environ') return Buffer.from(${JSON.stringify((running ? scoped : scoped + "-other") + "\0X=1\0")});
      if (path === '/proc/22/environ') return Buffer.from(${JSON.stringify("PI_CODING_AGENT_DIR=/other/agent\0")});
      if (path === '/proc/23/environ') throw Object.assign(new Error('unreadable'), {code:'EACCES'});
      if (path === '/proc/24/environ') throw Object.assign(new Error('gone'), {code:'ENOENT'});
      if (path === '/proc/25/environ') return Buffer.alloc(0);
      if (path === '/proc/26/environ') return Buffer.from(${JSON.stringify(scoped + "\0")});
      if (path === '/proc/26/cmdline') return Buffer.from(${JSON.stringify([f.peer.node,
        join(f.releaseRoot, "dist/intercom/broker.mjs"), ""].join("\0"))});
      return read.apply(this, arguments);
    };
    paSync();
  }`;
  const usage = vi.fn();
  const input = { ...f.input, pi: version, ...(override ? { allowRunningPi: true as const } : {}), reportPiUsage: usage };
  const adapter = create!(f.options);
  const install = adapter.installRelease(f.peer, input);
  if (refused) {
    await expect(install).rejects.toMatchObject({ code: "pi-in-use" });
    expect(readFileSync(f.peer.pi, "utf8")).toBe(oldPi);
    expect(readFileSync(log, "utf8")).not.toContain('"--global"');
    expect(existsSync(f.peer.cli)).toBe(true);
    expect(JSON.parse(readFileSync(join(f.globalRoot, "roam/provision/op-1/release-receipt.json"), "utf8")))
      .toMatchObject({ state: "failed", reason: "pi-in-use" });
    const next = create!({ ...f.options, operationId: "op-2" });
    await next.cleanupSecrets(f.peer);
    await expect(next.installRelease(f.peer, { ...input, allowRunningPi: true })).resolves.toMatchObject({ pi: f.peer.pi });
  } else {
    await expect(install).resolves.toMatchObject({ pi: f.peer.pi });
    expect(readFileSync(log, "utf8").includes('"--global"')).toBe(!same);
  }
  if (same || override) expect(usage).not.toHaveBeenCalled();
  else expect(usage).toHaveBeenCalledExactlyOnceWith({ running, roamingEnabled: enabled, skipped: 3 });
}, 10_000);

it("does not accept an override boolean in a path field of the release request", () => {
  const f = fixture();
  const request = { ...f.peer, operationId: f.options.operationId, home: f.home, npmPrefix: f.npmPrefix,
    supervisor: f.destination.supervisor, sha256: f.input.sha256, piVersion: f.input.pi, pi: true };
  expect(() => releaseRequestDigest(JSON.parse(JSON.stringify(request)))).toThrow("Invalid release arguments");
});

it("fences an override change at the box even after the installer receipt is finished", async () => {
  const f = fixture(); releaseNpm(f);
  const adapter = create!(f.options);
  await expect(adapter.installRelease(f.peer, { ...f.input, allowRunningPi: true })).resolves.toMatchObject({ pi: f.peer.pi });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-arguments-changed" });
  expect(f.launches).toHaveLength(1);
});

it("upgrades an existing global pi without changing its path or reusing its old release receipt", async () => {
  const f = fixture(), log = releaseNpm(f);
  await create!(f.options).installRelease(f.peer, f.input);
  const oldReceipt = join(f.globalRoot, "roam/provision/op-1/release-receipt.json");
  const receipt = readFileSync(oldReceipt, "utf8");
  const script = join(f.npmPrefix, "lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
  mkdirSync(dirname(script), { recursive: true, mode: 0o700 });
  renameSync(f.peer.pi, script);
  symlinkSync(script, f.peer.pi);
  const reportedPi = () => spawnSync(f.peer.pi, ["--version"], { encoding: "utf8" }).stdout.trim();
  expect(reportedPi()).toBe("1.2.0");

  const bytes = releaseArchive(f.root, fixtureBundle + "new release\n"), sha256 = createHash("sha256").update(bytes).digest("hex");
  const cli = join(f.npmPrefix, "spider-releases", sha256, "node_modules/@guru-irl/spider/dist/roam/cli.mjs");
  const supervisor = join(dirname(cli), "supervisor.mjs"), peer = { ...f.peer, cli };
  const next = create!({ ...f.options, peer, operationId: "op-2", destination: { ...f.destination, supervisor } });
  await next.cleanupSecrets(peer);
  releaseNpm(f, false, undefined, "2.3.4");
  const input = { ...f.input, bytes, sha256, pi: "2.3.4" };
  const installed = { pi: peer.pi, cli, supervisor, piChanged: true };
  await expect(next.installRelease(peer, input)).resolves.toEqual(installed);
  await expect(next.installRelease(peer, input)).resolves.toEqual(installed);
  const commands = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).args as string[]);
  expect(commands.filter(args => args.includes("--global")).map(args => args.at(-1))).toEqual([
    "@earendil-works/pi-coding-agent@1.2.0", "@earendil-works/pi-coding-agent@2.3.4",
  ]);
  expect(readFileSync(oldReceipt, "utf8")).toBe(receipt);
  expect(existsSync(f.peer.cli)).toBe(true);
  expect(reportedPi()).toBe("2.3.4");
});

it("preserves a customized pi at the pinned version during provisioning", async () => {
  const pin = manifest.devDependencies["@earendil-works/pi-coding-agent"];
  const f = fixture(), log = releaseNpm(f, false, undefined, pin);
  const script = join(f.npmPrefix, "lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
  mkdirSync(dirname(script), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(f.peer.pi), { mode: 0o700 });
  symlinkSync(script, f.peer.pi);
  const customized = `#!${process.execPath}\n// locally customized\nconsole.log(${JSON.stringify(pin)});\n`;
  writeFileSync(script, customized, { mode: 0o700 });
  const sentinel = join(dirname(script), "customized.js");
  writeFileSync(sentinel, "customized bytes\n");
  const before = readFileSync(sentinel), executableBefore = readFileSync(script);
  writeFileSync(log, "");
  const globalInstalls = () => readFileSync(log, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line).args as string[]).filter(args => args.includes("--global")).length;
  const globalInstallsBefore = globalInstalls();
  expect(globalInstallsBefore).toBe(0);

  await expect(create!(f.options).installRelease(f.peer, { ...f.input, pi: pin })).resolves.toMatchObject({ pi: f.peer.pi });
  expect(globalInstalls()).toBe(globalInstallsBefore);
  expect(readFileSync(script)).toEqual(executableBefore);
  expect(readFileSync(sentinel)).toEqual(before);
}, 10_000);

it("does not replace existing pi if the new Spider release fails to install", async () => {
  const f = fixture(), stderr = join(f.root, "npm-error"), log = releaseNpm(f, false, { stage: "release", file: stderr, fail: true });
  mkdirSync(dirname(f.peer.pi), { mode: 0o700 });
  const oldPi = "#!/bin/sh\necho 1.2.0\n";
  writeFileSync(f.peer.pi, oldPi, { mode: 0o700 });
  writeFileSync(stderr, "npm ERR! code E404\n");
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  expect(readFileSync(f.peer.pi, "utf8")).toBe(oldPi);
  expect(readFileSync(log, "utf8")).not.toContain('"--global"');
});

it("requires the installed pi to report the requested version", async () => {
  const f = fixture(); releaseNpm(f);
  await expect(create!(f.options).installRelease(f.peer, { ...f.input, pi: "2.3.4" })).rejects.toMatchObject({ code: "pi-version-mismatch" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam/provision/op-1/release-receipt.json"), "utf8"));
  expect(receipt).toMatchObject({ state: "failed", reason: "pi-version-mismatch" });
});

it("rejects a non-exact pi version before asking the box to install", async () => {
  const f = fixture();
  await expect(create!(f.options).installRelease(f.peer, { ...f.input, pi: "^2.3.4" })).rejects.toMatchObject({ code: "invalid-release" });
  expect(f.requests).toEqual([]);
});

it.each([undefined, null, 123, ["2.3.4"], "^2.3.4", "2.3.4-rc.1", "2.3.4+build", "02.3.4", "2.3.4\n", "latest"].map(value => [value] as const))(
  "refuses invalid pi release version %j at the destination", async piVersion => {
    const f = fixture();
    const request = { action: "release-observe", operationId: "op-1", machineId: f.peer.machineId, home: f.home,
      globalRoot: f.globalRoot, agentDir: f.agentDir, npmPrefix: f.npmPrefix, node: f.peer.node, pi: f.peer.pi,
      cli: f.peer.cli, supervisor: f.destination.supervisor, maximum: f.options.limits.agentBytes,
      chunkBytes: f.options.limits.chunkBytes, sha256: f.input.sha256, piVersion };
    await expect(f.remote.executeProvision(f.peer, request)).rejects.toMatchObject({ code: "invalid-release" });
  },
);

it.each([false, true])("runs both npm installs at low priority (ionice available: %s)", async hasIonice => {
  const f = fixture(), npmLog = releaseNpm(f), priorityLog = join(f.root, "priority-calls");
  unlinkSync(join(f.bin, "nice"));
  writeFileSync(join(f.bin, "nice"), `#!/bin/sh\nprintf 'nice:%s:%s:%s\\n' "$1" "$2" "$3" >> '${priorityLog}'\nshift 2\nexec "$@"\n`, { mode: 0o700 });
  if (hasIonice) writeFileSync(join(f.bin, "ionice"), `#!/bin/sh\nprintf 'ionice:%s:%s\\n' "$1" "$2" >> '${priorityLog}'\nshift\nexec "$@"\n`, { mode: 0o700 });
  await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ pi: f.peer.pi, cli: f.peer.cli });
  const npm = readFileSync(npmLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const temporary = npm[0].args[2];
  expect(dirname(temporary)).toBe(join(f.npmPrefix, "spider-releases"));
  expect(basename(temporary)).toMatch(new RegExp(`^${f.input.sha256}\\.tmp-[a-f0-9-]{36}$`));
  expect(npm.map(call => call.args)).toEqual([
    ["install", "--prefix", temporary, "--no-audit", "--no-fund", join(f.globalRoot, "roam/provision/op-1/release-release.tgz")],
    ["install", "--global", "--prefix", f.npmPrefix, "--no-audit", "--no-fund", "@earendil-works/pi-coding-agent@1.2.0"],
  ]);
  expect(npm.map(call => [call.root, call.cuda, call.color, call.loglevel])).toEqual(Array(2).fill([f.globalRoot, "skip", "false", "notice"]));
  const executable = join(f.bin, "npm");
  expect(existsSync(priorityLog)).toBe(true);
  expect(readFileSync(priorityLog, "utf8").trim().split("\n")).toEqual(hasIonice
    ? ["nice:-n:19:ionice", `ionice:-c3:${executable}`, "nice:-n:19:ionice", `ionice:-c3:${executable}`]
    : [`nice:-n:19:${executable}`, `nice:-n:19:${executable}`]);
}, 10_000);

function releaseNpmWithDefaultModes(f: ReturnType<typeof fixture>, oldUmask = false) {
  const log = join(f.root, "npm-calls"), mask = join(f.root, "pi-umask");
  const executable = `#!${process.execPath}\nimport fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(mask)},process.umask().toString(8)); console.log('1.2.0');\n`;
  const npm = `#!${process.execPath}\nimport fs from 'node:fs'; import path from 'node:path';
const args=process.argv.slice(2), prefix=args[args.indexOf('--prefix')+1];
if (${oldUmask}) process.umask(0o002);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n');
const write=(file, content, mode=0o666)=>{fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o777});fs.writeFileSync(file,content,{mode});};
if (${oldUmask}) for(let i=0;i<250;i++) write(path.join(prefix,'old-'+i,'file'),'retained');
if(args.includes('--global')) {
  write(path.join(prefix,'lib/node_modules/@earendil-works/pi-coding-agent/cli.js'),${JSON.stringify(executable)},0o777);
  fs.mkdirSync(path.join(prefix,'bin'),{recursive:true,mode:0o777});
  if(fs.existsSync(path.join(prefix,'bin/pi'))) fs.unlinkSync(path.join(prefix,'bin/pi'));
  fs.symlinkSync('../lib/node_modules/@earendil-works/pi-coding-agent/cli.js',path.join(prefix,'bin/pi'));
} else {
  const root=path.join(prefix,'node_modules/@guru-irl/spider');
  write(path.join(root,'package.json'),JSON.stringify({name:'@guru-irl/spider',version:'0.1.0'}));
  for(const name of ['dist/extension.js','dist/extension.js.ready','dist/intercom/broker.mjs','dist/roam/cli.mjs','dist/roam/supervisor.mjs','scripts/intercom-switchover.mjs','scripts/extension-shim.mjs','scripts/package-extension.ts']) write(path.join(root,name),name==='dist/extension.js'?${JSON.stringify(fixtureBundle)}:name==='dist/extension.js.ready'?${JSON.stringify(fixtureMarker + "\n")}: 'fixture');
  ${fixtureDependencies}
}\n`;
  writeFileSync(join(f.bin, "npm"), npm, { mode: 0o700 });
  return log;
}

function installedInventory(f: ReturnType<typeof fixture>) {
  const request = { core: f.peer.core, coreId: "fixture-core", pi: f.peer.pi, cli: f.peer.cli,
    globalRoot: f.globalRoot, agentDir: f.agentDir, checks: [], coreUnit: "fixture.service" };
  const child = spawnSync(process.execPath, ["-e", BOOTSTRAP_SCRIPT], { input: JSON.stringify(request), encoding: "utf8",
    env: { ...process.env, HOME: f.home, PATH: f.bin }, cwd: f.home, timeout: 4000 });
  expect(child.status).toBe(0); expect(child.stderr).toBe("");
  const reply = JSON.parse(child.stdout);
  expect(reply).toHaveProperty("value");
  return reply.value as { pi: string | null; piVersion: string | null; spider: { installed: boolean } };
}

it("installs a non-writable tree under umask 002 that inventory can read", async () => {
  const previous = process.umask(0o002);
  try {
    const f = fixture({ spawnCore: true }); rmSync(f.npmPrefix, { recursive: true }); releaseNpmWithDefaultModes(f);
    writeFileSync(join(f.bin, "systemctl"), `#!${process.execPath}\nconsole.log('Transient=no\\nFragmentPath=\\nMainPID=0');\n`, { mode: 0o700 });
    const adapter = create!(f.options);
    await expect(adapter.installRelease(f.peer, f.input)).resolves.toMatchObject({ pi: f.peer.pi, cli: f.peer.cli });
    const unsafe: string[] = [];
    function walk(path: string) {
      const info = lstatSync(path);
      if (info.isSymbolicLink()) return;
      if ((info.mode & 0o022) !== 0) unsafe.push(path);
      if (info.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    }
    walk(f.npmPrefix);
    expect(unsafe).toEqual([]);
    expect(readFileSync(join(f.root, "pi-umask"), "utf8")).toBe("22");
    expect(lstatSync(f.npmPrefix).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(f.npmPrefix, "spider-releases", f.input.sha256)).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(f.globalRoot, "roam", "provision", "op-1")).mode & 0o777).toBe(0o700);
    expect(installedInventory(f)).toMatchObject({ pi: f.peer.pi, piVersion: "1.2.0", spider: { installed: true } });
    expect(readFileSync(join(f.root, "core-spawns"), "utf8")).toMatch(/\["ls"/);
    const bin = join(f.npmPrefix, "bin"), before = lstatSync(bin).mode & 0o777;
    chmodSync(bin, before | 0o020);
    expect(installedInventory(f)).toMatchObject({ pi: f.peer.pi, piVersion: "1.2.0", spider: { installed: true } });
    expect(lstatSync(bin).mode & 0o777).toBe(before | 0o020);
    chmodSync(bin, before);
    const modules = join(f.npmPrefix, "spider-releases", f.input.sha256, "node_modules"), mode = lstatSync(modules).mode & 0o777;
    chmodSync(modules, mode | 0o020);
    expect(installedInventory(f)).toMatchObject({ pi: f.peer.pi, piVersion: "1.2.0", spider: { installed: true } });
    expect(lstatSync(modules).mode & 0o777).toBe(mode | 0o020);
    chmodSync(modules, mode);
    chmodSync(f.npmPrefix, 0o775);
    expect(installedInventory(f)).toMatchObject({ pi: null, piVersion: null, spider: { installed: false } });
    expect(lstatSync(f.npmPrefix).mode & 0o777).toBe(0o775);
    chmodSync(f.npmPrefix, 0o700);
  } finally { process.umask(previous); }
}, 10_000);

it("tightens hundreds of retained installer entries in one reuse without touching user data", async () => {
  const f = fixture(); rmSync(f.npmPrefix, { recursive: true }); releaseNpmWithDefaultModes(f);
  mkdirSync(join(f.globalRoot, "roam/provision"), { mode: 0o700 });
  writeFileSync(join(f.bin, "systemctl"), `#!${process.execPath}\nconsole.log('Transient=no\\nFragmentPath=\\nMainPID=0');\n`, { mode: 0o700 });
  const adapter = create!(f.options);
  await adapter.installRelease(f.peer, f.input);
  const outside = join(f.home, "user-pi"); mkdirSync(outside, { mode: 0o700 });
  const roots = [f.npmPrefix, join(f.globalRoot, "roam", "provision", "op-1")];
  for (const root of roots) {
    for (let i = 0; i < 250; i++) {
      const dir = join(root, `old-${i}`); mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, "file"), "retained", { mode: 0o600 });
      chmodSync(dir, 0o777); chmodSync(join(dir, "file"), 0o666);
    }
    chmodSync(root, root === f.npmPrefix ? 0o777 : 0o720);
  }
  for (let i = 0; i < 250; i++) {
    const dir = join(dirname(dirname(dirname(f.releaseRoot))), `old-${i}`);
    mkdirSync(dir, { mode: 0o700 }); writeFileSync(join(dir, "file"), "retained", { mode: 0o600 });
    chmodSync(dir, 0o777); chmodSync(join(dir, "file"), 0o666);
  }
  chmodSync(outside, 0o777);
  await expect(adapter.installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  for (const root of roots) for (let i = 0; i < 250; i++) {
    expect(lstatSync(join(root, `old-${i}`)).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(root, `old-${i}`, "file")).mode & 0o777).toBe(0o644);
  }
  expect(lstatSync(outside).mode & 0o777).toBe(0o777);
  const receipt = JSON.parse(readFileSync(join(roots[1], "permission-tightening.json"), "utf8"));
  expect(receipt).toEqual({ version: 1, changed: 1002 });
  for (let i = 0; i < 250; i++) {
    const dir = join(dirname(dirname(dirname(f.releaseRoot))), `old-${i}`);
    expect(lstatSync(dir).mode & 0o777).toBe(0o777);
    expect(lstatSync(join(dir, "file")).mode & 0o777).toBe(0o666);
  }
  writeFileSync(join(roots[1], "permission-tightening.json"), JSON.stringify({ version: 1, changed: 999_999 }), { mode: 0o600 });
  chmodSync(join(f.npmPrefix, "old-0/file"), 0o666);
  chmodSync(join(f.npmPrefix, "old-1/file"), 0o666);
  await adapter.installRelease(f.peer, f.input);
  expect(JSON.parse(readFileSync(join(roots[1], "permission-tightening.json"), "utf8"))).toEqual({ version: 1, changed: 1_000_000 });
  expect(installedInventory(f)).toMatchObject({ pi: f.peer.pi, spider: { installed: true } });
}, 10_000);

it("summarizes real installer permission tightening without exposing paths", async () => {
  const f = fixture(); rmSync(f.npmPrefix, { recursive: true }); releaseNpmWithDefaultModes(f);
  writeFileSync(join(f.bin, "systemctl"), `#!${process.execPath}\nconsole.log('Transient=no\\nFragmentPath=\\nMainPID=0');\n`, { mode: 0o700 });
  const adapter = create!(f.options);
  await expect(Promise.resolve().then(() => adapter.permissionTightening(f.peer))).resolves.toBe(0);
  await adapter.installRelease(f.peer, f.input);
  const privateFile = join(f.npmPrefix, "private-fixture"); writeFileSync(privateFile, "private data", { mode: 0o600 }); chmodSync(privateFile, 0o666);
  await adapter.installRelease(f.peer, f.input);
  expect(lstatSync(privateFile).mode & 0o777).toBe(0o644);
  await expect(adapter.permissionTightening(f.peer)).resolves.toBe(1);
  await expect(adapter.permissionTightening(f.peer)).resolves.toBe(1);
  const receipt = join(f.globalRoot, "roam/provision/op-1/permission-tightening.json");
  const late = join(dirname(receipt), "late-entry"); writeFileSync(late, "late", { mode: 0o600 }); chmodSync(late, 0o666);
  await expect(adapter.permissionTightening(f.peer)).resolves.toBe(2);
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ version: 1, changed: 2 });
  writeFileSync(receipt, JSON.stringify({ version: 1, changed: 1_000_000 }), { mode: 0o600 });
  await expect(adapter.permissionTightening(f.peer)).resolves.toBe(1_000_000);
  writeFileSync(receipt, JSON.stringify({ version: 1, changed: 1_000_001, path: privateFile }), { mode: 0o600 });
  await expect(adapter.permissionTightening(f.peer)).rejects.toMatchObject({ code: "unsafe-staging" });
}, 10_000);

it("installs through a retained 0775 bin and executable inside a private prefix", async () => {
  const f = fixture(), bin = join(f.npmPrefix, "bin"), releases = join(f.npmPrefix, "spider-releases");
  mkdirSync(bin, { mode: 0o700 }); chmodSync(bin, 0o775); mkdirSync(releases, { mode: 0o700 }); chmodSync(releases, 0o775);
  writeFileSync(join(f.bin, "systemctl"), `#!${process.execPath}\nconsole.log('Transient=no\\nFragmentPath=\\nMainPID=0');\n`, { mode: 0o700 });
  writeFileSync(f.peer.pi, "retained", { mode: 0o700 }); chmodSync(f.peer.pi, 0o775);
  releaseNpmWithDefaultModes(f);
  await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ pi: f.peer.pi, cli: f.peer.cli });
  expect(lstatSync(bin).mode & 0o7777).toBe(0o775); expect(lstatSync(releases).mode & 0o7777).toBe(0o775);
  expect(installedInventory(f)).toMatchObject({ pi: f.peer.pi, spider: { installed: true } });
}, 10_000);

it("attaches the failing action and validated cause, not the destination's proposed action", async () => {
  const f = fixture();
  f.remote.executeProvision = async () => { throw Object.assign(new Error("fixture-private"), {
    code: "provision-failed", details: { action: "switchover", cause: { errno: "ENOENT" } },
  }); };
  const { code, details } = await create!(f.options).installRelease(f.peer, f.input).catch(error => error);
  expect(code).toBe("provision-failed");
  expect(details).toEqual({ action: "release-observe", cause: { errno: "ENOENT" } });
});

it.each([
  ["missing directory", { errno: "ENOENT" }],
  ["unreadable identity JSON", { name: "SyntaxError" }],
  ["unknown code", { name: "TypeError" }],
  ["unknown errno", { name: "TypeError" }],
])("emits only a safe cause on the wire for %s", (scenario, cause) => {
  const f = fixture(), marker = "fixture-private-path-or-token";
  const thrownCode = scenario === "unknown errno" ? "EFAKECODE" : marker;
  let globalRoot = f.globalRoot, prelude = "";
  if (scenario === "missing directory") globalRoot = join(f.home, marker);
  else if (scenario === "unreadable identity JSON") writeFileSync(join(globalRoot, "roam", "machine.json"), marker);
  else prelude = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const original = fs.lstatSync; fs.lstatSync = (...args) => {
      if (args[0] === ${JSON.stringify(globalRoot)})
        throw Object.assign(new TypeError(${JSON.stringify(marker)}), { code: ${JSON.stringify(thrownCode)} });
      return original(...args);
    }; syncBuiltinESMExports();\n`;
  const input = JSON.stringify({ action: "release-observe", operationId: "op-1", machineId: f.peer.machineId,
    home: f.home, agentDir: f.agentDir, npmPrefix: f.npmPrefix, globalRoot });
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", prelude + remoteProgram], {
    input, encoding: "utf8", timeout: 4000, env: { ...process.env, HOME: f.home },
  });
  expect(child.status).toBe(0);
  expect(child.stdout + child.stderr).not.toContain(marker);
  expect(JSON.parse(child.stdout)).toEqual({ kind: "provision", version: 1, error: "provision-failed", cause });
});

it("preserves named install failures and exact repair through the adapter", async () => {
  const f = fixture(), details = { path: f.npmPrefix, mode: 0o775, uid: process.getuid!(), problem: "writable-parent" };
  f.remote.executeProvision = async () => { throw Object.assign(new Error("refused"), { code: "unsafe-destination", details }); };
  const caught = await create!(f.options).installRelease(f.peer, f.input).catch(error => error);
  expect(caught).toMatchObject({ code: "unsafe-destination", details });
  expect(caught.message).toContain("mode 0775"); expect(caught.message).toContain(`uid ${process.getuid!()}`);
  expect(caught.message).toContain(`Run chmod go-w '${f.npmPrefix}', then reprovision.`);
});

it("repairs old-umask npm output in both installer trees in one provisioning round", async () => {
  const f = fixture(); rmSync(f.npmPrefix, { recursive: true }); releaseNpmWithDefaultModes(f, true);
  writeFileSync(join(f.bin, "systemctl"), `#!${process.execPath}\nconsole.log('Transient=no\\nFragmentPath=\\nMainPID=0');\n`, { mode: 0o700 });
  const userPi = join(f.home, "user-prefix/lib/node_modules/@earendil-works/pi-coding-agent");
  mkdirSync(userPi, { recursive: true, mode: 0o700 }); chmodSync(userPi, 0o775);
  for (let i = 0; i < 250; i++) { const file = join(userPi, `file-${i}`); writeFileSync(file, "user", { mode: 0o600 }); chmodSync(file, 0o664); }
  await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  for (const root of [f.npmPrefix, join(f.npmPrefix, "spider-releases", f.input.sha256)]) for (let i = 0; i < 250; i++) {
    expect(lstatSync(join(root, `old-${i}`)).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(root, `old-${i}`, "file")).mode & 0o777).toBe(0o644);
  }
  expect(lstatSync(userPi).mode & 0o777).toBe(0o775);
  expect(lstatSync(join(userPi, "file-249")).mode & 0o777).toBe(0o664);
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam/provision/op-1/permission-tightening.json"), "utf8"));
  expect(Object.keys(receipt).sort()).toEqual(["changed", "version"]);
  expect(receipt.changed).toBeGreaterThan(1000); expect(receipt.changed).toBeLessThanOrEqual(1_000_000);
  expect(installedInventory(f)).toMatchObject({ pi: f.peer.pi, spider: { installed: true } });
}, 10_000);

it("does not tighten a complete release inside a private user prefix", async () => {
  const f = fixture(); releaseNpmWithDefaultModes(f);
  const adapter = create!(f.options); await adapter.installRelease(f.peer, f.input);
  const release = join(f.npmPrefix, "spider-releases", f.input.sha256), file = join(f.releaseRoot, "package.json");
  chmodSync(release, 0o775); chmodSync(file, 0o666);
  await expect(adapter.installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  expect(lstatSync(release).mode & 0o777).toBe(0o775); expect(lstatSync(file).mode & 0o777).toBe(0o666);
  expect(lstatSync(f.npmPrefix).mode & 0o777).toBe(0o700);
}, 10_000);

function unprotectInstallParents(prefix: string, target: string): void {
  for (let dir = dirname(target); dir === prefix || dir.startsWith(prefix + "/"); dir = dirname(dir)) chmodSync(dir, 0o755);
}

it("does not claim a replaced prefix from a stale creation receipt", async () => {
  const f = fixture(); rmSync(f.npmPrefix, { recursive: true }); releaseNpmWithDefaultModes(f);
  const adapter = create!(f.options); await adapter.installRelease(f.peer, f.input);
  renameSync(f.npmPrefix, join(f.home, "prior-prefix"));
  const piRoot = join(f.npmPrefix, "lib/node_modules/@earendil-works/pi-coding-agent");
  mkdirSync(piRoot, { recursive: true, mode: 0o700 });
  const file = join(piRoot, "user.js"); writeFileSync(file, "user", { mode: 0o600 }); chmodSync(file, 0o666);
  unprotectInstallParents(f.npmPrefix, file);
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({
    code: "unsafe-destination", details: { path: file, mode: 0o666, uid: process.getuid!(), problem: "writable-parent" } });
  expect(lstatSync(file).mode & 0o777).toBe(0o666);
}, 10_000);

it("keeps staging private before accepting secret bytes", async () => {
  const f = fixture(), stage = join(f.globalRoot, "roam/provision/op-1");
  mkdirSync(stage, { recursive: true, mode: 0o700 }); chmodSync(stage, 0o755);
  await expect(create!(f.options).auth(f.peer, "op-1").stage(Buffer.from("{}"))).rejects.toMatchObject({ code: "unsafe-staging" });
  expect(readdirSync(stage)).toEqual([]);
});

it("does not chmod an entry reported as owned by another uid", async () => {
  const f = fixture(); rmSync(f.npmPrefix, { recursive: true }); releaseNpmWithDefaultModes(f);
  const adapter = create!(f.options); await adapter.installRelease(f.peer, f.input);
  const foreign = join(f.npmPrefix, "foreign"); writeFileSync(foreign, "foreign", { mode: 0o600 }); chmodSync(foreign, 0o666);
  // Model an unavailable foreign uid at the filesystem boundary, without requiring root.
  f.launchState.prelude = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const original = fs.lstatSync; fs.lstatSync = (...args) => {const stat = original(...args); if(String(args[0]) === ${JSON.stringify(foreign)}) stat.uid += 1; return stat;}; syncBuiltinESMExports();\n`;
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "unsafe-destination", details: { path: foreign, mode: 0o666, uid: process.getuid!() + 1, problem: "owner" } });
  expect(lstatSync(foreign).mode & 0o777).toBe(0o666);
}, 10_000);

it("reports an unprotected user package file and accepts the advised repair", async () => {
  const f = fixture(), piRoot = join(f.npmPrefix, "lib/node_modules/@earendil-works/pi-coding-agent");
  mkdirSync(piRoot, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 250; i++) { const file = join(piRoot, `file-${i}`); writeFileSync(file, "user", { mode: 0o600 }); chmodSync(file, 0o666); }
  unprotectInstallParents(f.npmPrefix, join(piRoot, "file-0"));
  releaseNpmWithDefaultModes(f);
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({
    code: "unsafe-destination", details: { path: join(piRoot, "file-0"), mode: 0o666, uid: process.getuid!(), problem: "writable-parent" } });
  expect(lstatSync(join(piRoot, "file-0")).mode & 0o777).toBe(0o666);
  expect(spawnSync("/bin/chmod", ["-R", "go-w", piRoot]).status).toBe(0);
  await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
}, 10_000);

it("rejects an outside symlink in a proven installer tree without chmodding its target", async () => {
  const f = fixture(); rmSync(f.npmPrefix, { recursive: true }); releaseNpmWithDefaultModes(f);
  const adapter = create!(f.options); await adapter.installRelease(f.peer, f.input);
  const outside = join(f.home, "outside"); writeFileSync(outside, "user", { mode: 0o600 }); chmodSync(outside, 0o666);
  symlinkSync(outside, join(f.npmPrefix, "outside-link"));
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "unsafe-destination", details: { path: join(f.npmPrefix, "outside-link"), problem: "symlink" } });
  expect(lstatSync(outside).mode & 0o777).toBe(0o666);
}, 10_000);

it.each(["\u009b", "\u061c", "\u202e"])("does not report a display-spoofing path from the remote installer %j", async control => {
  const f = fixture(), agentDir = join(f.home, `${control}agent`); mkdirSync(agentDir, { mode: 0o700 }); chmodSync(agentDir, 0o775);
  const options = { ...f.options, destination: { ...f.destination, agentDir } };
  const error = await f.remote.executeProvision(f.peer, { action: "install-files", operationId: "op-1", machineId: f.peer.machineId,
    home: f.home, globalRoot: f.globalRoot, agentDir, npmPrefix: f.npmPrefix, maximum: 1024, chunkBytes: 32 })
    .then(() => null, error => error);
  expect(error.code).toBe("destination-permissions-unsafe"); expect(error.details).toBeUndefined();
  await expect(create!(options).installFiles(f.peer, [{ path: "AGENTS.md", bytes: Buffer.from("sample"), mode: 0o600 }]))
    .rejects.toMatchObject({ code: "invalid-provision-reply", details: undefined });
  expect(lstatSync(agentDir).mode & 0o777).toBe(0o775); expect(existsSync(join(agentDir, "AGENTS.md"))).toBe(false);
});

it("reports a symlinked prefix component with a named refusal", async () => {
  const f = fixture(), outside = join(f.home, "outside"); mkdirSync(outside, { mode: 0o700 });
  symlinkSync(outside, join(f.npmPrefix, "lib")); releaseNpmWithDefaultModes(f);
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "unsafe-destination", details: { path: join(f.npmPrefix, "lib"), problem: "symlink" } });
});

it.each(["prefix", "release", "release-child", "pi-file"] as const)("refuses an unsafe retained %s path", async kind => {
  const previous = process.umask(0o002);
  try {
    const f = fixture(), releasePrefix = join(f.npmPrefix, "spider-releases", f.input.sha256);
    const unsafe = kind === "prefix" ? f.npmPrefix : kind === "release" ? releasePrefix : kind === "release-child"
      ? join(releasePrefix, "node_modules", "@guru-irl") : join(f.npmPrefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "partial.js");
    if (kind === "pi-file") { mkdirSync(dirname(unsafe), { recursive: true, mode: 0o700 }); writeFileSync(unsafe, "old", { mode: 0o600 }); chmodSync(unsafe, 0o664); }
    else { mkdirSync(unsafe, { recursive: true, mode: 0o700 }); chmodSync(unsafe, 0o775); }
    unprotectInstallParents(f.npmPrefix, unsafe);
    const log = releaseNpmWithDefaultModes(f), adapter = create!(f.options);
    await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "unsafe-destination", details: {
      path: unsafe, mode: kind === "pi-file" ? 0o664 : 0o775, uid: process.getuid!(), problem: "writable-parent",
    } });
    expect(lstatSync(unsafe).mode & 0o777).toBe(kind === "pi-file" ? 0o664 : 0o775);
    expect(existsSync(log)).toBe(false);
    chmodSync(unsafe, kind === "pi-file" ? 0o644 : 0o755);
    await expect(adapter.installRelease(f.peer, f.input)).resolves.toMatchObject({ pi: f.peer.pi, cli: f.peer.cli });
  } finally { process.umask(previous); }
}, 10_000);

it("refuses an unsafe retained pi executable before running npm", async () => {
  const previous = process.umask(0o002);
  try {
    const f = fixture(), bin = join(f.npmPrefix, "bin"); mkdirSync(bin, { mode: 0o700 });
    writeFileSync(f.peer.pi, "retained", { mode: 0o700 }); chmodSync(f.peer.pi, 0o775);
    unprotectInstallParents(f.npmPrefix, f.peer.pi);
    const log = releaseNpmWithDefaultModes(f);
    await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({
      code: "unsafe-destination", details: { path: f.peer.pi, mode: 0o775, uid: process.getuid!(), problem: "writable-parent" } });
    expect(lstatSync(f.peer.pi).mode & 0o777).toBe(0o775);
    expect(readFileSync(f.peer.pi, "utf8")).toBe("retained"); expect(existsSync(log)).toBe(false);
  } finally { process.umask(previous); }
}, 10_000);

function prepareSwitchoverRelease(f: ReturnType<typeof fixture>) {
  const scripts = join(f.releaseRoot, "scripts");
  mkdirSync(join(f.releaseRoot, "dist", "intercom"), { recursive: true, mode: 0o700 });
  mkdirSync(scripts, { mode: 0o700 });
  writeFileSync(join(f.releaseRoot, "dist", "extension.js"), "export default () => {};", { mode: 0o600 });
  writeFileSync(join(f.releaseRoot, "dist", "intercom", "broker.mjs"), "broker", { mode: 0o600 });
  copyFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), join(scripts, "intercom-switchover.mjs"));
  copyFileSync(join(process.cwd(), "scripts", "extension-shim.mjs"), join(scripts, "extension-shim.mjs"));
}

it.each(["agent", "extensions"] as const)("reports an unsafe existing %s directory without changing it", async kind => {
  const previous = process.umask(0o002);
  try {
    const f = fixture(), extensions = join(f.agentDir, "extensions"), unsafe = kind === "agent" ? f.agentDir : extensions;
    prepareSwitchoverRelease(f); mkdirSync(extensions, { mode: 0o700 });
    writeFileSync(join(extensions, "keep.ts"), "keep", { mode: 0o600 }); chmodSync(unsafe, 0o775);
    const adapter = create!(f.options);
    await expect(adapter.switchover(f.peer, "op-1")).rejects.toMatchObject({ code: "destination-permissions-unsafe", details: { path: unsafe } });
    expect(lstatSync(unsafe).mode & 0o777).toBe(0o775);
    expect(readFileSync(join(extensions, "keep.ts"), "utf8")).toBe("keep");
    expect(existsSync(join(extensions, "spider.ts"))).toBe(false);
    chmodSync(unsafe, 0o755);
    await expect(adapter.switchover(f.peer, "op-1")).resolves.toMatchObject({ status: "migration-pending" });
  } finally { process.umask(previous); }
}, 10_000);

it("reports an other-writable extensions directory without changing it", async () => {
  const f = fixture(), extensions = join(f.agentDir, "extensions"); prepareSwitchoverRelease(f);
  mkdirSync(extensions, { mode: 0o700 }); chmodSync(extensions, 0o757);
  await expect(create!(f.options).switchover(f.peer, "op-1")).rejects.toMatchObject({
    code: "destination-permissions-unsafe", details: { path: extensions } });
  expect(lstatSync(extensions).mode & 0o777).toBe(0o757);
});

it("reports an unsafe selected-file parent without changing it", async () => {
  const f = fixture(), themes = join(f.agentDir, "themes"), file = join(themes, "sample.json");
  mkdirSync(themes, { mode: 0o700 }); chmodSync(themes, 0o775); writeFileSync(file, "original", { mode: 0o600 });
  const adapter = create!(f.options), selected = { path: "themes/sample.json", bytes: Buffer.from('{"name":"sample"}'), mode: 0o600 as const };
  await expect(adapter.installFiles(f.peer, [selected])).rejects.toMatchObject({
    code: "destination-permissions-unsafe", details: { path: themes } });
  expect(lstatSync(themes).mode & 0o777).toBe(0o775); expect(readFileSync(file, "utf8")).toBe("original");
  chmodSync(themes, 0o755);
  await expect(adapter.installFiles(f.peer, [selected])).resolves.toBeUndefined();
  expect(readFileSync(file)).toEqual(selected.bytes);
});

it("does not suggest chmod for a symlinked extensions directory", async () => {
  const f = fixture(), target = join(f.root, "outside"), extensions = join(f.agentDir, "extensions");
  prepareSwitchoverRelease(f); mkdirSync(target, { mode: 0o700 }); chmodSync(target, 0o775); symlinkSync(target, extensions);
  let caught: unknown;
  try { await create!(f.options).switchover(f.peer, "op-1"); } catch (error) { caught = error; }
  expect(caught).toBeTruthy();
  expect(caught).not.toMatchObject({ code: "destination-permissions-unsafe" });
  expect(lstatSync(extensions).isSymbolicLink()).toBe(true);
  expect(lstatSync(target).mode & 0o777).toBe(0o775);
  expect(readdirSync(target)).toEqual([]);
});

it("creates the agent extensions directory safely under umask 002", async () => {
  const previous = process.umask(0o002);
  try {
    const f = fixture(); prepareSwitchoverRelease(f);
    await expect(create!(f.options).switchover(f.peer, "op-1")).resolves.toMatchObject({ status: "migration-pending" });
    expect(lstatSync(join(f.agentDir, "extensions")).mode & 0o022).toBe(0);
    expect(lstatSync(join(f.agentDir, "extensions", "spider.ts")).mode & 0o022).toBe(0);
  } finally { process.umask(previous); }
}, 10_000);

it("installs with CUDA downloads disabled for both npm commands", async () => {
  vi.stubEnv("npm_config_onnxruntime_node_install_cuda", "force");
  try {
    const f = fixture(), adapter = create!(f.options), log = releaseNpm(f, true);
    await expect(adapter.installRelease(f.peer, f.input)).resolves.toEqual({
      pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor,
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { cuda?: string });
    expect(calls.map(call => call.cuda)).toEqual(["skip", "skip"]);
  } finally { vi.unstubAllEnvs(); }
}, 10_000);

it("overrides diagnostic settings for both npm commands", async () => {
  vi.stubEnv("npm_config_color", "always"); vi.stubEnv("npm_config_loglevel", "silent");
  try {
    const f = fixture(), log = releaseNpm(f);
    await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toEqual({
      pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor,
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.map(call => [call.color, call.loglevel])).toEqual([["false", "notice"], ["false", "notice"]]);
  } finally { vi.unstubAllEnvs(); }
}, 10_000);

it("overrides npm settings that suppress structured diagnostics", async () => {
  vi.stubEnv("npm_config_color", "always"); vi.stubEnv("npm_config_loglevel", "silent");
  try {
    const f = fixture();
    writeFileSync(join(f.bin, "npm"), `#!${process.execPath}\nif (process.env.npm_config_loglevel !== 'silent') process.stderr.write((process.env.npm_config_color === 'always' ? '\\x1b[31m' : '') + 'npm error code E404\\n');\nprocess.exit(1);\n`, { mode: 0o700 });
    await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
    const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
    expect(receipt.diagnostic.npmCode).toBe("E404");
  } finally { vi.unstubAllEnvs(); }
}, 10_000);

it("reports a missing adjacent npm with a durable specific code", async () => {
  const f = fixture(), adapter = create!(f.options);
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-not-found" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt).toMatchObject({ state: "failed", reason: "npm-not-found" });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-not-found" });
  expect(f.launches).toHaveLength(1);
}, 10_000);

it.each(["global", "release"] as const)("records structured fields when the %s npm command fails", async stage => {
  const f = fixture(), adapter = create!(f.options), stderr = join(f.root, "npm-stderr");
  const messages = [
    `npm error code ${stage === "global" ? "E404" : "1"}`,
    `npm error path /home/example/work/node_modules/${stage === "global" ? "@example/tool" : "onnxruntime-node"}`,
    "npm error GET https://box-1.fixture.invalid/download?token=fixture-url-value",
    "npm error //box-1.fixture.invalid/:_authToken=fixture-auth-value",
    "npm error password=fixture-password-value",
    "npm error Authorization: Bearer fixture-bearer-value",
    "npm error API_KEY=fixture-key-value",
    "npm error cookie: fixture-cookie-value",
    "npm error access_token:",
    "fixtureAccessValue42",
    "npm error token=" + "Z".repeat(16_000),
    "npm error Failed to download the binaries: 404 Not Found",
  ];
  writeFileSync(stderr, "npm warn harmless detail\n".repeat(50_000) + messages.join("\n") + "\n");
  releaseNpm(f, false, { stage, file: stderr, fail: true });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receiptFile = join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json");
  const receipt = JSON.parse(readFileSync(receiptFile, "utf8"));
  expect(receipt).toMatchObject({ state: "failed", reason: "npm-install-failed" });
  expect(lstatSync(receiptFile).mode & 0o777).toBe(0o600);
  expect(receipt.diagnostic).toEqual({ step: stage === "global" ? "pi" : "release", exitCode: 1, signal: null,
    npmCode: stage === "global" ? "E404" : "1", packageName: stage === "global" ? "@example/tool" : "onnxruntime-node" });
  expect(receipt).not.toHaveProperty("stderrTail");
  expect(JSON.stringify(receipt)).not.toContain("Failed to download the binaries: 404 Not Found");
  expect(JSON.stringify(receipt)).not.toContain("/home/example/work");
  expect(JSON.stringify(receipt)).not.toContain("npm error");
  for (const hidden of ["https://", "fixture-url-value", "fixture-auth-value", "fixture-password-value", "fixture-bearer-value",
    "fixture-key-value", "fixture-cookie-value", "fixtureAccessValue42", "Z".repeat(100)]) {
    expect(JSON.stringify(receipt)).not.toContain(hidden);
  }
  expect(f.launchIO).toHaveLength(1);
  expect(() => JSON.parse(f.launchIO[0].stdout)).not.toThrow();
  expect(f.launchIO[0].stdout).not.toContain("npm-stdout-fixture");
  expect(f.launchIO[0].stdout).not.toContain("fixture-bearer-value");
  expect(f.launchIO[0].stderr).not.toContain("fixture-bearer-value");
}, 15_000);

it("does not persist credentials or URLs from npm stderr", async () => {
  const f = fixture(), adapter = create!(f.options), stderr = join(f.root, "npm-stderr");
  const messages = [
    'npm error "key": "fixtureKeyFieldValue"',
    "npm error service_access_key_id=fixtureAccessIdValue",
    "npm error username=fixtureUserName",
    "npm error GET https%3A%2F%2Fbox-1.fixture.invalid%2Ffile",
    "npm error guest:creds@box-1.fixture.invalid",
    "npm error secret_token:",
    "",
    "fixtureMultiLineValue",
    'npm error "credential": {',
    '  "value": "fixtureNestedValue"',
    "}",
    "npm error code E401",
  ];
  writeFileSync(stderr, messages.join("\n") + "\n");
  releaseNpm(f, false, { stage: "global", file: stderr, fail: true });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.diagnostic).toEqual({ step: "pi", exitCode: 1, signal: null, npmCode: "E401", packageName: null });
  expect(receipt).not.toHaveProperty("stderrTail");
  for (const hidden of ["fixtureKeyFieldValue", "fixtureAccessIdValue", "fixtureUserName", "https%3A%2F%2F", "guest:creds@",
    "fixtureMultiLineValue", "fixtureNestedValue"]) expect(JSON.stringify(receipt)).not.toContain(hidden);
}, 10_000);

it("does not persist scheme-free URLs or token-shaped npm output", async () => {
  const f = fixture(), adapter = create!(f.options), stderr = join(f.root, "npm-stderr");
  const hidden = ["box-1.fixture.invalid/path", "192.0.2.1/path", "tok_A1b2C3d4E5f6"];
  writeFileSync(stderr, hidden.map(value => `npm error ${value}`).join("\n") + "\nnpm error code E404\n");
  releaseNpm(f, false, { stage: "global", file: stderr, fail: true });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.diagnostic).toEqual({ step: "pi", exitCode: 1, signal: null, npmCode: "E404", packageName: null });
  expect(receipt).not.toHaveProperty("stderrTail");
  expect(hidden.filter(value => JSON.stringify(receipt).includes(value))).toEqual([]);
}, 10_000);

it.each([
  { input: "ELIFECYCLE", expected: "ELIFECYCLE" },
  { input: "ENOTFOUND", expected: "ENOTFOUND" },
  { input: "ETIMEDOUT", expected: "ETIMEDOUT" },
  { input: "EACCES", expected: "EACCES" },
  { input: "1", expected: "1" },
  { input: "EUNTRUSTED", expected: null },
])("accepts only allowlisted npm code $input", async ({ input, expected }) => {
  const f = fixture(), adapter = create!(f.options), stderr = join(f.root, "npm-stderr");
  writeFileSync(stderr, `npm ERR! code ${input}\nnpm ERR! path /home/example/node_modules/outer/node_modules/@scope/tool/lib\n`);
  releaseNpm(f, false, { stage: "release", file: stderr, fail: true });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.diagnostic).toEqual({ step: "release", exitCode: 1, signal: null, npmCode: expected, packageName: "@scope/tool" });
  expect(JSON.stringify(receipt)).not.toContain("/home/example");
}, 10_000);

it.each([
  "/home/example/node_modules/bad%20name",
  "/home/example/node_modules/@scope",
  "/home/example/node_modules/good/../../private",
  "https://box-1.fixture.invalid/node_modules/good",
  "/home/example/other/package",
])("does not persist an invalid npm path: %s", async path => {
  const f = fixture(), adapter = create!(f.options), stderr = join(f.root, "npm-stderr");
  writeFileSync(stderr, `npm error code E404\nnpm error path ${path}\n`);
  releaseNpm(f, false, { stage: "global", file: stderr, fail: true });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.diagnostic).toEqual({ step: "pi", exitCode: 1, signal: null, npmCode: "E404", packageName: null });
  expect(JSON.stringify(receipt)).not.toContain(path);
}, 10_000);

it("extracts structured fields after an oversized stderr line", async () => {
  const f = fixture(), adapter = create!(f.options), stderr = join(f.root, "npm-stderr");
  writeFileSync(stderr, "Z".repeat(30_000) + "\nnpm error code E404\nnpm error path /home/example/node_modules/sample\n");
  releaseNpm(f, false, { stage: "global", file: stderr, fail: true });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.diagnostic).toEqual({ step: "pi", exitCode: 1, signal: null, npmCode: "E404", packageName: "sample" });
  expect(JSON.stringify(receipt)).not.toContain("Z".repeat(30));
}, 10_000);

it("reports an npm launch failure when npm exists but its interpreter is missing", async () => {
  const f = fixture(), adapter = create!(f.options);
  writeFileSync(join(f.bin, "npm"), "#!/example/no-interpreter\n", { mode: 0o700 });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt).toMatchObject({ state: "failed", reason: "npm-install-failed", diagnostic: {
    step: "release", exitCode: 127, signal: null, npmCode: null, packageName: null,
  } });
  expect(receipt).not.toHaveProperty("stderrTail");
}, 10_000);

it("records an outside npm kill without timeout evidence", async () => {
  const f = fixture();
  writeFileSync(join(f.bin, "npm"), `#!${process.execPath}\nprocess.kill(process.pid, 'SIGTERM');\n`, { mode: 0o700 });
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.diagnostic).toEqual({ step: "release", exitCode: null, signal: "SIGTERM", npmCode: null, packageName: null });
}, 10_000);

it("stops a timed-out npm process group and records its signal", async () => {
  const f = fixture(), marker = join(f.root, "late-write"), ready = join(f.root, "grandchild-ready"), trigger = join(f.root, "write-now");
  const delayed = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(trigger)})) { clearInterval(timer); fs.writeFileSync(${JSON.stringify(marker)}, 'late'); } }, 10); setTimeout(() => clearInterval(timer), 15000).unref();`;
  writeFileSync(join(f.bin, "npm"), `#!${process.execPath}\nimport { spawn } from 'node:child_process';\nspawn(process.execPath, ['-e', ${JSON.stringify(delayed)}], {stdio:'ignore'});\nprocess.stderr.write('npm error waiting for fixture\\n');\nprocess.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const adapter = create!({ ...f.options, limits: { ...f.options.limits, importMs: 600, retryDelaysMs: [50] } });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "npm-install-failed" });
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.diagnostic).toEqual({ step: "release", exitCode: null, signal: "SIGKILL", npmCode: null, packageName: null, timedOut: true });
  expect(JSON.stringify(receipt)).not.toContain("npm error waiting for fixture");
  if (!existsSync(ready)) throw new Error("fixture grandchild never started");
  writeFileSync(trigger, "write");
  // The trigger makes a surviving grandchild write within this real window.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(existsSync(marker)).toBe(false);
}, 15_000);

it.each(["SIGTERM", "SIGHUP", "SIGINT"] as const)("stops npm and its grandchild when the installer receives %s", async signal => {
  const f = fixture(), ready = join(f.root, "ready"), pids = join(f.root, "pids");
  const grandchild = `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;
  writeFileSync(join(f.bin, "npm"), `#!${process.execPath}\nimport fs from 'node:fs'; import { spawn } from 'node:child_process';\nfs.writeFileSync(${JSON.stringify(pids)}, process.pid + '\\n');\nspawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {stdio:'ignore'});\nprocess.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n`, { mode: 0o700 });
  let npmPid = 0, ids: number[] = [], result: { code: number | null; signal: NodeJS.Signals | null } | undefined, survivors: number[] = [];
  f.remote.launchRelease = async (_peer, _operationId, requestFile) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", remoteProgram!, requestFile], {
      stdio: "ignore", env: { ...process.env, HOME: f.home, PATH: f.bin, SPIDER_GLOBAL_ROOT: f.globalRoot },
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(ready) && Date.now() < deadline) {
        if (existsSync(pids)) npmPid = Number(readFileSync(pids, "utf8").split("\n")[0]);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(existsSync(ready)).toBe(true);
      ids = readFileSync(pids, "utf8").trim().split("\n").map(Number); npmPid = ids[0];
      child.kill(signal);
      if (signal === "SIGTERM") {
        await new Promise(resolve => setTimeout(resolve, 100));
        child.kill(signal);
      }
      result = await exited;
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          if (process.platform === "linux") {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) return false;
          }
          return true;
        } catch { return false; }
      };
      const stoppedBy = Date.now() + 2000;
      while (ids.some(alive) && Date.now() < stoppedBy) await new Promise(resolve => setTimeout(resolve, 20));
      survivors = ids.filter(alive);
      throw Object.assign(new Error("launch ended"), { code: "consent-required" });
    } finally {
      if (npmPid) { try { process.kill(-npmPid, "SIGKILL"); } catch { /* Already stopped. */ } }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  };
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "consent-required" });
  expect(ids).toHaveLength(2);
  expect(result).toEqual({ code: null, signal });
  expect(survivors).toEqual([]);
}, 15_000);

it("does not fail a successful npm command that emits a large stderr stream", async () => {
  const f = fixture(), adapter = create!(f.options), stderr = join(f.root, "npm-stderr");
  writeFileSync(stderr, "npm warn harmless detail\n".repeat(50_000));
  releaseNpm(f, false, { stage: "global", file: stderr, fail: false });
  await expect(adapter.installRelease(f.peer, f.input)).resolves.toEqual({
    pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor,
  });
  expect(() => JSON.parse(f.launchIO[0].stdout)).not.toThrow();
  expect(f.launchIO[0].stdout).not.toContain("npm-stdout-fixture");
  expect(f.launchIO[0].stderr).not.toContain("npm warn harmless detail");
}, 15_000);

it("enrollment short writes converge after a lost reply and reject a changed hub", async () => {
  const f = fixture(), adapter = create!(f.options), hub = "00000000-0000-4000-8000-000000000001";
  const original = f.remote.executeProvision.bind(f.remote); let lost = false;
  f.remote.executeProvision = async (peer, request) => {
    const result = await original(peer, request);
    if (request.action === "enrollment" && !lost) { lost = true; throw Object.assign(new Error("lost"), { code: "cli-timeout" }); }
    return result;
  };
  await adapter.enroll(f.peer, hub, "herdr-core.service");
  expect(JSON.parse(readFileSync(join(f.globalRoot, "roam", "config.json"), "utf8"))).toMatchObject({ enabled: false, machineId: f.peer.machineId, hubMachineId: hub, peers: [] });
  await adapter.enroll(f.peer, hub, "herdr-core.service");
  await expect(adapter.enroll(f.peer, "00000000-0000-4000-8000-000000000003", "herdr-core.service")).rejects.toMatchObject({ code: "operation-arguments-changed" });
  expect(f.requests.filter(row => row.action === "enrollment")).toHaveLength(4);
});

it("remote enrollment refuses malformed matching configuration without replacing it", async () => {
  const f = fixture(), hub = "00000000-0000-4000-8000-000000000001", file = join(f.globalRoot, "roam", "config.json");
  const saved = Buffer.from(JSON.stringify({ enabled: "yes", role: "box", machineId: f.peer.machineId, hubMachineId: hub, peers: [], coreUnit: "herdr-core.service" }));
  writeFileSync(file, saved, { mode: 0o600 });
  await expect(create!(f.options).enroll(f.peer, hub, "herdr-core.service")).rejects.toMatchObject({ code: "enrollment-conflict" });
  expect(readFileSync(file)).toEqual(saved);
});

it("reconciles a lost release-launch reply and never runs a duplicate installation", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture({ chunkBytes: 256 }), adapter = create!(f.options), log = releaseNpm(f); f.launchState.loseReply = true;
  const installed = await adapter.installRelease(f.peer, f.input);
  expect(installed).toEqual({ pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor });
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[]; root: string });
  expect(calls).toHaveLength(2);
  expect(calls.every(call => call.root === f.globalRoot)).toBe(true);
  expect(calls[0].args.some(arg => arg.endsWith("release.tgz"))).toBe(true);
  expect(calls[1].args).toContain("@earendil-works/pi-coding-agent@1.2.0");
  expect(JSON.parse(readFileSync(join(f.root, "pi-release-calls"), "utf8").trim())).toEqual(["--version"]);
  expect(existsSync(join(f.agentDir, "intercom", "broker.sock"))).toBe(false);
  expect(existsSync(f.calls)).toBe(false);
  expect(f.requests.some(row => ["systemctl", "unit-write", "verify", "switchover"].includes(row.action))).toBe(false);
  expect(JSON.stringify(calls)).not.toContain("npm:pi-intercom");
  expect(f.writes.length).toBeGreaterThan(1);
  expect(f.writes.every(item => item.bytes.length <= 256)).toBe(true);
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1")).filter(name => /^release-[a-f0-9]{32}-\d+$/.test(name))).toEqual([]);
  expect(await adapter.installRelease(f.peer, f.input)).toEqual(installed);
  expect(f.launches).toHaveLength(1);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  const different = Buffer.from("different release"), sha256 = createHash("sha256").update(different).digest("hex");
  await expect(adapter.installRelease(f.peer, { ...f.input, bytes: different, sha256 })).rejects.toMatchObject({ code: "release-arguments-changed" });
  expect(f.launches).toHaveLength(1);
  const requestFile = f.launches[0], saved = readFileSync(requestFile);
  await expect(f.remote.executeProvision(f.peer, { action: "prepare", operationId: "op-1", machineId: f.peer.machineId, home: f.home,
    globalRoot: f.globalRoot, agentDir: f.agentDir, npmPrefix: f.npmPrefix, maximum: f.options.limits.agentBytes,
    chunkBytes: f.options.limits.chunkBytes, names: ["release-request"] })).rejects.toMatchObject({ code: "invalid-staging-name" });
  expect(readFileSync(requestFile)).toEqual(saved);
  await f.remote.launchRelease(f.peer, "op-1", requestFile);
  expect(f.launches).toHaveLength(2);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
});

it.each([
  ["chunk", null, "stat", true],
  ["archive", "release-release.tgz", "open", true],
  ["lock", "release.lock", "stat", true],
  ["receipt temporary", ".release-11111111-1111-4111-8111-111111111111.tmp", "stat", true],
  ["unrelated staging file", "unrelated", "stat", false],
] as const)("observes a finished release while the installer prunes: %s", async (_label, name, before, canVanish) => {
  const f = fixture(), log = releaseNpm(f), launch = f.remote.launchRelease;
  const removed = join(f.root, "concurrent-removal");
  f.remote.launchRelease = async (peer, operationId, requestFile) => {
    const result = await launch(peer, operationId, requestFile);
    const stage = dirname(requestFile), [chunk] = f.writes;
    expect(JSON.parse(readFileSync(join(stage, "release-receipt.json"), "utf8")).state).toBe("finished");
    // Recreate the directory entry that was still visible just before cleanup.
    const path = name ? join(stage, name) : chunk.path;
    writeFileSync(path, chunk.bytes, { mode: 0o600 });
    f.launchState.prelude = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const remove = () => { fs.unlinkSync(${JSON.stringify(path)}); fs.writeFileSync(${JSON.stringify(removed)}, 'removed'); };
      if (${before === "stat"}) {
        const readdir = fs.readdirSync; fs.readdirSync = (...args) => {
          const entries = readdir(...args);
          if (args[0] === ${JSON.stringify(stage)} && entries.includes(${JSON.stringify(basename(path))})) remove();
          return entries;
        };
      } else {
        const open = fs.openSync; fs.openSync = (...args) => {
          // With no walk open, let the worker remove the archive before receipt inspection.
          if ((args[0] === ${JSON.stringify(path)} || args[0] === ${JSON.stringify(join(stage, "release-receipt.json"))}) &&
              fs.existsSync(${JSON.stringify(path)})) remove();
          return open(...args);
        };
      }
      syncBuiltinESMExports();\n`;
    return result;
  };
  const result = await create!(f.options).installRelease(f.peer, f.input)
    .catch(error => ({ code: error.code, details: error.details }));
  expect(readFileSync(removed, "utf8")).toBe("removed");
  expect(result).toEqual(canVanish ? { pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor }
    : { code: "provision-failed", details: { action: "release-observe", cause: { errno: "ENOENT" } } });
  expect(f.launches).toHaveLength(1);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
});

it("observes a live release while the worker renames its archive temporary", async () => {
  const f = fixture(); releaseNpm(f);
  const stage = join(f.globalRoot, "roam/provision/op-1"), archive = join(stage, "release-release.tgz");
  const listed = join(f.root, "archive-temporary-listed"), reply = join(f.root, "observation");
  // Embedding a second copy of remoteProgram can exceed Linux's per-argument limit.
  const observerSource = join(f.root, "observer.mjs");
  writeFileSync(observerSource, remoteProgram);
  f.launchState.workerPrelude = `import preFs from 'node:fs'; import {spawnSync as preSpawn} from 'node:child_process';
    import {basename as preBasename} from 'node:path'; import {syncBuiltinESMExports as preSync} from 'node:module';
    const rename = preFs.renameSync; preFs.renameSync = (from, to) => {
      if (to !== ${JSON.stringify(archive)}) return rename(from, to);
      // Let the observer perform the pending rename just after listing the real temporary file.
      const hook = \`import obsFs from 'node:fs'; import {syncBuiltinESMExports as obsSync} from 'node:module';
        const entries = obsFs.readdirSync; obsFs.readdirSync = (...args) => {
          const names = entries(...args);
          if (args[0] === ${JSON.stringify(stage)} && names.includes(\${JSON.stringify(preBasename(from))})) {
            obsFs.renameSync(\${JSON.stringify(from)}, \${JSON.stringify(to)});
            obsFs.writeFileSync(${JSON.stringify(listed)}, 'renamed');
          }
          return names;
        }; obsSync();\\n\`;
      const request = JSON.parse(preFs.readFileSync(process.argv[1], 'utf8'));
      const program = preFs.readFileSync(${JSON.stringify(observerSource)}, 'utf8');
      const child = preSpawn(process.execPath, ['--input-type=module', '-e', hook + program], {
        input: JSON.stringify({...request, action: 'release-observe'}), encoding: 'utf8', timeout: 3000,
      });
      preFs.writeFileSync(${JSON.stringify(reply)}, child.stdout);
      if (child.status !== 0 || !preFs.existsSync(to)) throw new Error('archive rename was not observed');
    }; preSync();\n`;
  await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli });
  expect(readFileSync(listed, "utf8")).toBe("renamed");
  expect(JSON.parse(readFileSync(reply, "utf8"))).toEqual({ kind: "provision", version: 1, value: { state: "started" } });
});

it.each(["lock link", "receipt rename"] as const)("observes a release during the worker's %s", async scenario => {
  const f = fixture(); releaseNpm(f);
  const launch = f.remote.launchRelease;
  const touched = join(f.root, "worker-transition");
  f.remote.launchRelease = async (peer, operationId, requestFile) => {
    const result = await launch(peer, operationId, requestFile);
    const stage = dirname(requestFile), receipt = join(stage, "release-receipt.json");
    const { state, value, ...lock } = JSON.parse(readFileSync(receipt, "utf8"));
    expect(state).toBe("finished");
    let hook: string;
    if (scenario === "lock link") {
      const path = join(stage, "release.lock"), temporary = join(stage, ".release-11111111-1111-4111-8111-111111111111.tmp");
      writeFileSync(path, JSON.stringify(lock), { mode: 0o600 });
      hook = `const readdir = fs.readdirSync; fs.readdirSync = (...args) => {
        const entries = readdir(...args);
        if (args[0] === ${JSON.stringify(stage)} && !fs.existsSync(${JSON.stringify(touched)})) {
          fs.linkSync(${JSON.stringify(path)}, ${JSON.stringify(temporary)});
          fs.writeFileSync(${JSON.stringify(touched)}, String(fs.lstatSync(${JSON.stringify(path)}).nlink));
        }
        return entries;
      };`;
    } else {
      const finished = join(f.root, "finished-receipt");
      renameSync(receipt, finished);
      writeFileSync(receipt, JSON.stringify({ ...lock, state: "started" }), { mode: 0o600 });
      hook = `const open = fs.openSync; fs.openSync = (...args) => {
        if (args[0] === ${JSON.stringify(receipt)} && fs.existsSync(${JSON.stringify(finished)})) {
          fs.renameSync(${JSON.stringify(finished)}, ${JSON.stringify(receipt)});
          fs.writeFileSync(${JSON.stringify(touched)}, 'renamed');
        }
        return open(...args);
      };`;
    }
    f.launchState.prelude = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      ${hook} syncBuiltinESMExports();\n`;
    return result;
  };
  const outcome = await create!(f.options).installRelease(f.peer, f.input).catch(error => ({ code: error.code }));
  expect(readFileSync(touched, "utf8")).toBe(scenario === "lock link" ? "2" : "renamed");
  expect(outcome).toEqual({ pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor });
});

it.each([
  ["sibling operation", "release-observe", "op-2", "release.lock"],
  ["prepare action", "release-prepare", "op-1", "release.lock"],
  ["non-UUID temporary", "release-observe", "op-1", `.release-${"a".repeat(36)}.tmp`],
  ["chunk with a suffix", "release-observe", "op-1", `release-${"a".repeat(32)}-0-extra`],
] as const)("still checks a vanished entry in the release walk: %s", async (_label, action, operation, entry) => {
  const f = fixture(); releaseNpm(f);
  const execute = f.remote.executeProvision;
  let originalRequest: Record<string, unknown> | undefined;
  f.remote.executeProvision = (peer, request) => {
    if (request.action === action) originalRequest = request;
    return execute(peer, request);
  };
  await create!(f.options).installRelease(f.peer, f.input);
  if (!originalRequest) throw new Error(`Fixture did not send ${action}`);
  const directory = join(f.globalRoot, "roam/provision", operation);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const file = join(directory, entry);
  writeFileSync(file, "listed entry", { mode: 0o600 });
  f.launchState.prelude = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const readdir = fs.readdirSync; fs.readdirSync = (...args) => {
      const entries = readdir(...args);
      if (args[0] === ${JSON.stringify(directory)} && entries.includes(${JSON.stringify(entry)})) fs.unlinkSync(${JSON.stringify(file)});
      return entries;
    }; syncBuiltinESMExports();\n`;
  await expect(execute(f.peer, originalRequest)).rejects.toMatchObject({
    code: "provision-failed", details: { cause: { errno: "ENOENT" } },
  });
  expect(existsSync(file)).toBe(false);
});

it("resumes a prepared release and its short writes without sending a unit directory", async () => {
  const f = fixture(), log = releaseNpm(f), hub = "00000000-0000-4000-8000-000000000001";
  const adapter = create!(f.options);
  const legacy = (request: Record<string, unknown>) => Object.fromEntries(Object.entries(request).flatMap(([key, value]) =>
    key === "unitDir" ? [] : key === "npmPrefix" ? [[key, value], ["unitDir", join(f.home, ".config/systemd/user")]] : [[key, value]]));
  const execute = f.remote.executeProvision, launch = f.remote.launchRelease;
  f.remote.executeProvision = (peer, request) => execute(peer, legacy(request));
  f.remote.launchRelease = async () => { throw Object.assign(new Error("launch not sent"), { code: "consent-required" }); };
  await adapter.enroll(f.peer, hub, "herdr-core.service");
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "consent-required" });
  const stage = join(f.globalRoot, "roam/provision/op-1"), requestFile = join(stage, "release-request");
  // Use the immutable request shape written by the old program.
  const old = JSON.stringify(legacy(JSON.parse(readFileSync(requestFile, "utf8"))));
  writeFileSync(requestFile, old);
  const originalDigest = releaseRequestDigest(JSON.parse(old)), uploads = f.writes.length;

  const requests: Record<string, unknown>[] = [];
  f.remote.executeProvision = (peer, request) => { requests.push(request); return execute(peer, request); };
  f.remote.launchRelease = launch;
  const retry = create!(f.options);
  await retry.enroll(f.peer, hub, "herdr-core.service");
  await expect(retry.installRelease(f.peer, f.input)).resolves.toEqual({ pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor });
  expect(requests.map(request => request.action)).toEqual(["enrollment", "release-observe", "release-observe"]);
  expect(requests.every(request => !Object.hasOwn(request, "unitDir"))).toBe(true);
  expect(readFileSync(requestFile, "utf8")).toBe(old);
  expect(JSON.parse(readFileSync(join(stage, "release-receipt.json"), "utf8"))).toMatchObject({ state: "finished", digest: originalDigest });
  expect(f.writes).toHaveLength(uploads);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
});

it("relaunches the same operation only after receipt and terminal evidence are both absent", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture({ spawnCore: true }), adapter = create!(f.options), log = releaseNpm(f); f.launchState.dropBefore = 1;
  expect(await adapter.installRelease(f.peer, f.input)).toEqual({ pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor });
  expect(f.launches).toHaveLength(2);
  expect(f.launches[0]).toBe(f.launches[1]);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  expect(f.requests.filter(item => item.action === "release-prepare")).toHaveLength(1);
  expect(readFileSync(join(f.root, "core-spawns"), "utf8")).toMatch(/\["ls"/);
});

it("does not retry a release launch that is definitely refused", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!(f.options);
  f.remote.launchRelease = async (_peer, _operationId, requestFile) => {
    f.launches.push(requestFile); throw Object.assign(new Error("refused"), { code: "consent-required" });
  };
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "consent-required" });
  expect(f.launches).toHaveLength(1);
});

it("does not relaunch when filtered terminal evidence has no returned labels", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(); f.launchState.terminalOnly = true;
  const adapter = create!({ ...f.options, limits: { ...f.options.limits, importMs: 100, retryDelaysMs: [1] } });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-pending" });
  expect(f.launches).toHaveLength(1);
  writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state: "finished", labels: { "spider.operation": "op-1", "spider.machine": f.peer.machineId } }] }));
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "installer-interrupted" });
  expect(f.launches).toHaveLength(1);
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt).toMatchObject({ state: "failed", reason: "installer-interrupted" });
});

it.each(["ignore", "or"])("refuses label-free terminal evidence when the core uses %s filtering", async filterMode => {
  const f = fixture(), adapter = create!(f.options);
  writeFileSync(f.terminalFile, JSON.stringify({ filterMode, terminals: [{ state: "finished", labels: {
    "spider.operation": "another-op", "spider.machine": f.peer.machineId,
  } }] }));
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-evidence-unfiltered" });
  expect(f.launches).toEqual([]);
  expect(existsSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"))).toBe(false);
}, 10_000);

it.each(["exit", "json", "shape"])("refuses label-free evidence if the filter probe has %s failure", async probeFailure => {
  const f = fixture();
  writeFileSync(f.terminalFile, JSON.stringify({ probeFailure, terminals: [{ state: "finished", labels: {
    "spider.operation": "op-1", "spider.machine": f.peer.machineId,
  } }] }));
  await expect(create!(f.options).installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-evidence-unavailable" });
  expect(f.launches).toEqual([]);
  expect(existsSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"))).toBe(false);
}, 10_000);

it("uses a fresh operation label with the same machine for every label-free observation", async () => {
  const f = fixture();
  writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state: "live", labels: {
    "spider.operation": "op-1", "spider.machine": f.peer.machineId,
  } }] }));
  const request = { action: "release-observe", operationId: "op-1", machineId: f.peer.machineId, home: f.home,
    globalRoot: f.globalRoot, agentDir: f.agentDir, npmPrefix: f.npmPrefix,
    node: f.peer.node, pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor,
    maximum: f.options.limits.agentBytes, chunkBytes: f.options.limits.chunkBytes, sha256: f.input.sha256, piVersion: "1.2.0" };
  expect(await f.remote.executeProvision(f.peer, request)).toEqual({ state: "started" });
  expect(await f.remote.executeProvision(f.peer, request)).toEqual({ state: "started" });
  const lists = readFileSync(f.coreLists, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  expect(lists).toHaveLength(4);
  for (const args of lists) {
    expect(args.slice(0, 3)).toEqual(["ls", "--all", "--json"]);
    expect(args).toContain(`spider.machine=${f.peer.machineId}`);
  }
  expect(lists[0]).toContain("spider.operation=op-1");
  expect(lists[2]).toContain("spider.operation=op-1");
  const labels = [lists[1], lists[3]].map(args => args.find(arg => arg.startsWith("spider.operation=")));
  for (const label of labels) expect(label).toMatch(/^spider\.operation=[a-f0-9-]{36}$/);
  expect(labels[0]).not.toBe(labels[1]);
  expect(f.launches).toEqual([]);
}, 10_000);

it("ignores a terminal with different server-side labels", async () => {
  const f = fixture(), adapter = create!({ ...f.options, limits: { ...f.options.limits, importMs: 5000, retryDelaysMs: [50] } }), log = releaseNpm(f);
  writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state: "live", labels: {
    "spider.operation": "another-op", "spider.machine": f.peer.machineId,
  } }] }));
  await expect(adapter.installRelease(f.peer, f.input)).resolves.toEqual({
    pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor,
  });
  expect(f.launches).toHaveLength(1);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
}, 15_000);

it.each([
  ["wrong operation", { "spider.operation": "another-op", "spider.machine": "other-box.invalid" }],
  ["wrong machine", { "spider.operation": "op-1", "spider.machine": "wrong-box.invalid" }],
  ["missing machine", { "spider.operation": "op-1" }],
  ["null labels", null],
  ["array labels", []],
])("rejects terminal evidence with %s when labels are returned", async (_name, returnedLabels) => {
  const f = fixture(), adapter = create!(f.options);
  writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state: "finished", labels: {
    "spider.operation": "op-1", "spider.machine": f.peer.machineId,
  }, returnedLabels }] }));
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-evidence-unavailable" });
  expect(f.launches).toEqual([]);
}, 10_000);

it("accepts terminal evidence when returned labels match", async () => {
  const f = fixture(), adapter = create!(f.options);
  const labels = { "spider.operation": "op-1", "spider.machine": f.peer.machineId };
  writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state: "finished", labels, returnedLabels: labels }] }));
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "installer-interrupted" });
  expect(f.launches).toEqual([]);
  expect(readFileSync(f.coreLists, "utf8").trim().split("\n")).toHaveLength(1);
}, 10_000);

it("rejects terminal evidence with an unknown state even when labels are absent", async () => {
  const f = fixture(), adapter = create!(f.options);
  writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state: "unknown", labels: {
    "spider.operation": "op-1", "spider.machine": f.peer.machineId,
  } }] }));
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-evidence-unavailable" });
  expect(f.launches).toEqual([]);
}, 10_000);

it("blocks another operation while a prior background release is unresolved", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(); f.launchState.terminalOnly = true;
  const limits = { ...f.options.limits, importMs: 100, retryDelaysMs: [1] };
  const first = create!({ ...f.options, limits });
  await expect(first.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "release-pending" });
  const second = create!({ ...f.options, operationId: "op-2", limits });
  await expect(second.cleanupSecrets(f.peer)).rejects.toMatchObject({ code: "release-in-progress" });
  expect(f.launches).toHaveLength(1);
});

// This scenario needs the files npm installs, not npm or Pi startup. The real
// release worker still checks the staged bytes, installs, and seals its receipt.
function replyToInstallCommands(f: ReturnType<typeof fixture>): string {
  const log = join(f.root, "npm-calls");
  f.launchState.workerPrelude = `import { EventEmitter as InstallChild } from 'node:events';
import { dirname as installDir, join as installPath } from 'node:path';
{
  const npm = ${JSON.stringify(join(f.bin, "npm"))}, pi = ${JSON.stringify(f.peer.pi)};
  const sync = paCp.spawnSync;
  paCp.spawnSync = function(file, args) {
    if (file === '/bin/sh' && args[1] === 'command -v ionice >/dev/null 2>&1') return { status: 1 };
    if (file === pi && args[0] === '--version' && paFs.existsSync(pi)) return { status: 0, stdout: '1.2.0\\n', stderr: '' };
    return sync.apply(this, arguments);
  };
  paCp.spawn = function(file, [priorityFlag, priority, executable, verb, ...args]) {
    if (file !== 'nice' || priorityFlag !== '-n' || priority !== '19' || executable !== npm || verb !== 'install') {
      throw new Error('Unexpected release fixture command');
    }
    const global = args.includes('--global'), prefix = args[args.indexOf('--prefix') + 1];
    const files = global ? [installPath(prefix, 'bin/pi')] : ${JSON.stringify(RELEASE_ENTRIES)}.map(entry =>
      installPath(prefix, 'node_modules/@guru-irl/spider', entry));
    for (const target of files) {
      paFs.mkdirSync(installDir(target), { recursive: true, mode: 0o700 });
      paFs.writeFileSync(target, 'fixture', { mode: global ? 0o700 : 0o600 });
    }
    if (!global) {
      const fs=paFs, path={join:installPath, dirname:installDir};
      ${fixtureDependencies}
    }
    paFs.appendFileSync(${JSON.stringify(log)}, (global ? 'pi' : 'release') + '\\n');
    const child = new InstallChild();
    child.stderr = new InstallChild();
    child.kill = () => false;
    queueMicrotask(() => child.emit('close', 0, null));
    return child;
  };
  paSync();
}`;
  return log;
}

it("abandons an old prepared release only after its deadline and an absent terminal observation", async () => {
  const f = fixture(), first = create!(f.options), second = create!({ ...f.options, operationId: "op-2" });
  const delayedLaunch = f.remote.launchRelease.bind(f.remote);
  const stage = join(f.globalRoot, "roam", "provision", "op-1"), requestFile = join(stage, "release-request");
  const name = `release-${"a".repeat(32)}-0`;
  // Stage the tiny archive directly. Use the real request writer so cleanup
  // and a delayed worker read the same file a normal install would publish.
  async function prepareRelease(operationId: string) {
    await f.remote.transport.write(f.peer, join(dirname(stage), operationId, name), f.input.bytes, f.options.limits.fileMs);
    await f.remote.executeProvision(f.peer, { ...f.peer, ...f.destination, action: "release-prepare", operationId,
      maximum: f.options.limits.agentBytes, chunkBytes: f.options.limits.chunkBytes, timeout: f.options.limits.importMs,
      sha256: f.input.sha256, piVersion: f.input.pi, chunks: [{ name, size: f.input.bytes.length, sha256: f.input.sha256 }] });
  }
  await prepareRelease("op-1");
  f.remote.launchRelease = async () => { throw new HerdrError("core-changed", "Fixture launch refused"); };
  await expect(first.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "core-changed" });
  const before = readFileSync(f.coreLists, "utf8");
  await expect(second.cleanupSecrets(f.peer)).rejects.toMatchObject({ code: "release-in-progress", details: { blockingOperationId: "op-1" } });
  expect(existsSync(join(stage, "release-receipt.json"))).toBe(false);
  expect(readFileSync(f.coreLists, "utf8")).toBe(before);
  const old = new Date(0); utimesSync(requestFile, old, old);
  await second.cleanupSecrets(f.peer);
  expect(readFileSync(f.coreLists, "utf8").slice(before.length).trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ["ls", "--all", "--json", "--label", "spider.operation=op-1", "--label", `spider.machine=${f.peer.machineId}`],
  ]);
  expect(JSON.parse(readFileSync(join(stage, "release-receipt.json"), "utf8"))).toMatchObject({ state: "failed", reason: "release-abandoned" });
  expect(readdirSync(stage).filter(name => /^release-[a-f0-9]{32}-\d+$/.test(name))).toEqual([]);
  const log = replyToInstallCommands(f);
  await delayedLaunch(f.peer, "op-1", requestFile);
  expect(JSON.parse(readFileSync(join(stage, "release-receipt.json"), "utf8"))).toMatchObject({ state: "failed", reason: "release-abandoned" });
  expect(existsSync(log)).toBe(false);
  f.remote.launchRelease = delayedLaunch;
  await prepareRelease("op-2");
  expect(await second.installRelease(f.peer, f.input)).toEqual({ pi: f.peer.pi, cli: f.peer.cli, supervisor: f.destination.supervisor });
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["release", "pi"]);
});

it("retains an expired prepared release when a labelled terminal or its core evidence is uncertain", async () => {
  const f = fixture(), first = create!(f.options), second = create!({ ...f.options, operationId: "op-2" });
  f.remote.launchRelease = async () => { throw Object.assign(new Error("refused"), { code: "core-changed" }); };
  await expect(first.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "core-changed" });
  const stage = join(f.globalRoot, "roam", "provision", "op-1"), requestFile = join(stage, "release-request");
  await expect(second.cleanupSecrets(f.peer)).rejects.toMatchObject({ code: "release-in-progress", details: { blockingOperationId: "op-1" } });
  const old = new Date(Date.now() - 120_000); utimesSync(requestFile, old, old);
  for (const state of ["live", "finished"]) {
    writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state, labels: { "spider.operation": "op-1", "spider.machine": f.peer.machineId } }] }));
    await expect(second.cleanupSecrets(f.peer)).rejects.toMatchObject({ code: "release-in-progress", details: { blockingOperationId: "op-1" } });
    expect(existsSync(join(stage, "release-receipt.json"))).toBe(false);
  }
  writeFileSync(join(f.bin, "hc"), `#!${process.execPath}\nconsole.log(JSON.stringify({core:{id:'replacement-core'}}));\n`, { mode: 0o700 });
  await expect(second.cleanupSecrets(f.peer)).rejects.toMatchObject({ code: "release-in-progress", details: { blockingOperationId: "op-1" } });
  expect(existsSync(join(stage, "release-receipt.json"))).toBe(false);
});

it("turns an interrupted started receipt into failure when the labelled terminal finished", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!({ ...f.options, limits: { ...f.options.limits, importMs: 150, retryDelaysMs: [1] } });
  f.remote.launchRelease = async (_peer, operationId, requestFile) => {
    f.launches.push(requestFile);
    const request = JSON.parse(readFileSync(requestFile, "utf8"));
    beginRelease({ directory: dirname(requestFile), operationId, digest: releaseRequestDigest(request), owner: { pid: 123, bootId: "nonlinux", start: "42" } });
    writeFileSync(f.terminalFile, JSON.stringify({ terminals: [{ state: "finished", labels: { "spider.operation": "op-1", "spider.machine": f.peer.machineId } }] }));
    throw Object.assign(new Error("reply lost"), { code: "cli-timeout" });
  };
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toMatchObject({ code: "installer-interrupted" });
  expect(f.launches).toHaveLength(1);
  const stage = join(f.globalRoot, "roam", "provision", "op-1");
  expect(JSON.parse(readFileSync(join(stage, "release-receipt.json"), "utf8"))).toMatchObject({ state: "failed" });
  expect(readdirSync(stage).filter(name => /^release-[a-f0-9]{32}-\d+$/.test(name))).toEqual([]);
});

it("records a failed installer and does not repeat it for the same operation", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!(f.options);
  writeFileSync(join(f.bin, "npm"), `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o700 });
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toThrow();
  const receipt = JSON.parse(readFileSync(join(f.globalRoot, "roam", "provision", "op-1", "release-receipt.json"), "utf8"));
  expect(receipt.state).toBe("failed");
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1")).filter(name => /^release-[a-f0-9]{32}-\d+$/.test(name))).toEqual([]);
  await expect(adapter.installRelease(f.peer, f.input)).rejects.toThrow();
  expect(f.launches).toHaveLength(1);
});

it("refuses an unpinned release before any transfer", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!(f.options);
  await expect(adapter.installRelease(f.peer, { ...f.input, sha256: "f".repeat(64) })).rejects.toThrow();
  expect(f.writes).toEqual([]);
});

it("waits for a live short writer before repeating the same operation", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), intents = join(f.globalRoot, "roam", "provision-intents", "op-1");
  mkdirSync(intents, { recursive: true, mode: 0o700 });
  const stat = process.platform === "linux" ? readFileSync("/proc/self/stat", "utf8") : "";
  const owner = process.platform === "linux" ? { pid: process.pid, bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    start: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] } : { pid: process.pid, bootId: "nonlinux", start: String(Date.now()) };
  const lockInput = { directory: intents, operationId: "op-1", digest: "a".repeat(64), owner };
  const lock = beginShortWrite(lockInput, () => "live");
  if (lock.kind !== "acquired") throw new Error("lock not acquired");
  const name = "public-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-0";
  const staged = join(f.globalRoot, "roam/provision/op-1", name);
  const prepare = () => f.remote.executeProvision(f.peer, { action: "prepare", operationId: "op-1", machineId: f.peer.machineId,
    home: f.home, globalRoot: f.globalRoot, agentDir: f.agentDir, npmPrefix: f.npmPrefix,
    maximum: f.options.limits.agentBytes, chunkBytes: f.options.limits.chunkBytes, names: [name] });
  await expect(prepare()).rejects.toMatchObject({ code: "short-write-pending" });
  expect(existsSync(staged)).toBe(false);
  endShortWrite(lockInput, lock.token);
  await expect(prepare()).resolves.toBe(true);
  expect(readFileSync(staged)).toHaveLength(0);
});

it.each([
  { action: "unit-write", unit: "spider-roam-supervisor.service", contents: "replacement" },
  { action: "unit-write", unit: "herdr-core.service", contents: "replacement" },
  { action: "systemctl", argv: ["--user", "daemon-reload"] },
  { action: "systemctl", argv: ["--user", "enable", "spider-roam-supervisor.service"] },
  { action: "systemctl", argv: ["--user", "disable", "herdr-core.service"] },
])("the generated program refuses retired provisioning requests: $action $unit $argv", async request => {
  const f = fixture(), core = join(f.unitDir, "herdr-core.service"); writeFileSync(core, "original core unit", { mode: 0o600 });
  await expect(f.remote.executeProvision(f.peer, { ...request, operationId: "op-1", machineId: f.peer.machineId,
    home: f.home, globalRoot: f.globalRoot, agentDir: f.agentDir, npmPrefix: f.npmPrefix, unitDir: f.unitDir,
    maximum: f.options.limits.agentBytes, chunkBytes: f.options.limits.chunkBytes })).rejects.toMatchObject({ code: "unknown-provision-action" });
  expect(readFileSync(core, "utf8")).toBe("original core unit");
  expect(readdirSync(f.unitDir)).toEqual(["herdr-core.service"]);
  expect(existsSync(f.calls)).toBe(false);
});

it("ships JavaScript that needs no remote type stripping", () => {
  const encoded = remoteProgram!.match(/gunzipSync\(Buffer\.from\("([A-Za-z0-9+/=]+)", "base64"\)\)/)?.[1];
  expect(encoded).toBeDefined();
  const source = gunzipSync(Buffer.from(encoded!, "base64"));
  const check = spawnSync(process.execPath, ["--check", "--input-type=module"], { input: source, encoding: "utf8" });
  expect(check.stderr).toBe("");
  expect(check.status).toBe(0);
  expect(remoteProgram).not.toContain("stripTypeScriptTypes");
});

it("keeps the single remote program argument below Linux's conservative limit", () => {
  expect(Buffer.byteLength(remoteProgram!)).toBeLessThan(120 * 1024);
});

it("installs a valid thinking level through the generated destination program", async () => {
  const f = fixture(), adapter = create!(f.options);
  const file = { path: "settings.json", bytes: Buffer.from('{"defaultThinkingLevel":"xhigh"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(file), maximum: 1024 * 1024 });
  await adapter.installFiles(f.peer, [file], preview.fingerprint);
  expect(JSON.parse(readFileSync(join(f.agentDir, "settings.json"), "utf8"))).toEqual({ defaultThinkingLevel: "xhigh" });
});

it("the generated destination program rejects a substituted invalid thinking level", async () => {
  const f = fixture(); f.options.limits.chunkBytes = 1024;
  const adapter = create!(f.options), remote = f.remote.executeProvision.bind(f.remote);
  const file = { path: "settings.json", bytes: Buffer.from('{"defaultThinkingLevel":"high"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(file), maximum: 1024 * 1024 });
  const injected = Buffer.from('{"defaultThinkingLevel":"beyond"}');
  f.remote.executeProvision = async (peer, request) => {
    if (request.action !== "install-files") return remote(peer, request);
    const sent = request.file as { path: string; mode: number; chunks: { name: string; size: number; sha256: string }[] };
    expect(sent.chunks).toHaveLength(1);
    writeFileSync(join(f.globalRoot, "roam", "provision", "op-1", sent.chunks[0].name), injected, { mode: 0o600 });
    const chunk = { ...sent.chunks[0], size: injected.length, sha256: createHash("sha256").update(injected).digest("hex") };
    return remote(peer, { ...request, file: { ...sent, chunks: [chunk] } });
  };
  await expect(adapter.installFiles(f.peer, [file], preview.fingerprint)).rejects.toMatchObject({ code: "invalid-file" });
  expect(existsSync(join(f.agentDir, "settings.json"))).toBe(false);
});

it("refuses unlisted settings at the destination even if a caller bypasses the preview", async () => {
  const f = fixture(), adapter = create!(f.options);
  const bytes = Buffer.from('{"theme":"sample","defaultProjectTrust":"always"}');
  const allowed = { path: "settings.json", bytes: Buffer.from('{"theme":"sample"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(allowed), maximum: 1024 * 1024 });
  await expect(adapter.installFiles(f.peer, [{ path: "settings.json", bytes, mode: 0o600 }], preview.fingerprint))
    .rejects.toMatchObject({ code: "selection-not-allowed" });
  expect(existsSync(join(f.agentDir, "settings.json"))).toBe(false);
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it("reports invalid box settings by name without writing the file or a backup", async () => {
  const f = fixture(), adapter = create!(f.options), target = join(f.agentDir, "settings.json");
  writeFileSync(target, "[broken", { mode: 0o600 });
  await expect(adapter.installFiles(f.peer, [{ path: "settings.json", bytes: Buffer.from('{"theme":"sample"}'), mode: 0o600 }], "a".repeat(64)))
    .rejects.toMatchObject({ code: "invalid-destination-settings" });
  expect(readFileSync(target, "utf8")).toBe("[broken");
  expect(existsSync(`${target}.spider-roam.bak`)).toBe(false);
});

it("merges credential-bearing settings through private staging and the approved fence", async () => {
  const f = fixture(), adapter = create!(f.options), target = join(f.agentDir, "settings.json"), secret = "fixture-secret";
  writeFileSync(target, '{"defaultModel":"old-model","defaultProjectTrust":"never"}', { mode: 0o600 });
  const file = { path: "settings.json", bytes: Buffer.from(JSON.stringify({ defaultModel: `https://models.invalid/?token=${secret}` })), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(file), maximum: 1024 * 1024 });
  await adapter.installCredentialFiles(f.peer, [file], ["settings"], preview.fingerprint);
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ defaultModel: `https://models.invalid/?token=${secret}`, defaultProjectTrust: "never" });
  expect(f.writes).toEqual([]); expect(JSON.stringify(f.requests)).not.toContain(secret);
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it("rejects a credential substituted into a public batch at the destination", async () => {
  const f = fixture(), adapter = create!(f.options), remote = f.remote.executeProvision.bind(f.remote);
  const injected = Buffer.from('{"apiKey":"fixture-secret"}');
  f.remote.executeProvision = async (peer, request) => {
    if (request.action !== "install-files") return remote(peer, request);
    const file = request.file as { path: string; mode: number; chunks: { name: string; size: number; sha256: string }[] };
    expect(file.chunks).toHaveLength(1);
    writeFileSync(join(f.globalRoot, "roam", "provision", "op-1", file.chunks[0].name), injected, { mode: 0o600 });
    const chunk = { ...file.chunks[0], size: injected.length, sha256: createHash("sha256").update(injected).digest("hex") };
    return remote(peer, { ...request, file: { ...file, chunks: [chunk] } });
  };
  await expect(adapter.installFiles(f.peer, [{ path: "keybindings.json", bytes: Buffer.from('{"apiKey":"$K"}'), mode: 0o600 }]))
    .rejects.toMatchObject({ code: "credential-file-requires-consent" });
  expect(existsSync(join(f.agentDir, "keybindings.json"))).toBe(false);
});

it("rejects private credentials whose provider was changed after local validation", async () => {
  const f = fixture(), adapter = create!(f.options), remote = f.remote.executeProvision.bind(f.remote);
  f.remote.executeProvision = (peer, request) => remote(peer, request.action === "install-files" ? { ...request, providers: ["other"] } : request);
  const bytes = Buffer.from('{"providers":{"demo":{"apiKey":"fixture-secret"}}}');
  await expect(adapter.installCredentialFiles(f.peer, [{ path: "models.json", bytes, mode: 0o600 }], ["demo"]))
    .rejects.toMatchObject({ code: "provider-consent-required" });
  expect(existsSync(join(f.agentDir, "models.json"))).toBe(false);
});

it.each(["size", "sha256"] as const)("rejects a selected file with a changed chunk %s", async field => {
  const f = fixture(); f.options.limits.chunkBytes = 1024;
  const adapter = create!(f.options), remote = f.remote.executeProvision.bind(f.remote);
  f.remote.executeProvision = (peer, request) => {
    if (request.action !== "install-files") return remote(peer, request);
    const file = request.file as { path: string; mode: number; chunks: { name: string; size: number; sha256: string }[] };
    const chunk = file.chunks[0];
    const changed = field === "size" ? { ...chunk, size: chunk.size + 1 } : { ...chunk, sha256: "0".repeat(64) };
    return remote(peer, { ...request, file: { ...file, chunks: [changed] } });
  };
  await expect(adapter.installFiles(f.peer, [{ path: "keybindings.json", bytes: Buffer.from('{"key":"value"}'), mode: 0o600 }]))
    .rejects.toMatchObject({ code: "chunk-mismatch" });
  expect(existsSync(join(f.agentDir, "keybindings.json"))).toBe(false);
});

it("rejects a file assembled from mixed public and private chunks", async () => {
  const f = fixture({ chunkBytes: 32 }), adapter = create!(f.options), remote = f.remote.executeProvision.bind(f.remote);
  f.remote.executeProvision = async (peer, request) => {
    if (request.action !== "install-files") return remote(peer, request);
    const file = request.file as { path: string; mode: number; chunks: { name: string; size: number; sha256: string }[] };
    expect(file.chunks.length).toBeGreaterThan(1);
    const stage = join(f.globalRoot, "roam", "provision", "op-1"), name = `secret-file-${"a".repeat(32)}`;
    writeFileSync(join(stage, name), readFileSync(join(stage, file.chunks[0].name)), { mode: 0o600 });
    return remote(peer, { ...request, file: { ...file, chunks: [{ ...file.chunks[0], name }, ...file.chunks.slice(1)] } });
  };
  const bytes = Buffer.from(JSON.stringify({ value: "x".repeat(60) }));
  await expect(adapter.installFiles(f.peer, [{ path: "keybindings.json", bytes, mode: 0o600 }])).rejects.toMatchObject({ code: "invalid-chunks" });
  expect(existsSync(join(f.agentDir, "keybindings.json"))).toBe(false);
});

it("rejects an unguarded settings batch before staging any bytes", async () => {
  const f = fixture(), adapter = create!(f.options);
  await expect(adapter.installFiles(f.peer, [{ path: "settings.json", bytes: Buffer.from('{"theme":"source-theme"}'), mode: 0o600 }]))
    .rejects.toMatchObject({ code: "invalid-settings-preview" });
  expect(existsSync(join(f.agentDir, "settings.json"))).toBe(false);
  expect(f.requests.some(call => call.action === "prepare" || call.action === "install-files")).toBe(false); expect(f.writes).toEqual([]);
});

it("rejects a settings write if its fingerprint is stripped in transit", async () => {
  const f = fixture(), adapter = create!(f.options);
  const file = { path: "settings.json", bytes: Buffer.from('{"theme":"source-theme"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(file), maximum: 1024 * 1024 });
  const remote = f.remote.executeProvision.bind(f.remote);
  f.remote.executeProvision = (peer, request) => {
    if (request.action !== "install-files") return remote(peer, request);
    const { expectedSettingsFingerprint: _stripped, ...unguarded } = request;
    return remote(peer, unguarded);
  };
  await expect(adapter.installFiles(f.peer, [file], preview.fingerprint)).rejects.toMatchObject({ code: "invalid-settings-preview" });
  expect(existsSync(join(f.agentDir, "settings.json"))).toBe(false);
});

it("preserves precise box-only numbers in the generated destination program", async () => {
  const f = fixture(), adapter = create!(f.options), target = join(f.agentDir, "settings.json");
  writeFileSync(target, '{"theme":"old-theme","large":9007199254740993,"nested":{"huge":1e400}}', { mode: 0o600 });
  const file = { path: "settings.json", bytes: Buffer.from('{"theme":"source-theme"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(file), maximum: 1024 * 1024 });
  await adapter.installFiles(f.peer, [file], preview.fingerprint);
  const result = readFileSync(target, "utf8");
  expect(result).toContain('"large": 9007199254740993'); expect(result).toContain('"huge": 1e400');
  expect(JSON.parse(result).theme).toBe("source-theme");
});

it("fences a settings short write against edits made after preview", async () => {
  const f = fixture(), adapter = create!(f.options), target = join(f.agentDir, "settings.json");
  writeFileSync(target, '{"theme":"old-theme","defaultProjectTrust":"never"}', { mode: 0o600 });
  const file = { path: "settings.json", bytes: Buffer.from('{"theme":"source-theme"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(file), maximum: 1024 * 1024 });
  const edited = '{"theme":"external-edit","defaultProjectTrust":"never"}'; writeFileSync(target, edited, { mode: 0o600 });
  await expect(adapter.installFiles(f.peer, [file], preview.fingerprint)).rejects.toMatchObject({ code: "settings-preview-changed" });
  expect(readFileSync(target, "utf8")).toBe(edited); expect(existsSync(`${target}.spider-roam.bak`)).toBe(false);
});

it("replays a lost settings merge reply without changing bytes or replacing its backup", async () => {
  const f = fixture(), adapter = create!(f.options), target = join(f.agentDir, "settings.json"), backup = `${target}.spider-roam.bak`;
  const original = '{"theme":"old-theme","defaultProjectTrust":"never"}'; writeFileSync(target, original, { mode: 0o600 });
  const file = { path: "settings.json", bytes: Buffer.from('{"theme":"source-theme"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(file), maximum: 1024 * 1024 });
  const remote = f.remote.executeProvision.bind(f.remote); let lost = false;
  f.remote.executeProvision = async (peer, request) => {
    const result = await remote(peer, request);
    if (request.action === "install-files" && !lost) { lost = true; throw Object.assign(new Error("reply lost"), { code: "cli-timeout" }); }
    return result;
  };
  await adapter.installFiles(f.peer, [file], preview.fingerprint);
  expect(lost).toBe(true); expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ theme: "source-theme", defaultProjectTrust: "never" });
  const first = readFileSync(target), inode = lstatSync(target).ino;
  expect(readFileSync(backup, "utf8")).toBe(original);
  await adapter.installFiles(f.peer, [file], preview.fingerprint);
  expect(readFileSync(target)).toEqual(first); expect(lstatSync(target).ino).toBe(inode); expect(readFileSync(backup, "utf8")).toBe(original);
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it("rejects changed file bytes for the same operation before overwriting the destination", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!(f.options);
  const first = { path: "settings.json", bytes: Buffer.from('{"theme":"first"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(first), maximum: 1024 * 1024 });
  await adapter.installFiles(f.peer, [first], preview.fingerprint);
  await expect(adapter.installFiles(f.peer, [{ path: "settings.json", bytes: Buffer.from('{"theme":"second"}'), mode: 0o600 }], preview.fingerprint))
    .rejects.toMatchObject({ code: "operation-arguments-changed" });
  expect(readFileSync(join(f.agentDir, "settings.json"), "utf8")).toBe('{"theme":"first"}');
});

it("replays a lost secret-chunk reply and rejects changed secret bytes under the same operation", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture({ chunkBytes: 32 }), execute = f.remote.executeProvision.bind(f.remote); let replayed = false;
  f.remote.executeProvision = async (peer, request) => {
    const result = await execute(peer, request);
    if (request.action === "secret-chunk" && typeof request.offset === "number" && request.offset > 0 && !replayed) {
      replayed = true; throw Object.assign(new Error("reply lost"), { code: "cli-timeout" });
    }
    return result;
  };
  const adapter = create!(f.options), auth = adapter.auth(f.peer, "op-1"), first = Buffer.alloc(80, 65);
  const staged = auth.stage(first); await expect(staged).resolves.toHaveProperty("file");
  const stage = await staged; expect(replayed).toBe(true); await auth.remove(stage);
  const retry = adapter.auth(f.peer, "op-1");
  await expect(retry.stage(Buffer.alloc(80, 66))).rejects.toMatchObject({ code: "operation-arguments-changed" });
  await retry.remove(null);
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1")).filter(name => name.startsWith("secret-"))).toEqual([]);
});

it("uses bounded hc file writes to install only selected files", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture({ chunkBytes: 32 }), adapter = create!(f.options);
  writeFileSync(join(f.agentDir, "AGENTS.md"), "old", { mode: 0o600 });
  const bytes = Buffer.from("new instructions spanning several small chunks");
  await adapter.installFiles(f.peer, [{ path: "AGENTS.md", bytes, mode: 0o600 }]);
  expect(readFileSync(join(f.agentDir, "AGENTS.md"))).toEqual(bytes);
  expect(readFileSync(join(f.agentDir, "AGENTS.md.spider-roam.bak"), "utf8")).toBe("old");
  expect(f.writes.length).toBeGreaterThan(1);
  expect(f.writes.every(item => item.bytes.length <= 32)).toBe(true);
  expect(lstatSync(join(f.agentDir, "AGENTS.md")).mode & 0o777).toBe(0o600);
});

it("cleans interrupted secret and doctor staging while retaining unrelated artifacts", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!(f.options), stage = join(f.globalRoot, "roam", "provision", "op-1");
  mkdirSync(stage, { recursive: true, mode: 0o700 }); mkdirSync(join(stage, "doctor-orphan"), { mode: 0o700 });
  writeFileSync(join(stage, "secret-orphan"), "fixture-secret", { mode: 0o600 });
  writeFileSync(join(stage, "doctor-orphan", "auth.json"), "fixture-secret", { mode: 0o600 });
  writeFileSync(join(stage, ".secret-11111111-1111-4111-8111-111111111111.tmp"), "fixture-secret", { mode: 0o600 });
  writeFileSync(join(stage, "public-keep"), "keep", { mode: 0o600 });
  const prior = join(f.globalRoot, "roam", "provision", "prior-op"); mkdirSync(prior, { mode: 0o700 });
  writeFileSync(join(prior, "secret-orphan"), "fixture-secret", { mode: 0o600 });
  await adapter.cleanupSecrets(f.peer);
  expect(readdirSync(stage)).toEqual(["public-keep"]);
  expect(readdirSync(prior)).toEqual([]);
  expect(JSON.stringify(f.requests)).not.toContain("fixture-secret");
});

it("replays a lost selected-file reply once without losing the backup or accepting changed bytes", async () => {
  const f = fixture(), adapter = create!(f.options);
  mkdirSync(join(f.agentDir, "themes"), { recursive: true, mode: 0o700 });
  const target = join(f.agentDir, "themes", "custom.json"), backup = `${target}.spider-roam.bak`;
  writeFileSync(target, "previous", { mode: 0o600 });
  writeFileSync(join(f.agentDir, "unrelated"), "keep", { mode: 0o600 });
  const remote = f.remote.executeProvision.bind(f.remote); let lost = false;
  f.remote.executeProvision = async (peer, request) => {
    const result = await remote(peer, request);
    if (request.action === "install-files" && !lost) { lost = true; throw Object.assign(new Error("reply lost"), { code: "cli-timeout" }); }
    return result;
  };
  const file = { path: "themes/custom.json", bytes: Buffer.from('{"name":"night"}'), mode: 0o600 as const };
  await adapter.installFiles(f.peer, [file]);
  expect(lost).toBe(true); expect(readFileSync(target)).toEqual(file.bytes); expect(readFileSync(backup, "utf8")).toBe("previous");
  const inode = lstatSync(target).ino, backupInode = lstatSync(backup).ino;
  await adapter.installFiles(f.peer, [file]);
  expect(lstatSync(target).ino).toBe(inode); expect(lstatSync(backup).ino).toBe(backupInode);
  await expect(adapter.installFiles(f.peer, [{ ...file, bytes: Buffer.from('{"name":"light"}') }]))
    .rejects.toMatchObject({ code: "operation-arguments-changed" });
  expect(readFileSync(target)).toEqual(file.bytes); expect(readFileSync(backup, "utf8")).toBe("previous");
  expect(readFileSync(join(f.agentDir, "unrelated"), "utf8")).toBe("keep");
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it("refuses a destination symlink without altering its target and cleans transferred chunks", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!(f.options), outside = join(f.root, "outside");
  writeFileSync(outside, "keep", { mode: 0o600 }); symlinkSync(outside, join(f.agentDir, "AGENTS.md"));
  await expect(adapter.installFiles(f.peer, [{ path: "AGENTS.md", bytes: Buffer.from("new"), mode: 0o600 }])).rejects.toThrow();
  expect(readFileSync(outside, "utf8")).toBe("keep");
  expect(lstatSync(join(f.agentDir, "AGENTS.md")).isSymbolicLink()).toBe(true);
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it.each(["invalid-limits", "invalid-staging-name", "invalid-release-request", "unknown-provision-action", "provision-transport-failed"] as const)
("preserves the known adapter error %s", async code => {
  const f = fixture();
  f.remote.executeProvision = async () => { throw Object.assign(new Error("untrusted detail"), { code }); };
  await expect(create!(f.options).switchover(f.peer, "op-1")).rejects.toMatchObject({ code });
});

it("reports the missing Node type-stripping feature to adapter callers", async () => {
  const f = fixture();
  f.remote.executeProvision = async () => { throw new UnsupportedProvisioningNodeError(); };
  await expect(create!(f.options).switchover(f.peer, "op-1")).rejects.toMatchObject({
    code: "provision-failed",
    message: "Node's stripTypeScriptTypes feature is unavailable; provisioning needs a Node version that provides it.",
  });
});

it("does not expose a spoofed missing-feature error", async () => {
  const f = fixture();
  f.remote.executeProvision = async () => {
    throw Object.assign(new Error("fixture-secret"), { name: "UnsupportedProvisioningNodeError" });
  };
  await expect(create!(f.options).switchover(f.peer, "op-1")).rejects.toMatchObject({
    code: "provision-failed", message: "Provisioning switchover failed (provision-failed)",
  });
});

it("does not expose credential-like remote error codes or messages", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), original = f.remote.executeProvision;
  f.remote.executeProvision = async (peer, request) => {
    if (request.action === "secret-chunk") throw Object.assign(new Error("fixture-secret"), { code: "fixture-secret" });
    return original(peer, request);
  };
  const adapter = create!(f.options); let caught: unknown;
  try { await adapter.installCredentialFiles(f.peer, [{ path: "models.json", bytes: Buffer.from('{"providers":{"demo":{"apiKey":"fixture-secret"}}}'), mode: 0o600 }], ["demo"]); } catch (error) { caught = error; }
  expect(caught).toBeTruthy();
  expect(String(caught)).not.toContain("fixture-secret");
  expect(JSON.stringify(caught)).not.toContain("fixture-secret");
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it("transfers commented Pi model definitions unchanged when they contain only an environment reference", async () => {
  const f = fixture(), adapter = create!(f.options);
  const models = '{\n// portable reference\n"providers":{"demo":{"apiKey":"${DEMO_KEY}",}},\n}\n';
  await adapter.installFiles(f.peer, [{ path: "models.json", bytes: Buffer.from(models), mode: 0o600 }]);
  expect(readFileSync(join(f.agentDir, "models.json"), "utf8")).toBe(models);
  expect(f.writes.length).toBeGreaterThan(0);
});

it("refuses a credential assignment in a model comment on the public file channel", async () => {
  const f = fixture(), adapter = create!(f.options);
  const models = '{\n// token: fixture-secret\n"providers":{"demo":{"apiKey":"${DEMO_KEY}"}}\n}';
  await expect(adapter.installFiles(f.peer, [{ path: "models.json", bytes: Buffer.from(models), mode: 0o600 }]))
    .rejects.toMatchObject({ code: "credential-file-requires-consent" });
  expect(f.writes).toEqual([]); expect(f.requests).toEqual([]);
});

it("snapshots public model bytes before asynchronous staging can change the caller buffer", async () => {
  const f = fixture(), adapter = create!(f.options);
  const bytes = Buffer.from('{"providers":{"demo":{"apiKey":"${MODEL_TOKEN}"}}}'), expected = Buffer.from(bytes);
  const position = bytes.indexOf("${MODEL_TOKEN}");
  f.remote.transport.resolve = async peer => { bytes.write("fixture-secret", position); return peer; };
  await adapter.installFiles(f.peer, [{ path: "models.json", bytes, mode: 0o600 }]);
  expect(bytes.toString("utf8")).toContain("fixture-secret");
  expect(readFileSync(join(f.agentDir, "models.json"))).toEqual(expected);
  expect(Buffer.concat(f.writes.map(write => write.bytes))).toEqual(expected);
  expect(Buffer.concat(f.writes.map(write => write.bytes)).toString("utf8")).not.toContain("fixture-secret");
});

it("refuses credential-bearing model definitions on the public file channel", async () => {
  const f = fixture(), adapter = create!(f.options);
  const bytes = Buffer.from('{"providers":{"demo":{"apiKey":"fixture-secret"}}}');
  await expect(adapter.installFiles(f.peer, [{ path: "models.json", bytes, mode: 0o600 }]))
    .rejects.toMatchObject({ code: "credential-file-requires-consent" });
  expect(f.writes).toEqual([]); expect(f.requests).toEqual([]);
  expect(existsSync(join(f.agentDir, "models.json"))).toBe(false);
});

it("snapshots private model bytes and provider names before asynchronous staging", async () => {
  const f = fixture(), adapter = create!(f.options), providers = ["demo"];
  const bytes = Buffer.from('{"providers":{"demo":{"apiKey":"fixture-secret"}}}'), expected = Buffer.from(bytes);
  const remote = f.remote.executeProvision.bind(f.remote), seen: unknown[] = [];
  f.remote.executeProvision = async (peer, request) => {
    if (request.action === "secret-chunk" || request.action === "install-files") seen.push(request.providers);
    return remote(peer, request);
  };
  f.remote.transport.resolve = async peer => { bytes.write("evil", bytes.indexOf("demo")); providers[0] = "evil"; return peer; };
  await adapter.installCredentialFiles(f.peer, [{ path: "models.json", bytes, mode: 0o600 }], providers);
  expect(bytes.toString("utf8")).toContain("evil"); expect(providers).toEqual(["evil"]);
  expect(readFileSync(join(f.agentDir, "models.json"))).toEqual(expected);
  expect(seen.length).toBeGreaterThan(0); expect(seen.every(value => JSON.stringify(value) === '["demo"]')).toBe(true);
  expect(f.writes).toEqual([]);
});

it("refuses private model credentials for a provider omitted from the transfer consent", async () => {
  const f = fixture(), adapter = create!(f.options);
  const models = Buffer.from('{"providers":{"other":{"apiKey":"fixture-secret"}}}');
  await expect(adapter.installCredentialFiles(f.peer, [{ path: "models.json", bytes: models, mode: 0o600 }], ["demo"]))
    .rejects.toMatchObject({ code: "provider-consent-required" });
  expect(f.writes).toEqual([]); expect(f.requests).toEqual([]);
  expect(existsSync(join(f.agentDir, "models.json"))).toBe(false);
});

it("uses private stdin rather than hc file writes for credential-bearing settings", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture({ chunkBytes: 32 }), adapter = create!(f.options), secret = Buffer.from('{"providers":{"example":{"apiKey":"fixture-secret"}}}');
  await adapter.installCredentialFiles(f.peer, [{ path: "models.json", bytes: secret, mode: 0o600 }], ["example"]);
  expect(readFileSync(join(f.agentDir, "models.json"))).toEqual(secret);
  expect(f.writes).toEqual([]);
  expect(f.requests.every(item => !JSON.stringify(item.argv).includes("fixture-secret"))).toBe(true);
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it("sends auth only through private stdin staging and removes it", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture({ chunkBytes: 32 }), execute = f.remote.executeProvision.bind(f.remote), modes: number[] = [];
  f.remote.executeProvision = async (peer, request) => {
    const result = await execute(peer, request);
    if (request.action === "secret-chunk") {
      const stage = join(f.globalRoot, "roam", "provision", "op-1");
      modes.push(lstatSync(stage).mode & 0o777, lstatSync(join(stage, String(request.name))).mode & 0o777);
    }
    return result;
  };
  const adapter = create!(f.options), source = join(f.root, "source"); mkdirSync(source, { mode: 0o700 });
  writeFileSync(join(source, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture-secret" } }), { mode: 0o600 });
  const journal: Journal = { begin: () => ({ kind: "pending", result: null }), record() {},
    read: () => [{ action: "provision-consent", result: { approved: true, target: f.peer.alias, machineId: f.peer.machineId, providers: ["github-copilot"] } }] };
  await copyPiAuth({ sourceRoot: source, peer: f.peer, operationId: "op-1", providers: ["github-copilot"], journal, maxBytes: 4096 }, adapter.auth(f.peer, "op-1"));
  expect(JSON.parse(readFileSync(join(f.agentDir, "auth.json"), "utf8"))).toEqual({ "github-copilot": { type: "oauth", access: "fixture-secret" } });
  expect(f.writes).toEqual([]);
  expect(f.requests.some(item => item.action === "secret-chunk")).toBe(true);
  expect(modes.length).toBeGreaterThan(0);
  expect(modes.every((mode, index) => mode === (index % 2 === 0 ? 0o700 : 0o600))).toBe(true);
  expect(f.requests.every(item => !JSON.stringify(item.argv).includes("fixture-secret"))).toBe(true);
  const stage = join(f.globalRoot, "roam", "provision", "op-1");
  expect(readdirSync(stage).filter(name => name.startsWith("secret-"))).toEqual([]);
  const intents = join(f.globalRoot, "roam", "provision-intents", "op-1");
  expect(lstatSync(intents).mode & 0o777).toBe(0o700);
  for (const name of readdirSync(intents)) {
    expect(lstatSync(join(intents, name)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(intents, name), "utf8")).not.toContain("fixture-secret");
  }
  expect(lstatSync(join(f.agentDir, "auth.json")).mode & 0o777).toBe(0o600);
});

function readyExecutables(f: ReturnType<typeof fixture>, wrongSession = false) {
  const piLog = join(f.root, "pi-calls"), piDir = dirname(f.peer.pi); mkdirSync(piDir, { recursive: true, mode: 0o700 });
  const pi = `#!${process.execPath}\nimport fs from 'node:fs'; const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(piLog)},JSON.stringify(args)+'\\n');\nif(args[0]==='auth') process.exit(0);\nconst file=args[args.indexOf('--session')+1], header=JSON.parse(fs.readFileSync(file,'utf8').split('\\n')[0]); fs.readFileSync(0,'utf8');\nconsole.log(JSON.stringify({id:'probe',type:'response',command:'get_state',success:true,data:{sessionFile:file,sessionId:${wrongSession ? "'different'" : "header.id"}}}));\n`;
  writeFileSync(f.peer.pi, pi, { mode: 0o700 });
  const sdk = join(f.npmPrefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  mkdirSync(dirname(sdk), { recursive: true, mode: 0o700 });
  writeFileSync(sdk, "export class DefaultResourceLoader { async reload() {} getExtensions() { return { errors: [], extensions: [{ tools: new Map([['spider', {}]]) }] }; } }", { mode: 0o600 });
  const native = join(f.releaseRoot, "node_modules", "better-sqlite3"), vec = join(f.releaseRoot, "node_modules", "sqlite-vec");
  mkdirSync(native, { recursive: true, mode: 0o700 }); mkdirSync(vec, { recursive: true, mode: 0o700 });
  writeFileSync(join(f.releaseRoot, "package.json"), '{"type":"module"}', { mode: 0o600 });
  writeFileSync(join(native, "package.json"), '{"main":"index.cjs"}', { mode: 0o600 });
  writeFileSync(join(native, "index.cjs"), "module.exports = class Database { prepare() { return { get: () => ({ value: 1 }) }; } loadExtension() {} exec() {} close() {} };", { mode: 0o600 });
  writeFileSync(join(vec, "package.json"), '{"main":"index.cjs"}', { mode: 0o600 });
  writeFileSync(join(vec, "index.cjs"), "exports.getLoadablePath = () => 'fixture';", { mode: 0o600 });
  mkdirSync(join(f.releaseRoot, "dist", "intercom"), { recursive: true, mode: 0o700 });
  writeFileSync(join(f.releaseRoot, "dist", "extension.js"), "export default () => {};", { mode: 0o600 });
  writeFileSync(join(f.releaseRoot, "dist", "intercom", "broker.mjs"), "fixture", { mode: 0o600 });
  return piLog;
}

async function withReadinessBroker<T>(f: ReturnType<typeof fixture>, features: string[], work: () => Promise<T>, identity = "spider"): Promise<T> {
  const intercom = join(f.agentDir, "intercom"), socket = join(intercom, "broker.sock");
  mkdirSync(intercom, { recursive: true, mode: 0o700 });
  const server = join(f.root, "broker-fixture.mjs");
  writeFileSync(server, `import net from 'node:net'; import fs from 'node:fs';
const server=net.createServer(socket=>{ let data=Buffer.alloc(0); socket.on('error',()=>{}); socket.on('data',chunk=>{
 data=Buffer.concat([data,chunk]); if(data.length<4||data.length<4+data.readUInt32BE(0))return;
 const request=JSON.parse(data.subarray(4,4+data.readUInt32BE(0))); const body=Buffer.from(JSON.stringify({type:'health_ok',requestId:request.requestId,protocol:'pi-intercom',version:1,implementation:${JSON.stringify(identity)},features:${JSON.stringify(features)}}));
 const header=Buffer.alloc(4); header.writeUInt32BE(body.length); socket.write(Buffer.concat([header,body])); }); });
server.listen(${JSON.stringify(socket)},()=>{fs.chmodSync(${JSON.stringify(socket)},0o600); console.log('fixture-ready');});`, { mode: 0o600 });
  const child = startTestBroker(process.execPath, [server], { env: { ...process.env, HOME: f.home, PI_CODING_AGENT_DIR: f.agentDir }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture broker did not start")), 3000);
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`fixture broker exited ${code}`)); });
      child.stdout!.on("data", chunk => { if (String(chunk).includes("fixture-ready")) { clearTimeout(timer); resolve(); } });
    });
    return await work();
  } finally { await stopTestBroker(child); }
}
function readyIntercomDeclarations(f: ReturnType<typeof fixture>): void {
  readyExecutables(f);
  const sdk = join(f.npmPrefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  // Intercom checks need Pi's real package resolver, not the unrelated extension-loader probe.
  symlinkSync(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "core"), join(dirname(sdk), "core"));
  const scripts = join(f.releaseRoot, "scripts"), extensions = join(f.agentDir, "extensions");
  mkdirSync(scripts, { mode: 0o700 }); mkdirSync(extensions, { mode: 0o700 });
  copyFileSync(join(process.cwd(), "scripts", "extension-shim.mjs"), join(scripts, "extension-shim.mjs"));
  copyFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), join(scripts, "intercom-switchover.mjs"));
  writeFileSync(join(extensions, "spider.ts"), extensionShim(join(f.releaseRoot, "dist", "extension.js")), { mode: 0o600 });
  writeFileSync(join(f.releaseRoot, "package.json"), JSON.stringify({ name: "@guru-irl/spider", type: "module", pi: { extensions: ["./dist/extension.js"] } }), { mode: 0o600 });
  writeFileSync(join(f.agentDir, "settings.json"), "{}", { mode: 0o600 });
}

it.each([false, true])("recognizes the packaged entry and detects a second Spider shim (duplicate: %s)", async duplicate => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  copyFileSync(join(process.cwd(), "scripts", "package-extension.ts"), join(f.releaseRoot, "scripts", "package-extension.ts"));
  writeFileSync(join(f.releaseRoot, "package.json"), JSON.stringify({ name: "@guru-irl/spider", type: "module", pi: { extensions: ["./scripts/package-extension.ts"] } }), { mode: 0o600 });
  if (!duplicate) unlinkSync(join(f.agentDir, "extensions", "spider.ts"));
  writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ packages: [f.releaseRoot] }), { mode: 0o600 });
  await withReadinessBroker(f, ["intercom-link-v1"], async () => {
    expect(await create!(f.options).verifyPeer()).toMatchObject({
      intercomUnique: !duplicate,
      intercomEvidence: { settings: duplicate ? "settings-spider-duplicate" : "settings-unique", otherExtensions: [] },
    });
  });
});

it("accepts remote readiness when the broker only advertises intercom-link-v1", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  const result = await withReadinessBroker(f, ["intercom-link-v1"], () => create!(f.options).verifyPeer());
  expect(result).toMatchObject({ intercomUnique: true, legacyDrained: true, intercomLink: true,
    intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-private-agent", intercomLink: "intercom-link-v1", otherExtensions: [] } });
});

it.each(["federation-v1", "intercom-link-poll-v1"])("rejects remote readiness when the broker only advertises %s", async feature => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  const result = await withReadinessBroker(f, [feature], () => create!(f.options).verifyPeer());
  expect(result).toMatchObject({ intercomUnique: true, legacyDrained: false, intercomLink: false,
    intercomEvidence: { legacy: "intercom-link-feature-missing", intercomLink: "intercom-link-feature-missing" } });
});

describe("real remote readiness verification", () => {
  let result: Awaited<ReturnType<ReturnType<Factory>["verifyPeer"]>>;
  beforeAll(async () => {
    const f = fixture({ short: true }); readyIntercomDeclarations(f);
    result = await withReadinessBroker(f, ["intercom-exchange-v1", "intercom-link-v1"], () => create!(f.options).verifyPeer());
  });
  it.each([
    ["settings-unique", "intercomUnique"], ["legacy broker drained", "legacyDrained"], ["intercom-link-v1", "intercomLink"],
  ] as const)("proves %s through real remote verification", (_label, key) => {
    expect(result[key]).toBe(true);
  });
});

it.each([
  ["legacy declaration", "intercomUnique", "settings", "legacy-extension-declared"],
  ["pending legacy ask", "legacyDrained", "legacy", "legacy-pending-asks"],
  ["unsafe agent directory", "legacyDrained", "legacy", "intercom-agent-unsafe"],
  ["unsafe broker socket", "legacyDrained", "legacy", "intercom-socket-unsafe"],
  ["missing link flag", "intercomLink", "intercomLink", "intercom-link-feature-missing"],
] as const)("keeps %s unready with its named reason", async (scenario, key, evidence, reason) => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  if (scenario === "legacy declaration") writeFileSync(join(f.agentDir, "settings.json"), '{"packages":["npm:pi-intercom"]}', { mode: 0o600 });
  if (scenario === "pending legacy ask") {
    mkdirSync(join(f.agentDir, "intercom"), { mode: 0o700 });
    mkdirSync(join(f.agentDir, "intercom", "pending-asks"), { mode: 0o700 });
    writeFileSync(join(f.agentDir, "intercom", "pending-asks", "ask.json"), "{}", { mode: 0o600 });
  }
  await withReadinessBroker(f, scenario === "missing link flag" ? ["intercom-exchange-v1"] : ["intercom-exchange-v1", "intercom-link-v1"], async () => {
    if (scenario === "unsafe agent directory") chmodSync(f.agentDir, 0o777);
    if (scenario === "unsafe broker socket") chmodSync(join(f.agentDir, "intercom", "broker.sock"), 0o666);
    const result = await create!(f.options).verifyPeer();
    expect(result[key]).toBe(false);
    expect(result).toMatchObject({ intercomEvidence: { [evidence]: reason } });
  });
});

it("starts the real Spider broker on a fresh box and then proves broker health", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: f.home };
  installBoxEnrollment(f.globalRoot, f.peer.machineId, "00000000-0000-4000-8000-000000000001", "herdr-core.service", { corePin: {
    binary: f.peer.core, coreId: "fixture-core", socket: selectedSocket(env), sessionNamespace: env.HC_SESSION || "default",
    stateHome: env.XDG_STATE_HOME || join(f.home, ".local/state"), configHome: env.XDG_CONFIG_HOME || join(f.home, ".config"),
  } });
  writeFileSync(join(f.globalRoot, "roam", "active-release.json"), JSON.stringify(f.releaseRoot), { mode: 0o600 });
  vi.stubEnv("HOME", f.home); vi.stubEnv("SPIDER_GLOBAL_ROOT", f.globalRoot); vi.stubEnv("PI_CODING_AGENT_DIR", f.agentDir);
  const out: string[] = [], err: string[] = [];
  let pid: number | undefined;
  try {
    expect(existsSync(join(f.agentDir, "intercom", "broker.sock"))).toBe(false);
    expect(await roamMain(["--global-root", f.globalRoot, "roam", "intercom", "start-broker"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    const reply = JSON.parse(out.join(""));
    expect(reply).toMatchObject({ version: 1, kind: "intercom-broker-start", ok: true, machineId: f.peer.machineId,
      doctor: { enabled: false, diagnostics: expect.any(Array), consumers: expect.any(Array) } });
    expect(reply.doctor.diagnostics.filter((row: { severity: string; reason: string }) => row.severity === "block" && /^intercom-/.test(row.reason))).toEqual([]);
    pid = Number(readFileSync(join(f.agentDir, "intercom", "broker.pid"), "utf8"));
    expect(Number.isSafeInteger(pid) && pid! > 1).toBe(true);
    expect(await create!(f.options).verifyPeer()).toMatchObject({ intercomUnique: true, legacyDrained: true, intercomLink: true });
    out.length = 0;
    expect(await roamMain(["--global-root", f.globalRoot, "roam", "intercom", "start-broker"], { out: text => out.push(text), err: text => err.push(text) })).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ ok: true, machineId: f.peer.machineId, doctor: { diagnostics: expect.any(Array) } });
    expect(Number(readFileSync(join(f.agentDir, "intercom", "broker.pid"), "utf8"))).toBe(pid);
  } finally { if (pid) try { process.kill(pid, "SIGTERM"); } catch { /* Fixture process already exited. */ } vi.unstubAllEnvs(); }
});

it("proves all three intercom checks against the real compiled Spider broker", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  const child = startTestBroker(process.execPath, [join(process.cwd(), "dist", "intercom", "broker.mjs")],
    { env: { ...process.env, HOME: f.home, PI_CODING_AGENT_DIR: f.agentDir }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("real fixture broker did not start")), 3000);
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`real fixture broker exited ${code}`)); });
      child.stdout!.on("data", chunk => { if (String(chunk).includes("Intercom broker started")) { clearTimeout(timer); resolve(); } });
    });
    expect(await create!(f.options).verifyPeer()).toMatchObject({ intercomUnique: true, legacyDrained: true, intercomLink: true,
      intercomEvidence: { settings: "settings-unique", legacy: "legacy-drained-private-agent", intercomLink: "intercom-link-v1", otherExtensions: [] } });
  } finally { await stopTestBroker(child); }
});

it("rejects two enabled Spider extension declarations", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ packages: [f.releaseRoot] }), { mode: 0o600 });
  await withReadinessBroker(f, ["intercom-link-v1"], async () => {
    expect(await create!(f.options).verifyPeer()).toMatchObject({ intercomUnique: false, intercomEvidence: { settings: "settings-spider-duplicate" } });
  });
});

it("detects a legacy package by its installed manifest even under a different directory name", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  const legacy = join(f.agentDir, "other-name"); mkdirSync(legacy, { mode: 0o700 });
  writeFileSync(join(legacy, "package.json"), JSON.stringify({ name: "pi-intercom", pi: { extensions: ["./index.js"] } }), { mode: 0o600 });
  writeFileSync(join(legacy, "index.js"), "export default () => {};", { mode: 0o600 });
  writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ packages: ["./other-name"] }), { mode: 0o600 });
  await withReadinessBroker(f, ["intercom-link-v1"], async () => {
    expect(await create!(f.options).verifyPeer()).toMatchObject({ intercomUnique: false, intercomEvidence: { settings: "legacy-extension-declared" } });
  });
});

it("blocks a declared scoped pi-intercom package even when it is not installed", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@someone/pi-intercom@1.2.3"] }), { mode: 0o600 });
  await withReadinessBroker(f, ["intercom-link-v1"], async () => {
    expect(await create!(f.options).verifyPeer()).toMatchObject({ intercomUnique: false, intercomEvidence: { settings: "legacy-extension-declared" } });
  });
});

it("allows an unrelated extension but lists it as unclassified", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  const other = join(f.agentDir, "ordinary-extension"); mkdirSync(other, { mode: 0o700 });
  writeFileSync(join(other, "package.json"), JSON.stringify({ name: "ordinary-extension", pi: { extensions: ["./index.js"] } }), { mode: 0o600 });
  writeFileSync(join(other, "index.js"), "export default () => {};", { mode: 0o600 });
  writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ packages: ["./ordinary-extension"] }), { mode: 0o600 });
  await withReadinessBroker(f, ["intercom-link-v1"], async () => {
    expect(await create!(f.options).verifyPeer()).toMatchObject({ intercomUnique: true,
      intercomEvidence: { settings: "settings-unique", otherExtensions: ["ordinary-extension"] } });
  });
});

it("does not trust link claims from a non-Spider health response", async () => {
  const f = fixture({ short: true }); readyIntercomDeclarations(f);
  await withReadinessBroker(f, ["intercom-link-v1"], async () => {
    expect(await create!(f.options).verifyPeer()).toMatchObject({ legacyDrained: false, intercomLink: false,
      intercomEvidence: { legacy: "intercom-broker-not-spider", intercomLink: "intercom-broker-not-spider" } });
  }, "legacy");
});

it("verifies offline pi auth, native modules, extension load and exact-session launch", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), log = readyExecutables(f), adapter = create!(f.options);
  writeFileSync(join(f.agentDir, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "fixture-secret", refresh: "fixture-refresh", expires: Date.now() + 60_000 } }), { mode: 0o600 });
  const verified = await adapter.verifyPeer();
  expect(verified).toMatchObject({ piSignedIn: true, nativeSqlite: true, extensionLoaded: true, exactSession: true, privateModes: true, bundledIntercom: true,
    intercomUnique: false, legacyDrained: false, intercomLink: false });
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  expect(calls.some(args => args[0] === "auth" && args.includes("--no-refresh") && args.includes("github-copilot"))).toBe(true);
  expect(calls.some(args => args.includes("--session") && args.includes("--offline"))).toBe(true);
  expect(JSON.stringify(calls)).not.toContain("fixture-secret");
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

function installEntryCheckingSdk(sdk: string): void {
  writeFileSync(sdk, `import { pathToFileURL } from 'node:url';
    export class DefaultResourceLoader {
      constructor(options) { this.file = options.additionalExtensionPaths[0]; this.errors = []; }
      async reload() { try { await import(pathToFileURL(this.file).href); } catch (error) { this.errors.push(error); } }
      getExtensions() { return { errors: this.errors, extensions: [{ tools: new Map([['spider', {}]]) }] }; }
    }`, { mode: 0o600 });
}

it.each(["missing", "broken"] as const)("marks the extension unready when its package entry is %s", async state => {
  const f = fixture(); readyExecutables(f);
  const sdk = join(f.npmPrefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
  installEntryCheckingSdk(sdk);
  if (state === "broken") {
    mkdirSync(join(f.releaseRoot, "scripts"), { recursive: true });
    writeFileSync(join(f.releaseRoot, "scripts", "package-extension.ts"), 'throw new Error("bad entry");');
  }
  expect((await create!(f.options).verifyPeer()).extensionLoaded).toBe(false);
});

function skipMissingIntercomResolver(f: ReturnType<typeof fixture>): void {
  // These two cases have no switchover script. Return the same failed probe as
  // the resolver child, without loading Pi's package manager before that failure.
  const switchover = join(f.releaseRoot, "scripts", "intercom-switchover.mjs");
  f.launchState.prelude += `{
    const original = paCp.spawnSync;
    paCp.spawnSync = function(file, args) {
      if (file === process.execPath && args[0] === '--input-type=module' && args[1] === '-e' &&
          args[4] === ${JSON.stringify(switchover)} && !paFs.existsSync(args[4])) {
        return { status: 1, stdout: '', stderr: '' };
      }
      return original.apply(this, arguments);
    };
    paSync();
  }`;
}

describe("real Pi readiness probes", () => {
  it("loads the packed extension with the real Pi SDK", async () => {
    const f = fixture(); readyExecutables(f); skipMissingIntercomResolver(f);
    const moduleRoot = join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist");
    const sdk = join(f.npmPrefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
    // Keep the small get_state executable from readyExecutables for this case.
    unlinkSync(sdk); symlinkSync(process.execPath, f.peer.node);
    symlinkSync(join(moduleRoot, "index.js"), sdk);
    // Use the production bundle built by prepare, just like the compiled broker test.
    copyFileSync(join(process.cwd(), "dist", "extension.js"), join(f.releaseRoot, "dist", "extension.js"));
    copyFileSync(join(process.cwd(), "dist", "extension.js.ready"), join(f.releaseRoot, "dist", "extension.js.ready"));
    stageSqliteDependencies(join(f.releaseRoot, "node_modules"));
    mkdirSync(join(f.releaseRoot, "scripts"), { recursive: true });
    copyFileSync(join(process.cwd(), "scripts", "package-extension.ts"), join(f.releaseRoot, "scripts", "package-extension.ts"));
    const verified = await create!(f.options).verifyPeer();
    expect(verified.extensionLoaded).toBe(true);
    expect(verified.exactSession).toBe(true);
    expect(verified.piSignedIn).toBe(false);
    expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
  });

  it("confirms the exact fixture session with real Pi RPC", async () => {
    const f = fixture(); readyExecutables(f); skipMissingIntercomResolver(f);
    const sdk = join(f.npmPrefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
    installEntryCheckingSdk(sdk);
    const cli = join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    unlinkSync(f.peer.pi); symlinkSync(cli, f.peer.pi); symlinkSync(process.execPath, f.peer.node);
    const verified = await create!(f.options).verifyPeer();
    expect(verified).toMatchObject({ exactSession: true, extensionLoaded: false, piSignedIn: false });
    expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
  });
});

it("does not run credential commands or accept an exact-session mismatch", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), log = readyExecutables(f, true), adapter = create!(f.options);
  writeFileSync(join(f.agentDir, "auth.json"), JSON.stringify({ "github-copilot": { type: "api_key", key: "!fixture-command" } }), { mode: 0o600 });
  const verified = await adapter.verifyPeer();
  expect(verified.piSignedIn).toBe(false); expect(verified.exactSession).toBe(false);
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  expect(calls.some(args => args[0] === "auth")).toBe(false);
  expect(JSON.stringify(calls)).not.toContain("fixture-command");
  expect(readdirSync(join(f.globalRoot, "roam", "provision", "op-1"))).toEqual([]);
});

it("activates Spider's own extension after installing filtered settings", async () => {
  const f = fixture(), adapter = create!(f.options), scripts = join(f.releaseRoot, "scripts"), extensionDir = join(f.agentDir, "extensions");
  mkdirSync(join(f.releaseRoot, "dist", "intercom"), { recursive: true, mode: 0o700 }); mkdirSync(scripts, { mode: 0o700 });
  mkdirSync(extensionDir, { mode: 0o700 }); writeFileSync(join(extensionDir, "keep.ts"), "existing extension", { mode: 0o600 });
  const bundle = join(f.releaseRoot, "dist", "extension.js");
  writeFileSync(bundle, "export default () => {};", { mode: 0o600 });
  writeFileSync(join(f.releaseRoot, "dist", "intercom", "broker.mjs"), "broker", { mode: 0o600 });
  copyFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), join(scripts, "intercom-switchover.mjs"));
  copyFileSync(join(process.cwd(), "scripts", "extension-shim.mjs"), join(scripts, "extension-shim.mjs"));
  writeFileSync(join(f.agentDir, "settings.json"), '{"packages":["npm:pi-intercom","npm:other"],"extensions":["old.ts"],"defaultProjectTrust":"never"}', { mode: 0o600 });
  const settings = { path: "settings.json", bytes: Buffer.from('{"theme":"sample"}'), mode: 0o600 as const };
  const preview = inspectDestinationSettings({ home: f.home, destinationRoot: f.agentDir, entries: selectedSettingsDigests(settings), maximum: 1024 * 1024 });
  await adapter.installFiles(f.peer, [settings], preview.fingerprint);
  expect(JSON.parse(readFileSync(join(f.agentDir, "settings.json"), "utf8"))).toEqual({ packages: ["npm:pi-intercom", "npm:other"],
    extensions: ["old.ts"], defaultProjectTrust: "never", theme: "sample" });
  await adapter.switchover(f.peer, "op-1");
  expect(JSON.parse(readFileSync(join(f.agentDir, "settings.json"), "utf8"))).toEqual({ packages: ["npm:other"],
    extensions: ["old.ts"], defaultProjectTrust: "never", theme: "sample" });
  expect(readFileSync(join(extensionDir, "spider.ts"), "utf8")).toBe(extensionShim(bundle));
  expect(readFileSync(join(extensionDir, "keep.ts"), "utf8")).toBe("existing extension");
});

// Refuses a v1 rollback target after enabling pins.
it.each(["no marker", "marker substring only", "version zero", "no generator", "broken generator", "v1 marker", "pin-aware version", "future version"] as const)(
  "checks the guard before switching releases: %s", async scenario => {
    const f = fixture(), adapter = create!(f.options);
    const extensionDir = join(f.agentDir, "extensions"), scripts = join(f.releaseRoot, "scripts");
    const bundle = join(f.releaseRoot, "dist", "extension.js");
    for (const directory of [extensionDir, scripts, dirname(f.peer.cli), join(dirname(bundle), "intercom")]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    writeFileSync(bundle, "export default () => {};", { mode: 0o600 });
    writeFileSync(f.peer.cli, "export {};", { mode: 0o600 });
    writeFileSync(join(dirname(bundle), "intercom", "broker.mjs"), "export {};", { mode: 0o600 });
    copyFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), join(scripts, "intercom-switchover.mjs"));
    const prior = [
      [join(f.agentDir, "settings.json"), '{ "packages": ["npm:pi-intercom"] }\n'],
      [join(extensionDir, "spider.ts"), "// Prior shim\n// spider sqlite-addon-guard:v2\n"],
      [join(f.globalRoot, "roam", "active-release.json"), JSON.stringify(join(f.npmPrefix, "current"))],
    ] as const;
    for (const [file, bytes] of prior) writeFileSync(file, bytes, { mode: 0o600 });
    const marker = {
      "no marker": "// unguarded fixture", "marker substring only": "// copy of // spider sqlite-addon-guard:v1",
      "version zero": "// spider sqlite-addon-guard:v0", "no generator": "", "broken generator": "",
      "v1 marker": "// spider sqlite-addon-guard:v1",
      "pin-aware version": "// spider sqlite-addon-guard:v2", "future version": "// spider sqlite-addon-guard:v20",
    }[scenario];
    const source = `// spider STABLE shim, generated from scripts/extension-shim.mjs.\n${marker}\nexport default () => {};\n`;
    writeFileSync(join(scripts, "extension-shim.mjs"), scenario === "no generator" ? "export {};" : scenario === "broken generator" ? "export function" : `
      let calls = 0;
      export function extensionShim(bundle) {
        if (++calls !== 1 || bundle !== ${JSON.stringify(bundle)}) throw Error("Unexpected shim generation");
        return ${JSON.stringify(source)};
      }`, { mode: 0o600 });
    if (scenario === "pin-aware version" || scenario === "future version") {
      await expect(adapter.switchover(f.peer, "op-1")).resolves.toMatchObject({ status: "migration-pending" });
      expect(readFileSync(prior[1][0], "utf8")).toBe(source);
      expect(JSON.parse(readFileSync(prior[2][0], "utf8"))).toBe(f.releaseRoot);
    } else {
      const setupError = scenario === "no generator" ? "TypeError" : scenario === "broken generator" ? "SyntaxError" : undefined;
      await expect(adapter.switchover(f.peer, "op-1")).rejects.toMatchObject(setupError
        ? { code: "target-setup-load-failed", message: `Could not load the target release's setup code (${setupError}).` }
        : scenario === "v1 marker"
          ? { code: "sqlite-shim-pin-required", message: "The target release cannot keep live Spider release pins. Choose a pin-aware release." }
          : { code: "sqlite-shim-guard-required", message: "sqlite-shim-guard-required: the target release predates the SQLite guard; switch to a guarded release" });
      for (const [file, bytes] of prior) expect(readFileSync(file)).toEqual(Buffer.from(bytes));
      expect(existsSync(join(f.globalRoot, "roam", "switchover-op-1.json"))).toBe(false);
      expect(readdirSync(extensionDir)).toEqual(["spider.ts"]);
      expect(existsSync(join(f.agentDir, "settings.json.intercom-op-1.bak"))).toBe(false);
    }
  },
);

it("uses the existing switchover transaction and retains old package files", async () => {
  expect(create).toBeTypeOf("function"); expect(remoteProgram).toBeTypeOf("string");
  const f = fixture(), adapter = create!(f.options), scripts = join(f.releaseRoot, "scripts");
  mkdirSync(join(f.releaseRoot, "dist", "intercom"), { recursive: true, mode: 0o700 }); mkdirSync(scripts, { mode: 0o700 });
  writeFileSync(join(f.releaseRoot, "dist", "extension.js"), "export default () => {};", { mode: 0o600 });
  writeFileSync(join(f.releaseRoot, "dist", "intercom", "broker.mjs"), "broker", { mode: 0o600 });
  copyFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), join(scripts, "intercom-switchover.mjs"));
  copyFileSync(join(process.cwd(), "scripts", "extension-shim.mjs"), join(scripts, "extension-shim.mjs"));
  const legacy = join(f.agentDir, "npm", "node_modules", "pi-intercom"); mkdirSync(legacy, { recursive: true, mode: 0o700 });
  const old = join(legacy, "index.ts"); writeFileSync(old, "legacy client", { mode: 0o600 });
  writeFileSync(join(f.agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-intercom", "npm:other"] }), { mode: 0o600 });
  const prefixA = join(f.npmPrefix, "spider-releases", "a".repeat(64));
  const releaseA = join(prefixA, "node_modules", "@guru-irl", "spider");
  const sentinels = [join(releaseA, "dist", "extension.js"), join(releaseA, "dist", "extension.js.ready"),
    join(releaseA, "dist", "usage-worker.js"), join(prefixA, "node_modules", "better-sqlite3", "lib", "index.js"),
    join(prefixA, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node")];
  const originals = sentinels.map((file, index) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const text = `retained file ${index}`;
    writeFileSync(file, text, { mode: 0o600 });
    const { dev, ino } = lstatSync(file, { bigint: true });
    return { dev, ino, text };
  });
  const active = join(f.globalRoot, "roam", "active-release.json");
  writeFileSync(active, JSON.stringify(releaseA), { mode: 0o600 });
  const receipt = await adapter.switchover(f.peer, "op-1");
  expect(receipt.status).toBe("migration-pending");
  expect(JSON.parse(readFileSync(join(f.agentDir, "settings.json"), "utf8"))).toEqual({ packages: ["npm:other"] });
  expect(JSON.parse(readFileSync(active, "utf8"))).toBe(f.releaseRoot);
  expect(sentinels.map(file => {
    const { dev, ino } = lstatSync(file, { bigint: true });
    return { dev, ino, text: readFileSync(file, "utf8") };
  })).toEqual(originals);
  expect(readFileSync(old, "utf8")).toBe("legacy client");
  expect(existsSync(join(f.agentDir, "extensions", "spider.ts"))).toBe(true);
});

it("explicit authenticated provisioning toggles only the enrolled hub's box flag", async () => {
  const f = fixture(), adapter = create!(f.options), hub = "00000000-0000-4000-8000-000000000001", file = join(f.globalRoot, "roam", "config.json");
  await expect(adapter.setEnabled(f.peer, hub, true)).rejects.toThrow();
  expect(existsSync(file)).toBe(false);
  await adapter.enroll(f.peer, hub, "herdr-core.service");
  expect(JSON.parse(readFileSync(file, "utf8")).enabled).toBe(false);
  const before = readFileSync(file, "utf8");
  await expect(adapter.setEnabled(f.peer, "00000000-0000-4000-8000-000000000009", true)).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe(before);
  await adapter.setEnabled(f.peer, hub, true);
  expect(JSON.parse(readFileSync(file, "utf8")).enabled).toBe(true);
  await adapter.setEnabled(f.peer, hub, false);
  expect(JSON.parse(readFileSync(file, "utf8")).enabled).toBe(false);
});

it.each([
  { extra: { machineId: "33333333-3333-4333-8333-333333333333" }, valid: false },
  { extra: { hubMachineId: "33333333-3333-4333-8333-333333333333" }, valid: false },
  { extra: { coreId: "another-core" }, valid: false },
  { extra: { unexpected: true }, valid: false },
  { extra: {}, valid: true },
])("requires the exact receipt after fresh enrollment switchover: $extra", async ({ extra, valid }) => {
  const f = fixture(), hubMachineId = "22222222-2222-4222-8222-222222222222";
  const peer = { ...f.peer, agentDir: f.agentDir }, events: string[] = [];
  const enrollment = { version: 1 as const, alias: peer.alias, hubMachineId, machineId: peer.machineId, operationId: "op",
    core: { local: "other-core", remote: "fixture-core" }, paths: { node: peer.node, core: peer.core, globalRoot: peer.globalRoot,
      agentDir: f.agentDir, npmPrefix: f.npmPrefix } };
  const adapter = create!({ ...f.options, peer, enrollment, transport: {
    ...f.remote, async executeProvision(_target: Peer, request: Record<string, unknown>) {
      events.push(String(request.action)); return { status: "migration-pending" };
    },
    transport: { ...f.remote.transport, async exec(_target: Peer, argv: readonly string[], options: { stdin: Buffer }) {
      expect(argv).toEqual(["roam", "agent", "--v0", "setup"]);
      expect(JSON.parse(options.stdin.toString("utf8"))).toEqual({ version: 1, machineId: peer.machineId, hubMachineId, coreId: "fixture-core", agentDir: f.agentDir });
      events.push("setup");
      return Buffer.from(JSON.stringify({ version: 1, kind: "v0-setup", machineId: peer.machineId, hubMachineId, coreId: "fixture-core", ...extra }));
    } },
  } });
  const switched = adapter.switchover(peer, "op-1");
  if (valid) await expect(switched).resolves.toEqual({ status: "migration-pending" });
  else await expect(switched).rejects.toMatchObject({ code: "invalid-provision-reply" });
  expect(events).toEqual(["switchover", "setup"]);
});

it("installs although an abandoned temporary folder cannot be removed", async () => {
  const f = fixture(), stale = join(f.npmPrefix, "spider-releases", "a".repeat(64) + ".tmp-00000000-0000-4000-8000-000000000000", "locked");
  releaseNpm(f); mkdirSync(stale, { recursive: true, mode: 0o700 }); writeFileSync(join(stale, "file"), "x"); chmodSync(stale, 0o500);
  try { await expect(create!(f.options).installRelease(f.peer, f.input)).resolves.toMatchObject({ cli: f.peer.cli }); }
  finally { chmodSync(stale, 0o700); }
});
