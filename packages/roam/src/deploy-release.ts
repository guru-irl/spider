import { inertTemplatePath } from "./deploy-legacy-shim";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseRoamJson } from "@spider/db-core/roam/codec";
import { withProcessLock } from "@spider/herdr/sessions/registry";
// The producer is bundled into the deployed entry; Node also runs it from the source tree.
import { inspectArchive, manifestInventorySha256, readBounded, sha256, validateManifestEntries } from "../../../scripts/release/deploy-manifest.mjs";
import { releaseDigest } from "./ledger-upgrade";
import { isMachineId } from "./machine-id";
import { isSessionId } from "./session-id";
import { recordParsedRelease } from "./release-record";
import { syncStagingDirectory } from "./staging";
import { isReleaseBuild } from "./fleet-record";

export type Release = { archiveSha256: string; releaseSha256: string; build: string; pi: string; lockSha256: string;
  readyAt: number; schema: number };
export type Approval = { version: 1; attempt: string; archiveSha256: string; manifestSha256: string;
  platformsSha256: string; hub: string; peers: readonly { uuid: string; core: string }[]; controller: string };

const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(v);
const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (v: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) =>
  required.every(key => Object.hasOwn(v, key)) && Object.keys(v).every(key => required.includes(key) || optional.includes(key));
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function parse(bytes: Buffer): unknown { return parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
function checkPrivateDir(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error("unsafe-state-path");
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
      (process.platform !== "win32" && (stat.mode & 0o7777) !== 0o700)) throw new Error("unsafe-state-path");
}
function ensurePrivateDirs(root: string, target: string): void {
  const rel = relative(root, target);
  if (isAbsolute(rel) || rel.split(sep).includes("..")) throw new Error("unsafe-state-path");
  checkPrivateDir(root);
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    const parent = current; current = join(current, part);
    try { mkdirSync(current, { mode: 0o700 }); syncStagingDirectory(parent); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    checkPrivateDir(current);
  }
}

function saveImmutable(root: string, file: string, bytes: Buffer, conflict: string): void {
  const parent = dirname(file);
  ensurePrivateDirs(root, parent);
  try {
    const existing = readBounded(file, Math.max(bytes.length, 4096));
    if (!existing.equals(bytes)) throw new Error(conflict);
    return;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const temporary = `${file}.${randomBytes(16).toString("hex")}.new`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  try {
    try { linkSync(temporary, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { unlinkSync(temporary); }
  syncStagingDirectory(parent);
  const current = readBounded(file, Math.max(bytes.length, 4096));
  if (!current.equals(bytes)) throw new Error(conflict);
}

export async function readApproval(root: string, sha: string): Promise<Approval> {
  if (!digest(sha)) throw new Error("approval-invalid");
  let raw: unknown;
  try {
    for (const dir of [root, join(root, "roam"), join(root, "roam", "deploy"), join(root, "roam", "deploy", "approvals")]) checkPrivateDir(dir);
    raw = parse(readBounded(join(root, "roam", "deploy", "approvals", `${sha}.json`), 1024 * 1024));
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("approval-missing");
    if (error instanceof Error && ["unsafe-input", "unsafe-state-path", "input-changed"].includes(error.message)) throw error;
    throw new Error("approval-invalid");
  }
  return parseApproval(raw, sha);
}

export function parseApproval(raw: unknown, sha: string): Approval {
  if (!digest(sha) || !obj(raw) || !keys(raw, ["version", "attempt", "archiveSha256", "manifestSha256", "platformsSha256", "hub", "peers", "controller"]) ||
      raw.version !== 1 || !isMachineId(raw.attempt) || raw.archiveSha256 !== sha || !digest(raw.manifestSha256) ||
      !digest(raw.platformsSha256) || !isMachineId(raw.hub) || !isSessionId(raw.controller) ||
      !Array.isArray(raw.peers) || !raw.peers.every(peer => obj(peer) && keys(peer, ["uuid", "core"]) && isMachineId(peer.uuid) && peer.uuid !== raw.hub && typeof peer.core === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(peer.core)) ||
      new Set(raw.peers.map(peer => peer.uuid)).size !== raw.peers.length) throw new Error("approval-invalid");
  return raw as Approval;
}

export function parseReleaseManifest(bytes:Buffer):Release {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length > 4*1024*1024) throw Error();
    const v = parse(bytes);
    if (!obj(v) || !keys(v,["version","archiveSha256","releaseSha256","build","pi","lockSha256","readyAt","schema","entries"]) ||
        v.version !== 1 || !digest(v.archiveSha256) || !digest(v.releaseSha256) || !isReleaseBuild(v.build) ||
        typeof v.pi !== "string" || !/^\d+\.\d+\.\d+$/.test(v.pi) || !digest(v.lockSha256) || !integer(v.readyAt) || !integer(v.schema) ||
        !Array.isArray(v.entries) || !v.entries.length || v.entries.length > 20000) throw Error();
    let previous = "";
    for (const row of v.entries) {
      if (!obj(row) || !keys(row,["path","size","sha256","exec"]) || typeof row.path !== "string" || row.path <= previous ||
          !/^[\x20-\x7e]{1,2048}$/.test(row.path) || row.path.includes("\\") || row.path.split("/").some(part=>!part || part === "." || part === "..") ||
          !integer(row.size) || row.size > 256*1024*1024 || !digest(row.sha256) || typeof row.exec !== "boolean") throw Error();
      previous = row.path;
    }
    return {archiveSha256:v.archiveSha256,releaseSha256:v.releaseSha256,build:v.build,pi:v.pi,lockSha256:v.lockSha256,readyAt:v.readyAt,schema:v.schema};
  } catch { throw Error("manifest-invalid"); }
}

export async function readRelease(tgz: string, root: string): Promise<Release> {
  return (await readApprovedPackage(tgz, root)).release;
}

export async function readApprovedPackage(tgz:string, root:string):Promise<{release:Release;approval:Approval;manifest:Buffer;template:Buffer|undefined}> {
  try { return await readApprovedRelease(tgz, root); }
  catch (error) {
    const reasons = ["unsafe-input", "unsafe-state-path", "input-changed", "manifest-invalid", "manifest-mismatch",
      "archive-mismatch", "archive-too-large", "invalid-archive", "manifest-missing", "release-entry-missing", "release-json-invalid",
      "release-package-invalid", "release-build-identity-unavailable", "release-ready-mismatch", "release-pi-unavailable",
      "approval-invalid", "approval-missing", "platforms-missing", "platforms-mismatch", "archive-conflict", "release-conflict", "release-digest-mismatch", "readiness-conflict", "readiness-missing", "readiness-invalid"];
    if (error instanceof Error && reasons.includes(error.message)) throw error;
    throw new Error("release-unavailable");
  }
}

/** The owner has no authority to substitute a pending approval for the
 * immutable one the launcher bound to this run. */
export async function readOwnerRelease(tgz:string,root:string,spent:Approval):Promise<Release> {
  return (await readApprovedRelease(tgz,root,spent)).release;
}
async function readApprovedRelease(tgz: string, root: string,spent?:Approval) {
  let manifestBytes: Buffer;
  try { manifestBytes = readBounded(`${tgz}.deploy.json`, 4 * 1024 * 1024); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("manifest-missing"); throw error; }
  let manifest: unknown;
  try { manifest = parse(manifestBytes); } catch { throw new Error("manifest-invalid"); }
  if (!obj(manifest) || !keys(manifest, ["version", "archiveSha256", "releaseSha256", "build", "pi", "lockSha256", "readyAt", "schema", "entries"]) ||
      manifest.version !== 1 || !digest(manifest.archiveSha256) || !digest(manifest.releaseSha256) || typeof manifest.build !== "string" ||
      !text(manifest.pi) || !digest(manifest.lockSha256) || !integer(manifest.readyAt) || !integer(manifest.schema)) throw new Error("manifest-invalid");
  const archive = readBounded(tgz, 256 * 1024 * 1024);
  if (sha256(archive) !== manifest.archiveSha256) throw new Error("archive-mismatch");
  const approval = spent ? parseApproval(spent,manifest.archiveSha256) : await readApproval(root, manifest.archiveSha256);
  if (sha256(manifestBytes) !== approval.manifestSha256) throw new Error("manifest-mismatch");
  let platforms: Buffer;
  try { platforms = readBounded(`${tgz}.deploy.platforms.json`, 4 * 1024 * 1024); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("platforms-missing"); throw error; }
  if (sha256(platforms) !== approval.platformsSha256) throw new Error("platforms-mismatch");
  let first: unknown;
  try {
    const releases = join(root, "roam", "deploy", "releases");
    checkPrivateDir(releases);
    first = parse(readBounded(join(releases, `${manifest.archiveSha256}.json`), 4096));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("readiness-missing");
    if (error instanceof Error && ["unsafe-input", "unsafe-state-path", "input-changed"].includes(error.message)) throw error;
    throw new Error("readiness-invalid");
  }
  if (!obj(first) || !keys(first, ["version", "archiveSha256", "readyAt", "entriesSha256"]) || first.version !== 1 ||
      first.archiveSha256 !== manifest.archiveSha256 || !integer(first.readyAt) || !digest(first.entriesSha256)) throw new Error("readiness-invalid");
  const parsed = inspectArchive(archive);
  validateManifestEntries(parsed.files, manifest.entries);
  if (first.readyAt !== manifest.readyAt || first.entriesSha256 !== manifestInventorySha256(manifest.entries)) throw new Error("readiness-conflict");
  for (const key of ["archiveSha256", "releaseSha256", "build", "pi", "lockSha256"] as const) {
    if (parsed[key] !== manifest[key]) throw new Error("manifest-mismatch");
  }
  const directory = join(root, "roam", "deploy", "releases", manifest.archiveSha256);
  ensurePrivateDirs(root, directory);
  await withProcessLock(directory, "release", async () => {
    saveImmutable(root, join(directory, "package.tgz"), archive, "archive-conflict");
    for (const path of ["package.json", "dist/roam/cli-main.mjs", "dist/roam/cli.mjs"]) {
      saveImmutable(root, join(directory, "package", path), parsed.files.get(path)!, "release-conflict");
    }
    if (releaseDigest(join(directory, "package")) !== manifest.releaseSha256) throw new Error("release-digest-mismatch");
    const identity = Buffer.from(JSON.stringify({ readyAt: manifest.readyAt }));
    saveImmutable(root, join(directory, "readiness.json"), identity, "readiness-conflict");
    await recordParsedRelease(root, manifest.archiveSha256 as string, parsed.header);
  });
  const release:Release = { archiveSha256: manifest.archiveSha256, releaseSha256: manifest.releaseSha256, build: manifest.build,
    pi: manifest.pi, lockSha256: manifest.lockSha256, readyAt: manifest.readyAt, schema: manifest.schema };
  return {release,approval,manifest:manifestBytes,template:parsed.files.get(inertTemplatePath)};
}
