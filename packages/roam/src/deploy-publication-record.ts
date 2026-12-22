import {macLaunchRoot,verifyMacLink} from './deploy-mac-pointer';
import { inertNotice } from "./deploy-legacy-shim";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { privateBytes } from "./fleet-observe";
import { canonicalJson, strictFleetJson, type Request, type Site } from "./deploy-wire";
import type { LegacyPublication } from "./deploy-ledger-publication";
import { isMachineId } from "./machine-id";
import { parseApproval } from "./deploy-release";
import { assertNotPlantable } from "./preflight-launch";

type Published = { version: 1; run: string; archiveSha256: string; manifestSha256: string; manifest: string;
  platformsSha256: string; platforms: string; approvalSha256: string };
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const uuid = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const canonicalPath = (x: unknown): x is string => typeof x === "string" && isAbsolute(x) && x !== "/" && resolve(x) === x && !/[\x00-\x1f\x7f]/.test(x);
function bad(): never { throw Error("published-record-unverified"); }
function directory(path: string, mode?: number) {
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory() || st.uid !== BigInt(process.getuid!()) || (mode === undefined ? (st.mode & 0o022n) !== 0n : (st.mode & 0o7777n) !== BigInt(mode)) ||
      realpathSync(path) !== path) return bad();
  return st;
}
function recordBytes(path: string): Buffer {
  const parent = directory(dirname(path), 0o500), names = readdirSync(dirname(path));
  if (names.length !== 1 || names[0] !== "published.json") return bad();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.uid !== BigInt(process.getuid!()) || st.nlink !== 1n || (st.mode & 0o7777n) !== 0o400n || st.size > 16n * 1024n * 1024n) return bad();
    const bytes = readFileSync(fd), after = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true }), parentAfter = directory(dirname(path), 0o500);
    if (BigInt(bytes.length) !== st.size || st.dev !== after.dev || st.ino !== after.ino || st.ctimeNs !== after.ctimeNs || st.mtimeNs !== after.mtimeNs ||
        st.dev !== named.dev || st.ino !== named.ino || parent.dev !== parentAfter.dev || parent.ino !== parentAfter.ino) return bad();
    return bytes;
  } finally { closeSync(fd); }
}
function parseRecord(bytes: Buffer): Published {
  const row = strictFleetJson(bytes);
  if (!object(row) || Object.keys(row).sort().join() !== "approvalSha256,archiveSha256,manifest,manifestSha256,platforms,platformsSha256,run,version" ||
      row.version !== 1 || !uuid(row.run) || !digest(row.archiveSha256) || !digest(row.manifestSha256) || !digest(row.platformsSha256) ||
      !digest(row.approvalSha256) || typeof row.manifest !== "string" || typeof row.platforms !== "string" ||
      !bytes.equals(Buffer.from(canonicalJson(row))) || hash(Buffer.from(row.manifest)) !== row.manifestSha256 ||
      hash(Buffer.from(row.platforms)) !== row.platformsSha256) return bad();
  const manifest = strictFleetJson(Buffer.from(row.manifest)), platforms = strictFleetJson(Buffer.from(row.platforms));
  if (!object(manifest) || manifest.version !== 1 || manifest.archiveSha256 !== row.archiveSha256 ||
      !object(platforms) || platforms.version !== 1 || platforms.archiveSha256 !== row.archiveSha256 || platforms.manifestSha256 !== row.manifestSha256) return bad();
  return row as Published;
}
export function publicationRecordContents(bytes: Buffer): { archiveSha256: string; manifest: string; platforms: string } {
  const record = parseRecord(bytes);
  return { archiveSha256: record.archiveSha256, manifest: record.manifest, platforms: record.platforms };
}
export function verifyPublicationRecordAt(root: string, archiveSha256: string, recordSha256: string): { manifest: string; platforms: string } {
  if (!canonicalPath(root) || !digest(archiveSha256) || !digest(recordSha256)) return bad();
  directory(root);
  const meta = join(root, ".spider-deploy"); directory(meta, 0o500);
  const names = readdirSync(meta);
  if (names.length !== 1 || names[0] !== "published.json") return bad();
  const bytes = recordBytes(join(meta, "published.json")), record = parseRecord(bytes);
  if (hash(bytes) !== recordSha256 || record.archiveSha256 !== archiveSha256) return bad();
  return { manifest: record.manifest, platforms: record.platforms };
}
export function publishedMarkerPath(site: Site): string {
  if (!canonicalPath(site.root) || !isMachineId(site.machine)) return bad();
  return join(site.root, "roam/deploy", `published-${site.machine.slice(0, 8)}.json`);
}
function shimBytes(site: Site): Buffer {
  const path = join(site.agentDir, "extensions/spider.ts"), parent = directory(dirname(path));
  try { assertNotPlantable([{ path: dirname(path), kind: "node-dir" }]); } catch { return bad(); }
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n || before.size > 1024n * 1024n ||
      ![0o600n, 0o644n].includes(before.mode & 0o7777n) || realpathSync(path) !== path) return bad();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.mode !== before.mode) return bad();
    bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true }), parentAfter = directory(dirname(path));
    if (BigInt(bytes.length) !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode ||
        before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        named.dev !== before.dev || named.ino !== before.ino || named.nlink !== 1n || parent.dev !== parentAfter.dev || parent.ino !== parentAfter.ino) return bad();
  } finally { closeSync(fd); }
  return bytes;
}
function shimBundle(site: Site): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(shimBytes(site)), lines = text.split("\n");
  const rows = lines.filter(line => line.startsWith("  const bundle = "));
  if (lines[0] !== "// spider STABLE shim, generated from scripts/extension-shim.mjs." || rows.length !== 1 || !rows[0].endsWith(";")) return bad();
  const raw = rows[0].slice("  const bundle = ".length, -1), bundle = strictFleetJson(Buffer.from(raw));
  if (!canonicalPath(bundle) || JSON.stringify(bundle) !== raw || !bundle.endsWith("/dist/extension.js")) return bad();
  return bundle;
}

export function publicationRecordBytes(run: string, archiveSha256: string, approval: Buffer, manifest: Buffer, platforms: Buffer): Buffer {
  if (!uuid(run) || !digest(archiveSha256) || !Buffer.isBuffer(approval) || !Buffer.isBuffer(manifest) || !Buffer.isBuffer(platforms) ||
      approval.length > 1024 * 1024 || manifest.length > 4 * 1024 * 1024 || platforms.length > 4 * 1024 * 1024) return bad();
  const approved = parseApproval(strictFleetJson(approval), archiveSha256);
  if (approved.manifestSha256 !== hash(manifest) || approved.platformsSha256 !== hash(platforms)) return bad();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const bytes = Buffer.from(canonicalJson({ version: 1, run, archiveSha256, approvalSha256: hash(approval),
    manifestSha256: approved.manifestSha256, manifest: utf8.decode(manifest),
    platformsSha256: approved.platformsSha256, platforms: utf8.decode(platforms) }));
  if (bytes.length > 16 * 1024 * 1024) return bad();
  parseRecord(bytes);
  return bytes;
}

export function localPublicationRecord(name: string, target: string, input: Buffer): Pick<import("./deploy-replacement-types").ReplacementPorts, "read" | "prepare"> {
  if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(name) || !canonicalPath(target) || !Buffer.isBuffer(input)) return bad();
  const bytes = Buffer.from(input); parseRecord(bytes);
  const wanted = hash(bytes), meta = join(target, ".spider-deploy"), parent = dirname(target);
  const sync = (dir: string) => {
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  const read = () => {
    const present = lstatSync(target, { throwIfNoEntry: false });
    if (!present) { directory(parent); return null; }
    directory(target);
    if (!lstatSync(meta, { throwIfNoEntry: false })) return null;
    const current = recordBytes(join(meta, "published.json")); parseRecord(current); return hash(current);
  };
  return {
    async read(key) { if (key !== name) return bad(); return read(); },
    async prepare(key, before, after) {
      if (key !== name || before !== null || after !== wanted || read() !== null) return bad();
      const targetStat = directory(target), parentStat = directory(parent), tmp = join(parent, `.spider-publication-${randomUUID()}`);
      mkdirSync(tmp, { mode: 0o700 }); sync(parent);
      const tmpStat = directory(tmp); let made = true;
      function cleanup() {
        if (!made) return;
        const current = directory(tmp), listing = readdirSync(tmp);
        if (current.dev !== tmpStat.dev || current.ino !== tmpStat.ino || listing.some(entry => entry !== "published.json")) return bad();
        chmodSync(tmp, 0o700);
        if (listing.length) {
          const file = join(tmp, "published.json"), st = lstatSync(file, { bigint: true });
          if (!st.isFile() || st.uid !== BigInt(process.getuid!()) || st.nlink !== 1n) return bad();
          unlinkSync(file);
        }
        rmdirSync(tmp); sync(parent); made = false;
      }
      try {
        const file = join(tmp, "published.json"), fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, bytes); fchmodSync(fd, 0o400); fsyncSync(fd); } finally { closeSync(fd); }
        chmodSync(tmp, 0o500); sync(tmp);
        if (!recordBytes(file).equals(bytes)) return bad();
        chmodSync(tmp, 0o700); sync(tmp); sync(parent);
      } catch (error) { cleanup(); throw error; }
      return {
        commit() {
          if (!made) return bad();
          const currentTarget = directory(target), currentParent = directory(parent), currentTemp = directory(tmp, 0o700);
          if (currentTarget.dev !== targetStat.dev || currentTarget.ino !== targetStat.ino || currentParent.dev !== parentStat.dev ||
              currentParent.ino !== parentStat.ino || currentTemp.dev !== tmpStat.dev || currentTemp.ino !== tmpStat.ino ||
              lstatSync(meta, { throwIfNoEntry: false })) return bad();
          chmodSync(tmp, 0o500);
          if (!recordBytes(join(tmp, "published.json")).equals(bytes)) return bad();
          chmodSync(tmp, 0o700);
          renameSync(tmp, meta); made = false; chmodSync(meta, 0o500); sync(meta); sync(target); sync(parent);
          if (read() !== wanted) return bad();
        },
        abort() { cleanup(); },
      };
    },
  };
}

export function publicationMarkerBytes(site: Site, packageDir: string, bytes: Buffer): Buffer {
  if (site.role !== "hub" || !canonicalPath(packageDir) || !isMachineId(site.machine) || !Buffer.isBuffer(bytes)) return bad();
  const record = parseRecord(bytes);
  return Buffer.from(canonicalJson({ version: 1, machine: site.machine, packageDir, archiveSha256: record.archiveSha256,
    manifestSha256: record.manifestSha256, recordSha256: hash(bytes) }));
}

/** Re-read the same validated record after checking the active binding. */
export type ShimExpectation={mode:"active"}|{mode:"inert";run:string}|{mode:"guarded";wrapperSha256:string};
export async function readPublishedRecord(site:Site,expected?:ShimExpectation):Promise<{sha:string;manifestSha256:string;path:string;bytes:Buffer}> {
  const first = await publishedRecord(site,expected), bytes = recordBytes(first.path), record = parseRecord(bytes);
  const second = await publishedRecord(site,expected);
  if (first.sha !== second.sha || first.path !== second.path || first.manifestSha256 !== second.manifestSha256 ||
      record.archiveSha256 !== first.sha || record.manifestSha256 !== first.manifestSha256) return bad();
  return {...first,bytes};
}

type PublishedRecord = { sha: string; manifestSha256: string; path: string };

/** Resolve only a complete, read-only record bound to the active platform path. */
export async function publishedRecord(site: Site,expected:ShimExpectation={mode:"active"}): Promise<PublishedRecord> {
  return resolvePublishedRecord(site,(s,pkg) => {
    if (expected.mode==="inert") {
      if (!uuid(expected.run) || !shimBytes(s).equals(inertNotice(expected.run))) bad();
    } else if (expected.mode==="guarded") {
      if (!digest(expected.wrapperSha256) || hash(shimBytes(s))!==expected.wrapperSha256) bad();
    } else if (shimBundle(s) !== join(macLaunchRoot(pkg),"dist/extension.js")) bad();
  });
}

export type PublicationRecordBinding = {packageDir:string;archiveSha256:string;manifestSha256:string};

/** Read back a box pointer and its record against the authenticated install binding. */
export async function publishedBoxRecord(site:Site,run:string,expected:PublicationRecordBinding):Promise<PublishedRecord> {
  const boundSite = structuredClone(site), {packageDir,archiveSha256,manifestSha256} = expected;
  if (boundSite.role !== "box" || !uuid(run) || !canonicalPath(packageDir) || !digest(archiveSha256) || !digest(manifestSha256)) return bad();
  const pointer = () => strictFleetJson(privateBytes(join(boundSite.root,"roam/active-release.json"),16384));
  if (pointer() !== packageDir) return bad();
  const first = await publishedRecord(boundSite);
  if (first.sha !== archiveSha256 || first.manifestSha256 !== manifestSha256 || pointer() !== packageDir || parseRecord(recordBytes(first.path)).run !== run) return bad();
  const second = await publishedRecord(boundSite);
  if (pointer() !== packageDir || canonicalJson(first) !== canonicalJson(second) || parseRecord(recordBytes(second.path)).run !== run) return bad();
  return first;
}

/** Readback only: the publication port must authenticate the saved apply cut and B08 pin. */
export async function publishedInertRecord(site:Site,q:Request,publication:LegacyPublication,
  expected:PublicationRecordBinding):Promise<PublishedRecord> {
  const boundSite = structuredClone(site), request = structuredClone(q), {packageDir,archiveSha256,manifestSha256} = expected;
  const bound = canonicalJson({site:boundSite,q:request});
  if (boundSite.role !== "hub" || !uuid(request.run) || request.target !== boundSite.machine || request.role !== "act" || request.step !== "install" ||
      request.verb !== "install" || !canonicalPath(packageDir) || !digest(archiveSha256) || !digest(manifestSha256)) return bad();
  const pin = await publication.inert(boundSite,request);
  if (canonicalJson({site:boundSite,q:request}) !== bound || !pin || !Buffer.isBuffer(pin.bytes) || !pin.bytes.length ||
      pin.bytes.length > 1024 * 1024 || !digest(pin.sha256) || hash(pin.bytes) !== pin.sha256) return bad();
  const bytes = Buffer.from(pin.bytes), pinSha = pin.sha256, successor = canonicalJson(pin.successor);
  const verify = (s:Site,pkg:string) => {if (pkg !== packageDir || !shimBytes(s).equals(bytes)) bad();};
  const first = await resolvePublishedRecord(boundSite,verify);
  if (first.sha !== archiveSha256 || first.manifestSha256 !== manifestSha256 || parseRecord(recordBytes(first.path)).run !== request.run) return bad();
  const fresh = await publication.inert(boundSite,request);
  if (canonicalJson({site:boundSite,q:request}) !== bound || !fresh || !Buffer.isBuffer(fresh.bytes) || !fresh.bytes.equals(bytes) ||
      fresh.sha256 !== pinSha || canonicalJson(fresh.successor) !== successor) return bad();
  const second = await resolvePublishedRecord(boundSite,verify);
  if (canonicalJson(first) !== canonicalJson(second) || parseRecord(recordBytes(second.path)).run !== request.run) return bad();
  return first;
}

async function resolvePublishedRecord(site: Site, verifyHub:(site:Site,pkg:string)=>void): Promise<PublishedRecord> {
  if (!canonicalPath(site.root) || !canonicalPath(site.agentDir) || !isMachineId(site.machine) ||
      site.runDir !== join(site.root, "roam/deploy/runs") || !(site.role === "hub" || site.role === "box")) return bad();
  directory(site.root);
  let path: string, expectedSha: string, expectedManifest: string | undefined, expectedRecord: string | undefined;
  if (site.role === "box") {
    const pointer = strictFleetJson(privateBytes(join(site.root, "roam/active-release.json"), 16384));
    if (!canonicalPath(pointer)) return bad();
    const match = /^(\/.*\/spider-releases)\/([a-f0-9]{64})\/node_modules\/@guru-irl\/spider$/.exec(pointer);
    if (!match) return bad();
    directory(pointer); const release = join(match[1], match[2]); directory(release);
    expectedSha = match[2]; path = join(release, ".spider-deploy/published.json");
  } else {
    const bytes = privateBytes(publishedMarkerPath(site), 16384), marker = strictFleetJson(bytes);
    if (!object(marker) || Object.keys(marker).sort().join() !== "archiveSha256,machine,manifestSha256,packageDir,recordSha256,version" ||
        marker.version !== 1 || marker.machine !== site.machine || !canonicalPath(marker.packageDir) || !digest(marker.archiveSha256) ||
        !digest(marker.manifestSha256) || !digest(marker.recordSha256) || !bytes.equals(Buffer.from(canonicalJson(marker)))) return bad();
    directory(marker.packageDir);
    verifyMacLink(marker.packageDir,marker.archiveSha256);
    verifyHub(site,marker.packageDir);
    expectedSha = marker.archiveSha256; expectedManifest = marker.manifestSha256; expectedRecord = marker.recordSha256;
    path = join(marker.packageDir, ".spider-deploy/published.json");
  }
  const bytes = recordBytes(path), record = parseRecord(bytes);
  if (record.archiveSha256 !== expectedSha || expectedManifest && record.manifestSha256 !== expectedManifest ||
      expectedRecord && hash(bytes) !== expectedRecord) return bad();
  return { sha: record.archiveSha256, manifestSha256: record.manifestSha256, path };
}
