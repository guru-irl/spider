import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules, createRequire, registerHooks } from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getEnvironmentData } from "node:worker_threads";
import { nativeClosureRelPaths, pinTrustedParents, verifyNativeClosure } from "@v14/native";
import { currentV14Context, setV14Context } from "./v14-neutral-context.mjs";

const helperFile = fileURLToPath(import.meta.url);
const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const nativePin = Symbol.for("spider.sqlite-native-pin.v1");
const unmanagedPin = Symbol.for("spider.sqlite-native-unmanaged.v1");
const handoff = "spider.sqlite-native-pin.v1";
let active;
let selection;

function inTree(root, path) {
  const rel = relative(root, path);
  return rel === "" || rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function verifyNode(node) {
  try {
    if (!isAbsolute(node.path) || resolve(node.path) !== node.path || realpathSync(node.path) !== node.path ||
        realpathSync(process.execPath) !== node.path || process.versions.node !== node.version || process.versions.modules !== node.abi ||
        process.platform !== node.platform || process.arch !== node.arch) throw new Error();
    const recheck = pinTrustedParents(node.path, "node-pin-mismatch");
    const named = lstatSync(node.path), fd = openSync(node.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd), bytes = readFileSync(fd), after = fstatSync(fd), current = lstatSync(node.path);
      const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
      if (!named.isFile() || !same(named, before) || !same(before, after) || !same(after, current) || bytes.length !== before.size ||
          createHash("sha256").update(bytes).digest("hex") !== node.sha256) throw new Error();
    } finally { closeSync(fd); }
    recheck();
  } catch { throw new Error("node-pin-mismatch"); }
}
function verifySelection() {
  if (nativePin in process || getEnvironmentData(handoff) !== undefined ||
      (selection === undefined ? unmanagedPin in process : process[unmanagedPin] !== selection))
    throw new Error("v14-native-already-selected");
}
export function verifyV14Native() {
  const context = currentV14Context();
  verifyNode(context.node);
  verifySelection();
  verifyNativeClosure(context.native.tree, context.native.files);
}
export function captureV14Selection() {
  if (nativePin in process || getEnvironmentData(handoff) !== undefined) throw new Error("v14-native-already-selected");
  const next = process[unmanagedPin];
  if (selection !== undefined && next !== selection) throw new Error("v14-native-already-selected");
  if (next !== undefined) {
    if (!next || typeof next !== "object" || !Object.isFrozen(next) || next.abi !== process.versions.modules)
      throw new Error("v14-native-already-selected");
    selection = next;
  }
}

// Register before evaluating the bundled v14 core. No CommonJS require is
// allowed from the helper before its runtime context has been qualified.
registerHooks({ resolve(specifier, context, next) {
  const parent = context.parentURL;
  if (!parent || !parent.startsWith("file:")) return next(specifier, context);
  const parentFile = fileURLToPath(parent);
  if (parentFile !== helperFile && !(active && inTree(active.native.tree, parentFile))) return next(specifier, context);
  if (!active) throw new Error(`v14-native-not-configured: ${specifier}`);
  if (builtins.has(specifier)) return next(specifier, context);
  verifyNativeClosure(active.native.tree, active.native.files);
  const mapped = active.modules.get(specifier);
  if (!mapped && !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:"))
    throw new Error("v14-dependency-escape");
  if (!mapped) {
    const request = specifier.startsWith("file:") ? fileURLToPath(specifier) : resolve(parentFile, "..", specifier);
    if (!inTree(active.native.tree, request)) throw new Error("v14-dependency-escape");
  }
  const result = next(mapped ?? specifier, context);
  if (!result.url.startsWith("file:")) throw new Error("v14-dependency-escape");
  const file = fileURLToPath(result.url);
  if (realpathSync(file) !== file || !active.allowed.has(file)) throw new Error("v14-dependency-escape");
  return result;
} });

export function configureV14Native(input) {
  if (active) throw new Error("v14-helper-already-configured");
  if (!input || typeof input !== "object" || typeof input.nodePath !== "string" ||
      typeof input.nodeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.nodeSha256) ||
      !input.native || typeof input.native !== "object" || Object.keys(input.native).sort().join(",") !== "files,tree" ||
      typeof input.native.tree !== "string" || !Array.isArray(input.native.files)) throw new Error("native-policy-invalid");
  const paths = nativeClosureRelPaths(process.platform, process.arch);
  if (input.native.files.length !== paths.length || input.native.files.some((row, i) => !row || row.relPath !== paths[i]))
    throw new Error("native-policy-invalid");
  const files = input.native.files.map(row => Object.freeze({ ...row }));
  const native = Object.freeze({ tree: input.native.tree, files: Object.freeze(files) });
  const node = Object.freeze({ path: input.nodePath, sha256: input.nodeSha256, version: process.versions.node,
    abi: process.versions.modules, platform: process.platform, arch: process.arch });
  verifyNode(node);
  verifySelection();
  verifyNativeClosure(native.tree, native.files);
  const installedBuilds = structuredClone(input.installedBuilds);
  const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === [...keys].sort().join(",");
  const machine = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
  const sha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const label = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
  if (!machine(input.machine) || !Array.isArray(installedBuilds) || !installedBuilds.length || installedBuilds.some(site =>
      !exact(site, ["machine", "core", "tree", "handler", "node"]) || !machine(site.machine) || !label(site.core) ||
      !sha(site.tree) || !sha(site.handler) || !exact(site.node, ["sha256", "version", "abi", "platform", "arch"]) ||
      !sha(site.node.sha256) || !label(site.node.version) || !label(site.node.abi) || !label(site.node.platform) || !label(site.node.arch)) ||
      new Set(installedBuilds.map(site => site.machine)).size !== installedBuilds.length ||
      new Set(installedBuilds.map(site => site.core)).size !== installedBuilds.length) throw new Error("fleet-pins-required");
  const local = installedBuilds.find(site => site.machine === input.machine);
  if (!local || local.node.sha256 !== node.sha256 || local.node.version !== node.version || local.node.abi !== node.abi ||
      local.node.platform !== node.platform || local.node.arch !== node.arch) throw new Error("fleet-pins-required");
  const allowed = new Set(paths.map(path => join(native.tree, path)));
  const cached = createRequire(import.meta.url).cache;
  if (Object.keys(cached).some(path => allowed.has(path))) throw new Error("v14-native-already-selected");
  const prefix = join(native.tree, "node_modules"), vec = `sqlite-vec-${process.platform}-${process.arch}`;
  const modules = new Map([
    ["better-sqlite3", join(prefix, "better-sqlite3/lib/index.js")],
    ["better-sqlite3/package.json", join(prefix, "better-sqlite3/package.json")],
    ["bindings", join(prefix, "bindings/bindings.js")],
    ["file-uri-to-path", join(prefix, "file-uri-to-path/index.js")],
    ["sqlite-vec", join(prefix, "sqlite-vec/index.cjs")],
    [`${vec}/vec0.${process.platform === "darwin" ? "dylib" : "so"}`, join(prefix, vec, `vec0.${process.platform === "darwin" ? "dylib" : "so"}`)],
  ]);
  const value = Object.freeze({ node, native, installedBuilds, allowed, modules, recheck: verifyV14Native });
  setV14Context(value);
  active = value;
  return value;
}
