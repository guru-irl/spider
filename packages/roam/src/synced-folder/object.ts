import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_LIMITS } from "../contracts.js";
import { OBJECT_NAME, openCheckedPublishDir, type CheckedDirectory, type CiphertextTemp, type PublishBinding } from "./checked-writer.js";
import { canonicalScope, requirePrivateDirectory, retireObject, SHA256_HEX, type ObjectEntry, type ObjectLedger, type ObjectScope } from "./ledger.js";

export const MAX_ATTEMPT_MS = 180_000;
export const MAX_RAW_BYTES: number = DEFAULT_LIMITS.sessionBytes;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const CHUNK_BYTES = 64 * 1024;
// The provider probe sets the retry cadence. Notifications are not required.
const RECHECK_DELAYS_MS = [1000, 2000, 4000, 5000] as const;

export interface SyncedOfferV1 {
  readonly relativePath: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly key: Buffer;
  readonly nonce: Buffer;
  readonly remainingMs: number;
}

type SyncedOfferBody = Omit<SyncedOfferV1, "key" | "nonce"> & { readonly key: string; readonly nonce: string };

const OFFER_FIELDS = ["relativePath", "byteLength", "sha256", "key", "nonce", "remainingMs"] as const;

/** Parse the bounded JSON body at the authenticated control boundary. Bytes are canonical padded base64. */
export function parseSyncedOffer(input: unknown, rawLimit: number = MAX_RAW_BYTES): SyncedOfferV1 {
  const invalid = () => new Error("Invalid synced-folder offer");
  if (typeof input !== "object" || input === null || Array.isArray(input) ||
      Object.keys(input).length !== OFFER_FIELDS.length || !OFFER_FIELDS.every(field => Object.hasOwn(input, field))) throw invalid();
  const { relativePath, byteLength, sha256, key, nonce, remainingMs } = input as Record<string, unknown>;
  if (typeof relativePath !== "string" || !OBJECT_NAME.test(relativePath) ||
      typeof sha256 !== "string" || !SHA256_HEX.test(sha256) ||
      typeof byteLength !== "number" || !validLength(byteLength - TAG_BYTES, rawLimit) ||
      typeof remainingMs !== "number" || !Number.isInteger(remainingMs) || remainingMs < 1 || remainingMs > MAX_ATTEMPT_MS) throw invalid();
  const decode = (value: unknown, size: number) => {
    if (typeof value !== "string" || value.length !== 4 * Math.ceil(size / 3)) throw invalid();
    const bytes = Buffer.from(value, "base64");
    if (bytes.length !== size || bytes.toString("base64") !== value) {
      bytes.fill(0);
      throw invalid();
    }
    return bytes;
  };
  const iv = decode(nonce, NONCE_BYTES);
  return { relativePath, byteLength, sha256, key: decode(key, KEY_BYTES), nonce: iv, remainingMs };
}

function validLength(size: number, limit: number): boolean {
  return Number.isSafeInteger(limit) && limit >= 0 && Number.isSafeInteger(size) && size >= 0 && size <= Math.min(limit, MAX_RAW_BYTES);
}

function associatedData(scope: ObjectScope, relativePath: string, byteLength: number): Buffer {
  const trusted = canonicalScope(scope);
  return Buffer.from(JSON.stringify([1, trusted.kind, trusted.operation, trusted.source, trusted.destination,
    trusted.enrollment, trusted.artifactDigest, trusted.generation, relativePath, byteLength]), "utf8");
}

type ObjectErrorCode = "expired" | "cancelled" | "closed" | "publication" | "source" | "unsafe" | "read" | "authentication" | "quarantine";
export class SyncedObjectError extends Error {
  constructor(readonly code: ObjectErrorCode) {
    super(`Synced-folder object: ${code}`);
  }
}

export interface ObjectClock {
  now(): number;
  schedule(delayMs: number, wake: () => void): () => void;
}

const monotonicClock: ObjectClock = {
  now: () => performance.now(),
  schedule(delay, wake) {
    const timer = setTimeout(wake, delay);
    return () => clearTimeout(timer);
  },
};

export class ObjectBudget {
  readonly #deadline: number;
  constructor(durationMs: number, readonly clock: ObjectClock = monotonicClock, readonly parent?: AbortSignal) {
    if (!Number.isSafeInteger(durationMs) || durationMs < 1) throw new SyncedObjectError("expired");
    this.#deadline = clock.now() + Math.min(durationMs, MAX_ATTEMPT_MS);
  }

  remaining(): number { return Math.max(0, Math.floor(this.#deadline - this.clock.now())); }

  check(): void {
    if (this.parent?.aborted) throw new SyncedObjectError("cancelled");
    if (this.remaining() < 1) throw new SyncedObjectError("expired");
  }

  async run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.check();
    const deadline = new AbortController();
    const cancelTimer = this.clock.schedule(this.remaining(), () => deadline.abort());
    const signal = this.parent ? AbortSignal.any([this.parent, deadline.signal]) : deadline.signal;
    try { return await work(signal); }
    finally { cancelTimer(); }
  }
}

/** Retain one per admitted receiver generation. Restart does not recreate old deadlines. */
export class OfferDeadline {
  #budget?: ObjectBudget;
  #started = false;
  constructor(readonly clock: ObjectClock = monotonicClock, readonly parent?: AbortSignal) {}

  accept(remainingMs: number): number {
    this.#budget ??= new ObjectBudget(remainingMs, this.clock, this.parent);
    return this.#budget.remaining();
  }

  start(remainingMs: number): ObjectBudget {
    if (this.#started) throw new SyncedObjectError("closed");
    const budget = this.#budget ??= new ObjectBudget(remainingMs, this.clock, this.parent);
    this.#started = true;
    return budget;
  }
}

interface ObjectReadHandle {
  /** Sequential checked read. Resolve zero only at EOF; honour cancellation and drain before close. */
  read(buffer: Buffer, signal: AbortSignal): Promise<number>;
}

export interface SealSource extends ObjectReadHandle {
  // The caller owns an immutable, privately checked artifact handle, not a live transcript path.
  readonly byteLength: number;
}

export interface ObjectPublisher {
  readonly binding: PublishBinding;
  readonly ledger: ObjectLedger;
}

export async function sealObject(scope: ObjectScope, source: SealSource, root: ObjectPublisher, budget: ObjectBudget): Promise<SyncedOfferV1> {
  if (!validLength(source.byteLength, MAX_RAW_BYTES)) throw new SyncedObjectError("source");
  const size = source.byteLength;
  const relativePath = `${randomBytes(16).toString("hex")}.enc`;
  const byteLength = size + TAG_BYTES;
  const aad = associatedData(scope, relativePath, byteLength);
  const key = randomBytes(KEY_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const chunk = Buffer.alloc(Math.min(size + 1, CHUNK_BYTES));
  let dir: CheckedDirectory | undefined;
  let temp: CiphertextTemp | undefined;
  let entry: ObjectEntry | undefined;
  let offered = false;
  try {
    return await budget.run(async signal => {
      dir = openCheckedPublishDir(root.binding);
      entry = root.ledger.reserve(relativePath, dir, scope);
      temp = dir.createCiphertextTemp(entry.tempName);
      // Make creation and its checked file identity durable before any rename.
      dir.sync();
      entry = root.ledger.recordCreated(entry, temp.identity);
      const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(aad);
      const hash = createHash("sha256");
      const write = async (data: Buffer) => {
        hash.update(data);
        await temp!.write(data);
        budget.check();
      };
      for (let left = size; left > 0;) {
        const buffer = chunk.subarray(0, Math.min(left, chunk.length));
        const count = await readBytes(source, buffer, signal, budget, "source");
        if (count === 0) throw new SyncedObjectError("source");
        await write(cipher.update(buffer.subarray(0, count)));
        left -= count;
      }
      if (await readBytes(source, chunk.subarray(0, 1), signal, budget, "source") !== 0) throw new SyncedObjectError("source");
      await write(cipher.final());
      await write(cipher.getAuthTag());
      await temp.sync();
      budget.check();
      dir.publishCiphertext(temp, relativePath);
      dir.sync();
      root.ledger.recordPublished(entry);
      dir.assertPublished(relativePath, temp.identity);
      budget.check();
      const remainingMs = budget.remaining();
      if (remainingMs === 0) throw new SyncedObjectError("expired");
      offered = true;
      return { relativePath, byteLength, key, nonce, sha256: hash.digest("hex"), remainingMs };
    });
  } catch (error) {
    budget.check();
    throw error instanceof SyncedObjectError ? error : new SyncedObjectError("publication");
  } finally {
    chunk.fill(0);
    if (!offered) {
      key.fill(0);
      nonce.fill(0);
    }
    try { temp?.close(); }
    finally { dir?.close(); }
    if (!offered && entry) {
      // The write is drained and no offer left this process. Leave uncertain cleanup in the ledger.
      try { retireObject(root.ledger, root.binding, entry); }
      catch { /* No deletion receipt. Recover the private record on restart. */ }
    }
  }
}

/** Call immediately before bounded authenticated stdin, using the original seal budget. Never log the body. */
export function prepareSyncedOffer(offer: SyncedOfferV1, root: ObjectPublisher, budget: ObjectBudget): SyncedOfferBody {
  const { relativePath, byteLength, sha256, key, nonce } = offer;
  budget.check();
  try {
    const entry = root.ledger.read(relativePath);
    if (entry.state !== "published" || entry.cleanup !== "pending") throw new SyncedObjectError("publication");
    const dir = openCheckedPublishDir(root.binding);
    try {
      if (dir.rootIdentity !== entry.rootIdentity || dir.identity !== entry.directoryIdentity) throw new SyncedObjectError("publication");
      dir.assertPublished(relativePath, entry.fileIdentity);
    } finally { dir.close(); }
  } catch { throw new SyncedObjectError("publication"); }
  const remainingMs = budget.remaining();
  budget.check();
  return { relativePath, byteLength, sha256, key: key.toString("base64"), nonce: nonce.toString("base64"), remainingMs };
}

/** A checked read may report hydration/visibility changed after opening. */
export class ObjectReadPending extends Error {}

export type CheckedObjectReader = (name: string, signal: AbortSignal) => Promise<
  { kind: "file"; file: ObjectReadHandle & { close(): Promise<void> } } | { kind: "pending" | "unsafe" | "unavailable" }
>;

export interface Quarantine {
  // Trusted private directory, disjoint from the synced tree and live state.
  readonly directory: string;
  reserve(rawBytes: number, signal: AbortSignal): Promise<() => void>;
}

export interface VerifiedObject {
  readonly byteLength: number;
  readonly sha256: string;
  read(buffer: Buffer, position: number): Promise<number>;
  close(): Promise<void>;
}

export async function verifyObject(scope: ObjectScope, offer: SyncedOfferV1, reader: CheckedObjectReader, quarantine: Quarantine, deadline: OfferDeadline): Promise<VerifiedObject> {
  const budget = deadline.start(offer.remainingMs);
  const { relativePath, byteLength, sha256 } = offer;
  const aad = associatedData(scope, relativePath, byteLength);
  const key = Buffer.from(offer.key);
  const nonce = Buffer.from(offer.nonce);
  try {
    return await budget.run(async signal => {
      for (let retry = 0;; retry = Math.min(retry + 1, RECHECK_DELAYS_MS.length - 1)) {
        budget.check();
        const current = await reader(relativePath, signal).catch(error => {
          budget.check();
          if (error instanceof ObjectReadPending) return { kind: "pending" as const };
          throw new SyncedObjectError("read");
        });
        if (current.kind === "file") {
          const verified = await verifyCandidate(current.file, byteLength, sha256, aad, key, nonce, quarantine, budget, signal);
          if (verified) return verified;
        } else if (current.kind !== "pending") {
          throw new SyncedObjectError(current.kind === "unsafe" ? "unsafe" : "read");
        }
        await waitToRecheck(budget, signal, RECHECK_DELAYS_MS[retry]!);
      }
    });
  } finally {
    key.fill(0);
    nonce.fill(0);
  }
}

type ReplicaFile = ObjectReadHandle & { close(): Promise<void> };

async function verifyCandidate(input: ReplicaFile, byteLength: number, sha256: string, aad: Buffer, key: Buffer, nonce: Buffer,
    quarantine: Quarantine, budget: ObjectBudget, signal: AbortSignal): Promise<VerifiedObject | undefined> {
  const size = byteLength - TAG_BYTES;
  let file: FileHandle | undefined;
  let release: (() => void) | undefined;
  let kept = false;
  let inputOpen = true;
  const closeInput = async () => {
    if (!inputOpen) return;
    inputOpen = false;
    await input.close().catch(() => { throw new SyncedObjectError("read"); });
  };
  try {
    budget.check();
    try {
      release = await quarantine.reserve(size, signal);
      budget.check();
      file = await openQuarantine(quarantine.directory);
    } catch {
      budget.check();
      throw new SyncedObjectError("quarantine");
    }
    const rawSha = await authenticate(input, file, size, sha256, aad, key, nonce, budget, signal);
    if (rawSha === undefined) return;
    await closeInput();
    budget.check();
    const verified = verifiedFile(file, size, rawSha, release);
    kept = true;
    return verified;
  } catch (error) {
    budget.check();
    if (!(error instanceof ObjectReadPending)) throw error;
  } finally {
    try { await closeInput(); }
    finally {
      if (!kept) {
        try { await file?.close(); }
        finally { release?.(); }
      }
    }
  }
}

async function authenticate(input: ReplicaFile, file: FileHandle, size: number, sha256: string, aad: Buffer,
    key: Buffer, nonce: Buffer, budget: ObjectBudget, signal: AbortSignal): Promise<string | undefined> {
  const hash = createHash("sha256");
  const rawHash = createHash("sha256");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  const chunk = Buffer.alloc(Math.min(size + 1, CHUNK_BYTES));
  let offset = 0;
  const quarantineBytes = async (data: Buffer) => {
    try {
      rawHash.update(data);
      for (let position = 0; position < data.length;) {
        budget.check();
        let count: number;
        try { ({ bytesWritten: count } = await file.write(data, position, data.length - position, offset)); }
        catch { throw new SyncedObjectError("quarantine"); }
        if (count === 0) throw new SyncedObjectError("quarantine");
        position += count;
        offset += count;
      }
    } finally { data.fill(0); }
  };
  for (let left = size; left > 0;) {
    const count = await readBytes(input, chunk.subarray(0, Math.min(left, chunk.length)), signal, budget, "read");
    if (count === 0) return;
    const read = chunk.subarray(0, count);
    hash.update(read);
    await quarantineBytes(decipher.update(read));
    left -= count;
  }
  const tag = Buffer.alloc(TAG_BYTES);
  for (let got = 0; got < tag.length;) {
    const count = await readBytes(input, tag.subarray(got), signal, budget, "read");
    if (count === 0) return;
    got += count;
  }
  hash.update(tag);
  if (await readBytes(input, chunk.subarray(0, 1), signal, budget, "read") !== 0 || hash.digest("hex") !== sha256) return;
  let final: Buffer;
  try {
    decipher.setAuthTag(tag);
    final = decipher.final();
  } catch { throw new SyncedObjectError("authentication"); }
  await quarantineBytes(final);
  return rawHash.digest("hex");
}

async function readBytes(input: ObjectReadHandle, buffer: Buffer, signal: AbortSignal, budget: ObjectBudget, code: "read" | "source"): Promise<number> {
  budget.check();
  let count: number;
  try { count = await input.read(buffer, signal); }
  catch (error) {
    budget.check();
    if (code === "read" && error instanceof ObjectReadPending) throw error;
    throw new SyncedObjectError(code);
  }
  budget.check();
  if (!Number.isInteger(count) || count < 0 || count > buffer.length) throw new SyncedObjectError(code);
  return count;
}

async function openQuarantine(root: string): Promise<FileHandle> {
  requirePrivateDirectory(root);
  const dir = await mkdtemp(join(root, "quarantine-"));
  const path = join(dir, "candidate");
  let file: FileHandle | undefined;
  try {
    file = await open(path, "wx+", 0o600);
    // Never expose a pathname, even for an authenticated file. Process loss closes it.
    await unlink(path);
    await rmdir(dir);
    return file;
  } catch (error) {
    try { await file?.close(); }
    finally {
      if (file) await unlink(path).catch(() => {});
      await rmdir(dir).catch(() => {});
    }
    throw error;
  }
}

function verifiedFile(file: FileHandle, byteLength: number, sha256: string, release: () => void): VerifiedObject {
  let closing: Promise<void> | undefined;
  return {
    byteLength, sha256,
    async read(buffer, position) {
      if (closing || !Number.isSafeInteger(position) || position < 0 || position > byteLength) throw new SyncedObjectError("quarantine");
      const length = Math.min(buffer.length, byteLength - position);
      return length > 0 ? (await file.read(buffer, 0, length, position)).bytesRead : 0;
    },
    close() { return closing ??= file.close().finally(release); },
  };
}

async function waitToRecheck(budget: ObjectBudget, signal: AbortSignal, delay: number): Promise<void> {
  budget.check();
  await new Promise<void>(resolve => {
    const wake = () => {
      cancel();
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const cancel = budget.clock.schedule(Math.min(delay, budget.remaining()), wake);
    signal.addEventListener("abort", wake, { once: true });
    if (signal.aborted) wake();
  });
  budget.check();
}
