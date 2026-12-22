import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseStrictJson, readBounded } from "./deploy-manifest.mjs";
import { buildV14Helper } from "./build-v14-sync.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");
function targetsFrom(bytes, revision) {
  const value = parseStrictJson(bytes), uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (!exact(value, ["v", "revision", "targets"]) || value.v !== 1 || value.revision !== revision ||
      !Array.isArray(value.targets) || !value.targets.length || value.targets.length > 1024) throw new Error("fleet-v14-targets-invalid");
  const machines = new Set(), rows = new Set();
  return value.targets.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("fleet-v14-targets-invalid");
    const keys = ["platform", "arch", "nodePath", ...(Object.hasOwn(row, "machine") ? ["machine"] : []),
      ...(Object.hasOwn(row, "nodeSha256") ? ["nodeSha256"] : [])];
    if (!exact(row, keys) || Object.hasOwn(row, "machine") && (typeof row.machine !== "string" || !uuid.test(row.machine) || machines.has(row.machine)) ||
        Object.hasOwn(row, "nodeSha256") && (typeof row.nodeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.nodeSha256)) ||
        !["darwin", "linux"].includes(row.platform) || !["arm64", "x64"].includes(row.arch) ||
        typeof row.nodePath !== "string" || row.nodePath.length > 4096 || !row.nodePath.startsWith("/") ||
        row.nodePath === "/" || posix.normalize(row.nodePath) !== row.nodePath || /[\\\u0000-\u001f\u007f]/.test(row.nodePath))
      throw new Error("fleet-v14-targets-invalid");
    if (row.machine) machines.add(row.machine);
    const result = { ...(row.machine ? { machine: row.machine } : {}), platform: row.platform, arch: row.arch, nodePath: row.nodePath, nativeFrom: "policy" };
    const key = JSON.stringify(result);
    if (rows.has(key)) throw new Error("fleet-v14-targets-invalid");
    rows.add(key);
    return result;
  });
}
function pathExists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}
function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function exclusive(file, bytes) {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

/** The target input is a private v1 list; native file pins stay in the approved policy. */
export async function buildFleetV14(source, target, revision, targetsPath) {
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("invalid-revision");
  const helpers = targetsFrom(readBounded(targetsPath, 1024 * 1024), revision);
  if (typeof target !== "string" || !isAbsolute(target) || resolve(target) !== target || realpathSync(dirname(target)) !== dirname(target) || pathExists(target))
    throw new Error("unsafe-build-output");
  const parent = dirname(target), info = lstatSync(parent);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o7777) !== 0o700 ||
      typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("unsafe-build-output");
  const stage = mkdtempSync(join(parent, ".v14-helper-"));
  try {
    const jsFile = "v14-sync.mjs", manifestFile = "v14-helpers.json";
    const built = await buildV14Helper(source, join(stage, jsFile), revision);
    const manifest = { v: 2, source: { revision, treeSha256: built.treeSha256 },
      js: { file: jsFile, sha256: built.sha256, size: built.size }, helpers };
    const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
    exclusive(join(stage, manifestFile), bytes);
    syncDirectory(stage);
    // Publish the manifest last. mkdir and link fail instead of replacing existing paths.
    mkdirSync(target, { mode: 0o700 });
    for (const file of [jsFile, manifestFile]) {
      linkSync(join(stage, file), join(target, file));
      unlinkSync(join(stage, file));
    }
    syncDirectory(target); syncDirectory(parent);
    return { manifestSha256: sha256(bytes), jsSha256: built.sha256, treeSha256: built.treeSha256 };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 6) throw new Error("usage: build-fleet-v14.mjs <source> <target> <revision> <targets.json>");
    const result = await buildFleetV14(...process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`fleet-v14: ${error instanceof Error ? error.message : "build failed"}\n`);
    process.exitCode = 1;
  }
}
