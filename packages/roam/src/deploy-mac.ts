import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalJson } from "./deploy-wire";
import { executePublicationArtifacts, observePublicationReplacements, type InstallRef, type PublicationDriver, type PublicationResult, type ReplacementPorts } from "./deploy-box";
import type { Artifact, Request, Site } from "./deploy-wire";
import { assertNotPlantable } from "./preflight-launch";

function macDriver(driver: PublicationDriver): PublicationDriver {
  return { ...driver, async prepare(target, request, inputs, stage, materials, currentPlan) {
    if (!inputs.peers || !inputs.mac) throw Error("peer-outcomes-unverified");
    return driver.prepare(target, request, inputs, stage, materials, currentPlan);
  } };
}
export async function publishMacArtifacts(site: Site, q: Request, driver: PublicationDriver): Promise<PublicationResult> {
  if (site.role !== "hub") throw Error("install-input-invalid");
  return executePublicationArtifacts(site, q, macDriver(driver));
}
export async function observeMacReplacements(site: Site, q: Request, driver: PublicationDriver): Promise<{ journal: InstallRef; observation: InstallRef }> {
  if (site.role !== "hub") throw Error("install-input-invalid");
  return observePublicationReplacements(site, q, macDriver(driver));
}
export async function publishMac(site: Site, q: Request, driver: PublicationDriver): Promise<Artifact> {
  return (await publishMacArtifacts(site, q, driver)).claim;
}

export type InstalledEntry = { path: string; kind: "file"; sha256: string; mode: number; exec: boolean } |
  { path: string; kind: "symlink"; target: string };
export type PriorTree = { version: 1; entries: readonly InstalledEntry[] };
/** Entries must be checked against the previously approved installation, not just scanned from disk. */
export function verifyInstalledTree(root: string, tree: PriorTree, expectedSha256: string): string {
  const fail = (): never => { throw Error("installed-tree-unverified"); };
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode &&
    a.nlink === b.nlink && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root || !/^[a-f0-9]{64}$/.test(expectedSha256) ||
      !tree || Object.keys(tree).sort().join() !== "entries,version" || tree.version !== 1 || !Array.isArray(tree.entries) ||
      !tree.entries.length || tree.entries.length > 50000 || digest(Buffer.from(canonicalJson(tree))) !== expectedSha256) return fail();
  const expected = new Map<string, InstalledEntry>(), dirs = new Set([""]);
  let previous = "", total = 0;
  for (const row of tree.entries) {
    if (!row || typeof row.path !== "string" || !row.path || row.path <= previous || row.path.startsWith("/") ||
        /[\\\x00-\x1f\x7f]/.test(row.path) || row.path.split("/").some((part: string) => !part || part === "." || part === "..") ||
        /^(?:\.git|\.pi|\.spider|sessions|settings\.json)(?:\/|$)/.test(row.path) ||
        /(?:^|\/)[^/]*\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i.test(row.path)) return fail();
    if (row.kind === "file") {
      if (Object.keys(row).sort().join() !== "exec,kind,mode,path,sha256" || !/^[a-f0-9]{64}$/.test(row.sha256) ||
          !Number.isInteger(row.mode) || row.mode < 0 || row.mode > 0o777 || (row.mode & 0o022) ||
          typeof row.exec !== "boolean" || row.exec !== !!(row.mode & 0o111)) return fail();
    } else if (row.kind === "symlink") {
      if (Object.keys(row).sort().join() !== "kind,path,target" || typeof row.target !== "string" || !row.target ||
          isAbsolute(row.target) || /[\x00-\x1f\x7f]/.test(row.target)) return fail();
    } else return fail();
    previous = row.path; expected.set(row.path, row);
    for (let dir = dirname(row.path); dir !== "."; dir = dirname(dir)) dirs.add(dir);
  }
  const observed: { path: string; stat: BigIntStats }[] = [];
  const uid = BigInt(process.getuid!());
  function walk(dir: string, prefix: string) {
    const before = lstatSync(dir, { bigint: true });
    if (!before.isDirectory() || before.uid !== uid || (before.mode & 0o022n) !== 0n || realpathSync(dir) !== dir) return fail();
    observed.push({ path: dir, stat: before });
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), rel = prefix ? `${prefix}/${name}` : name, st = lstatSync(path, { bigint: true });
      if (st.uid !== uid) return fail();
      if (st.isDirectory()) { if (!dirs.delete(rel)) return fail(); walk(path, rel); continue; }
      const row = expected.get(rel);
      if (!row || st.nlink !== 1n) return fail();
      observed.push({ path, stat: st });
      if (row.kind === "symlink") {
        if (!st.isSymbolicLink() || readlinkSync(path) !== row.target) return fail();
        const target = realpathSync(path), inside = relative(root, target);
        if (!inside || inside === ".." || inside.startsWith("../") || isAbsolute(inside)) return fail();
      } else {
        if (!st.isFile() || (st.mode & 0o7777n) !== BigInt(row.mode) || st.size > 256n * 1024n * 1024n) return fail();
        total += Number(st.size); if (total > 1024 * 1024 * 1024) return fail();
        const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try {
          const opened = fstatSync(fd, { bigint: true }); if (!same(st, opened)) return fail();
          const bytes = readFileSync(fd);
          if (BigInt(bytes.length) !== st.size || digest(bytes) !== row.sha256 || bytes.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")) ||
              !same(opened, fstatSync(fd, { bigint: true }))) return fail();
        } finally { closeSync(fd); }
      }
      expected.delete(rel);
    }
  }
  walk(root, ""); dirs.delete("");
  if (expected.size || dirs.size || observed.some(({ path, stat }) => !same(stat, lstatSync(path, { bigint: true })))) return fail();
  return expectedSha256;
}

export type DirectoryRename = { source: string; target: string; observe: "source" | "target"; sourceSha256: string };

/** digestTree must verify the complete tree and reject state-bearing or unmanaged files. */
export function localDirectoryRenames(renames: Readonly<Record<string, DirectoryRename>>,
    digestTree: (directory: string) => string): Pick<ReplacementPorts, "read" | "prepare"> {
  renames = structuredClone(renames);
  const digest = (value: string) => /^[a-f0-9]{64}$/.test(value);
  function get(name: string) {
    const row = renames[name];
    if (!Object.hasOwn(renames, name) || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(name) || !row ||
        !isAbsolute(row.source) || resolve(row.source) !== row.source || !isAbsolute(row.target) || resolve(row.target) !== row.target ||
        /[\x00-\x1f\x7f]/.test(row.source + row.target) || row.source === row.target || dirname(row.source) !== dirname(row.target) ||
        !(row.observe === "source" || row.observe === "target") || !digest(row.sourceSha256)) throw Error("install-input-invalid");
    return row;
  }
  function directory(path: string): BigIntStats {
    const st = lstatSync(path, { bigint: true });
    if (!st.isDirectory() || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o022n) !== 0n || realpathSync(path) !== path) throw Error("unsafe-path");
    try { assertNotPlantable([{ path, kind: "node-dir" }]); } catch { throw Error("unsafe-path"); }
    return st;
  }
  function same(a: BigIntStats, b: BigIntStats) {
    return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  }
  function inspect(path: string): string | null {
    const beforeParent = directory(dirname(path));
    if (!lstatSync(path, { throwIfNoEntry: false })) return null;
    const before = directory(path), sha = digestTree(path), after = directory(path), afterParent = directory(dirname(path));
    if (!digest(sha) || !same(before, after) || beforeParent.dev !== afterParent.dev || beforeParent.ino !== afterParent.ino) throw Error("evidence-conflict");
    return sha;
  }
  return {
    async read(name) {
      const row = get(name);
      return inspect(row[row.observe]);
    },
    async prepare(name, before, after) {
      const row = get(name), parent = directory(dirname(row.source)), source = directory(row.source);
      if (before !== (row.observe === "source" ? row.sourceSha256 : null) ||
          after !== (row.observe === "source" ? null : row.sourceSha256) ||
          inspect(row.source) !== row.sourceSha256 || inspect(row.target) !== null) throw Error("evidence-conflict");
      let pending = true;
      return {
        commit() {
          if (!pending || !same(source, directory(row.source)) || inspect(row.source) !== row.sourceSha256) throw Error("evidence-conflict");
          const now = directory(dirname(row.source));
          if (parent.dev !== now.dev || parent.ino !== now.ino || lstatSync(row.target, { throwIfNoEntry: false })) throw Error("evidence-conflict");
          renameSync(row.source, row.target); pending = false;
          const fd = openSync(dirname(row.target), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try { fsyncSync(fd); } finally { closeSync(fd); }
          if (inspect(row.target) !== row.sourceSha256 || inspect(row.source) !== null) throw Error("evidence-conflict");
        },
        abort() { pending = false; },
      };
    },
  };
}
