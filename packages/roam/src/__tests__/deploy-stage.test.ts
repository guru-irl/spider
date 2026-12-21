import { piSessionId } from "./deploy-session-fixture";
import { syncBuiltinESMExports } from "node:module";
import childProcess, { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import nodeFs, {
  chmodSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
// @ts-expect-error The shim is an executable JavaScript build helper.
import { extensionShim } from "../../../../scripts/extension-shim.mjs";
import { inspectArchive, sourceInventory } from "../../../../scripts/release/deploy-manifest.mjs";
// @ts-expect-error Source packaging utility.
import { decodePack, encodePack, describePack } from "../../../../scripts/release/deploy-platforms.mjs";
import { approvedWorkers, stageSite } from "../deploy-preflight";
import { buildLines } from "../fleet-record";
import { openStagingRoute, publishStage } from "../deploy-route";
import { generatePinnedShim } from "../deploy-box";
import { localPublicationRecord, publicationRecordBytes } from "../deploy-publication-record";
import * as stageModule from "../deploy-stage";
import { readPlatforms, stage, stageInput, stageProvider, verifyStage, type PlatformIndex } from "../deploy-stage";
import { actionId, artifactPath, canonicalJson, type JobState, type Request, type Site } from "../deploy-wire";
import { probeLaunch, withVerifiedProbe } from "../preflight-launch";
import { RELEASE_ENTRIES } from "../release-request";
import { stagingChannel } from "../transport";
import { deployFakes } from "./deploy-fakes";

const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
// GNU tar -tvzf --numeric-owner --quoting-style=escape --absolute-names.
// Fixed mode, uid/gid, one byte and --mtime=@1577836800 in UTC. Compare
// the fields against GNU tar in the Linux test below (padding varies).
const gnuListing = "-rw------- 0/0               1 2020-01-01 00:00 package/dist/roam/cli.mjs\n";
function box(mode = "move") {
  const { site, manager, effects } = deployFakes();
  const archive = mode === "partial" ? Buffer.alloc(4 * 1024 * 1024 + 1) : Buffer.from("release"), pack = Buffer.from("locked"), sha = hash(archive);
  const base = `${site.root}/roam/deploy/staged`, dest = `${base}/${sha}`;
  const files = new Map<string, Buffer>(), dirs = new Map<string, number>();
  const cli = "dist/roam/cli.mjs", dep = "node_modules/sqlite/index.js";
  const tree = [cli, dep].map(path => ({ path, size: 1, sha256: hash(Buffer.from("x")) }));
  function unpack(dir: string, path: string) {
    const parts = path.split("/"); parts.pop();
    let parent = dir;
    for (const part of parts) { parent += "/" + part; dirs.set(parent, 10); }
    files.set(`${dir}/${path}`, Buffer.from("x"));
  }
  for (const path of [site.root, site.root + "/roam", site.root + "/roam/deploy", base]) dirs.set(path, 1);
  if (mode === "skip" || mode === "skip-swap" || mode === "empty") {
    dirs.set(dest, 22);
    if (mode !== "empty") {
      dirs.set(dest + "/package", 9); unpack(dest + "/package", cli); unpack(dest + "/package", dep);
      files.set(dest + "/package.tgz", archive); files.set(dest + "/locked.deps", pack);
    }
  }
  const exec = async (args: readonly string[], input?: Buffer) => {
    const [cmd, ...a] = args; effects.push(cmd);
    const last = a.at(-1)!;
    const reply = (stdout = "", exit = 0) => ({ exit, signal: null, stdout: Buffer.from(stdout) });
    if (cmd === "/usr/bin/stat") {
      const paths = a.slice(a.indexOf("--") + 1);
      if (paths.some(p => p !== "/proc/self/." && !dirs.has(p) && !files.has(p))) return reply("", 1);
      const links = mode === "linked" ? 2 : 1;
      const inode = (p: string) => mode === "swapped" && files.get(p)?.length ? 4 : 3;
      return reply(paths.map(p => `1:${p === "/node" ? "81c0" : files.has(p) ? "8180" : mode === "symlink" && p === base ? "a1ff" : "41c0"}:${links}:${files.get(p)?.length ?? 0}:7:${dirs.get(p) ?? inode(p)}\n`).join(""));
    }
    if (cmd === "/bin/mkdir") { if (dirs.has(last)) return reply("", 1); dirs.set(last, 42); return reply(); }
    if (cmd === "/bin/dd") {
      const path = a[0].slice(3);
      if (a[0].startsWith("if=")) return { exit: 0, signal: null, stdout: files.get(path)! };
      if (input!.length) expect(a).toContain("bs=1M");
      expect(input!.length).toBeLessThanOrEqual(4 * 1024 * 1024);
      const chunk = mode === "partial" && input!.length === 1 ? Buffer.alloc(0) : input!;
      files.set(path, Buffer.concat([files.get(path) ?? Buffer.alloc(0), chunk])); return reply();
    }
    if (cmd === "/usr/bin/sha256sum") return reply(a.slice(2).map(p => `${hash(files.get(p)!)}  ${p}\0`).join(""));
    if (cmd === "/bin/tar") {
      if (mode === "integration" && (a[0] === "-tvzf" || a[0] === "-xzf")) {
        const data = files.get(a[1])!;
        const entries: Map<string, Buffer> = a[1].endsWith(".deps") ? decodePack(data) : inspectArchive(data).files;
        if (a[0] === "-tvzf") return reply([...entries].map(([name, bytes]) => `-rw------- 0/0 ${bytes.length} 2020-01-01 00:00 package/${name}\n`).join(""));
        expect(a).toContain("--no-same-owner"); expect(a).toContain("--no-same-permissions");
        const pkg = a[a.indexOf("-C") + 1];
        for (const [name, bytes] of entries) { unpack(pkg, name); files.set(`${pkg}/${name}`, bytes); }
        return reply();
      }
      const path = a[1].endsWith(".deps") ? dep : cli;
      if (a[0] === "-tvzf" && mode === "move" && path === cli) return reply(gnuListing);
      if (a[0] === "-tvzf" && mode === "device") return reply("crw------- 0/0 1,3 2020-01-01 00:00 package/device\n");
      if (a[0] === "-tvzf" && mode === "absolute") return reply("-rw------- 0/0 1 2020-01-01 00:00 /package/file\n");
      if (a[0] === "-tvzf") return reply(mode === "link" ? "lrwxrwxrwx 0/0 0 2020-01-01 00:00 package/link -> /bad\n" :
        `-rw------- 0/0 1 2020-01-01 00:00 package/${mode === "traversal" ? "../a" : path}\n`);
      if (a[0] === "-xzf") { expect(a).toContain("--keep-old-files"); unpack(a[a.indexOf("-C") + 1], path); return reply(); }
      const parent = a[a.indexOf("-C") + 1];
      return reply("./\n" + [...dirs.keys(), ...files.keys()].filter(p => p.startsWith(parent + "/")).map(p => "." + p.slice(parent.length) + (dirs.has(p) ? "/" : "") + "\n").join(""));
    }
    if (cmd === "/bin/sync") return reply("", mode === "sync" || mode === "publish-sync" && a[0] === dest || mode === "tree-sync" && a.some(path => path.endsWith("/cli.mjs")) ? 1 : 0);
    if (cmd === "/bin/chmod") return reply();
    if (cmd === "/bin/mv") {
      expect(a.slice(0, 2)).toEqual(["-T", "-n"]);
      const tmp = a.at(-2)!;
      if (mode === "skip-swap") dirs.set(tmp, 99);
      if (dirs.has(last)) return reply();
      for (const [p, id] of [...dirs]) if (p.startsWith(tmp)) { dirs.delete(p); dirs.set(p.replace(tmp, last), mode === "replace" ? 99 : id); }
      for (const [p, data] of [...files]) if (p.startsWith(tmp)) { files.delete(p); files.set(p.replace(tmp, last), data); }
      return reply("", 1);
    }
    throw Error("unexpected program");
  };
  const channel = stagingChannel(site.root, exec, async p => !dirs.has(p) && !files.has(p));
  return { channel, dirs, dest, files, effects, manager, exec, archive, pack, tree, run: () => publishStage(channel, archive, pack, tree) };
}

it("stage has no live effects and verifies a move despite a lost result", async () => {
  const b = box(), activeBefore = { ...b.manager }; await b.run();
  expect(b.manager).toEqual(activeBefore); expect(b.effects.filter(x => x.includes("npm"))).toHaveLength(0);
  expect(b.files.get(b.dest + "/package/dist/roam/cli.mjs")).toEqual(Buffer.from("x"));
});
it("verifies a skipped move without overwriting the destination", async () => {
  const b = box("skip"); await b.run(); expect(b.dirs.get(b.dest)).toBe(22);
  expect([...b.dirs.keys()].some(p => p.includes("/.tmp-"))).toBe(true);
});
it.each(["linked", "swapped", "skip-swap", "publish-sync", "empty", "replace", "sync", "tree-sync", "link", "traversal", "symlink", "device", "absolute"])("holds on %s", async mode => {
  const b = box(mode); await expect(b.run()).rejects.toThrow();
  if (!["empty", "replace", "skip-swap", "publish-sync"].includes(mode)) expect(b.effects).not.toContain("/bin/mv");
});
it("requires a reservation, uploaded bytes and both extractions before sealing", async () => {
  const { channel, dirs, files, archive, pack, tree } = box();
  const tmp = `${channel.base}/.tmp-${hash(archive)}-${"1".repeat(32)}`;
  dirs.set(tmp, 42);
  await expect(channel.put(tmp, "package.tgz", archive, hash(archive))).rejects.toThrow("stage-unverified");
  expect(files.size).toBe(0);
  dirs.delete(tmp);
  await channel.reserve(tmp);
  files.set(`${tmp}/package.tgz`, archive);
  await expect(channel.unpack(tmp, "package.tgz", hash(archive), [tree[0].path])).rejects.toThrow("stage-unverified");
  files.delete(`${tmp}/package.tgz`);
  await channel.put(tmp, "package.tgz", archive, hash(archive));
  await channel.put(tmp, "locked.deps", pack, hash(pack));
  await channel.unpack(tmp, "package.tgz", hash(archive), [tree[0].path]);
  // A matching tree on disk does not prove the dependency archive was extracted.
  const pkg = `${tmp}/package`;
  dirs.set(`${pkg}/node_modules`, 11); dirs.set(`${pkg}/node_modules/sqlite`, 12);
  files.set(`${pkg}/${tree[1].path}`, Buffer.from("x"));
  await channel.verify(tmp, tree, hash(pack));
  await expect(channel.verify(tmp, tree, hash(pack), true)).rejects.toThrow("stage-unverified");
});
// The channel requires /proc, GNU tar and GNU coreutils. The Mac has BSD tools.
it.runIf(process.platform === "linux")("stages and reconciles archives with GNU tar and coreutils", async () => {
  // The channel rejects writable ancestors, including the system temp directory.
  const root = mkdtempSync(join(realpathSync(dirname(process.cwd())), "gnu-stage-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "roam/deploy"), { recursive: true, mode: 0o700 });
  const listings: string[] = [], chunks: number[] = [];
  let extracts = 0;
  const channel = stagingChannel(root, async ([cmd, ...args], input, maxBuffer) => {
    if (cmd === "/bin/dd" && input?.length) chunks.push(input.length);
    if (cmd === "/bin/tar" && args[0] === "-xzf") extracts++;
    const result = spawnSync(cmd, args, { env: {}, input, maxBuffer });
    if (result.error) throw result.error;
    if (cmd === "/bin/tar" && args[0] === "-tvzf") listings.push(result.stdout.toString());
    return { exit: result.status, signal: result.signal, stdout: result.stdout };
  }, async file => !lstatSync(file, { throwIfNoEntry: false }));
  const cli = "dist/roam/cli.mjs", dep = "node_modules/dep.js", data = Buffer.from("x");
  const tree = [cli, dep].map(path => ({ path, size: data.length, sha256: hash(data) }));
  const source = join(root, "package");
  for (const { path } of tree) {
    mkdirSync(dirname(join(source, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(source, path), data, { mode: 0o600 });
  }
  const tar = (...args: string[]) => {
    const result = spawnSync("/bin/tar", ["--format=gnu", "--owner=0", "--group=0", "--mtime=@1577836800",
      "--absolute-names", "-czf", "-", ...args], { cwd: root, env: {} });
    expect(result.status, result.stderr.toString()).toBe(0);
    return result.stdout;
  };
  const archive = tar(`package/${cli}`), pack = tar(`package/${dep}`);
  const dest = join(channel.base, hash(archive));
  await publishStage(channel, archive, pack, tree);
  expect(listings[0].trim().split(/\s+/)).toEqual(gnuListing.trim().split(/\s+/));
  for (const { path } of tree) expect(readFileSync(join(dest, "package", path))).toEqual(data);
  const published = lstatSync(dest).ino;
  await publishStage(channel, archive, pack, tree);
  expect(lstatSync(dest).ino).toBe(published);
  renameSync(dest, join(root, "published")); mkdirSync(dest, { mode: 0o700 });
  await expect(publishStage(channel, archive, pack, tree)).rejects.toThrow("stage-unverified");
  expect(readdirSync(dest)).toEqual([]);

  let ordinal = 0;
  const reserve = async (bytes: Buffer) => {
    const tmp = `${channel.base}/.tmp-${hash(bytes)}-${String(++ordinal).padStart(32, "0")}`;
    await channel.reserve(tmp);
    await channel.put(tmp, "package.tgz", bytes, hash(bytes));
    return tmp;
  };
  const large = Buffer.alloc(4 * 1024 * 1024 + 13, 7);
  const partial = await reserve(large);
  expect(chunks.slice(-2)).toEqual([4 * 1024 * 1024, 13]);
  expect(readFileSync(join(partial, "package.tgz")).equals(large)).toBe(true);

  linkSync(join(source, cli), join(source, "hard"));
  symlinkSync(cli, join(source, "inside")); symlinkSync("../outside", join(source, "outside"));
  const renamed = (name: string) => tar(`--transform=s|^.*$|${name}|`, `package/${cli}`);
  const unsafe = [
    tar(`package/${cli}`, "package/hard"), tar("package/inside"), tar("package/outside"),
    renamed("package/../outside"), renamed("/package/absolute"), renamed(`package/${"long/".repeat(420)}file`),
    // Archive only the device metadata. No mknod privilege is needed.
    tar("--transform=s|^null$|package/device|", "-C", "/dev", "null"),
  ];
  for (const bytes of unsafe) {
    const tmp = await reserve(bytes), before = extracts;
    await expect(channel.unpack(tmp, "package.tgz", hash(bytes), [cli])).rejects.toThrow("stage-unverified");
    expect(extracts).toBe(before);
  }
  // The first archive must not supply dependencies, even with identical bytes.
  await expect(publishStage(channel, tar(`package/${cli}`, `package/${dep}`), pack, tree)).rejects.toThrow("stage-unverified");
  // Also exercise GNU tar's no-overwrite rule independently of the listing gate.
  const tmp = await reserve(archive);
  await channel.unpack(tmp, "package.tgz", hash(archive), [cli]);
  await channel.put(tmp, "locked.deps", pack, hash(pack));
  const existing = join(tmp, "package", dep);
  mkdirSync(dirname(existing), { mode: 0o700 }); writeFileSync(existing, "prior", { mode: 0o600 });
  const before = extracts;
  await expect(channel.unpack(tmp, "locked.deps", hash(pack), [dep])).rejects.toThrow("stage-unverified");
  expect(extracts).toBe(before + 1);
  expect(readFileSync(existing, "utf8")).toBe("prior");
});
it("refuses paths outside staged before executing", async () => {
  const b = box();
  for (const path of ["/other/outside", b.channel.base + "/../outside", b.channel.base + "/x/../.tmp-" + "a".repeat(64) + "-" + "b".repeat(32)]) {
    await expect(b.channel.reserve(path)).rejects.toThrow();
  }
  expect(b.effects).toEqual([]);
});


function inputs(parent = process.env.SPIDER_GLOBAL_ROOT!, shimSource = 'export function extensionShim(bundle) { return "shim:" + bundle + "\\n"; }\n') {
  const root = mkdtempSync(join(parent, "stage-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const tgz = join(root, "package.tgz"), json = (v: unknown) => Buffer.from(JSON.stringify(v));
  const save = (path: string, data: Buffer) => writeFileSync(path, data, { mode: 0o600 });
  const pkg = { name: "@guru-irl/spider", version: "1.0.0" };
  const packages: Record<string, unknown> = { "": pkg };
  for (const name of ["better-sqlite3", "sqlite-vec", "sqlite-vec-linux-x64", "sqlite-vec-darwin-arm64"]) {
    const parts = name.split("-"); packages[`node_modules/${name}`] = { version: "1.0.0", ...(parts.length === 4 ? { os: [parts[2]], cpu: [parts[3]] } : {}) };
  }
  const marker = "SPIDER_BUILD_ID=abcdef0@2026-01-01T00:00:00.000Z v1.0.0", commit = "abcdef0".padEnd(40, "0");
  const files = new Map(RELEASE_ENTRIES.map(p => [p, Buffer.from("fixture")]));
  files.set("package.json", json(pkg)); files.set("npm-shrinkwrap.json", json({ ...pkg, packages }));
  files.set("dist/extension.js", Buffer.from(`// ${marker}\n// SPIDER_BUILD_COMMIT=${commit}\n`));
  files.set("dist/extension.js.ready", Buffer.from(marker)); files.set("dist/roam/cli-main.mjs", Buffer.from('"spider-box-pi-pin:1.6.0"'));
  files.set("scripts/extension-shim.mjs", Buffer.from(shimSource));
  const archive = encodePack(files); save(tgz, archive);
  const { files: _, header: __, ...release } = inspectArchive(archive);
  const src = join(root, "source"); mkdirSync(src, { mode: 0o700 });
  for (const [path, data] of files) {
    const file = join(src, path); mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, data, { mode: path === "dist/roam/cli.mjs" ? 0o700 : 0o600 });
  }
  const manifest = json({ version: 1, ...release, readyAt: 123, schema: 14, entries: sourceInventory(src, files) }); save(tgz + ".deploy.json", manifest);
  const platforms = ["linux-x64-127", "darwin-arm64-141"].map(id => {
    const [os, arch, abi] = id.split("-"), vec = `sqlite-vec-${os}-${arch}`;
    const deps = new Map<string, Buffer>();
    for (const name of ["better-sqlite3", "sqlite-vec", vec]) {
      deps.set(`node_modules/${name}/package.json`, json({ name, version: "1.0.0" }));
      deps.set(`node_modules/${name}/index.js`, Buffer.from("js"));
    }
    deps.set("node_modules/better-sqlite3/bin/spawn-helper", Buffer.from("helper"));
    deps.set("node_modules/better-sqlite3/build/Release/better_sqlite3.node", Buffer.from("binding"));
    deps.set(`node_modules/${vec}/vec0.${os === "linux" ? "so" : "dylib"}`, Buffer.from("vector"));
    const pack = encodePack(deps); save(`${tgz}.${id}.deps`, pack);
    const depSource = join(root, `source-${id}`); mkdirSync(depSource, { mode: 0o700 });
    for (const [path, data] of deps) {
      const file = join(depSource, path); mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, data, { mode: path.endsWith("/spawn-helper") ? 0o700 : 0o600 });
    }
    return describePack(archive, pack, { os, arch, abi, node: os === "linux" ? "22.19.0" : "25.0.0", nodeSha256: "b".repeat(64),
      inventory: sourceInventory(depSource, deps) });
  });
  const old = release.build.replaceAll("abcdef0", "1234567");
  const oldHash = hash(Buffer.from("active")), newHash = hash(files.get("dist/roam/cli.mjs")!);
  const index = {
    version: 1, archiveSha256: release.archiveSha256, manifestSha256: hash(manifest), lockSha256: release.lockSha256, platforms,
    compatibility: [{ hub: old, box: release.build, hubCliSha256: oldHash, boxCliSha256: newHash, result: "pass" }, { hub: release.build, box: old, hubCliSha256: newHash, boxCliSha256: oldHash, result: "pass" }]
  } satisfies PlatformIndex;
  const seal = () => save(`${tgz}.deploy.platforms.json`, json(index)); seal();
  return { root, tgz, index, seal, manifest, release: { ...release, readyAt: 123, schema: 14 } };
}
it("binds the executable flag of each dependency in the approved platform index", () => {
  const { index } = inputs();
  const rows = (index.platforms[0] as unknown as { inventory?: { path: string; exec: boolean }[] }).inventory;
  expect(rows?.find(row => row.path === "node_modules/better-sqlite3/bin/spawn-helper")?.exec).toBe(true);
  expect(rows?.find(row => row.path === "node_modules/better-sqlite3/index.js")?.exec).toBe(false);
});

it("binds the native packs and both mixed build directions without resetting readiness", async () => {
  const { tgz, manifest, index, seal } = inputs(); expect(await readPlatforms(tgz)).toEqual(index);
  expect(readFileSync(tgz + ".deploy.json")).toEqual(manifest);
  index.compatibility.pop(); seal(); await expect(readPlatforms(tgz)).rejects.toThrow();
});
it.each(["abi", "lock", "native", "missing"])("refuses %s before any installer or pause", async mode => {
  const { tgz, index, seal } = inputs(); const file = `${tgz}.linux-x64-127.deps`;
  if (mode === "abi") index.platforms[0].abi = "128";
  if (mode === "lock") index.lockSha256 = "0".repeat(64);
  if (mode === "native") writeFileSync(file, "changed");
  if (mode === "missing") unlinkSync(file);
  seal(); await expect(readPlatforms(tgz)).rejects.toThrow(mode === "missing" ? "dependency-unavailable" : undefined);
});

function probeFixture() {
  const { root } = inputs(), pkg = join(root, "package"), deps = join(pkg, "node_modules");
  mkdirSync(deps, { recursive: true, mode: 0o700 });
  const data = Buffer.from("verified");
  for (const dir of [pkg, deps]) writeFileSync(join(dir, "index.js"), data, { mode: 0o600 });
  const row = { path: "index.js", sha256: hash(data), size: data.length };
  return { pkg, deps, row };
}
it("opens only a private reverified probe copy and removes it after use", async () => {
  const { pkg, deps, row } = probeFixture(); let copy = "";
  const commands = vi.spyOn(childProcess, "spawnSync");
  onTestFinished(() => { commands.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  await withVerifiedProbe(pkg, deps, [row], [row], async dir => {
    copy = dir; expect(dir).not.toEqual(pkg); expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    if (process.platform === "darwin") {
      const cleared = commands.mock.calls.filter(([cmd, args]) => cmd === "/bin/chmod" && Array.isArray(args) && args[0] === "-N").flatMap(([, args]) => Array.isArray(args) ? args.slice(1) : []);
      expect(cleared).toEqual(expect.arrayContaining([copy, join(copy, "index.js"), join(copy, "node_modules/index.js")]));
    }
    writeFileSync(join(pkg, "index.js"), "changed");
    expect(readFileSync(join(dir, "index.js"), "utf8")).toBe("verified");
    expect(readFileSync(join(dir, "node_modules/index.js"), "utf8")).toBe("verified");
  });
  expect(existsSync(copy)).toBe(false);
});
it("rechecks copied bytes before handing the directory to the loader", async () => {
  const { pkg, deps, row } = probeFixture(), write = nodeFs.writeFileSync;
  const spy = vi.spyOn(nodeFs, "writeFileSync").mockImplementation((file, data, options) => {
    write(file, data, options);
    if (String(file).includes("/.probe-") && String(file).endsWith("/index.js")) write(file, "modified");
  });
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const use = vi.fn(async () => true);
  await expect(withVerifiedProbe(pkg, deps, [row], [row], use)).rejects.toThrow("stage-digest");
  expect(use).not.toHaveBeenCalled();
});
it.each(["link", "extra", "changed"])("never calls the probe after a %s dependency", async mode => {
  const { pkg, deps, row } = probeFixture(); let called = false;
  if (mode === "link") symlinkSync("../index.js", join(deps, "link"));
  else writeFileSync(join(deps, mode === "extra" ? "extra" : "index.js"), "changed", { mode: 0o600 });
  await expect(withVerifiedProbe(pkg, deps, [row], [row], async () => { called = true; })).rejects.toThrow();
  expect(called).toBe(false);
});

const run = "00000000-0000-4000-8000-000000000001";
function local(options: { shimSource?: string; runnableNode?: boolean; swapShim?: string } = {}) {
  const f = inputs(undefined, options.shimSource); const { root, release, index, seal } = f;
  const site: Site = { ...deployFakes().site, role: "hub", root, runDir: join(root, "roam/deploy/runs") };
  const node = join(root, "node"), activeCli = join(root, "active/dist/roam/cli.mjs");
  mkdirSync(join(root, "active/dist/roam"), { recursive: true, mode: 0o700 });
  writeFileSync(activeCli, "active", { mode: 0o600 });
  const replacement = join(root, "replacement.mjs");
  if (options.swapShim !== undefined) writeFileSync(replacement, options.swapShim, { mode: 0o600 });
  const swap = options.swapShim === undefined ? "" :
    `for arg do if [ -f "$arg/scripts/extension-shim.mjs" ]; then /bin/cp '${replacement}' "$arg/scripts/.replacement.mjs" && /bin/mv "$arg/scripts/.replacement.mjs" "$arg/scripts/extension-shim.mjs"; fi; done\n`;
  const wrapper = `#!/bin/sh\nprintf invoked > '${join(root, "node-invoked")}'\n${swap}exec '${process.execPath}' "$@"\n`;
  writeFileSync(node, options.runnableNode ? wrapper : "synthetic", { mode: 0o700 });
  const action = "e".repeat(64); mkdirSync(join(site.runDir, run, action, "in"), { recursive: true, mode: 0o700 });
  index.platforms[1].nodeSha256 = hash(readFileSync(node)); seal();
  const at = {
    hub: site, run, action, platformsSha256: hash(readFileSync(f.tgz + ".deploy.platforms.json")), slot: "in" as const, node, activeCli, servicePath: root, detachedPath: root, activeSha256: hash(readFileSync(activeCli)),
    platform: "darwin-arm64-141", pi: release.pi, freeBytes: 2 ** 30, safetyBytes: 4096, activeBuild: index.compatibility[0].hub
  };
  return { ...f, site, at, prepare: () => stage(site, release, index, f.tgz, at) };
}
it("stages the hub under its root and rechecks the local tree before publication", async () => {
  const { site, at, prepare } = local();
  const staged = await prepare();
  const expected = join(site.root, "roam/deploy/staged", staged.worker.archiveSha256, "package");
  const files = readdirSync(expected, {recursive:true, encoding:'utf8'}).map(name => lstatSync(join(expected, name)));
  const actual = files.reduce((total, info) => total + (info.isFile() ? info.size : 0), 0);
  const {manifest, archiveSha256, workerSha256} = staged.worker;
  expect(stageModule.stagedBytes(site, manifest.from, workerSha256, archiveSha256)).toBe(actual);
  expect(() => stageModule.stagedBytes(site, manifest.from, '0'.repeat(64), archiveSha256)).toThrow('stage-unverified');
  expect(staged.packageDir).toBe(expected);
  const verify = (stageModule as typeof stageModule & { verifyLocalStage?: (site: Site, stage: typeof staged.worker) => Promise<{ok: boolean}> }).verifyLocalStage;
  expect(await verify?.(site, staged.worker)).toEqual({ ok: true });
  const published = join(site.root, "published"); cpSync(expected, published, { recursive: true });
  const privateDirs = (dir: string) => {
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) { const path = join(dir, name); if (lstatSync(path).isDirectory()) privateDirs(path); }
  };
  privateDirs(published);
  const executable = join(published, "dist/roam/cli.mjs"), helper = join(published, "node_modules/better-sqlite3/bin/spawn-helper");
  chmodSync(executable, 0o700); chmodSync(helper, 0o700);
  expect(await stageModule.verifyLocalStageTree(site, staged.worker, published)).toEqual({ ok: true });
  chmodSync(helper, 0o600);
  expect((await stageModule.verifyLocalStageTree(site, staged.worker, published)).ok).toBe(false);
  chmodSync(helper, 0o700); chmodSync(join(published, "dist/extension.js"), 0o700);
  expect((await stageModule.verifyLocalStageTree(site, staged.worker, published)).ok).toBe(false);
  chmodSync(join(published, "dist/extension.js"), 0o600); chmodSync(executable, 0o720);
  expect((await stageModule.verifyLocalStageTree(site, staged.worker, published)).ok).toBe(false);
  expect(await verify?.(site, { ...staged.worker, archiveSha256: null as unknown as string })).toEqual({ ok: false, reason: "stage-unverified" });
  const cli = join(expected, "dist/roam/cli.mjs");
  const bytes = readFileSync(cli); writeFileSync(cli, "tampered");
  expect((await verify?.(site, staged.worker))?.ok).toBe(false);
  writeFileSync(cli, bytes);
  writeFileSync(at.node, "replaced");
  expect((await verify?.(site, staged.worker))?.ok).toBe(false);
});

it("opens only manifest-pinned staged bytes for shim generation", async () => {
  const { site, prepare } = local(), staged = await prepare(), path = "scripts/extension-shim.mjs";
  expect((await stageModule.readLocalStageFile(site, staged.worker, path)).toString()).toContain("export function extensionShim");
  await expect(stageModule.readLocalStageFile(site, staged.worker, "../other")).rejects.toThrow();
  writeFileSync(join(staged.packageDir, path), "changed");
  await expect(stageModule.readLocalStageFile(site, staged.worker, path)).rejects.toThrow();
});

it("generates only the approved shim from the verified staged module", async () => {
  const { site, prepare } = local({ runnableNode: true }), staged = await prepare(), bundle = join(site.root, "release/dist/extension.js");
  const expected = Buffer.from(`shim:${bundle}\n`);
  expect(await generatePinnedShim(site, staged.worker, bundle, hash(expected))).toEqual(expected);
  await expect(generatePinnedShim(site, staged.worker, bundle, "f".repeat(64))).rejects.toThrow("evidence-conflict");
  await expect(generatePinnedShim(site, staged.worker, "relative/dist/extension.js", hash(expected))).rejects.toThrow("install-input-invalid");
  await expect(generatePinnedShim(site, staged.worker, bundle, "bad")).rejects.toThrow("install-input-invalid");
  writeFileSync(join(staged.packageDir, "scripts/extension-shim.mjs"), "changed");
  await expect(generatePinnedShim(site, staged.worker, bundle, hash(expected))).rejects.toThrow("stage-unverified");
});

it("generates with the pinned node, an empty environment and no stdin", async () => {
  const shimSource = `import { readFileSync } from "node:fs";
export function extensionShim(bundle) {
  if (process.pid === ${process.pid} || process.env.NODE_OPTIONS || process.env.NODE_V8_COVERAGE || process.env.SPIDER_SHIM_SECRET || readFileSync(0).length) throw Error("unsafe process");
  return "shim:" + bundle + "\\n";
}\n`;
  const { site, prepare } = local({ shimSource, runnableNode: true });
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const staged = await prepare(), bundle = join(site.root, "release $HOME 'quotes'/dist/extension.js");
  vi.stubEnv("NODE_OPTIONS", "--require=/nonexistent-shim-preload.cjs");
  vi.stubEnv("NODE_V8_COVERAGE", join(site.root, "coverage"));
  vi.stubEnv("SPIDER_SHIM_SECRET", "not for the generator");
  const expected = Buffer.from(`shim:${bundle}\n`);
  expect(await generatePinnedShim(site, staged.worker, bundle, hash(expected))).toEqual(expected);
  expect(readFileSync(join(site.root, "node-invoked"), "utf8")).toBe("invoked");
});

it("refuses a staged generator swapped after verification without executing it", async () => {
  const swapShim = `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[1] + "/executed", "unverified");
export function extensionShim(bundle) { return "shim:" + bundle + "\\n"; }
`;
  const { site, prepare } = local({ runnableNode: true, swapShim });
  const staged = await prepare(), bundle = join(site.root, "release/dist/extension.js");
  await expect(generatePinnedShim(site, staged.worker, bundle, hash(Buffer.from(`shim:${bundle}\n`)))).rejects.toThrow("stage-unverified");
  expect(existsSync(join(staged.packageDir, "executed"))).toBe(false);
});

it("refuses a pinned node in a writable directory without executing it", async () => {
  const { site, prepare } = local({ runnableNode: true });
  const staged = await prepare(), bundle = join(site.root, "release/dist/extension.js");
  chmodSync(site.root, 0o720);
  onTestFinished(() => { if (existsSync(site.root)) chmodSync(site.root, 0o700); });
  await expect(generatePinnedShim(site, staged.worker, bundle, hash(Buffer.from(`shim:${bundle}\n`)))).rejects.toThrow("stage-unverified");
  expect(existsSync(join(site.root, "node-invoked"))).toBe(false);
});

it("reproduces the shipped generator's exact shim bytes", async () => {
  const shimSource = readFileSync(join(process.cwd(), "scripts/extension-shim.mjs"), "utf8");
  const { site, prepare } = local({ shimSource, runnableNode: true });
  const staged = await prepare(), bundle = join(site.root, "release with spaces/dist/extension.js");
  const expected = Buffer.from(extensionShim(bundle));
  expect(await generatePinnedShim(site, staged.worker, bundle, hash(expected))).toEqual(expected);
});

it.each([1024 * 1024, 1024 * 1024 + 1])("enforces the shim output limit at %s bytes", async size => {
  const shimSource = `export function extensionShim() { return "x".repeat(${size}); }\n`;
  const { site, prepare } = local({ shimSource, runnableNode: true });
  const staged = await prepare(), bundle = join(site.root, "release/dist/extension.js");
  const expected = Buffer.alloc(size, "x");
  if (size === 1024 * 1024) expect(await generatePinnedShim(site, staged.worker, bundle, hash(expected))).toEqual(expected);
  else await expect(generatePinnedShim(site, staged.worker, bundle, hash(expected))).rejects.toThrow("evidence-conflict");
});

it.each(["export const extensionShim = 1;", "export function extensionShim() { return null; }"])(
  "rejects an invalid staged generator: %s", async shimSource => {
    const { site, prepare } = local({ shimSource, runnableNode: true });
    const staged = await prepare(), bundle = join(site.root, "release/dist/extension.js");
    await expect(generatePinnedShim(site, staged.worker, bundle, "f".repeat(64))).rejects.toThrow("stage-unverified");
  },
);

it("verifies a Mac release copy containing exactly its approved read-only record", async () => {
  const { site, prepare, manifest, tgz } = local(), staged = await prepare(), copy = join(site.root, "with-record");
  await stageModule.copyLocalStage(site, staged.worker, copy);
  const archive = staged.worker.archiveSha256, platforms = readFileSync(tgz + ".deploy.platforms.json");
  const approval = Buffer.from(canonicalJson({ version: 1, attempt: run, archiveSha256: archive, manifestSha256: hash(manifest),
    platformsSha256: hash(platforms), hub: site.machine, peers: [], controller: piSessionId(1) }));
  const record = publicationRecordBytes(run, archive, approval, manifest, platforms), meta = localPublicationRecord("record", copy, record);
  expect(await stageModule.verifyLocalApprovedCopy(site, staged.worker, copy, record)).toEqual({ ok: true });
  const changedManifest = JSON.parse(manifest.toString()); changedManifest.entries[0].exec = !changedManifest.entries[0].exec;
  const changed = Buffer.from(JSON.stringify(changedManifest)), changedIndex = JSON.parse(platforms.toString());
  changedIndex.manifestSha256 = hash(changed); const changedPlatforms = Buffer.from(JSON.stringify(changedIndex));
  const changedApproval = Buffer.from(canonicalJson({ version: 1, attempt: run, archiveSha256: archive, manifestSha256: hash(changed),
    platformsSha256: hash(changedPlatforms), hub: site.machine, peers: [], controller: piSessionId(1) }));
  const mismatchedRecord = publicationRecordBytes(run, archive, changedApproval, changed, changedPlatforms);
  expect(await stageModule.verifyLocalApprovedCopy(site, staged.worker, copy, mismatchedRecord)).toEqual({ ok: false, reason: "stage-unverified" });
  const op = await meta.prepare("record", null, hash(record)); try { op.commit(); } finally { op.abort(); }
  const dir = join(copy, ".spider-deploy");
  try {
    expect(await stageModule.verifyLocalStageTree(site, staged.worker, copy)).toEqual({ ok: false, reason: "stage-unverified" });
    expect(await stageModule.verifyLocalPublishedStage(site, staged.worker, copy, hash(record))).toEqual({ ok: true });
    expect(await stageModule.verifyLocalPublishedStage(site, staged.worker, copy, "f".repeat(64))).toEqual({ ok: false, reason: "stage-unverified" });
    chmodSync(dir, 0o700); writeFileSync(join(dir, "extra"), "unmanaged", { mode: 0o600 }); chmodSync(dir, 0o500);
    expect(await stageModule.verifyLocalPublishedStage(site, staged.worker, copy, hash(record))).toEqual({ ok: false, reason: "stage-unverified" });
  } finally { chmodSync(dir, 0o700); }
});

it("retries an interrupted copy without repairing or replacing the partial bytes", async () => {
  const { site, prepare } = local(), staged = await prepare(), dest = join(site.root, "interrupted-copy");
  await expect(stageModule.copyLocalStage(site, staged.worker, dest, { afterFile() { throw Error("interrupted-copy"); } })).rejects.toThrow("interrupted-copy");
  expect(existsSync(dest)).toBe(false);
  const leftovers = readdirSync(site.root).filter(name => name.startsWith(".spider-copy-"));
  expect(leftovers).toHaveLength(1);
  await stageModule.copyLocalStage(site, staged.worker, dest);
  expect(await stageModule.verifyLocalStageTree(site, staged.worker, dest)).toEqual({ ok: true });
  expect(existsSync(join(site.root, leftovers[0]))).toBe(true);
});

it("does not replace a destination that appears during a copy", async () => {
  const { site, prepare } = local(), staged = await prepare(), dest = join(site.root, "appeared"); let made = false;
  await expect(stageModule.copyLocalStage(site, staged.worker, dest, { afterFile() {
    if (!made) { mkdirSync(dest, { mode: 0o700 }); writeFileSync(join(dest, "user"), "preserve", { mode: 0o600 }); made = true; }
  } })).rejects.toThrow();
  expect(readFileSync(join(dest, "user"), "utf8")).toBe("preserve");
});

it("copies the verified stage with approved executable modes and refuses drift", async () => {
  const { site, prepare } = local(), staged = await prepare(), dest = join(site.root, "release-copy");
  await stageModule.copyLocalStage(site, staged.worker, dest);
  expect(lstatSync(join(dest, "dist/roam/cli.mjs")).mode & 0o7777).toBe(0o700);
  expect(lstatSync(join(dest, "node_modules/better-sqlite3/bin/spawn-helper")).mode & 0o7777).toBe(0o700);
  expect(lstatSync(join(dest, "dist/extension.js")).mode & 0o7777).toBe(0o600);
  expect(lstatSync(join(staged.packageDir, "dist/roam/cli.mjs")).mode & 0o7777).toBe(0o600);
  expect(await stageModule.verifyLocalStageTree(site, staged.worker, dest)).toEqual({ ok: true });
  await stageModule.copyLocalStage(site, staged.worker, dest);
  const helper = join(dest, "node_modules/better-sqlite3/bin/spawn-helper"); chmodSync(helper, 0o600);
  await expect(stageModule.copyLocalStage(site, staged.worker, dest)).rejects.toThrow("stage-unverified");
  expect(lstatSync(helper).mode & 0o7777).toBe(0o600);
});

it("seals the inactive tree, node and exact tree; never repairs interrupted bytes", async () => {
  const { site, at, prepare } = local(); const staged = await prepare();
  expect(staged.packageDir).not.toContain("/active/");
  expect(staged.depsRoot).toBe(join(staged.packageDir, "node_modules"));
  expect(readFileSync(at.activeCli, "utf8")).toBe("active");
  const artifact = (name: string) => readFileSync(artifactPath(site, at.run, at.action, at.slot, name));
  expect(JSON.parse(artifact("node.json").toString())).toEqual({ path: at.node, sha256: hash(readFileSync(at.node)) });
  expect(hash(artifact("tree.json"))).toBe(staged.worker.workerSha256);
  expect(staged.service.expectedDeps!.length).toBeGreaterThan(0);
  const cli = join(staged.packageDir, "dist/roam/cli.mjs"); writeFileSync(cli, "interrupted");
  await expect(prepare()).rejects.toThrow(); expect(readFileSync(cli, "utf8")).toBe("interrupted");
});
it.each(["space", "active", "node", "pi", "build", "assignment"])("rejects wrong %s before writing a tree", async mode => {
  const { at, prepare, site } = local();
  if (mode === "assignment") { renameSync(at.node, at.node + "=value"); at.node += "=value"; }
  if (mode === "space") at.freeBytes = 0;
  if (mode === "active") at.activeSha256 = "e".repeat(64);
  if (mode === "node") writeFileSync(at.node, "changed");
  if (mode === "pi") at.pi = "0.0.1";
  if (mode === "build") at.activeBuild = "*";
  await expect(prepare()).rejects.toThrow();
  expect(existsSync(artifactPath(site, at.run, at.action, at.slot, "tree.json"))).toBe(false);
});

const transport = vi.hoisted(() => ({ channel: undefined as unknown, stage: undefined as unknown }));
vi.mock("../transport", async original => ({
  ...await original<typeof import("../transport")>(), openDeployChannel: async () => transport.channel, openStagingChannel: async () => transport.stage,
}));
it.each(["active", "retired", "retired during verification"])("re-reads the pinned manifest and the whole worker before each launch: %s", async state => {
  const b = box("integration"), { tgz, index, release, at, seal } = local();
  at.hub.machine = "00000000-0000-4000-8000-000000000001";
  const site = deployFakes().site; site.runDir = site.root + "/roam/deploy/runs";
  const peer = { machineId: site.machine, alias: "peer", globalRoot: site.root, cli: "/cli", node: "/node", pi: "/pi", core: "core" };
  b.dirs.set("/", 1); b.files.set(peer.cli, Buffer.from("active")); b.files.set(peer.node, Buffer.from("runtime"));
  index.platforms[0].nodeSha256 = hash(b.files.get(peer.node)!); seal();
  at.platformsSha256 = hash(readFileSync(tgz + ".deploy.platforms.json"));
  const launches: string[][] = [];
  transport.channel = {
    runShort: b.exec, read: async (p: string) => b.files.get(p) ?? null,
    write: async (p: string, bytes: Buffer) => { expect(b.files.has(p)).toBe(false); b.files.set(p, bytes); },
    run: async (argv: string[]) => { launches.push(argv); return { terminal: "job" }; }
  };
  transport.stage = b.channel;
  onTestFinished(() => { transport.channel = transport.stage = undefined; });
  const opts = { binary: "/synthetic", env: {}, enrolled: [peer] }, pin = { local: "local", remote: "remote" }, owner = { root: at.hub.root, run };
  await expect(openStagingRoute(opts, { ...peer, node: "/node=assignment" }, pin, owner)).rejects.toThrow("unsafe-node");
  const route = await openStagingRoute(opts, peer, pin, owner);
  const input = stageInput(release, index, tgz, "linux-x64-127", at.platformsSha256);
  at.action = actionId(run, site.machine, "stage", input.sha256, 0);
  mkdirSync(join(at.hub.runDir, run, at.action, "in"), { recursive: true, mode: 0o700 });
  const { worker, packageDir: pkg } = await stage(site, release, index, tgz, { ...at, node: peer.node, activeCli: peer.cli, platform: "linux-x64-127", remote: { route, peer } });
  const artifact = worker.manifest.artifact, path = join(site.runDir, run, at.action, "in", artifact.name), bytes = b.files.get(path)!;
  const tree = JSON.parse(bytes.toString());
  expect(artifact).toEqual(input);
  const localManifest = artifactPath(at.hub, run, at.action, "in", artifact.name);
  await expect(route.transfer("put", run, at.action, "in", artifact, localManifest, 4096 * 1024)).rejects.toThrow("slot-exists");
  const q: Request = {
    version: 1, run, action: at.action, parent: run, ordinal: 0, revision: 1, intentAt: 1, step: "stage", verb: "stage", role: "act", target: site.machine,
    nonce: "00000000-0000-4000-8000-000000000002", specSha256: "9".repeat(64), inputsSha256:null, workerSha256: input.sha256, input
  };
  const initial: JobState = await route.readReceipt(site, q, "act"); expect(initial).toEqual({ state: "absent" });
  if (state !== "active") {
    const retire = () => writeFileSync(join(at.hub.runDir, run, `${q.action}.revoked`), "", { flag: "wx", mode: 0o600 });
    if (state === "retired") retire();
    const outcome = await route.startJob(site, q, worker, async (...args) => {
      const checked = await verifyStage(...args);
      if (state !== "retired") retire();
      return checked;
    });
    expect(outcome.state).toBe("unknown");
    expect(b.files.has(artifactPath(site, run, q.action, "act", "request.json"))).toBe(state !== "retired");
    expect(launches).toEqual([]);
    return;
  }
  expect(await verifyStage(route, peer, site, { ...worker, archiveSha256: "f".repeat(64) })).toMatchObject({ ok: false });
  expect((await route.startJob(site, q, worker, verifyStage)).state).toBe("unknown");
  expect(launches[0]?.slice(0, 4)).toEqual(["/usr/bin/env", "-i", peer.node, `${pkg}/dist/roam/cli.mjs`]);
  expect((await route.readReceipt(site, q, "act")).state).toBe("unknown");
  await route.startJob(site, q, worker, verifyStage); expect(launches).toHaveLength(1);
  const verify = () => verifyStage(route, peer, site, worker);
  expect(await verify()).toEqual({ ok: true });
  b.files.set(path, Buffer.alloc(bytes.length)); expect((await verify()).ok).toBe(false); b.files.set(path, bytes);
  const cli = `${pkg}/dist/roam/cli.mjs`, original = b.files.get(cli)!;
  b.files.set(cli, Buffer.alloc(original.length)); expect((await verify()).ok).toBe(false);
  b.files.set(cli, original);
  b.files.set(`${pkg}/extra`, Buffer.alloc(0)); expect((await verify()).ok).toBe(false);
  b.files.delete(`${pkg}/extra`);
  const content = Buffer.from(canonicalJson({ ...tree, unexpected: 1 })); b.files.set(path, content);
  worker.workerSha256 = artifact.sha256 = hash(content); artifact.bytes = content.length;
  expect((await verify()).ok).toBe(false);
});

it("reconciles an interrupted stage from the existing bytes without an install retry", async () => {
  const { at, site, prepare } = local(), staged = await prepare();
  const initial = join(site.runDir, at.run, at.action), manifest = join(initial, "in/tree.json");
  const tree = JSON.parse(readFileSync(manifest, "utf8"));
  Object.assign(tree.platform, { os: process.platform, arch: process.arch, node: process.versions.node, abi: process.versions.modules, nodeSha256: hash(readFileSync(process.execPath)) });
  if (process.platform !== "darwin") site.role = "box";
  const bytes = Buffer.from(canonicalJson(tree)); writeFileSync(manifest, bytes);
  at.action = actionId(run, site.machine, "stage", hash(bytes), 0);
  const dir = join(site.runDir, at.run, at.action); renameSync(initial, dir);
  const q: Request = {
    version: 1, run, action: at.action, parent: run, ordinal: 0, revision: 1, intentAt: 1, step: "stage", verb: "stage", role: "act", target: site.machine,
    nonce: "00000000-0000-4000-8000-000000000002", specSha256: "9".repeat(64), inputsSha256:null, workerSha256: hash(bytes), input: { name: "tree.json", bytes: bytes.length, sha256: hash(bytes) }
  };
  mkdirSync(join(dir, "act"), { mode: 0o700 });
  const result = await stageProvider.act(site, q);
  const nonce = "00000000-0000-4000-8000-000000000003";
  const observe = () => stageProvider.observe(site, { ...q, role: "observe", nonce }, nonce);
  expect((await observe()).digest).toBe(result.sha256);
  await expect(stageProvider.act(site, q)).rejects.toThrow();
  writeFileSync(join(staged.packageDir, "dist/roam/cli.mjs"), "tampered");
  await expect(observe()).rejects.toThrow();
});

it("does not reuse a tree with a changed archive", async () => {
  const b = box("skip"); b.files.set(b.dest + "/package.tgz", Buffer.from("drift"));
  await expect(b.run()).rejects.toThrow(); expect(b.files.get(b.dest + "/package.tgz")).toEqual(Buffer.from("drift"));
});
it("refuses a dependency outside the verified package even on reuse", async () => {
  const b = box("skip"); b.dirs.set(b.dest + "/node_modules", 45);
  await expect(b.run()).rejects.toThrow();
});

function nativeFixture(parent?: string) {
  const { tgz, root } = inputs(parent), work = join(root, "build");
  const { files } = inspectArchive(readFileSync(tgz));
  const lock = JSON.parse(files.get("npm-shrinkwrap.json")!.toString());
  lock.packages = { "": lock.packages[""] };
  for (const name of ["better-sqlite3", "bindings", "file-uri-to-path", "sqlite-vec", `sqlite-vec-${process.platform}-${process.arch}`]) {
    const key = `node_modules/${name}`, pkg = join(process.cwd(), key);
    const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")); lock.packages[key] = { version };
    for (const part of name === "better-sqlite3" ? ["lib", "package.json", "build/Release/better_sqlite3.node"] : [""]) {
      cpSync(join(pkg, part), join(work, key, part), { recursive: true });
    }
  }
  files.set("npm-shrinkwrap.json", Buffer.from(JSON.stringify(lock)));
  const candidate = join(root, "native.tgz"); writeFileSync(candidate, encodePack(files), { mode: 0o600 });
  return { candidate, work, root };
}
// macOS can assess newly copied native addons before their first execution.
it("packs only locked packages after loading SQLite and the vector extension from a disposable copy", () => {
  const { candidate, work } = nativeFixture();
  const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/release/deploy-platforms.mjs"), "--pack", candidate],
    { cwd: work, env: {}, encoding: "utf8", timeout: 5000 });
  if (process.platform === "linux" && process.versions.modules !== "127") { expect(result.status).toBe(1); return; }
  expect(result.status, result.stderr).toBe(0);
  const path = `${candidate}.${process.platform}-${process.arch}-${process.versions.modules}.deps`;
  const row = JSON.parse(readFileSync(path + ".json", "utf8"));
  expect(row.native.map((f: { path: string }) => f.path)).toEqual(["node_modules/better-sqlite3/build/Release/better_sqlite3.node",
    `node_modules/sqlite-vec-${process.platform}-${process.arch}/vec0.${process.platform === "darwin" ? "dylib" : "so"}`]);
  expect(row.sha256).toBe(hash(readFileSync(path)));
  expect(row.inventorySha256).toBe(hash(Buffer.from(JSON.stringify(row.inventory))));
  expect(row.inventory).toContainEqual(expect.objectContaining({ path: "node_modules/bindings/bindings.js", size: expect.any(Number), version: expect.any(String) }));
}, 45_000);

it("abandons a short second chunk without replaying it", async () => {
  const b = box("partial"); await expect(b.run()).rejects.toThrow();
  expect(b.effects.filter(cmd => cmd === "/bin/dd")).toHaveLength(3);
  expect(b.effects).not.toContain("/bin/tar");
});
it("rejects mismatched Mac ABI and Node versions even with matching pack bytes", async () => {
  const { index, tgz, seal } = inputs(); index.platforms[1].node = "24.1.0"; seal();
  await expect(readPlatforms(tgz)).rejects.toThrow();
});
it("refuses a locally consistent active digest not covered by the mixed-version proof", async () => {
  const { at, prepare } = local(); writeFileSync(at.activeCli, "unapproved"); at.activeSha256 = hash(readFileSync(at.activeCli));
  await expect(prepare()).rejects.toThrow();
});

function pinnedProbe() {
  // Keep the checkout’s node_modules out of the probe’s ancestor search, as in preflight-launch.test.ts.
  const { root, work } = nativeFixture(realpathSync(dirname(process.cwd()))), node = join(root, "node"), activeCli = join(root, "active/cli.mjs"), trace = join(root, "launched");
  copyFileSync(process.execPath, node); chmodSync(node, 0o700);
  mkdirSync(dirname(activeCli), { mode: 0o700 }); writeFileSync(join(dirname(activeCli), "package.json"), "{}");
  writeFileSync(activeCli, "process.exit(1)");
  const cli = `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(trace)},process.argv[1],{flag:'wx'});`;
  const depsRoot = join(work, "node_modules"); mkdirSync(join(work, "dist/roam"), { recursive: true, mode: 0o700 });
  writeFileSync(join(work, "package.json"), "{}", { mode: 0o600 }); writeFileSync(join(work, "dist/roam/cli.mjs"), cli, { mode: 0o600 });
  const evidence = (dir: string, paths: string[]) => paths.map(path => {
    const file = join(dir, path), bytes = readFileSync(file); chmodSync(file, 0o600);
    return { path, sha256: hash(bytes), size: bytes.length };
  });
  const expectedDeps = evidence(depsRoot, readdirSync(depsRoot, { recursive: true, encoding: "utf8" }).filter(p => lstatSync(join(depsRoot, p)).isFile()));
  const input = {
    node: realpathSync(node), path: root, activeCli, stageDir: work, depsRoot, role: "hub" as const, archiveSha256: "a".repeat(64),
    expectedFiles: evidence(work, ["dist/roam/cli.mjs", "package.json"]), expectedDeps,
    deployPin: { activeSha256: hash(readFileSync(activeCli)), nodeSha256: hash(readFileSync(node)), nodeVersion: process.versions.node, abi: process.versions.modules }
  };
  return { input, trace };
}
it.each(["activeSha256", "nodeSha256", "nodeVersion", "abi"] as const)("rejects a changed probe pin: %s", async key => {
  const { input, trace } = pinnedProbe();
  input.deployPin[key] = key.endsWith("Sha256") ? "b".repeat(64) : "0";
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: key === "activeSha256" ? "cli" : "runtime" });
  expect(existsSync(trace)).toBe(false);
});
it("refuses a replacement runtime between probe children", async () => {
  const { input, trace } = pinnedProbe(), spawn = childProcess.spawnSync;
  const spy = vi.spyOn(childProcess, "spawnSync");
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  spy.mockImplementation(((cmd: string, args: readonly string[], opts: SpawnSyncOptions) => {
    const result = spawn(cmd, args, opts);
    if (cmd === input.node && args[0] === "-e") {
      renameSync(cmd, cmd + ".old"); copyFileSync(cmd + ".old", cmd);
    }
    return result;
  }) as typeof spawn);
  syncBuiltinESMExports();
  expect(await probeLaunch(input)).toEqual({ ok: false, reason: "runtime" });
  expect(existsSync(trace)).toBe(false);
});
// macOS can assess newly copied native addons before their first execution.
it("runs the real native probe with a package-owned dependency directory and only the copied CLI", async () => {
  const { input, trace } = pinnedProbe(), spawn = childProcess.spawnSync, timeouts: (number | undefined)[] = [];
  const opens = vi.spyOn(nodeFs, "openSync"), children = vi.spyOn(childProcess, "spawnSync");
  children.mockImplementation(((cmd: string, args: readonly string[], opts: SpawnSyncOptions) => {
    if (cmd === input.node && args[0] === "-e" && args.length === 4) {
      timeouts.push(opts.timeout);
      // A simulated assessment outlasts the old limit without sleeping.
      if ((opts.timeout ?? 0) < 20_000) return {pid:123,output:[],stdout:"",stderr:"",status:null,signal:"SIGKILL" as const,
        error:Object.assign(new Error("assessment timeout"),{code:"ETIMEDOUT"})};
    }
    return spawn(cmd,args,opts);
  }) as typeof spawn);
  onTestFinished(() => { opens.mockRestore(); children.mockRestore(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  const result = await probeLaunch(input);
  expect(result.ok ? "ok" : result.reason).toBe("ok");
  expect(timeouts).toEqual([20_000]);
  expect(opens.mock.calls.filter(([file]) => file === input.node)).toHaveLength(1);
  const launched = readFileSync(trace, "utf8"); expect(launched).toContain("/.probe-"); expect(existsSync(launched)).toBe(false);
}, 45_000);

it("requires the exact approved index even if reordered evidence still validates", async () => {
  const { index, tgz, seal, prepare } = local(); index.platforms.reverse(); seal();
  expect(await readPlatforms(tgz)).toEqual(index);
  await expect(prepare()).rejects.toThrow("platforms-mismatch");
});

it("rejects a dependency version that differs from the archive lock", () => {
  const { tgz, index } = inputs();
  const deps = decodePack(readFileSync(`${tgz}.linux-x64-127.deps`));
  deps.set("node_modules/sqlite-vec/package.json", Buffer.from('{"name":"sqlite-vec","version":"2.0.0"}'));
  expect(() => describePack(readFileSync(tgz), encodePack(deps), index.platforms[0])).toThrow();
});

it("assembles both build records on the hub without replacing the base handoff", async () => {
  const { tgz, index, manifest } = inputs(), archive = readFileSync(tgz);
  for (const row of index.platforms) {
    const pack = `${tgz}.${row.os}-${row.arch}-${row.abi}.deps`;
    const record = describePack(archive, readFileSync(pack), row, true);
    writeFileSync(`${pack}.json`, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  }
  writeFileSync(`${tgz}.compat.json`, JSON.stringify(index.compatibility), { mode: 0o600, flag: "wx" });
  unlinkSync(`${tgz}.deploy.platforms.json`);
  const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/release/deploy-platforms.mjs"), tgz],
    { env: {}, encoding: "utf8", timeout: 5000 });
  if (process.platform !== "darwin") { expect(result.status).toBe(1); return; }
  expect(result.status, result.stderr).toBe(0);
  const actual = await readPlatforms(tgz);
  expect(actual.platforms).toEqual(expect.arrayContaining(index.platforms));
  expect(actual.compatibility).toEqual(index.compatibility);
  expect(readFileSync(`${tgz}.deploy.json`)).toEqual(manifest);
});

it("pins distinct Darwin and Linux trees from the approved sidecars before staging",async()=>{
  const {tgz,release,index,at,site} = local(), hub = site.machine, box = "00000000-0000-4000-8000-000000000003";
  const approval = {version:1 as const,attempt:run,archiveSha256:release.archiveSha256,manifestSha256:index.manifestSha256,
    platformsSha256:at.platformsSha256,hub,peers:[{uuid:box,core:"peer"}],controller:piSessionId(1)};
  const platforms = new Map([[hub,at.platform],[box,"linux-x64-127"]]);
  const pins = await approvedWorkers(run,release,approval,tgz,platforms);
  expect(pins.workers[hub]).not.toBe(pins.workers[box]);
  expect(pins.workers[box]).toBe(stageInput(release,index,tgz,"linux-x64-127",at.platformsSha256).sha256);
  await expect(approvedWorkers(run,release,approval,tgz,new Map([[hub,"linux-x64-127"],[box,at.platform]]))).rejects.toThrow();
  await expect(approvedWorkers(run,release,{...approval,platformsSha256:"1".repeat(64)},tgz,platforms)).rejects.toThrow();
  const spec = {...pins,version:2 as const,run,hub,readyAt:release.readyAt,build:buildLines(release.build),schema:release.schema,
    releaseSha256:release.releaseSha256,archiveSha256:release.archiveSha256,runtime:"node",drainBudgetMs:120000 as const,
    machines:[hub,box],homes:[],scopeSha256:hash(Buffer.from("scope")),authoritySha256:approval.manifestSha256,settings:pins.workers,rosterSha256:hash(Buffer.from("roster"))};
  mkdirSync(join(site.runDir,run,pins.bootstrap[hub].action,"in"),{mode:0o700,recursive:true});
  const staged = await stageSite(site,spec,release,index,tgz,{...at,...pins.bootstrap[hub]});
  expect(staged.worker.manifest.from).toEqual(pins.bootstrap[hub]);
  expect(staged.worker.workerSha256).toBe(pins.workers[hub]);
});

it("refuses publication before the installed-state checks and after a reserve violation",async()=>{
  const {site,release,index,tgz,at}=local();
  const result=await stageModule.extractStage(site,release,index,tgz,at);
  const destination=join(site.root,"unchecked-release");
  await expect(stageModule.copyLocalStage(site,result.worker,destination)).rejects.toThrow("stage-checks-missing");
  await expect(stageModule.checkStage(site,release,index,tgz,{...at,freeBytes:at.safetyBytes},result)).rejects.toThrow("space-unavailable");
  await expect(stageModule.copyLocalStage(site,result.worker,destination)).rejects.toThrow("stage-checks-missing");
});
