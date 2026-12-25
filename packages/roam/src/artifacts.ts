import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { CONVERSATION_ARTIFACT_CHUNKS, CONVERSATION_MANIFEST_PAGE_BYTES } from "@spider/db-core/roam/conversation-feed-limits";
import { DEFAULT_LIMITS, type ArtifactManifest, type Clock, type Journal, type Limits, type Operation, type Outcome, type Peer, type Transport } from "./contracts";
import { isMachineId } from "./machine-id";
import { artifactLayout, parseArtifactLayout, storedManifestLimits, withArtifactLayout } from "./artifact-layout";
import { MovePeerRefusal, peerFailureReason } from "./peer-errors";
import type { StagingHeader, StagingStore } from "./staging";
import {
  acquireBulkArtifactLease, acquireTransferLease, artifactId,
  conversationStagingRoot, defaultStagingRoot, hash, kindLimit, manifestDigest, openOutgoingStaging, openStaging,
  privateIncomingArtifact, privateOutgoingArtifact, readPrivate, sourceChunk, syncStagingAncestors,
  validateManifest, validateStagingHeader, verifyStagedFile,
} from "./staging";

export interface StageOptions {
  root?: string;
  artifactId?: string;
  /** Local source intervals, in file order; the resulting manifest has ordinary contiguous chunks. */
  ranges?: readonly { start: number; end: number }[];
}
export interface ManifestPages { head: string; pages: readonly Buffer[] }

type Chunk = ArtifactManifest["chunks"][number];
type ArtifactHeader = Omit<ArtifactManifest, "chunks">;
type ManifestPage = { version: 1; artifact: ArtifactHeader; index: number; next: string | null; chunks: readonly Chunk[] };

function pageLimit(limits: Limits): number {
  const size = Math.min(limits.manifestBytes, limits.replyBytes);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Invalid manifest page limit");
  return size;
}

/** Encode the manifest in individually bounded pages linked by SHA-256. */
export function createManifestPages(manifest: ArtifactManifest, limits: Limits): ManifestPages {
  validateManifest(manifest, limits);
  const limit = Math.min(pageLimit(limits), manifest.kind === "conversation-feed" ? CONVERSATION_MANIFEST_PAGE_BYTES : Infinity);
  const artifact: ArtifactHeader = { id: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength, sha256: manifest.sha256 };
  const groups: Chunk[][] = [];
  let position = 0;
  do {
    const group: Chunk[] = [];
    const template: ManifestPage = { version: 1, artifact, index: groups.length, next: "0".repeat(64), chunks: [] };
    let size = Buffer.byteLength(JSON.stringify(template));
    if (size > limit) throw new Error("Manifest page limit is too small");
    while (position < manifest.chunks.length) {
      const { index, rawLength, sha256 } = manifest.chunks[position];
      const chunk = { index, rawLength, sha256 };
      const added = Buffer.byteLength(JSON.stringify(chunk)) + (group.length ? 1 : 0);
      if (size + added > limit) break;
      group.push(chunk);
      position++;
      size += added;
    }
    if (!group.length && position < manifest.chunks.length) throw new Error("Manifest page limit is too small for a chunk");
    groups.push(group);
  } while (position < manifest.chunks.length);
  const pages: Buffer[] = new Array(groups.length);
  let next: string | null = null;
  for (let index = groups.length - 1; index >= 0; index--) {
    const page: ManifestPage = { version: 1, artifact, index, next, chunks: groups[index] };
    pages[index] = Buffer.from(JSON.stringify(page));
    if (pages[index].length > limit) throw new Error("Manifest page exceeds its limit");
    next = hash(pages[index]);
  }
  return { head: next!, pages };
}

/** Verify the entire linked page sequence before trusting any chunk descriptor. */
export function readManifestPages(head: string, pages: Iterable<Buffer>, limits: Limits): ArtifactManifest {
  const limit = pageLimit(limits);
  if (!/^[a-f0-9]{64}$/.test(head) || !pages || typeof pages[Symbol.iterator] !== "function") throw new Error("Invalid manifest page digest");
  let expected: string | null = head;
  let header: ArtifactHeader | undefined;
  const chunks: Chunk[] = [];
  let index = 0, total = 0;
  for (const bytes of pages) {
    if (!Buffer.isBuffer(bytes) || bytes.length > limit || expected === null || hash(bytes) !== expected) {
      throw new Error("Invalid manifest page digest or size");
    }
    let page: ManifestPage;
    try { page = JSON.parse(bytes.toString("utf8")) as ManifestPage; }
    catch { throw new Error("Invalid manifest page"); }
    if (!page || page.version !== 1 || page.index !== index || !page.artifact || !Array.isArray(page.chunks) ||
        !(page.next === null || typeof page.next === "string" && /^[a-f0-9]{64}$/.test(page.next))) {
      throw new Error("Invalid manifest page");
    }
    if (header && JSON.stringify(header) !== JSON.stringify(page.artifact)) throw new Error("Conflicting manifest page header");
    if (!header) {
      validateManifest({ ...page.artifact, byteLength: 0, chunks: [] }, limits);
      if (!Number.isSafeInteger(page.artifact.byteLength) || page.artifact.byteLength < 0 ||
          page.artifact.byteLength > kindLimit(page.artifact.kind, limits)) throw new Error("Invalid artifact size");
      header = page.artifact;
    }
    if (header.kind === "conversation-feed" && (bytes.length > CONVERSATION_MANIFEST_PAGE_BYTES || index >= CONVERSATION_ARTIFACT_CHUNKS ||
        chunks.length + page.chunks.length > CONVERSATION_ARTIFACT_CHUNKS)) throw new Error("Conversation manifest exceeds its limits");
    for (const chunk of page.chunks) {
      if (!chunk || chunk.index !== chunks.length || !Number.isSafeInteger(chunk.rawLength) || chunk.rawLength <= 0 ||
          chunk.rawLength > limits.chunkBytes || typeof chunk.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(chunk.sha256)) {
        throw new Error("Invalid artifact chunk");
      }
      total += chunk.rawLength;
      if (!Number.isSafeInteger(total) || total > header.byteLength) throw new Error("Invalid artifact size");
      chunks.push({ index: chunk.index, rawLength: chunk.rawLength, sha256: chunk.sha256 });
    }
    expected = page.next;
    index++;
  }
  if (expected !== null || !header) throw new Error("Missing manifest page");
  const manifest: ArtifactManifest = { ...header, chunks };
  validateManifest(manifest, limits);
  return {
    id: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength, sha256: manifest.sha256,
    chunks: manifest.chunks.map(({ index, rawLength, sha256 }) => ({ index, rawLength, sha256 })),
  };
}

function readExact(fd: number, length: number, offset: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  let at = 0;
  while (at < length) {
    const count = readSync(fd, bytes, at, length - at, offset + at);
    if (!count) throw new Error("Source artifact changed while staging");
    at += count;
  }
  return bytes;
}

/** Snapshot a file into immutable, private chunks. */
export async function stageArtifact(
  file: string, kind: ArtifactManifest["kind"], limits: Limits, options: StageOptions = {},
): Promise<ArtifactManifest> {
  if (!isAbsolute(file)) throw new Error("Artifact source must be absolute");
  const root = options.root ?? defaultStagingRoot();
  if (!isAbsolute(root)) throw new Error("Staging directory must be absolute");
  const id = artifactId(options.artifactId ?? randomUUID());
  const cap = kindLimit(kind, limits);
  if (!Number.isSafeInteger(cap) || cap <= 0 || !Number.isSafeInteger(limits.chunkBytes) || limits.chunkBytes <= 0) {
    throw new Error("Invalid artifact limits");
  }
  const source = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(source);
    if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size > cap) throw new Error("Artifact exceeds size limit or is not a regular file");
    const ranges = options.ranges ?? [{ start: 0, end: before.size }];
    let end = 0, size = 0;
    for (const range of ranges) {
      if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
          range.start < end || range.end < range.start || range.end > before.size) throw new Error("Invalid artifact range");
      end = range.end;
      size += range.end - range.start;
    }
    function readChunk(length: number, offset: number): Buffer {
      if (!options.ranges) return readExact(source, length, offset);
      const parts: Buffer[] = [];
      let left = length;
      for (const { start, end } of ranges) {
        const width = end - start;
        if (offset >= width) { offset -= width; continue; }
        const count = Math.min(left, width - offset);
        parts.push(readExact(source, count, start + offset));
        left -= count;
        if (!left) return Buffer.concat(parts, length);
        offset = 0;
      }
      throw new Error("Artifact range is incomplete");
    }
    const recheck = () => {
      const after = fstatSync(source);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
        throw new Error("Source artifact changed while staging");
    };
    return stageSource(root, id, kind, limits, size, readChunk, recheck);
  } finally { closeSync(source); }
}

/** A bounded page is already in memory. Stage it without an extra plaintext or compressed file. */
export function stageConversationArtifact(bytes: Buffer, limits: Limits, root: string, id: string): ArtifactManifest {
  if (bytes.length < 1 || bytes.length > kindLimit("conversation-feed", limits) || Math.ceil(bytes.length / limits.chunkBytes) > CONVERSATION_ARTIFACT_CHUNKS)
    throw new Error("Conversation artifact exceeds the size or chunk limit");
  return stageSource(root, artifactId(id), "conversation-feed", limits, bytes.length, (length, at) => bytes.subarray(at, at + length), () => {});
}

function stageSource(root: string, id: string, kind: ArtifactManifest["kind"], limits: Limits, size: number,
  readChunk: (length: number, offset: number) => Buffer, recheck: () => void): ArtifactManifest {
  if (!Number.isSafeInteger(limits.chunkBytes) || limits.chunkBytes < 1) throw new Error("Invalid artifact chunk limit");
  const store = openOutgoingStaging(root, limits);
  try {
    const { current: previous, pending } = store.inspect(id);
    const pinned = previous ?? pending;
    const chunkBytes = pinned?.chunks.reduce((maximum, chunk) => Math.max(maximum, chunk.rawLength), 0) || limits.chunkBytes;
    if (previous && (previous.kind !== kind || size < previous.byteLength ||
        kind !== "session" && size !== previous.byteLength)) throw new Error("Conflicting artifact ID");
    const chunks: { index: number; rawLength: number; sha256: string }[] = [];
    const whole = createHash("sha256"), prefix = createHash("sha256");
    let prefixRemaining = previous?.byteLength ?? 0;
    for (let offset = 0, index = 0; offset < size; index++) {
      const bytes = readChunk(Math.min(chunkBytes, size - offset), offset);
      whole.update(bytes);
      const prefixBytes = Math.min(prefixRemaining, bytes.length);
      if (prefixBytes) prefix.update(bytes.subarray(0, prefixBytes));
      prefixRemaining -= prefixBytes;
      chunks.push({ index, rawLength: bytes.length, sha256: hash(bytes) });
      offset += bytes.length;
    }
    if (previous && (prefixRemaining || prefix.digest("hex") !== previous.sha256)) throw new Error("Artifact prefix changed or conflicts with its ID");
    recheck();
    const manifest: ArtifactManifest = { id, kind, byteLength: size, sha256: whole.digest("hex"), chunks };
    validateManifest(manifest, pinned ? storedManifestLimits(pinned, limits) : limits);
    store.prepare(manifest, previous ? manifestDigest(previous) : null);
    const version = manifestDigest(manifest);
    let offset = 0;
    for (const chunk of chunks) {
      const bytes = readChunk(chunk.rawLength, offset);
      if (hash(bytes) !== chunk.sha256) throw new Error("Source artifact changed while staging");
      store.writeChunk(id, version, chunk, bytes);
      offset += bytes.length;
    }
    recheck();
    syncStagingAncestors(chunks.length ? join(root, "outgoing", id, "chunks") : join(root, "outgoing"));
    store.commit(manifest);
    return manifest;
  } finally { store.close(); }
}

export const ARTIFACT_PEER_SLOT_BUSY = "Artifact transfer is waiting for a peer slot";
export const BULK_SLICE_PENDING = "Bulk artifact has more chunks to transfer";

/** Retry only a refused peer slot, never a transfer whose delivery is uncertain. */
export async function retryMoveArtifact(run: (limits: Limits) => Promise<Outcome<{ file: string }>>, limits: Limits,
  clock: Clock): Promise<Outcome<{ file: string }>> {
  const delays = limits.retryDelaysMs.length ? limits.retryDelaysMs : DEFAULT_LIMITS.retryDelaysMs;
  let result = await run(limits);
  let waited = 0;
  for (let attempt = 0; result.code === 3 && result.reason === ARTIFACT_PEER_SLOT_BUSY; attempt++) {
    const remaining = limits.fileMs - waited;
    if (remaining <= 0) break;
    const delay = Math.min(remaining, 0x7fff_ffff, Math.max(1, delays[Math.min(attempt, delays.length - 1)]));
    await new Promise<void>(resolve => clock.later(delay, resolve));
    waited += delay;
    result = await run(limits);
  }
  return result;
}

export interface TransferPorts {
  transport: Transport; journal: Journal; limits: Limits; root: string; operationId?: string;
  /** Use the reserved local hub transfer slot, without changing the wire. */
  movePriority?: boolean;
  /** Notify a move exchange after the receiver confirms a chunk. */
  onProgress?: () => void;
}
export interface ArtifactRequestPorts { store: StagingStore; journal: Journal; machineId: string; limits: Limits }
type ArtifactAction = "begin" | "page" | "manifest" | "missing" | "chunk" | "assemble";
type ArtifactRequest = { operation: Operation; action: ArtifactAction; index?: number; from?: number; count?: number };
type WireReply = {
  code: 0 | 1 | 2 | 3; reason: string; state?: "pending" | "done";
  file?: string; artifactId?: string; sha256?: string; manifestDigest?: string;
  missing?: number[]; next?: number | null;
};

function headerFromOperation(operation: Operation): StagingHeader {
  const args = operation.args;
  return {
    artifact: {
      id: args.artifactId as string, kind: args.kind as ArtifactManifest["kind"],
      byteLength: args.byteLength as number, sha256: args.sha256 as string,
    },
    manifestDigest: args.manifestDigest as string, head: args.head as string, pageCount: args.pageCount as number,
  };
}

function requestIndex(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid artifact request index");
  return value;
}

function wireReply(reply: WireReply, limits: Limits): Buffer {
  const bytes = Buffer.from(JSON.stringify(reply));
  if (!Number.isSafeInteger(limits.replyBytes) || bytes.length > limits.replyBytes) throw new Error("Artifact reply exceeds its limit");
  return bytes;
}

function doneReply(result: Record<string, unknown>, header: StagingHeader): WireReply {
  if (typeof result.file !== "string" || result.artifactId !== header.artifact.id ||
      result.sha256 !== header.artifact.sha256 || result.manifestDigest !== header.manifestDigest) {
    throw new Error("Invalid committed artifact evidence");
  }
  return { code: 0, reason: "complete", state: "done", file: result.file,
    artifactId: header.artifact.id, sha256: header.artifact.sha256, manifestDigest: header.manifestDigest };
}

/** Dispatch one internal artifact command. Its byte payload is never encoded as JSON. */
export async function handleArtifactRequest(input: unknown, stdin: Buffer | undefined, ports: ArtifactRequestPorts): Promise<Buffer> {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid artifact request");
    const request = input as ArtifactRequest;
    const operation = request.operation;
    if (!operation || operation.kind !== "artifact-transfer" || operation.machineId !== ports.machineId ||
        operation.expectedEpoch !== null || !operation.args || typeof operation.args !== "object" || Array.isArray(operation.args)) {
      throw new Error("Invalid artifact operation or target machine");
    }
    artifactId(operation.id);
    const header = headerFromOperation(operation);
    validateStagingHeader(header, ports.limits);
    if (!["begin", "page", "manifest", "missing", "chunk", "assemble"].includes(request.action)) throw new Error("Invalid artifact action");
    if (request.action === "page" || request.action === "chunk") {
      requestIndex(request.index);
      if (!Buffer.isBuffer(stdin)) throw new Error("Missing artifact bytes");
    }
    if (request.action === "missing") {
      requestIndex(request.from);
      const count = requestIndex(request.count);
      if (count < 1 || count > 256) throw new Error("Invalid artifact request range");
    }
    const entry = ports.journal.begin(operation);
    if (entry.kind === "done") return wireReply(doneReply(entry.result ?? {}, header), ports.limits);
    if (request.action === "begin") {
      ports.store.beginPages(header, operation.id);
      return wireReply({ code: 0, reason: "pending", state: "pending" }, ports.limits);
    }
    if (request.action === "page") {
      const index = requestIndex(request.index);
      const bytes = stdin!;
      const limit = Math.min(ports.store.layoutLimits(operation.id).manifestBytes,
        header.artifact.kind === "conversation-feed" ? CONVERSATION_MANIFEST_PAGE_BYTES : Infinity);
      if (index >= header.pageCount || bytes.length > limit) throw new Error("Invalid manifest page size or index");
      let expected: string | null = header.head;
      if (index) {
        const previous = JSON.parse(ports.store.readPage(operation.id, index - 1).toString("utf8")) as ManifestPage;
        expected = previous.next;
      }
      if (expected !== hash(bytes)) throw new Error("Invalid manifest page digest");
      const page = JSON.parse(bytes.toString("utf8")) as ManifestPage;
      if (!page || page.version !== 1 || page.index !== index || !page.artifact || !Array.isArray(page.chunks) ||
          page.artifact.id !== header.artifact.id || page.artifact.kind !== header.artifact.kind ||
          page.artifact.byteLength !== header.artifact.byteLength || page.artifact.sha256 !== header.artifact.sha256 ||
          (index === header.pageCount - 1 ? page.next !== null : typeof page.next !== "string" || !/^[a-f0-9]{64}$/.test(page.next))) {
        throw new Error("Invalid manifest page");
      }
      ports.store.writePage(operation.id, index, bytes);
      return wireReply({ code: 0, reason: "page stored", state: "pending" }, ports.limits);
    }
    if (request.action === "manifest") {
      function* pages(): Iterable<Buffer> {
        for (let index = 0; index < header.pageCount; index++) yield ports.store.readPage(operation.id, index);
      }
      const manifest = readManifestPages(header.head, pages(), ports.store.layoutLimits(operation.id));
      if (manifestDigest(manifest) !== header.manifestDigest) throw new Error("Conflicting manifest digest");
      ports.store.declare(manifest, operation.id);
      return wireReply({ code: 0, reason: "manifest stored", state: "pending" }, ports.limits);
    }
    const manifest = ports.store.manifestFor(operation.id);
    if (manifestDigest(manifest) !== header.manifestDigest) throw new Error("Conflicting manifest digest");
    if (request.action === "missing") {
      const from = requestIndex(request.from), count = requestIndex(request.count);
      if (from > manifest.chunks.length) throw new Error("Invalid artifact request range");
      const end = Math.min(from + count, manifest.chunks.length);
      const missing = ports.store.missing(manifest, from, count);
      return wireReply({ code: 0, reason: "chunk inventory", state: "pending", missing, next: end < manifest.chunks.length ? end : null }, ports.limits);
    }
    if (request.action === "chunk") {
      ports.store.receive(manifest, requestIndex(request.index), stdin!);
      return wireReply({ code: 0, reason: "chunk stored", state: "pending" }, ports.limits);
    }
    const file = manifest.kind === "bulk-batch" ? await ports.store.assembleBulk(manifest) : ports.store.assemble(manifest);
    const result = { file, artifactId: manifest.id, sha256: manifest.sha256, manifestDigest: header.manifestDigest };
    ports.journal.record(operation.id, "done", result);
    return wireReply(doneReply(result, header), ports.limits);
  } catch (error) {
    const reason = error instanceof SyntaxError ? "Invalid artifact request" : error instanceof Error ? error.message : "Artifact request failed";
    return wireReply({ code: 1, reason }, ports.limits);
  }
}

const activePeers = new Map<string, Set<string>>();
function peerSlotAvailable(root: string, peer: string, maximum: number): boolean {
  const peers = activePeers.get(root);
  return !peers || !peers.has(peer) && peers.size < maximum;
}
function addActivePeer(root: string, peer: string): void {
  const peers = activePeers.get(root) ?? new Set<string>();
  peers.add(peer); activePeers.set(root, peers);
}
function removeActivePeer(root: string, peer: string): void {
  const peers = activePeers.get(root);
  peers?.delete(peer);
  if (!peers?.size) activePeers.delete(root);
}

function takePeer(root: string, peer: string, { limits, movePriority }: TransferPorts): (() => void) | null {
  root = resolve(root);
  if (!movePriority && !peerSlotAvailable(root, peer, limits.peerConcurrency)) return null;
  const release = acquireTransferLease(root, peer, limits.peerConcurrency, movePriority);
  if (!release || movePriority) return release;
  addActivePeer(root, peer);
  return () => { try { release(); } finally { removeActivePeer(root, peer); } };
}

class TransferPending extends Error {}
class TransferRefused extends Error {
  readonly code: 1 | 2;
  constructor(message: string, code: 1 | 2) { super(message); this.code = code; }
}

function outcome(code: 0 | 1 | 2 | 3, reason: string, operationId: string, file?: string): Outcome<{ file: string }> {
  return { code, reason, operationId, home: null, epoch: null, repairCommand: null, value: file === undefined ? null : { file } };
}

function journalFailure(error: unknown, id: string): Outcome<{ file: string }> {
  const reason = error instanceof Error ? error.message : "Artifact journal failed";
  const invalid = /^(Invalid operation|Operation ID .*different arguments)/i.test(reason);
  return outcome(invalid ? 2 : 1, reason, id);
}

function decodeReply(bytes: Buffer, limit: number): WireReply {
  if (!Buffer.isBuffer(bytes) || bytes.length > limit) throw new TransferPending("Invalid or oversized artifact reply");
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw new TransferPending("Invalid artifact reply"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TransferPending("Invalid artifact reply");
  const reply = value as WireReply;
  if (![0, 1, 2, 3].includes(reply.code) || typeof reply.reason !== "string") throw new TransferPending("Invalid artifact reply");
  if (reply.code === 1 || reply.code === 2) throw new TransferRefused(reply.reason, reply.code);
  if (reply.code === 3) throw new TransferPending(reply.reason);
  if (reply.state !== "pending" && reply.state !== "done") throw new TransferPending("Invalid artifact reply state");
  return reply;
}

function returnedFile(reply: WireReply, header: StagingHeader, peer: Peer): string | undefined {
  if (reply.state !== "done") return undefined;
  const result = doneReply(reply as unknown as Record<string, unknown>, header);
  const file = result.file!;
  if (!isAbsolute(peer.globalRoot) || !isAbsolute(file)) throw new TransferPending("Invalid committed artifact path");
  const root = join(peer.globalRoot, "roam", "staging");
  const suffix = relative(header.artifact.kind === "conversation-feed" ? conversationStagingRoot(root) : root, file);
  if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new TransferPending("Invalid committed artifact path");
  const parts = suffix.split(sep);
  if (parts.length !== 6 || parts[0] !== "incoming" || !isMachineId(parts[1]) || parts[2] !== "artifacts" ||
      parts[3] !== header.artifact.id || parts[4] !== "complete" || parts[5] !== header.manifestDigest) {
    throw new TransferPending("Invalid committed artifact path");
  }
  return file;
}

function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TransferPending("Artifact transfer deadline expired")), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

function inFlightCalls() {
  const pending = new Set<Promise<unknown>>();
  return {
    track<T>(call: Promise<T>): Promise<T> {
      pending.add(call);
      void call.then(() => pending.delete(call), () => pending.delete(call));
      return call;
    },
    has(call: Promise<unknown>): boolean { return pending.has(call); },
    release(lease: () => void): void {
      if (!pending.size) { lease(); return; }
      void Promise.allSettled([...pending]).then(lease).catch(error => {
        process.emitWarning(`Could not release artifact transfer lease: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  };
}

// Stop assigning new chunks on the first failure, but let already-started calls settle.
async function transferChunks(indexes: readonly number[], concurrency: number,
  transfer: (index: number, stop: () => boolean, canRetry: () => boolean) => Promise<void>): Promise<boolean> {
  let next = 0, stopped = false, failed = false, failure: unknown;
  const stop = () => { const first = !stopped; stopped = true; return first; };
  async function worker(): Promise<void> {
    while (!stopped && next < indexes.length) {
      const index = indexes[next++];
      try { await transfer(index, stop, () => !failed); }
      catch (error) { if (!failed) { failure = error; failed = true; } stop(); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, indexes.length) }, () => worker()));
  if (failed) throw failure;
  return !stopped && next === indexes.length;
}

// A fresh inventory must strictly shrink, or an unreliable receiver could loop forever.
function inventoryAdvanced(previous: readonly number[], current: readonly number[]): boolean {
  const old = new Set(previous);
  return current.length < previous.length && current.every(index => old.has(index));
}

function releaseTransfer(inFlight: ReturnType<typeof inFlightCalls>, peer: (() => void) | null,
  artifact: (() => void) | null, sliced: boolean): void {
  if (sliced) {
    // Late I/O belongs to the immutable artifact, not to the next peer transfer.
    try { peer?.(); } finally { if (artifact) inFlight.release(artifact); }
  } else inFlight.release(() => { try { peer?.(); } finally { artifact?.(); } });
}

/** Send a staged artifact to a peer and return only durable, verified completion. */
export async function transferArtifact(peer: Peer, manifest: ArtifactManifest, ports: TransferPorts): Promise<Outcome<{ file: string }>> {
  let id = ports.operationId ?? "";
  let releaseLease: (() => void) | null = null, releaseArtifact: (() => void) | null = null;
  const inFlight = inFlightCalls();
  let sliced = false;
  let phase: "input" | "source" | "remote" = "input";
  try {
    validateManifest(manifest, storedManifestLimits(manifest, ports.limits));
    const bulk = manifest.kind === "bulk-batch";
    sliced = bulk && !ports.movePriority;
    if (!isMachineId(peer.machineId) || !isAbsolute(peer.globalRoot) || !isAbsolute(ports.root) ||
        [ports.limits.transferMs, ports.limits.fileMs, ports.limits.controlMs, ports.limits.directMs, ports.limits.importMs, ports.limits.peerConcurrency]
          .some(value => !Number.isSafeInteger(value) || value <= 0) ||
        !Array.isArray(ports.limits.retryDelaysMs) || ports.limits.retryDelaysMs.some(ms => !Number.isSafeInteger(ms) || ms < 0)) {
      throw new Error("Invalid artifact transfer arguments");
    }
    let deadline = performance.now() + ports.limits.transferMs;
    if (!Number.isFinite(deadline)) throw new Error("Invalid artifact transfer deadline");
    let sliceDeadline = deadline, sent = 0;
    const progress = () => {
      if (ports.movePriority) sliceDeadline = deadline = performance.now() + ports.limits.transferMs;
    };
    const remaining = () => {
      const ms = Math.ceil(sliceDeadline - performance.now());
      if (!Number.isSafeInteger(ms) || ms <= 0) throw new TransferPending(sliced && sent ? BULK_SLICE_PENDING : "Artifact transfer deadline expired");
      return ms;
    };
    const digest = manifestDigest(manifest);
    id = artifactId(ports.operationId ?? `transfer-${hash(Buffer.from(`${peer.machineId}:${digest}`)).slice(0, 48)}`);
    const history = ports.journal.read(id);
    const savedLayout = history.find(row => row.action === "layout")?.result;
    const layout = savedLayout ? parseArtifactLayout(savedLayout) : artifactLayout(storedManifestLimits(manifest, ports.limits));
    const pages = createManifestPages(manifest, withArtifactLayout(ports.limits, layout));
    const header: StagingHeader = {
      artifact: { id: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength, sha256: manifest.sha256 },
      manifestDigest: digest, head: pages.head, pageCount: pages.pages.length,
    };
    let legacyArgs = savedLayout?.legacyArgs === true;
    const wireArgs = { artifactId: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength, sha256: manifest.sha256,
      manifestDigest: digest, head: pages.head, pageCount: pages.pages.length };
    const operation: Operation = {
      id, machineId: peer.machineId, expectedEpoch: null, kind: "artifact-transfer",
      args: { artifactId: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength, sha256: manifest.sha256, manifestDigest: digest },
    };
    if (legacyArgs) operation.args = wireArgs;
    let entry: ReturnType<Journal["begin"]>;
    try { entry = ports.journal.begin(operation); }
    catch (error) {
      if (savedLayout || journalFailure(error, id).code !== 2) return journalFailure(error, id);
      operation.args = wireArgs;
      try { entry = ports.journal.begin(operation); legacyArgs = true; }
      catch (error) { return journalFailure(error, id); }
    }
    const wireOperation: Operation = { ...operation, args: wireArgs };
    if (entry.kind === "done") {
      const reply = doneReply(entry.result ?? {}, header);
      return outcome(0, "complete", id, returnedFile(reply, header, peer));
    }
    phase = "source";
    if (bulk) {
      releaseArtifact = acquireBulkArtifactLease(ports.root, manifest.id);
      if (!releaseArtifact) return outcome(3, ARTIFACT_PEER_SLOT_BUSY, id);
    }
    releaseLease = takePeer(ports.root, peer.machineId, ports);
    if (!releaseLease) return outcome(3, ARTIFACT_PEER_SLOT_BUSY, id);
    if (sliced) sliceDeadline = Math.min(deadline, performance.now() + ports.limits.fileMs);
    if (!savedLayout) {
      const current = ports.journal.read(id).find(row => row.action === "layout")?.result;
      if (current && JSON.stringify(parseArtifactLayout(current)) !== JSON.stringify(layout))
        throw new TransferPending("Artifact layout changed before its lease was acquired");
      if (!current) {
        try { ports.journal.record(id, "layout", { ...layout, ...(legacyArgs ? { legacyArgs: true } : {}) }); }
        catch { return outcome(3, "Artifact layout is pending reconciliation", id); }
      }
    }
    const source = openOutgoingStaging(ports.root, ports.limits, false);
    let staged: ArtifactManifest | null;
    try { staged = source.get(manifest.id, digest); } finally { source.close(); }
    if (!staged || manifestDigest(staged) !== digest) throw new TransferRefused("Missing or conflicting staged artifact manifest", 1);
    // Bulk verifies each requested chunk below. Do not hash the entire source
    // again under the peer lease on every resumed slice.
    if (!bulk) for (const chunk of manifest.chunks) {
      remaining();
      privateOutgoingArtifact(ports.root, manifest.id);
      const bytes = readPrivate(sourceChunk(ports.root, manifest.id, chunk.index, chunk.sha256), chunk.rawLength);
      if (bytes.length !== chunk.rawLength || hash(bytes) !== chunk.sha256) throw new TransferRefused("Corrupt source artifact chunk", 1);
      if (ports.movePriority) remaining();
      progress();
    }
    phase = "remote";
    const resolveMs = Math.min(ports.limits.controlMs, remaining());
    const resolved = await bounded(inFlight.track(ports.transport.resolve(peer, sliced ? { timeoutMs: resolveMs } : undefined)), resolveMs);
    if (resolved.machineId !== peer.machineId || resolved.alias !== peer.alias || resolved.globalRoot !== peer.globalRoot) {
      throw new TransferRefused("Resolved peer identity changed", 1);
    }
    const send = async (action: ArtifactAction, fields: { index?: number; from?: number; count?: number } = {}, stdin?: Buffer,
      state?: { pending: boolean }): Promise<WireReply> => {
      const request: ArtifactRequest = { operation: wireOperation, action, ...fields };
      const duration = action === "chunk" || action === "page" ? ports.limits.fileMs
        : action === "assemble" ? Math.min(ports.limits.importMs, ports.limits.directMs) : ports.limits.controlMs;
      const timeoutMs = Math.min(duration, remaining());
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TransferPending("Invalid artifact command deadline");
      const call = inFlight.track(ports.transport.exec(resolved, ["roam", "artifact", "receive", JSON.stringify(request)],
        { timeoutMs, maxBytes: ports.limits.replyBytes, ...(stdin ? { stdin } : {}) }));
      try {
        const bytes = await bounded(call, timeoutMs);
        remaining();
        return decodeReply(bytes, ports.limits.replyBytes);
      } finally { if (state) state.pending = inFlight.has(call); }
    };
    const finish = (reply: WireReply): Outcome<{ file: string }> | undefined => {
      const file = returnedFile(reply, header, resolved);
      if (file === undefined) return undefined;
      ports.journal.record(id, "done", { file, artifactId: manifest.id, sha256: manifest.sha256, manifestDigest: digest });
      return outcome(0, "complete", id, file);
    };
    let reply = await send("begin");
    let result = finish(reply);
    if (result) return result;
    for (let index = 0; index < pages.pages.length; index++) {
      reply = await send("page", { index }, pages.pages[index]);
      result = finish(reply);
      if (result) return result;
    }
    reply = await send("manifest");
    result = finish(reply);
    if (result) return result;
    const inventoryCount = bulk ? Math.max(1, Math.floor(ports.limits.hardBatchBytes / layout.chunkBytes)) : 256;
    const count = Math.min(256, inventoryCount, Math.floor((ports.limits.replyBytes - 128) / 12));
    if (count < 1) throw new TransferRefused("Artifact reply limit is too small", 2);
    const savedPrefix = bulk ? history.findLast(row => row.action === "bulk-chunks")?.result.next : undefined;
    if (savedPrefix !== undefined && (typeof savedPrefix !== "number" || !Number.isSafeInteger(savedPrefix) || savedPrefix < 0 || savedPrefix > manifest.chunks.length))
      throw new TransferRefused("Invalid saved bulk chunk progress", 1);
    const rememberPrefix = (next: number) => {
      try { ports.journal.record(id, "bulk-chunks", { next }); }
      catch { throw new TransferPending("Bulk chunk progress is pending reconciliation"); }
    };
    let previousMissing: number[] | undefined;
    for (let from = savedPrefix ?? 0; from < manifest.chunks.length;) {
      reply = await send("missing", { from, count });
      result = finish(reply);
      if (result) return result;
      const end = Math.min(from + count, manifest.chunks.length);
      if (!Array.isArray(reply.missing) || reply.next !== (end < manifest.chunks.length ? end : null) ||
          new Set(reply.missing).size !== reply.missing.length || reply.missing.some(index => !Number.isSafeInteger(index) || index < from || index >= end)) {
        throw new TransferPending("Invalid chunk inventory reply");
      }
      if (previousMissing && !inventoryAdvanced(previousMissing, reply.missing))
        throw new TransferPending("Artifact chunks need reconciliation");
      const window = ports.movePriority && manifest.kind === "session" ? 8 : 1;
      const completed = await transferChunks(reply.missing, window, async (index, stop, canRetry) => {
        const chunk = manifest.chunks[index];
        if (sliced && sent && sent + chunk.rawLength > ports.limits.hardBatchBytes) throw new TransferPending(BULK_SLICE_PENDING);
        privateOutgoingArtifact(ports.root, manifest.id);
        const bytes = readPrivate(sourceChunk(ports.root, manifest.id, index, chunk.sha256), chunk.rawLength);
        if (bytes.length !== chunk.rawLength || hash(bytes) !== chunk.sha256) throw new TransferRefused("Corrupt source artifact chunk", 1);
        let chunkReply: WireReply, retryOwner = window === 1;
        for (let attempt = 0;; attempt++) {
          if (attempt && !canRetry()) throw new TransferPending("Artifact chunks need reconciliation");
          const state = { pending: false };
          try { chunkReply = await send("chunk", { index }, bytes, state); break; }
          catch (error) {
            if (window > 1 && !retryOwner) retryOwner = stop();
            // The move retries a busy receiver after we release the lease.
            if (ports.movePriority && error instanceof TransferPending && error.message === ARTIFACT_PEER_SLOT_BUSY)
              throw error;
            if (sliced || error instanceof TransferRefused || error instanceof MovePeerRefusal || peerFailureReason(error) || state.pending) throw error;
            // One worker retries. The next inventory lists what the others lost.
            if (!retryOwner) return;
            if (attempt >= ports.limits.retryDelaysMs.length) throw error;
            const delay = ports.limits.retryDelaysMs[attempt];
            if (!Number.isSafeInteger(delay) || delay < 0 || delay >= remaining()) throw new TransferPending("Artifact transfer deadline expired");
            await bounded(new Promise<void>(resolve => setTimeout(resolve, delay)), remaining());
          }
        }
        sent += chunk.rawLength;
        progress();
        ports.onProgress?.();
        result ??= finish(chunkReply);
        if (result) stop();
      });
      if (result) return result;
      if (!completed) { previousMissing = reply.missing; continue; }
      previousMissing = undefined;
      from = end;
      if (bulk) rememberPrefix(from);
    }
    if (bulk) {
      releaseLease(); releaseLease = null;
      sliceDeadline = deadline;
    }
    try { reply = await send("assemble"); }
    catch (error) {
      // A receiver can lose its staging while our journal still has the old acknowledgments.
      if (!savedPrefix || !(error instanceof TransferRefused) || error.message !== "Missing artifact chunks") throw error;
      rememberPrefix(0);
      throw new TransferPending("Bulk artifact chunks need reconciliation");
    }
    result = finish(reply);
    if (!result) throw new TransferPending("Artifact completion is unconfirmed");
    return result;
  } catch (error) {
    if (error instanceof MovePeerRefusal) throw error;
    if (error instanceof TransferRefused) return outcome(error.code, error.message, id);
    if (error instanceof TransferPending) return outcome(3, error.message, id);
    const peerFailure = phase === "remote" ? peerFailureReason(error) : null;
    if (peerFailure) return outcome(1, peerFailure, id);
    return outcome(phase === "input" ? 2 : phase === "source" ? 1 : 3,
      error instanceof Error ? error.message : "Artifact transfer failed", id);
  } finally {
    releaseTransfer(inFlight, releaseLease, releaseArtifact, sliced);
  }
}

/** Pull chunks from a peer's private outgoing pool; the returned file remains staged until receipted. */
export async function pullArtifact(peer: Peer, manifest: ArtifactManifest, ports: TransferPorts): Promise<Outcome<{ file: string }>> {
  let id = ports.operationId ?? "";
  let phase: "input" | "local" | "remote" = "input";
  let releaseLease: (() => void) | null = null, releaseArtifact: (() => void) | null = null;
  const inFlight = inFlightCalls();
  let sliced = false, store: StagingStore | undefined;
  try {
    validateManifest(manifest, storedManifestLimits(manifest, ports.limits));
    const bulk = manifest.kind === "bulk-batch";
    sliced = bulk && !ports.movePriority;
    if (!isMachineId(peer.machineId) || !isAbsolute(peer.globalRoot) || !isAbsolute(ports.root) ||
        !Number.isSafeInteger(ports.limits.fileMs) || ports.limits.fileMs <= 0 ||
        !Number.isSafeInteger(ports.limits.transferMs) || ports.limits.transferMs <= 0 ||
        !Number.isSafeInteger(ports.limits.peerConcurrency) || ports.limits.peerConcurrency <= 0 ||
        !Array.isArray(ports.limits.retryDelaysMs) || ports.limits.retryDelaysMs.some(ms => !Number.isSafeInteger(ms) || ms < 0) ||
        !Number.isSafeInteger(ports.limits.replyBytes) || ports.limits.replyBytes <= 0 ||
        manifest.chunks.some(chunk => chunk.rawLength > ports.limits.replyBytes)) throw new Error("Invalid transfer configuration");
    let deadline = performance.now() + ports.limits.transferMs;
    if (!Number.isFinite(deadline)) throw new Error("Invalid transfer deadline");
    const version = manifestDigest(manifest);
    id = artifactId(ports.operationId ?? `pull-${hash(Buffer.from(`${peer.machineId}:${version}`)).slice(0, 48)}`);
    const expectedFile = join(ports.root, "incoming", peer.machineId, "artifacts", manifest.id, "complete", version);
    const operation: Operation = {
      id, machineId: peer.machineId, kind: "artifact-pull", expectedEpoch: null,
      args: { artifactId: manifest.id, kind: manifest.kind, byteLength: manifest.byteLength, sha256: manifest.sha256, manifestDigest: version },
    };
    let entry: ReturnType<Journal["begin"]>;
    try { entry = ports.journal.begin(operation); } catch (error) { return journalFailure(error, id); }
    if (entry.kind === "done") {
      const data = entry.result as { file?: unknown; artifactId?: unknown; sha256?: unknown } | null;
      if (!data || data.file !== expectedFile || data.artifactId !== manifest.id || data.sha256 !== manifest.sha256) {
        return outcome(1, "Conflicting completed artifact receipt", id);
      }
      try { privateIncomingArtifact(ports.root, peer.machineId, manifest.id); verifyStagedFile(expectedFile, manifest); }
      catch { return outcome(3, "Committed artifact is unavailable; reconcile its receipt", id); }
      return outcome(0, "complete", id, expectedFile);
    }
    phase = "local";
    if (bulk) {
      releaseArtifact = acquireBulkArtifactLease(ports.root, manifest.id);
      if (!releaseArtifact) return outcome(3, ARTIFACT_PEER_SLOT_BUSY, id);
    } else {
      releaseLease = takePeer(ports.root, peer.machineId, ports);
      if (!releaseLease) return outcome(3, ARTIFACT_PEER_SLOT_BUSY, id);
    }
    phase = "remote";
    const resolveMs = Math.min(ports.limits.fileMs, Math.max(0, Math.floor(deadline - performance.now())));
    if (resolveMs <= 0) throw new TransferPending("Artifact transfer deadline expired");
    const resolved = await bounded(inFlight.track(ports.transport.resolve(peer, sliced ? { timeoutMs: resolveMs } : undefined)), resolveMs);
    if (!resolved || resolved.machineId !== peer.machineId || resolved.alias !== peer.alias || resolved.globalRoot !== peer.globalRoot) {
      throw new TransferRefused("Peer identity changed or is unavailable", 1);
    }
    phase = "local";
    store = openStaging(ports.root, peer.machineId, storedManifestLimits(manifest, ports.limits));
    store.declare(manifest, id);
    let missing = store.missing(manifest);
    if (bulk && missing.length) {
      releaseLease = takePeer(ports.root, peer.machineId, ports);
      if (!releaseLease) return outcome(3, ARTIFACT_PEER_SLOT_BUSY, id);
    }
    let sliceDeadline = sliced ? Math.min(deadline, performance.now() + ports.limits.fileMs) : deadline;
    let received = 0;
    const checkDeadline = () => {
      if (ports.movePriority && performance.now() >= sliceDeadline) throw new TransferPending("Artifact transfer deadline expired");
    };
    const window = ports.movePriority && manifest.kind === "session" ? 8 : 1;
    const receiving = store;
    for (;;) {
      const completed = await transferChunks(missing, window, async (index, stop, canRetry) => {
        const chunk = manifest.chunks[index];
        if (sliced && received && received + chunk.rawLength > ports.limits.hardBatchBytes) throw new TransferPending(BULK_SLICE_PENDING);
        const remoteFile = sourceChunk(join(resolved.globalRoot, "roam", "staging"), manifest.id, index, chunk.sha256);
        let bytes: Buffer | undefined, retryOwner = window === 1;
        for (let attempt = 0; attempt <= ports.limits.retryDelaysMs.length; attempt++) {
          if (attempt && !canRetry()) throw new TransferPending("Artifact chunks need reconciliation");
          const remaining = Math.floor(sliceDeadline - performance.now());
          if (remaining <= 0) throw new TransferPending(sliced && received ? BULK_SLICE_PENDING : "Artifact transfer deadline expired");
          phase = "remote";
          const call = inFlight.track(Promise.resolve().then(() => ports.transport.read(resolved, remoteFile,
            { timeoutMs: Math.min(remaining, ports.limits.fileMs), maxBytes: chunk.rawLength })));
          try {
            bytes = await bounded(call, Math.min(remaining, ports.limits.fileMs));
            break;
          } catch (error) {
            if (window > 1 && !retryOwner) retryOwner = stop();
            const peerFailure = peerFailureReason(error);
            if (peerFailure) throw new TransferRefused(peerFailure, 1);
            const final = sliced || inFlight.has(call);
            if (!final && !retryOwner) return;
            if (final || attempt === ports.limits.retryDelaysMs.length) {
              if (error instanceof TransferPending || error instanceof TransferRefused) throw error;
              throw new TransferPending(error instanceof Error ? error.message : "Artifact pull failed");
            }
            const delay = ports.limits.retryDelaysMs[attempt];
            if (deadline - performance.now() <= delay) throw new TransferPending("Artifact transfer deadline expired");
            await bounded(new Promise<void>(resolve => setTimeout(resolve, delay)), deadline - performance.now());
          }
        }
        phase = "local";
        checkDeadline();
        if (!Buffer.isBuffer(bytes) || bytes.length !== chunk.rawLength || hash(bytes) !== chunk.sha256) {
          throw new TransferRefused("Corrupt or incomplete peer artifact chunk", 1);
        }
        try { receiving.receive(manifest, index, bytes); }
        catch (error) { throw new TransferRefused(error instanceof Error ? error.message : "Artifact pull failed", 1); }
        checkDeadline();
        received += chunk.rawLength;
        if (ports.movePriority) sliceDeadline = deadline = performance.now() + ports.limits.transferMs;
        try { ports.onProgress?.(); }
        catch (error) { throw new TransferPending(error instanceof Error ? error.message : "Artifact pull failed"); }
      });
      if (completed) break;
      const nextMissing = receiving.missing(manifest);
      if (!inventoryAdvanced(missing, nextMissing)) throw new TransferPending("Artifact chunks need reconciliation");
      missing = nextMissing;
    }
    if (bulk && releaseLease) { releaseLease(); releaseLease = null; }
    const file = bulk ? await store.assembleBulk(manifest) : store.assemble(manifest);
    if (file !== expectedFile) throw new Error("Unexpected reconstructed artifact path");
    if (performance.now() >= deadline) throw new TransferPending("Artifact transfer deadline expired");
    phase = "remote";
    ports.journal.record(id, "done", { file, artifactId: manifest.id, sha256: manifest.sha256 });
    return outcome(0, "complete", id, file);
  } catch (error) {
    if (error instanceof TransferRefused) return outcome(error.code, error.message, id);
    if (error instanceof TransferPending) return outcome(3, error.message, id);
    const peerFailure = phase === "remote" ? peerFailureReason(error) : null;
    if (peerFailure) return outcome(1, peerFailure, id);
    return outcome(phase === "input" ? 2 : phase === "local" ? 1 : 3,
      error instanceof Error ? error.message : "Artifact pull failed", id);
  } finally {
    try { store?.close(); } finally {
      releaseTransfer(inFlight, releaseLease, releaseArtifact, sliced);
    }
  }
}
