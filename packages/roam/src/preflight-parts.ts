import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, rmSync, rmdirSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { parseSourceList, partSha256 } from "./ledger-upgrade-inventory";
import { partPath } from "./preflight-part";
import type { Peer, Transport } from "./contracts";
import type { ManifestPart } from "./ledger-upgrade-inventory";
import type { RehearsalRequest } from "./preflight-part";
import type { ProbeFileRoute } from "./preflight-transfer";
import { isMachineId } from "./machine-id";

export type PeerSource = () => Promise<readonly Peer[]>;
export type RouteFactory = (peer: Peer) => Promise<ProbeFileRoute>;
export type ConfirmAbsent = (route: ProbeFileRoute, path: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
export type PartsPorts = { peers: PeerSource; route: RouteFactory; confirmAbsent: ConfirmAbsent;
  local?: { machineId: string; globalRoot: string; route: ProbeFileRoute } };
export type VerifiedPart = { content: ManifestPart; sha256: string };
type Entry = { machine: string; bytes: number; sha256: string; digest: string };
const MAX_PART = 4 * 1024 * 1024;
const MAX_MANIFEST = 1024 * 1024;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const fail = (code: string): never => { throw new Error(code); };
const parse = (bytes: Buffer): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

function privateDirectory(path: string): void {
  const st = lstatSync(path);
  if (!isAbsolute(path) || realpathSync(path) !== path || !st.isDirectory() || (st.mode & 0o077) !== 0 ||
      (process.getuid && st.uid !== process.getuid())) fail("part-set");
}
function readManifest(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid()) ||
        st.size < 1 || st.size > MAX_MANIFEST) fail("part-set");
    const bytes = Buffer.alloc(st.size + 1);
    let used = 0, n: number;
    while (used < bytes.length && (n = readSync(fd, bytes, used, bytes.length - used, null)) > 0) used += n;
    if (used !== st.size) fail("part-set");
    return parse(bytes.subarray(0, used));
  } finally { closeSync(fd); }
}
function entriesFor(value: unknown, request: RehearsalRequest): Entry[] {
  if (!record(value) || Object.keys(value).sort().join() !== "cohort,entries,releaseSha256,run" ||
      value.run !== request.run || value.releaseSha256 !== request.releaseSha256 ||
      value.cohort !== request.cohort || !Array.isArray(value.entries) || value.entries.length !== request.machines.length)
    return fail("part-set");
  const entries: Entry[] = [];
  for (const row of value.entries) {
    if (!record(row) || Object.keys(row).sort().join() !== "bytes,digest,machine,sha256" ||
        !isMachineId(row.machine) || !Number.isSafeInteger(row.bytes) ||
        (row.bytes as number) < 1 || (row.bytes as number) > MAX_PART || !digest(row.sha256) || !digest(row.digest))
      return fail("part-set");
    entries.push({ machine: row.machine, bytes: row.bytes as number, sha256: row.sha256, digest: row.digest });
  }
  if (new Set(entries.map(e => e.machine)).size !== entries.length || entries.some(e => !request.machines.includes(e.machine))) fail("part-set");
  return entries;
}
function unwrap(bytes: Buffer, entry: Entry, request: RehearsalRequest): VerifiedPart {
  if (!Buffer.isBuffer(bytes) || bytes.length !== entry.bytes) return fail("part-size");
  if (hash(bytes) !== entry.sha256) return fail("part-digest");
  let value: unknown;
  try { value = parse(bytes); } catch { return fail("part-binding"); }
  if (!record(value) || Object.keys(value).sort().join() !== "cohort,content,digest,kind,machine,releaseSha256,run" ||
      value.kind !== "rehearsal" || value.machine !== entry.machine || value.cohort !== request.cohort ||
      value.run !== request.run || value.releaseSha256 !== request.releaseSha256 || value.digest !== entry.digest || !record(value.content))
    return fail("part-binding");
  const content = value.content;
  const source = request.sources.filter(s => s.machine === entry.machine);
  if (source.length !== 1 || content.version !== 1 || content.machine !== entry.machine || content.cohort !== request.cohort ||
      canonicalScopedJson(content.sources) !== canonicalScopedJson(parseSourceList(source[0])) || !Array.isArray(content.errors) || content.errors.length ||
      !Array.isArray(content.files) || content.files.some(f => !record(f) || !Array.isArray(f.errors) || f.errors.length))
    return fail("part-binding");
  if (partSha256(content) !== entry.digest) return fail("part-digest");
  return { content: content as ManifestPart, sha256: entry.digest };
}

/** Ports are supplied by the coordinator. A missing authenticated route fails closed. */
export async function withParts<T>(request: RehearsalRequest, _transport: Transport,
  inspect: (parts: readonly VerifiedPart[], directory: string) => Promise<T>, ports?: PartsPorts): Promise<T> {
  if (!ports) return fail("cleanup-unproved");
  let entries: Entry[], peers: readonly Peer[];
  try {
    request = structuredClone(request);
    if (!uuid(request.run) || !digest(request.releaseSha256) || typeof request.cohort !== "string" || !request.cohort ||
        !Array.isArray(request.machines) || !request.machines.length || request.machines.length > 256 ||
        request.machines.some(m => !isMachineId(m)) || new Set(request.machines).size !== request.machines.length ||
        !Array.isArray(request.sources) || request.sources.length !== request.machines.length) fail("part-set");
    privateDirectory(request.scratch);
    entries = entriesFor(readManifest(join(request.scratch, "parts.json")), request);
    peers = await ports.peers();
    if (!Array.isArray(peers) || request.machines.some(m =>
      peers.filter(p => p.machineId === m).length + (ports.local?.machineId === m ? 1 : 0) !== 1)) fail("part-set");
    peers = peers.map(peer => Object.freeze({ ...peer }));
    for (const machine of request.machines) {
      const peer = peers.find(p => p.machineId === machine) ?? (ports.local?.machineId === machine ? ports.local : undefined);
      const source = request.sources.filter(s => s.machine === machine);
      if (source.length !== 1 || !peer || typeof peer.globalRoot !== "string" || peer.globalRoot === "/" ||
          peer.globalRoot.length > 4096 || /[\u0000-\u001f\u007f]/.test(peer.globalRoot) ||
          !posix.isAbsolute(peer.globalRoot) || posix.normalize(peer.globalRoot) !== peer.globalRoot ||
          source[0].globalRoot !== peer.globalRoot) fail("part-set");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "part-set") throw error;
    return fail("part-set");
  }
  const directory = join(request.scratch, "parts-work");
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail("abandoned-scratch"); return fail("unavailable"); }
  const owned = lstatSync(directory);
  const routes: { entry: Entry; path: string; route: ProbeFileRoute | null }[] = [];
  let result: T | undefined, failure: unknown, cleanup = true;
  try {
    for (const entry of entries) {
      const peer = peers.find(p => p.machineId === entry.machine);
      const local = ports.local?.machineId === entry.machine ? ports.local : undefined;
      const path = partPath((peer ?? local)!.globalRoot, request.run);
      const item = { entry, path, route: null as ProbeFileRoute | null }; routes.push(item);
      item.route = local ? local.route : await ports.route(peer!);
      if (await item.route.resolve() !== entry.machine) fail("part-binding");
    }
    const parts: VerifiedPart[] = [];
    for (const item of routes) {
      const bytes = await item.route!.read(item.path, item.entry.bytes + 1);
      if (await item.route!.resolve() !== item.entry.machine) fail("part-binding");
      parts.push(unwrap(bytes, item.entry, request));
    }
    result = await inspect(parts, directory);
  } catch (error) { failure = error; }
  finally {
    if (routes.length !== entries.length) cleanup = false;
    for (const item of routes) {
      try {
        if (!item.route || await item.route.resolve() !== item.entry.machine) { cleanup = false; continue; }
        try { await item.route.remove(item.path); } catch { /* The independent read settles uncertain removal. */ }
        const check = await ports.confirmAbsent(item.route, item.path);
        if (!check.ok || await item.route.resolve() !== item.entry.machine) cleanup = false;
      } catch { cleanup = false; }
    }
    try {
      const current = lstatSync(directory);
      if (!current.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino) throw new Error("changed");
      for (const name of readdirSync(directory)) rmSync(join(directory, name), { recursive: true, force: true });
      if (cleanup) rmdirSync(directory);
    } catch { cleanup = false; }
  }
  if (!cleanup) return fail("cleanup-unproved");
  if (failure) {
    if (failure instanceof Error && ["part-set", "part-size", "part-digest", "part-binding"].includes(failure.message)) throw failure;
    return fail("unavailable");
  }
  return result as T;
}
