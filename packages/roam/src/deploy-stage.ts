import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Peer } from "./contracts";
import type { Release } from "./deploy-release";
import { publishStage, readStageManifest, stageChannel, type DeployRoute } from "./deploy-route";
import type { LaunchInput } from "./preflight-launch";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site, type Provider, type Request, type Stage as WireStage, type VerifyStage } from "./deploy-wire";
import { inspectArchive, readBounded, sha256 } from "../../../scripts/release/deploy-manifest.mjs";
// @ts-expect-error Source packaging utility, shared with the bundled reader.
import { decodePack, describePack, platformIndex } from "../../../scripts/release/deploy-platforms.mjs";

type FileRow = { path: string; size: number; sha256: string };
type Platform = {
  os: "darwin" | "linux"; arch: "x64" | "arm64"; abi: string; node: string; nodeSha256: string;
  archiveSha256: string; lockSha256: string; bytes: number; sha256: string; inventorySha256: string; native: readonly (FileRow & { version: string })[]
};
export type PlatformIndex = {
  version: 1; archiveSha256: string; manifestSha256: string; lockSha256: string; platforms: readonly Platform[];
  compatibility: readonly { hub: string; box: string; hubCliSha256: string; boxCliSha256: string; result: "pass" }[]
};
function check(condition: unknown, reason = "stage-unverified"): asserts condition { if (!condition) throw Error(reason); }
export async function readPlatforms(tgz: string): Promise<PlatformIndex> {
  return loadPlatforms(tgz);
}
function loadPlatforms(tgz: string, pin?: string): PlatformIndex {
  try {
    const bytes = readBounded(`${tgz}.deploy.platforms.json`, 1024 * 1024);
    check(pin === undefined || sha256(bytes) === pin);
    const index = strictFleetJson(bytes) as PlatformIndex;
    check(isDeepStrictEqual(index, platformIndex(tgz, index.platforms, index.compatibility)));
    return index;
  } catch (error) {
    throw Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "dependency-unavailable" : "platforms-mismatch");
  }
}
const limit = 256 * 1024 * 1024, manifestLimit = 4 * 1024 * 1024;
const digest = (x: string) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const canonical = (x: string) => typeof x === "string" && resolve(x) === x && x !== "/" && !/[\x00-\x1f\x7f]/.test(x);
const encode = (value: unknown) => Buffer.from(canonicalJson(value));
type Origin = WireStage["manifest"]["from"];
type Tree = { version: 1; archiveSha256: string; releaseSha256: string; platform: Platform; files: FileRow[] };
export type Stage = {
  packageDir: string; depsRoot: string; service: LaunchInput; detached: LaunchInput; manifest: Artifact;
  worker: WireStage; nodeArtifact: Artifact; transferMs: number; preparationMs: number
};
export type StageTarget = Origin & {
  hub: Site; slot: "in"; node: string; activeCli: string; activeSha256: string; activeBuild: string;
  platformsSha256: string; servicePath: string; detachedPath: string; platform: string; pi: string; freeBytes: number; safetyBytes: number;
  remote?: { route: DeployRoute; peer: Peer }
};

function directory(path: string) {
  const stat = lstatSync(path);
  check(stat.isDirectory() && realpathSync(path) === path && stat.uid === process.getuid?.() && (stat.mode & 0o7777) === 0o700);
  return stat;
}
function sync(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function save(path: string, bytes: Buffer) {
  const parent = dirname(path), before = directory(parent);
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  sync(parent);
  const after = directory(parent);
  check(before.ino === after.ino && before.dev === after.dev && readBounded(path, bytes.length).equals(bytes));
}
function writeArtifact(site: Site, at: Origin, name: string, bytes: Buffer): Artifact {
  const file = artifactPath(site, at.run, at.action, at.slot, name);
  check(bytes.length <= manifestLimit); save(file, bytes);
  return { name, sha256: sha256(bytes), bytes: bytes.length };
}
function executable(path: string, node = false): string {
  check(canonical(path) && (!node || !path.includes("=")) && realpathSync(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    check(before.isFile() && before.nlink === 1n && before.size <= BigInt(limit) && !(before.mode & 0o022n) &&
      (before.uid === 0n || before.uid === BigInt(process.getuid!())) && (!node || (before.mode & 0o111n) !== 0n));
    const bytes = readFileSync(fd), after = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
    check(before.size === BigInt(bytes.length) && before.ctimeNs === after.ctimeNs && before.ino === named.ino &&
      before.dev === named.dev && realpathSync(path) === path);
    return sha256(bytes);
  } finally { closeSync(fd); }
}
function readTree(bytes: Buffer, workerSha256: string): Tree {
  check(bytes.length <= manifestLimit && sha256(bytes) === workerSha256);
  const tree = strictFleetJson(bytes) as Tree;
  const keys = (row: object, expected: string) => Object.keys(row).sort().join(",") === expected;
  const { platform } = tree;
  check(keys(tree, "archiveSha256,files,platform,releaseSha256,version") && tree.version === 1 && digest(tree.releaseSha256) &&
    digest(tree.archiveSha256) && platform.archiveSha256 === tree.archiveSha256 && Array.isArray(tree.files) &&
    tree.files.length <= 20000 && encode(tree).equals(bytes));
  check(keys(platform, "abi,arch,archiveSha256,bytes,inventorySha256,lockSha256,native,node,nodeSha256,os,sha256") &&
    [platform.nodeSha256, platform.lockSha256, platform.inventorySha256, platform.sha256].every(digest) &&
    (platform.os === "darwin" || platform.os === "linux") && (platform.arch === "arm64" || platform.arch === "x64") &&
    typeof platform.abi === "string" && /^\d{2,3}$/.test(platform.abi) && typeof platform.node === "string" && /^\d+\.\d+\.\d+$/.test(platform.node) &&
    Number.isSafeInteger(platform.bytes) && platform.bytes > 0 && platform.bytes <= limit && Array.isArray(platform.native) && platform.native.length === 2);
  let last = "";
  for (const row of tree.files) {
    check(keys(row, "path,sha256,size") && typeof row.path === "string" && row.path > last && /^[\x20-\x7e]{1,2048}$/.test(row.path) && !row.path.includes("\\") &&
      row.path.split("/").every(p => p && p !== "." && p !== "..") && digest(row.sha256) && Number.isSafeInteger(row.size) && row.size >= 0 && row.size <= limit);
    last = row.path;
  }
  check(tree.files.some(row => row.path === "dist/roam/cli.mjs") && tree.files.some(row => row.path === "npm-shrinkwrap.json" && row.sha256 === platform.lockSha256));
  for (const file of platform.native) {
    check(keys(file, "path,sha256,size,version") && typeof file.version === "string" && file.version.length && file.path.startsWith("node_modules/") &&
      tree.files.some(row => row.path === file.path && row.size === file.size && row.sha256 === file.sha256));
  }
  return tree;
}
function localTree(pkg: string, tree: Tree) {
  const expected = new Map(tree.files.map(row => [row.path, row]));
  function visit(dir: string, prefix: string) {
    const before = directory(dir), names = readdirSync(dir); check(names.length && prefix.length <= 2048);
    for (const name of names) {
      const file = join(dir, name), relative = prefix + name;
      if (lstatSync(file).isDirectory()) visit(file, relative + "/");
      else {
        const row = expected.get(relative); check(row);
        const bytes = readBounded(file, row.size); check(bytes.length === row.size && sha256(bytes) === row.sha256);
        expected.delete(relative);
      }
    }
    const after = directory(dir); check(before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs);
  }
  visit(pkg, ""); check(!expected.size);
}
function prepareSibling(pkg: string, tree: Tree, files: Map<string, Buffer>, safety: number) {
  const parent = dirname(pkg), stat = lstatSync(parent);
  check(realpathSync(parent) === parent && stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o022));
  const space = statfsSync(parent, { bigint: true });
  check(space.bavail * space.bsize >= BigInt(safety + tree.files.reduce((n, f) => n + f.size, 0) * 2), "space-unavailable");
  if (!lstatSync(pkg, { throwIfNoEntry: false })) {
    mkdirSync(pkg, { mode: 0o700 }); sync(parent);
    const dirs = new Set([pkg]);
    for (const row of tree.files) {
      const path = join(pkg, row.path), parts = [];
      for (let dir = dirname(path); !dirs.has(dir); dir = dirname(dir)) parts.unshift(dir);
      for (const dir of parts) { mkdirSync(dir, { mode: 0o700 }); directory(dir); sync(dirname(dir)); dirs.add(dir); }
      save(path, files.get(row.path)!);
    }
  }
  localTree(pkg, tree);
}

export const verifyStage: VerifyStage = async (route, peer, site, input) => {
  try {
    const worker = structuredClone(input), channel = stageChannel(route, site);
    const bytes = await readStageManifest(route, peer, site, worker), tree = readTree(bytes, worker.workerSha256);
    check(tree.archiveSha256 === worker.archiveSha256 && tree.platform.nodeSha256 === worker.node.sha256 && tree.platform.os === "linux");
    await channel.verify(`${channel.base}/${tree.archiveSha256}`, tree.files, tree.platform.sha256);
    return { ok: true };
  } catch { return { ok: false, reason: "stage-unverified" }; }
};

function material(release: Release, index: PlatformIndex, archive: string, id: string, platformsSha256: string) {
  check(digest(platformsSha256) && isDeepStrictEqual(index, loadPlatforms(archive, platformsSha256)), "platforms-mismatch");
  const data = readBounded(archive, limit), inspected = inspectArchive(data), base = readBounded(`${archive}.deploy.json`, 65536);
  check(sha256(base) === index.manifestSha256 && isDeepStrictEqual(strictFleetJson(base), { version: 1, ...release }) &&
    inspected.archiveSha256 === release.archiveSha256 && release.archiveSha256 === index.archiveSha256);
  const platform = index.platforms.find(row => `${row.os}-${row.arch}-${row.abi}` === id);
  check(platform, "dependency-unavailable");
  const pack = readBounded(`${archive}.${id}.deps`, limit);
  check(isDeepStrictEqual(describePack(data, pack, platform), platform));
  const files = inspected.files;
  check(![...files.keys()].some(path => path.split("/").includes("node_modules")));
  for (const [path, bytes] of decodePack(pack) as Map<string, Buffer>) files.set(path, bytes);
  const rows = [...files.keys()].sort().map(path => ({ path, size: files.get(path)!.length, sha256: sha256(files.get(path)!) }));
  const encoded = encode({ version: 1, archiveSha256: release.archiveSha256, releaseSha256: release.releaseSha256, platform, files: rows });
  const workerSha256 = sha256(encoded), tree = readTree(encoded, workerSha256);
  return { data, pack, platform, files, rows, encoded, workerSha256, tree };
}

// Derive the immutable input before choosing an action ID or reserving its slot.
export function stageInput(release: Release, index: PlatformIndex, archive: string, id: string, platformsSha256: string): Artifact {
  const { encoded, workerSha256 } = material(release, index, archive, id, platformsSha256);
  return { name: "tree.json", sha256: workerSha256, bytes: encoded.length };
}

export async function stage(site: Site, release: Release, index: PlatformIndex, archive: string, at: StageTarget): Promise<Stage> {
  const start = performance.now();
  site = { ...site }; release = { ...release }; index = structuredClone(index);
  at = { ...at, hub: { ...at.hub }, remote: at.remote && { ...at.remote, peer: { ...at.remote.peer } } };
  const from = { run: at.run, action: at.action, slot: at.slot };
  check(at.slot === "in" && at.hub.role === "hub" && canonical(site.root) && site.runDir === join(site.root, "roam/deploy/runs") &&
    at.hub.runDir === join(at.hub.root, "roam/deploy/runs") && canonical(at.node) && !at.node.includes("=") && canonical(at.activeCli) && digest(at.activeSha256));
  for (const name of ["tree.json", "node.json", ...(site.role === "hub" ? ["location.json"] : [])]) {
    const file = artifactPath(at.hub, from.run, from.action, from.slot, name);
    directory(dirname(file)); check(!lstatSync(file, { throwIfNoEntry: false }), "stage-pending");
  }
  const { data, pack, platform, files, rows, encoded, workerSha256, tree } = material(release, index, archive, at.platform, at.platformsSha256);
  check(platform.os === (site.role === "hub" ? "darwin" : "linux") && at.pi === release.pi);
  check(index.compatibility.some(pair => pair.hub === release.build && pair.box === at.activeBuild && pair.boxCliSha256 === at.activeSha256), "build-incompatible");
  const required = data.length + pack.length + 2 * rows.reduce((n, row) => n + row.size, 0);
  check(Number.isSafeInteger(at.safetyBytes) && at.safetyBytes > 0 && Number.isSafeInteger(at.freeBytes) && at.freeBytes - required >= at.safetyBytes, "space-unavailable");
  const node = { path: at.node, sha256: platform.nodeSha256 };
  let packageDir: string, archivePath = archive, transferMs = 0;
  if (site.role === "box") {
    check(at.remote); const { peer, route } = at.remote;
    check(at.hub.machine !== site.machine && peer.machineId === site.machine && peer.globalRoot === site.root && peer.node === at.node && peer.cli === at.activeCli);
    for (const [path, hash] of [[at.node, node.sha256], [at.activeCli, at.activeSha256]]) {
      const result = await route.runShort(peer, ["/usr/bin/sha256sum", "-z", "--", path]);
      check(!result.hcError && result.exit === 0 && result.signal === null && result.stdout.equals(Buffer.from(`${hash}  ${path}\0`)));
    }
    const channel = stageChannel(route, site);
    packageDir = join(channel.base, tree.archiveSha256, "package"); archivePath = join(dirname(packageDir), "package.tgz");
    const result = await publishStage(channel, data, pack, rows); transferMs = result.transferMs;
  } else {
    check(!at.remote && isDeepStrictEqual(site, at.hub) && executable(at.activeCli) === at.activeSha256 && executable(at.node, true) === node.sha256);
    const active = dirname(dirname(dirname(at.activeCli)));
    check(at.activeCli === join(active, "dist/roam/cli.mjs"));
    packageDir = join(dirname(active), `.spider-${tree.archiveSha256}`); check(packageDir !== active);
    prepareSibling(packageDir, tree, files, at.safetyBytes);
    writeArtifact(site, from, "location.json", encode({ packageDir }));
  }
  const manifest = writeArtifact(at.hub, from, "tree.json", encoded), nodeArtifact = writeArtifact(at.hub, from, "node.json", encode(node));
  const worker = { archiveSha256: tree.archiveSha256, workerSha256, node, manifest: { artifact: manifest, from } };
  if (at.remote) {
    const { route, peer } = at.remote;
    const file = artifactPath(at.hub, from.run, from.action, from.slot, manifest.name);
    const sending = performance.now();
    await route.transfer("put", from.run, from.action, "in", manifest, file, manifestLimit);
    transferMs += Math.ceil(performance.now() - sending);
    check((await verifyStage(route, peer, site, worker)).ok);
  }
  const depsRoot = join(packageDir, "node_modules");
  const launch = (path: string): LaunchInput => ({
    node: at.node, path, role: site.role, activeCli: at.activeCli, stageDir: packageDir, depsRoot,
    archivePath, archiveSha256: tree.archiveSha256, expectedFiles: rows.filter(row => !row.path.startsWith("node_modules/")),
    expectedDeps: rows.filter(row => row.path.startsWith("node_modules/")).map(row => ({ ...row, path: row.path.slice(13) })),
    deployPin: { nodeSha256: node.sha256, nodeVersion: platform.node, abi: platform.abi, activeSha256: at.activeSha256 }
  });
  return {
    packageDir, depsRoot, manifest, nodeArtifact, worker, service: launch(at.servicePath), detached: launch(at.detachedPath),
    transferMs, preparationMs: Math.max(0, Math.ceil(performance.now() - start) - transferMs)
  };
}

// The job can only run after bootstrap. Observe the same inactive bytes without
// re-entering transfer, extraction or the service probes owned by preflight.
function stageFacts(site: Site, q: Request) {
  check(q.step === "stage" && q.verb === "stage" && q.target === site.machine && q.input.name === "tree.json" &&
    site.runDir === join(site.root, "roam/deploy/runs") && q.input.sha256 === q.workerSha256);
  const input = (name: string) => artifactPath(site, q.run, q.action, "in", name);
  const bytes = readBounded(input(q.input.name), manifestLimit); check(bytes.length === q.input.bytes);
  const tree = readTree(bytes, q.workerSha256), { platform } = tree;
  check(platform.os === process.platform && platform.arch === process.arch && platform.node === process.versions.node &&
    platform.abi === process.versions.modules && executable(process.execPath, true) === platform.nodeSha256);
  let pkg = join(site.root, "roam/deploy/staged", tree.archiveSha256, "package");
  if (site.role === "hub") {
    const location = strictFleetJson(readBounded(input("location.json"), 8192)) as { packageDir: string };
    pkg = location.packageDir; check(canonical(pkg) && pkg.endsWith(`/.spider-${tree.archiveSha256}`));
  }
  localTree(pkg, tree);
  const facts = { run: q.run, step: q.step, revision: q.revision, specSha256: q.specSha256, releaseSha256: tree.releaseSha256, filesSha256: q.workerSha256 };
  return { facts, bytes: Buffer.from(canonicalJson(facts) + "\n"), node: { path: process.execPath, sha256: platform.nodeSha256 } };
}
export const stageProvider: Provider = {
  async act(site, q) {
    check(q.role === "act");
    const result = stageFacts(site, q), at = { run: q.run, action: q.action, slot: "act" };
    writeArtifact(site, at, "node.json", encode(result.node));
    return writeArtifact(site, at, "stage.json", result.bytes);
  },
  async observe(site, q, nonce) {
    check(q.role === "observe" && nonce === q.nonce);
    const { facts, bytes, node } = stageFacts(site, q);
    check(readBounded(artifactPath(site, q.run, q.action, "act", "node.json"), 8192).equals(encode(node)));
    return { action: q.action, target: q.target, at: Date.now(), job: nonce, digest: sha256(bytes), facts };
  },
};
