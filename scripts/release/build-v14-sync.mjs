import { build } from "vite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const hash = value => createHash("sha256").update(value).digest("hex");
function unchanged(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

const gitOptions = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", "-c", "protocol.allow=never"];
const gitEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
function git(source, ...args) {
  return execFileSync("git", [...gitOptions, "-C", source, ...args], { cwd: "/", encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env: gitEnv }).trim();
}
function inside(root, file) { return file === root || file.startsWith(root + sep); }

// Parse supplied config as stdin from outside the checkout, with includes off.
// A small allowlist is intentional: unknown keys may acquire executable meaning.
function qualifyGitConfig(source) {
  function readData(file, limit) {
    const before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new Error("unsafe-git-config");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd), data = readFileSync(fd), after = fstatSync(fd);
      if (!unchanged(before, opened) || !unchanged(opened, after) || data.length !== before.size) throw new Error("unsafe-git-config");
      return data;
    } finally { closeSync(fd); }
  }
  const dot = join(source, ".git"), stat = lstatSync(dot);
  let gitDir;
  if (stat.isDirectory() && !stat.isSymbolicLink()) gitDir = realpathSync(dot);
  else {
    const text = readData(dot, 8192).toString("utf8");
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(text);
    if (!match) throw new Error("unsafe-git-config");
    gitDir = realpathSync(resolve(source, match[1]));
  }
  const commonFile = join(gitDir, "commondir");
  const commonText = existsSync(commonFile) ? readData(commonFile, 8192).toString("utf8") : null;
  if (commonText !== null && !/^[^\r\n]+\r?\n?$/.test(commonText)) throw new Error("unsafe-git-config");
  const common = commonText === null ? gitDir : realpathSync(resolve(gitDir, commonText.replace(/\r?\n$/, "")));
  const configs = new Set([join(common, "config"), join(gitDir, "config"), join(gitDir, "config.worktree")]);
  const core = new Set(["repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "abbrev",
    "symlinks", "autocrlf", "eol", "safecrlf", "trustctime"]);
  for (const file of configs) {
    if (!existsSync(file)) continue;
    const data = readData(file, 1024 * 1024);
    let names, entries;
    try {
      const parse = (...args) => execFileSync("git", [...gitOptions, "config", "--no-includes", "--file", "-", "--null", ...args, "--list"],
        { cwd: "/", input: data, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, env: gitEnv }).split("\0").filter(Boolean);
      names = parse("--name-only"); entries = parse();
    } catch { throw new Error("unsafe-git-config"); }
    if (names.length !== entries.length) throw new Error("unsafe-git-config");
    for (let i = 0; i < names.length; i++) {
      const row = names[i], key = row.toLowerCase();
      if (!entries[i].startsWith(`${row}\n`)) throw new Error("unsafe-git-config");
      const allowed = key.startsWith("core.") && core.has(key.slice(5)) ||
        /^(?:user\.(?:name|email)|extensions\.(?:worktreeconfig|objectformat|preciousobjects))$/.test(key) ||
        /^remote\..+\.(?:url|pushurl|fetch|tagopt|prune|prunetags|mirror|skipdefaultupdate|skipfetchall)$/.test(key) ||
        /^branch\..+\.(?:remote|merge|rebase|description|pushremote)$/.test(key);
      if (!allowed || /^remote\..+\.(?:url|pushurl)$/.test(key) && /^[a-z][a-z0-9+.-]*::/i.test(entries[i].slice(row.length + 1).trimStart()))
        throw new Error("unsafe-git-config");
    }
  }
}

const blobId = bytes => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
function pinnedTree(source, tree) {
  const tracked = new Map();
  for (const entry of git(source, "ls-tree", "-r", "-z", "--full-tree", tree).split("\0").filter(Boolean)) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)$/.exec(entry);
    if (!match || match[3].includes("\ufffd") || match[3].split("/").some(part => !part || part === "." || part === "..") || tracked.has(match[3]))
      throw new Error("unsafe-pinned-tree");
    tracked.set(match[3], { mode: match[1], blob: match[2] });
  }
  if (!tracked.size) throw new Error("unsafe-pinned-tree");
  return tracked;
}
function verifyIndex(source, tracked) {
  const seen = new Set();
  for (const entry of git(source, "ls-files", "-v", "--stage", "-z").split("\0").filter(Boolean)) {
    const match = /^H (100644|100755) ([a-f0-9]{40}) 0\t([^\0]+)$/.exec(entry);
    const pin = match && tracked.get(match[3]);
    if (!pin || pin.mode !== match[1] || pin.blob !== match[2] || seen.has(match[3])) throw new Error("source-index-mismatch");
    seen.add(match[3]);
  }
  if (seen.size !== tracked.size) throw new Error("source-index-mismatch");
}
function readPinnedFile(source, name, pin) {
  const file = join(source, name), before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || realpathSync(file) !== file) throw new Error("source-tree-mismatch");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd), bytes = readFileSync(fd), after = fstatSync(fd);
    if (!unchanged(before, opened) || !unchanged(opened, after) || bytes.length !== before.size || blobId(bytes) !== pin.blob)
      throw new Error("source-tree-mismatch");
    return bytes;
  } finally { closeSync(fd); }
}
function verifyTree(source, tracked) {
  const dirs = new Set([source]);
  for (const name of tracked.keys()) {
    for (let dir = dirname(join(source, name)); inside(source, dir); dir = dirname(dir)) {
      dirs.add(dir);
      if (dir === source) break;
    }
  }
  // Package metadata can affect resolution without appearing in transform().
  for (const dir of dirs) {
    const file = join(dir, "package.json");
    if (existsSync(file) && !tracked.has(relative(source, file))) throw new Error("untracked-v14-manifest");
  }
  const files = [];
  for (const [name, pin] of tracked) files.push([name, pin.mode, hash(readPinnedFile(source, name, pin))]);
  files.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return hash(Buffer.from(JSON.stringify(files)));
}
function snapshotSource(source, tracked, parent) {
  const root = mkdtempSync(join(parent, ".v14-source-"));
  try {
    for (const [name, pin] of tracked) {
      const target = join(root, name), bytes = readPinnedFile(source, name, pin);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
    }
    const modules = join(root, "node_modules"), original = join(source, "node_modules");
    mkdirSync(modules, { mode: 0o700 });
    if (existsSync(original)) for (const entry of readdirSync(original)) {
      if (entry !== "@spider") symlinkSync(join(original, entry), join(modules, entry));
    }
    const workspace = join(modules, "@spider"), packages = join(root, "packages");
    mkdirSync(workspace, { mode: 0o700 });
    for (const entry of readdirSync(packages, { withFileTypes: true })) {
      if (entry.isDirectory()) symlinkSync(join(packages, entry.name), join(workspace, entry.name));
    }
    return root;
  } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
}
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

/** Build an inert platform-neutral core. A separately qualified loader must supply runtime pins. */
export async function buildV14Core(source, out, revision) {
  return buildV14(source, out, revision, true);
}

/** Build from a local clean source tree. Runtime dependencies need a separate archive qualification. */
export async function buildV14Sync(source, out, revision) {
  return buildV14(source, out, revision, false);
}

async function buildV14(source, out, revision, neutral) {
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("invalid-revision");
  if (typeof source !== "string" || !isAbsolute(source) || resolve(source) !== source || realpathSync(source) !== source)
    throw new Error("source-revision-mismatch");
  qualifyGitConfig(source);
  const [top, head, tree, ...extra] = git(source, "rev-parse", "--show-toplevel", "HEAD", "HEAD^{tree}").split("\n");
  if (top !== source || head !== revision || !/^[a-f0-9]{40}$/.test(tree) || extra.length) throw new Error("source-revision-mismatch");
  const tracked = pinnedTree(source, tree);
  verifyIndex(source, tracked);
  const treeSha256 = verifyTree(source, tracked);
  if (typeof out !== "string" || !isAbsolute(out) || resolve(out) !== out || realpathSync(dirname(out)) !== dirname(out))
    throw new Error("unsafe-build-output");
  const directory = lstatSync(dirname(out));
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 ||
      typeof process.getuid === "function" && directory.uid !== process.getuid() || existsSync(out) || existsSync(`${out}.pins.json`))
    throw new Error("unsafe-build-output");
  const fleet = neutral ? null : fleetPins(out, revision);
  const snapshot = snapshotSource(source, tracked, dirname(out));
  try {
    const inputs = new Map(), externalModules = new Set();
    const ownEntry = fileURLToPath(new URL("./v14-sync-entry.mjs", import.meta.url));
    const runtime = join(snapshot, "packages/roam/src/relocate/runtime.ts");
    const schema = join(snapshot, "packages/db-core/src/index.ts");
    const identity = join(snapshot, "packages/roam/src/local-identity.ts");
    const enrollment = join(snapshot, "packages/roam/src/provision-input.ts");
    const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
    const native = new Set(["better-sqlite3", "sqlite-vec"]);
    const nodePath = neutral ? null : realpathSync(process.execPath);
    const node = neutral ? null : { path: nodePath, sha256: hash(readFileSync(nodePath)), version: process.versions.node,
      abi: process.versions.modules, platform: process.platform, arch: process.arch };
    const result = await build({ configFile: false, root: snapshot, logLevel: "silent", define: {
      __V14_NODE_PIN__: neutral ? "__v14Context.node" : JSON.stringify(node),
      __V14_FLEET_PINS__: neutral ? "__v14Context.installedBuilds" : JSON.stringify(fleet.installedBuilds) },
      plugins: [{ name: "pinned-v14-source", enforce: "pre", async resolveId(id, importer) {
        if (id === "@v14/runtime") return runtime;
        if (id === "@v14/schema") return schema;
        if (id === "@v14/identity") return identity;
        if (id === "@v14/enrollment") return enrollment;
        if (!id.startsWith("@spider/")) return null;
        const name = id.split("/")[1];
        if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || name.includes("..") || !importer) throw new Error("v14-workspace-resolution-mismatch");
        const expected = join(source, "packages", name), snapshotPackage = join(snapshot, "packages", name);
        const importerDir = dirname(importer.split("?")[0]);
        const from = inside(snapshot, importerDir) ? join(source, relative(snapshot, importerDir)) : importerDir;
        if (!inside(source, from) || realpathSync(expected) !== expected) throw new Error("v14-workspace-resolution-mismatch");
        let found = false;
        for (let dir = from; inside(source, dir); dir = dirname(dir)) {
          const candidate = join(dir, "node_modules", "@spider", name);
          try {
            lstatSync(candidate);
            if (realpathSync(candidate) !== expected) throw new Error("v14-workspace-resolution-mismatch");
            found = true; break;
          } catch (error) { if (error?.code !== "ENOENT") throw error; }
          if (dir === source) break;
        }
        if (!found) throw new Error("v14-workspace-resolution-missing");
        const resolved = await this.resolve(id, join(snapshot, "package.json"), { skipSelf: true });
        if (!resolved || resolved.external) throw new Error("v14-workspace-resolution-missing");
        if (!inside(snapshotPackage, realpathSync(resolved.id))) throw new Error("v14-workspace-resolution-mismatch");
        return resolved;
      }, transform(code, id) {
        if (id.startsWith("\0")) return;
        const file = realpathSync(id.split("?")[0]);
        if (file !== ownEntry && !inside(snapshot, file) && !inside(join(source, "node_modules"), file)) throw new Error("v14-source-escaped");
        if (file !== ownEntry) {
          const name = inside(snapshot, file) ? relative(snapshot, file) : relative(source, file);
          if (!name.startsWith(`node_modules${sep}`)) {
            const pin = tracked.get(name);
            if (!pin) throw new Error("untracked-v14-source");
            let contents = code;
            if (/[?&]raw\b/.test(id)) {
              try {
                if (!code.startsWith("export default ")) throw new Error();
                contents = JSON.parse(code.slice("export default ".length));
                if (typeof contents !== "string") throw new Error();
              } catch { throw new Error("v14-source-changed"); }
            }
            if (blobId(Buffer.from(contents)) !== pin.blob) throw new Error("v14-source-changed");
          }
          const digest = hash(readFileSync(file));
          if (inputs.has(name) && inputs.get(name) !== digest) throw new Error("v14-source-changed");
          inputs.set(name, digest);
        }
      }, generateBundle() {
        for (const id of this.getModuleIds()) if (this.getModuleInfo(id)?.isExternal) externalModules.add(id);
      } }], ssr: { target: "node", noExternal: true }, build: { ssr: ownEntry, target: "node22", write: false, minify: neutral,
        rollupOptions: { external: id => builtins.has(id) || native.has(id), output: { format: "es", codeSplitting: false } } } });
    const builds = Array.isArray(result) ? result : [result];
    const chunks = builds.flatMap(item => item.output).filter(item => item.type === "chunk");
    if (chunks.length !== 1) throw new Error("v14-bundle-incomplete");
    // A dynamic import inlined into the entry is reported as an import of the
    // chunk itself. External module IDs still come from Rollup's graph, so a
    // genuine external with the same name cannot hide behind that self-edge.
    const externals = new Set([...chunks[0].imports, ...chunks[0].dynamicImports.filter(id => id !== chunks[0].fileName),
      ...externalModules].filter(id => !builtins.has(id)));
    if ([...externals].some(id => !native.has(id))) throw new Error("unexpected-external-dependency");
    // v14 db-core/src/{db,sqlite-native}.ts use createRequire lazily, so the
    // bundler's static external list does not contain these native packages.
    if (inputs.has("packages/db-core/src/db.ts") || inputs.has("packages/db-core/src/sqlite-native.ts")) {
      externals.add("better-sqlite3"); externals.add("sqlite-vec");
    }
    const packages = neutral ? null : packageClosure(source, [...externals]);
    qualifyGitConfig(source);
    if (git(source, "rev-parse", "HEAD") !== revision) throw new Error("v14-source-changed");
    verifyIndex(source, tracked);
    if (verifyTree(source, tracked) !== treeSha256) throw new Error("v14-source-changed");
    for (const [file, digest] of inputs) if (hash(readFileSync(join(source, file))) !== digest) throw new Error("v14-source-changed");
    if (neutral) {
      // A string export is inert: it cannot load native code until a loader qualifies it.
      const bytes = Buffer.from(`export const v14NeutralCore = ${JSON.stringify(chunks[0].code)};\n`);
      exclusive(out, bytes);
      const dir = openSync(dirname(out), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(dir); } finally { closeSync(dir); }
      return { sha256: hash(bytes), size: bytes.length, treeSha256 };
    }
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
  } finally { rmSync(snapshot, { recursive: true, force: true }); }
}
