import { spawnSync } from 'node:child_process';
import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { inspectArchive, parseStrictJson, readBounded, sha256, sourceInventory, validateManifestEntries } from './deploy-manifest.mjs';
import { parseBuildId } from '../build-id.mjs';

const limit = 256 * 1024 * 1024;
function requireValid(condition) { if (!condition) throw Error('platforms-mismatch'); }
function safe(path) {
  requireValid(/^[\x20-\x7e]+$/.test(path) && !path.includes('\\') && path.split('/').every(part => part && part !== '.' && part !== '..'));
}
// A single USTAR encoding of regular files. No link, special, extended or sparse headers.
function header(path, size) {
  safe(path);
  const name = `package/${path}`, block = Buffer.alloc(512);
  const split = name.length <= 100 ? -1 : name.lastIndexOf('/', 155);
  requireValid(name.length - split - 1 <= 100 && (split >= 0 || name.length <= 100));
  if (split >= 0) block.write(name.slice(0, split), 345);
  block.write(name.slice(split + 1));
  const octal = (n, width) => n.toString(8).padStart(width, '0');
  block.write('0000600\x000000000\x000000000\x00', 100);
  block.write(octal(size, 11), 124); block.write('00000000000', 136);
  block.fill(32, 148, 156); block[156] = 48; block.write('ustar\x0000', 257);
  block.write(`${octal(block.reduce((a, b) => a + b, 0), 6)}\x00 `, 148);
  return block;
}
export function encodePack(files) {
  const blocks = []; let total = 1024;
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path), pad = (512 - bytes.length % 512) % 512;
    requireValid((total += 512 + bytes.length + pad) <= limit);
    blocks.push(header(path, bytes.length), bytes, Buffer.alloc(pad));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
export function decodePack(pack) {
  const data = gunzipSync(pack, { maxOutputLength: limit }), files = new Map();
  let at = 0, previous = '';
  while (at < data.length - 1024) {
    const block = data.subarray(at, at + 512);
    const text = (start, length) => block.toString('utf8', start, start + length).split('\0')[0];
    const name = [text(345,155), text(0,100)].filter(Boolean).join('/'), path = name.slice(8);
    const size = parseInt(text(124, 11), 8), end = at + 512 + size;
    requireValid(Number.isSafeInteger(size) && size >= 0 && path.startsWith('node_modules/') && path > previous &&
      block.equals(header(path, size)) && end <= data.length - 1024 && files.size < 10000);
    files.set(path, data.subarray(at + 512, end)); previous = path;
    at = Math.ceil(end / 512) * 512;
    requireValid(data.subarray(end, at).every(byte => !byte));
  }
  requireValid(at + 1024 === data.length && data.subarray(at).every(byte => !byte));
  return files;
}
function locked(release, os, arch) {
  const { packages } = parseStrictJson(release.files.get('npm-shrinkwrap.json'));
  const selected = new Map();
  for (const [path, pkg] of Object.entries(packages)) {
    if (!path || pkg.os && !pkg.os.includes(os) || pkg.cpu && !pkg.cpu.includes(arch)) continue;
    safe(path);
    requireValid(/^(?:node_modules\/(?:@[^/]+\/)?[^/]+)(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)*$/.test(path) &&
      !pkg.link && typeof pkg.version === 'string');
    selected.set(path, pkg.version);
  }
  for (const name of ['better-sqlite3', 'sqlite-vec', `sqlite-vec-${os}-${arch}`]) requireValid(selected.has(`node_modules/${name}`));
  return selected;
}
export function describePack(archive, pack, runtime, _includeInventory = false) {
  const release = inspectArchive(archive), files = decodePack(pack);
  const { os, arch, abi, node, nodeSha256 } = runtime;
  requireValid(['linux','darwin'].includes(os) && ['arm64','x64'].includes(arch) && /^\d+\.\d+\.\d+$/.test(node) &&
    /^[a-f0-9]{64}$/.test(nodeSha256) && typeof abi === 'string' && /^\d{2,3}$/.test(abi));
  const [major, minor] = node.split('.').map(Number);
  requireValid(major > 22 || major === 22 && minor >= 19);
  const supported = new Map([[22,'127'], [23,'131'], [24,'137'], [25,'141'], [26,'147']]);
  requireValid(supported.get(major) === abi && (os !== 'linux' || major === 22));
  const packages = locked(release, os, arch);
  for (const [path, version] of packages) {
    const pkg = parseStrictJson(files.get(`${path}/package.json`));
    requireValid(pkg.version === version && pkg.name === path.split('node_modules/').at(-1));
  }
  requireValid(Array.isArray(runtime.inventory) && runtime.inventory.length === files.size);
  const source = new Map();
  for (const row of runtime.inventory) {
    requireValid(row && typeof row === 'object' && !Array.isArray(row) && typeof row.path === 'string' && !source.has(row.path) &&
      Object.keys(row).sort().join(',') === (Object.hasOwn(row, 'version') ? 'exec,path,sha256,size,version' : 'exec,path,sha256,size') &&
      typeof row.exec === 'boolean' && Number.isSafeInteger(row.size) && row.size >= 0 && /^[a-f0-9]{64}$/.test(row.sha256));
    source.set(row.path, row);
  }
  const inventory = [];
  for (const [path, bytes] of files) {
    const parent = path.lastIndexOf('node_modules/') + 13;
    const name = path.slice(parent).split('/').slice(0, path[parent] === '@' ? 2 : 1).join('/');
    const version = packages.get(path.slice(0, parent) + name), row = source.get(path), digest = sha256(bytes);
    requireValid(version && row && row.size === bytes.length && row.sha256 === digest && (row.version === undefined || row.version === version));
    inventory.push({ path, size: bytes.length, sha256: digest, version, exec: row.exec });
  }
  const binding = inventory.filter(row => /^node_modules\/better-sqlite3\/.+\/better_sqlite3\.node$/.test(row.path));
  const vec = inventory.find(row => row.path === `node_modules/sqlite-vec-${os}-${arch}/vec0.${os === 'darwin' ? 'dylib' : 'so'}`);
  requireValid(binding.length === 1 && vec && ['better-sqlite3','sqlite-vec'].every(name =>
    inventory.some(row => row.path.startsWith(`node_modules/${name}/`) && /\.[cm]?js$/.test(row.path))));
  return { os, arch, abi, node, nodeSha256, archiveSha256: release.archiveSha256, lockSha256: release.lockSha256,
    bytes: pack.length, sha256: sha256(pack), inventorySha256: sha256(Buffer.from(JSON.stringify(inventory))),
    native: [binding[0], vec], inventory };
}
function buildId(value) {
  const id = typeof value === 'string' && parseBuildId(value);
  const commit = value?.split('\n')[1]?.slice(20);
  return id && !id.dirty && id.sha !== 'unknown' && /^[a-f0-9]{40}$/.test(commit) && commit.startsWith(id.sha) &&
    value === `SPIDER_BUILD_ID=${id.sha}@${id.builtAt} v${id.version}\nSPIDER_BUILD_COMMIT=${commit}`;
}
export function platformIndex(tgz, platforms, compatibility) {
  const archive = readBounded(tgz, limit), release = inspectArchive(archive);
  const manifest = readBounded(`${tgz}.deploy.json`, 4 * 1024 * 1024), base = parseStrictJson(manifest);
  for (const key of ['archiveSha256','lockSha256','build','pi','releaseSha256']) requireValid(base[key] === release[key]);
  validateManifestEntries(release.files, base.entries);
  requireValid(Array.isArray(compatibility) && compatibility.length >= 2 && compatibility.length <= 128);
  const pairs = new Set(), pins = new Map([[release.build, sha256(release.files.get('dist/roam/cli.mjs'))]]);
  for (const proof of compatibility) {
    const { hub, box, hubCliSha256, boxCliSha256 } = proof;
    for (const [id, hash] of [[hub,hubCliSha256],[box,boxCliSha256]]) {
      requireValid(typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) && (!pins.has(id) || pins.get(id) === hash));
      pins.set(id,hash);
    }
    requireValid(buildId(hub) && buildId(box) && hub !== box && [hub, box].includes(release.build) &&
      isDeepStrictEqual(proof, { hub, box, hubCliSha256, boxCliSha256, result:'pass' }));
    pairs.add(JSON.stringify([hub, box]));
  }
  requireValid(pairs.size === compatibility.length && compatibility.every(({ hub, box }) => pairs.has(JSON.stringify([box, hub]))));
  requireValid(Array.isArray(platforms) && platforms.length >= 2 && platforms.length <= 8);
  const seen = new Set();
  for (const row of platforms) {
    const id = `${row.os}-${row.arch}-${row.abi}`;
    requireValid(/^(linux|darwin)-(arm64|x64)-\d{2,3}$/.test(id) && !seen.has(id)); seen.add(id);
    const pack = readBounded(`${tgz}.${id}.deps`, limit);
    requireValid(isDeepStrictEqual(row, describePack(archive, pack, row)));
  }
  requireValid(['linux','darwin'].every(os => platforms.some(p => p.os === os)));
  return { version:1, archiveSha256:release.archiveSha256, manifestSha256:sha256(manifest), lockSha256:release.lockSha256, platforms, compatibility };
}

function save(path, bytes) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(parent); } finally { closeSync(parent); }
  requireValid(readBounded(path, bytes.length).equals(bytes));
}
function buildPack(tgz) {
  const archive = readBounded(tgz, limit), release = inspectArchive(archive);
  const { platform: os, arch, versions: { node, modules: abi } } = process;
  const files = new Map(), source = realpathSync(process.cwd()); let total = 0;
  function walk(dir) {
    const folder = join(source, dir);
    requireValid(realpathSync(folder) === folder && lstatSync(folder).isDirectory());
    for (const name of readdirSync(folder)) {
      if (name === 'node_modules') continue;
      const path = `${dir}/${name}`; safe(path);
      // This package ships binaries for unrelated targets in the same npm tarball.
      const target = /^node_modules\/onnxruntime-node\/bin\/napi-v\d+\/([^/]+)(?:\/([^/]+))?/.exec(path);
      if (target && (target[1] !== os || target[2] && target[2] !== arch)) continue;
      const file = join(source, path), st = lstatSync(file);
      if (st.isDirectory()) { walk(path); continue; }
      requireValid(st.isFile() && st.nlink === 1 && (total += st.size) <= limit && files.size < 10000);
      files.set(path, readFileSync(file));
    }
  }
  for (const path of locked(release, os, arch).keys()) walk(path);
  const pack = encodePack(files), nodeSha256 = sha256(readFileSync(process.execPath)), inventory = sourceInventory(source, files);
  const row = describePack(archive, pack, { os, arch, abi, node, nodeSha256, inventory });
  const copy = mkdtempSync(join(dirname(tgz), '.load-'));
  try {
    for (const [path, data] of decodePack(pack)) {
      const file = join(copy, path); mkdirSync(dirname(file), { recursive:true, mode:0o700 });
      writeFileSync(file, data, { flag:'wx', mode:0o600 });
    }
    const result = spawnSync(process.execPath, ['--no-global-search-paths','-e', `
      const path = require('node:path'), mod = require('node:module');
      const root = process.cwd() + '/node_modules/';
      mod.registerHooks({resolve(s,c,next){ const r=next(s,c);
        if(!r.url.startsWith('node:') && !require('node:url').fileURLToPath(r.url).startsWith(root)) throw Error(); return r; }});
      const db = new (require('better-sqlite3'))(':memory:');
      const binding = Object.keys(require.cache).filter(p => p.endsWith('.node'));
      const vec = require('sqlite-vec').getLoadablePath();
      if(binding.length!==1 || binding[0]!==path.resolve(process.argv[1]) || vec!==path.resolve(process.argv[2])) throw Error();
      db.loadExtension(vec); db.exec('CREATE VIRTUAL TABLE v USING vec0(embedding float[4])'); db.close();
    `, ...row.native.map(item => item.path)], { cwd:copy, env:{}, timeout:10000, maxBuffer:65536 });
    requireValid(!result.error && !result.signal && result.status === 0 && sha256(readFileSync(process.execPath)) === nodeSha256);
    for (const [path, data] of files) requireValid(readFileSync(join(copy, path)).equals(data));
    requireValid(isDeepStrictEqual(sourceInventory(source, files), inventory));
  } finally { rmSync(copy, { recursive:true, force:true }); }
  const path = `${tgz}.${os}-${arch}-${abi}.deps`;
  save(path, pack); save(`${path}.json`, Buffer.from(JSON.stringify(row)));
}
function assemble(tgz) {
  requireValid(process.platform === 'darwin');
  const records = readdirSync(dirname(tgz)).map(name => join(dirname(tgz),name))
    .filter(path => path.startsWith(`${tgz}.`) && /^(linux|darwin)-(arm64|x64)-\d{2,3}\.deps\.json$/.test(path.slice(tgz.length+1))).sort();
  const rows = records.map(path => {
    const row = parseStrictJson(readBounded(path,4 * 1024 * 1024));
    requireValid(path === `${tgz}.${row.os}-${row.arch}-${row.abi}.deps.json` && Array.isArray(row.inventory) &&
      sha256(Buffer.from(JSON.stringify(row.inventory))) === row.inventorySha256);
    return row;
  });
  const proof = parseStrictJson(readBounded(`${tgz}.compat.json`,131072));
  const index = platformIndex(tgz, rows, proof);
  save(`${tgz}.deploy.platforms.json`, Buffer.from(JSON.stringify(index)));
}
if (process.argv[1] && process.argv[1].endsWith('/deploy-platforms.mjs') && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 2 && args[0] === '--pack') buildPack(resolve(args[1]));
    else if (args.length === 1) assemble(resolve(args[0]));
    else throw Error();
  } catch { process.stderr.write('Platform evidence unavailable.\n'); process.exitCode = 1; }
}
