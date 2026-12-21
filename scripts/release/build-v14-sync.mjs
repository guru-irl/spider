import { build } from "vite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const hash = value => createHash("sha256").update(value).digest("hex");
function unchanged(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function git(source, ...args) {
  return execFileSync("git", ["-C", source, ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: source, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }).trim();
}
function inside(root, file) { return file === root || file.startsWith(root + sep); }
// The fleet attestation must authenticate this private input and verify each
// installed tree, Node executable and reached handler before dispatch.
function fleetPins(out, revision) {
  try {
    const path = join(dirname(out), "v14-fleet-pins.json"), before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o7777) !== 0o600 || before.size > 1024 * 1024 ||
        typeof process.getuid === "function" && before.uid !== process.getuid()) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
      const opened = fstatSync(fd); bytes = readFileSync(fd); const after = fstatSync(fd);
      if (!unchanged(before, opened) || !unchanged(opened, after) || bytes.length !== before.size) throw new Error();
    } finally { closeSync(fd); }
    const value = JSON.parse(bytes.toString("utf8"));
    const exact = (object, keys) => object && typeof object === "object" && !Array.isArray(object) &&
      Object.keys(object).sort().join(",") === [...keys].sort().join(",");
    const sha = x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
    const label = x => typeof x === "string" && x.length > 0 && x.length <= 4096 && x.trim() === x && !/[\u0000-\u001f\u007f]/.test(x);
    const machine = x => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
    if (!exact(value, ["version", "revision", "protocol", "installedBuilds"]) || value.version !== 1 ||
        value.revision !== revision || value.protocol !== 1 || !Array.isArray(value.installedBuilds) || !value.installedBuilds.length ||
        value.installedBuilds.some(row => !exact(row, ["machine", "core", "tree", "handler", "node"]) || !machine(row.machine) || !label(row.core) ||
          !sha(row.tree) || !sha(row.handler) || !exact(row.node, ["sha256", "version", "abi", "platform", "arch"]) || !sha(row.node.sha256) ||
          !label(row.node.version) || !label(row.node.abi) || !label(row.node.platform) || !label(row.node.arch)) ||
        new Set(value.installedBuilds.map(row => row.machine)).size !== value.installedBuilds.length ||
        new Set(value.installedBuilds.map(row => row.core)).size !== value.installedBuilds.length) throw new Error();
    return value;
  } catch { throw new Error("fleet-pins-required"); }
}
function exclusive(file, bytes) {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

function packageClosure(source, initial) {
  const nodeModules = join(source, "node_modules"), pending = initial.map(name => ({ from: source, name, optional: false }));
  const packages = new Map();
  function locate(from, name) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || name.includes("..")) throw new Error("unsafe-dependency-name");
    for (let at = from; inside(source, at); at = dirname(at)) {
      if (basename(at) !== "node_modules") {
        const dir = join(at, "node_modules", name);
        if (existsSync(dir)) {
          const info = lstatSync(dir);
          if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(dir) !== dir || !inside(nodeModules, dir))
            throw new Error("dependency-outside-archive");
          const metadata = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
          if (metadata.name !== name) throw new Error("dependency-archive-required");
          return { dir, metadata };
        }
      }
      if (at === source) break;
    }
    return null;
  }
  while (pending.length) {
    const { from, name, optional } = pending.pop();
    const found = locate(from, name);
    if (!found) { if (optional) continue; throw new Error("dependency-archive-required"); }
    const { dir, metadata } = found;
    if (packages.has(dir)) continue;
    if (typeof metadata.version !== "string") throw new Error("dependency-archive-required");
    packages.set(dir, { name, version: metadata.version });
    const optionalNames = new Set(Object.keys(metadata.optionalDependencies ?? {}));
    const vecPlatform = `sqlite-vec-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
    if (name === "sqlite-vec" && [...optionalNames].some(dep => dep.startsWith("sqlite-vec-")) && !optionalNames.has(vecPlatform))
      throw new Error("unsupported-sqlite-vec-platform");
    for (const dep of Object.keys(metadata.dependencies ?? {})) pending.push({ from: dir, name: dep, optional: optionalNames.has(dep) && dep !== vecPlatform });
    for (const dep of optionalNames) if (!Object.hasOwn(metadata.dependencies ?? {}, dep))
      pending.push({ from: dir, name: dep, optional: dep !== vecPlatform });
    if (packages.size > 4096) throw new Error("dependency-closure-too-large");
  }
  return packages;
}
function copyPackage(source, destination, inputRoot, packageRoot, recorded) {
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" && dir === packageRoot) continue;
      const file = join(dir, entry.name), stat = lstatSync(file), path = relative(inputRoot, file);
      if (stat.isSymbolicLink() || !inside(inputRoot, realpathSync(file))) throw new Error("unsafe-dependency-archive");
      if (stat.isDirectory()) { walk(file); continue; }
      if (!stat.isFile() || stat.nlink !== 1 || recorded.size >= 30000) throw new Error("unsafe-dependency-archive");
      const bytes = readFileSync(file), after = lstatSync(file);
      if (!unchanged(stat, after) || bytes.length !== stat.size) throw new Error("dependency-archive-changed");
      const target = join(destination, path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      exclusive(target, bytes);
      recorded.set(path, { sha256: hash(bytes), bytes: bytes.length, source: relative(source, file) });
    }
  }
  walk(packageRoot);
}
function loader(closureName, entries, node, peers) {
  return `import {createHash} from 'node:crypto';
import {constants,closeSync,fstatSync,lstatSync,openSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,sep} from 'node:path'; import {fileURLToPath,pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';
const expected=new Map(${JSON.stringify(entries)}.map(x=>[x.file,x]));
const node=${JSON.stringify(node)}, peers=new Set(${JSON.stringify(peers)}), root=join(dirname(fileURLToPath(import.meta.url)),${JSON.stringify(closureName)});
function verify(nodeFirst=false){
  try {
    if(nodeFirst && (realpathSync(process.execPath)!==node.path || process.versions.node!==node.version || process.versions.modules!==node.abi || process.platform!==node.platform || process.arch!==node.arch || createHash('sha256').update(readFileSync(node.path)).digest('hex')!==node.sha256)) throw Error();
    const seen=new Set();
    function walk(dir){
      const d=lstatSync(dir); if(!d.isDirectory() || d.isSymbolicLink() || (d.mode&0o7777)!==0o700 || realpathSync(dir)!==dir || (process.getuid && d.uid!==process.getuid())) throw Error();
      for(const item of readdirSync(dir,{withFileTypes:true})){
        const path=join(dir,item.name), info=lstatSync(path); if(info.isSymbolicLink()) throw Error();
        if(info.isDirectory()){walk(path);continue;}
        const key=relative(root,path), pin=expected.get(key);
        if(!pin || seen.has(key) || !info.isFile() || info.nlink!==1 || (info.mode&0o7777)!==0o600 || (process.getuid && info.uid!==process.getuid()) || info.size!==pin.bytes) throw Error();
        const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        try { const before=fstatSync(fd), bytes=readFileSync(fd), after=fstatSync(fd);
          if(before.dev!==info.dev || before.ino!==info.ino || after.size!==before.size || after.mtimeMs!==before.mtimeMs || after.ctimeMs!==before.ctimeMs || createHash('sha256').update(bytes).digest('hex')!==pin.sha256) throw Error();
        } finally {closeSync(fd);} seen.add(key);
      }
    }
    walk(root); if(seen.size!==expected.size) throw Error();
  } catch {throw Error('v14-closure-mismatch');}
}
verify(true);
function inside(file){const rel=relative(root,file);return rel==='' || rel!=='..' && !rel.startsWith('..'+sep) && !isAbsolute(rel);}
registerHooks({resolve(specifier,context,next){
  const result=next(specifier,context), parent=context.parentURL;
  if(parent && parent.startsWith('file:') && inside(fileURLToPath(parent)) &&
      !result.url.startsWith('node:') && (!result.url.startsWith('file:') || !inside(realpathSync(fileURLToPath(result.url)))))
    throw Error('v14-dependency-escape');
  return result;
}});
const entry=await import(pathToFileURL(join(root,'core.mjs')).href);
export async function runV14Sync(...args){verify();if(!Array.isArray(args[1]) || args[1].some(id=>!peers.has(id))) throw Error('v14-peer-pin-required');return entry.runV14Sync(...args);}
export function checkV14Cohort(...args){verify();return entry.checkV14Cohort(...args);}
export function checkV14Handler(...args){verify();return entry.checkV14Handler(...args);}
export function classifyV14Changes(...args){verify();return entry.classifyV14Changes(...args);}\n`;
}

/** Build from a local clean source tree. Runtime dependencies need a separate archive qualification. */
export async function buildV14Sync(source, out, revision) {
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("invalid-revision");
  if (typeof source !== "string" || !isAbsolute(source) || resolve(source) !== source || realpathSync(source) !== source)
    throw new Error("source-revision-mismatch");
  const [top, head, tree, ...extra] = git(source, "rev-parse", "--show-toplevel", "HEAD", "HEAD^{tree}").split("\n");
  if (top !== source || head !== revision || !/^[a-f0-9]{40}$/.test(tree) || extra.length ||
      git(source, "status", "--porcelain", "--untracked-files=no") !== "") throw new Error("source-revision-mismatch");
  if (typeof out !== "string" || !isAbsolute(out) || resolve(out) !== out || realpathSync(dirname(out)) !== dirname(out))
    throw new Error("unsafe-build-output");
  const directory = lstatSync(dirname(out));
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 ||
      typeof process.getuid === "function" && directory.uid !== process.getuid() || existsSync(out) || existsSync(`${out}.pins.json`))
    throw new Error("unsafe-build-output");
  const fleet = fleetPins(out, revision);
  const tracked = new Set(git(source, "ls-files", "-z").split("\0").filter(Boolean));
  const inputs = new Map();
  const ownEntry = fileURLToPath(new URL("./v14-sync-entry.mjs", import.meta.url));
  const runtime = join(source, "packages/roam/src/relocate/runtime.ts");
  const schema = join(source, "packages/db-core/src/index.ts");
  const identity = join(source, "packages/roam/src/local-identity.ts");
  const enrollment = join(source, "packages/roam/src/provision-input.ts");
  const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
  const native = new Set(["better-sqlite3", "sqlite-vec"]);
  const nodePath = realpathSync(process.execPath);
  const node = { path: nodePath, sha256: hash(readFileSync(nodePath)), version: process.versions.node,
    abi: process.versions.modules, platform: process.platform, arch: process.arch };
  const result = await build({ configFile: false, root: source, logLevel: "silent", define: {
    __V14_NODE_PIN__: JSON.stringify(node), __V14_FLEET_PINS__: JSON.stringify(fleet.installedBuilds) },
    plugins: [{ name: "pinned-v14-source", enforce: "pre", async resolveId(id, importer) {
      if (id === "@v14/runtime") return runtime;
      if (id === "@v14/schema") return schema;
      if (id === "@v14/identity") return identity;
      if (id === "@v14/enrollment") return enrollment;
      if (!id.startsWith("@spider/")) return null;
      const resolved = await this.resolve(id, importer, { skipSelf: true });
      if (!resolved || resolved.external) throw new Error("v14-workspace-resolution-missing");
      const name = id.split("/")[1], expected = join(source, "packages", name);
      if (!inside(expected, realpathSync(resolved.id))) throw new Error("v14-workspace-resolution-mismatch");
      return resolved;
    }, transform(_code, id) {
      if (id.startsWith("\0")) return;
      const file = realpathSync(id.split("?")[0]);
      if (file !== ownEntry && !inside(source, file)) throw new Error("v14-source-escaped");
      if (file !== ownEntry) {
        const name = relative(source, file);
        if (!name.startsWith(`node_modules${sep}`) && !tracked.has(name)) throw new Error("untracked-v14-source");
        const digest = hash(readFileSync(file));
        if (inputs.has(name) && inputs.get(name) !== digest) throw new Error("v14-source-changed");
        inputs.set(name, digest);
      }
    } }], ssr: { target: "node", noExternal: true }, build: { ssr: ownEntry, target: "node22", write: false, minify: false,
      rollupOptions: { external: id => builtins.has(id) || native.has(id), output: { format: "es", codeSplitting: false } } } });
  const builds = Array.isArray(result) ? result : [result];
  const chunks = builds.flatMap(item => item.output).filter(item => item.type === "chunk");
  if (chunks.length !== 1) throw new Error("v14-bundle-incomplete");
  const externals = new Set([...chunks[0].imports, ...chunks[0].dynamicImports].filter(id => !builtins.has(id)));
  if ([...externals].some(id => !native.has(id))) throw new Error("unexpected-external-dependency");
  // v14 db-core/src/{db,sqlite-native}.ts use createRequire lazily, so the
  // bundler's static external list does not contain these native packages.
  if (inputs.has("packages/db-core/src/db.ts") || inputs.has("packages/db-core/src/sqlite-native.ts")) {
    externals.add("better-sqlite3"); externals.add("sqlite-vec");
  }
  const packages = packageClosure(source, [...externals]);
  if (git(source, "rev-parse", "HEAD") !== revision || git(source, "status", "--porcelain", "--untracked-files=no") !== "")
    throw new Error("v14-source-changed");
  for (const [file, digest] of inputs) if (hash(readFileSync(join(source, file))) !== digest) throw new Error("v14-source-changed");
  const closure = `${out}.closure`;
  mkdirSync(closure, { mode: 0o700 });
  const core = Buffer.from(chunks[0].code);
  exclusive(join(closure, "core.mjs"), core);
  const copied = new Map();
  for (const packageRoot of packages.keys()) copyPackage(source, join(closure, "node_modules"), join(source, "node_modules"), packageRoot, copied);
  const entries = [{ file: "core.mjs", sha256: hash(core), bytes: core.length },
    ...[...copied].map(([file, pin]) => ({ file: `node_modules/${file}`, sha256: pin.sha256, bytes: pin.bytes }))]
    .sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const bytes = Buffer.from(loader(basename(closure), entries, node, fleet.installedBuilds.map(site => site.machine))), bundleSha256 = hash(bytes);
  const manifest = { version: 1, revision, tree, protocol: 1, schema: 14, node, bundleSha256, closure: entries,
    packages: [...packages].map(([path, value]) => ({ ...value, path: relative(source, path) })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    inputs: [...inputs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, sha256]) => ({ file, sha256 })),
    installedBuilds: fleet.installedBuilds, qualification: "external-verification-required" };
  exclusive(`${out}.pins.json`, Buffer.from(JSON.stringify(manifest)));
  exclusive(out, bytes);
  const dir = openSync(dirname(out), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dir); } finally { closeSync(dir); }
  return bundleSha256;
}
