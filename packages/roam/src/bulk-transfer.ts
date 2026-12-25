import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, createReadStream, createWriteStream, openSync, statfsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip, gunzipSync, gzipSync } from "node:zlib";
import { CONVERSATION_PAGE_BYTES, CONVERSATION_WIRE_BYTES } from "@spider/db-core/roam/conversation-feed-limits";
import type { Db } from "@spider/db-core";
import { InvalidBulkPayload, type RawBulkFile } from "@spider/db-core/roam/bulk-codec";
import { openPrivateBatch } from "@spider/db-core/roam/codec";
import { exportBatch, exportBulkRows, type SessionStart } from "@spider/db-core/roam/export";
import type { ExportPolicy } from "@spider/db-core/roam/types";
import { BULK_MAX_RATIO, bulkExportSpace, bulkOffer, bulkStagingCap, bulkWireLimit, type BulkEncoding, type StoreBatchArtifact } from "./bulk-format";
import type { ArtifactManifest, Limits } from "./contracts";
import { acquireTransferLease, CorruptStagedArtifactError, hash, readPrivate, syncStagingDirectory, type StagingStore } from "./staging";

export function encodeConversationArtifact(raw: Buffer): Buffer {
  if (raw.length < 1 || raw.length > CONVERSATION_PAGE_BYTES) throw new InvalidBulkPayload("Invalid conversation page size");
  const wire = gzipSync(raw, { level: 1 });
  if (wire.length > CONVERSATION_WIRE_BYTES) throw new InvalidBulkPayload("Conversation artifact exceeds its wire limit");
  return wire;
}

export function readConversationArtifact(file: string, proof: { byteLength: number; sha256: string; rawBytes: number; rawSha256: string }): Buffer {
  const wire = readPrivate(file, CONVERSATION_WIRE_BYTES);
  if (wire.length !== proof.byteLength || hash(wire) !== proof.sha256) throw new InvalidBulkPayload("Conversation artifact digest or length does not match");
  if (!Number.isSafeInteger(proof.rawBytes) || proof.rawBytes < 1 || proof.rawBytes > CONVERSATION_PAGE_BYTES)
    throw new InvalidBulkPayload("Invalid conversation page size");
  const raw = gunzipSync(wire, { maxOutputLength: proof.rawBytes });
  if (raw.length !== proof.rawBytes || hash(raw) !== proof.rawSha256) throw new InvalidBulkPayload("Conversation page digest or length does not match");
  return raw;
}

export function bulkApplyLease(root: string, sender: string, limits: Limits, movePriority = false): <T>(merge: () => T) => T {
  return <T>(merge: () => T): T => {
    const release = acquireTransferLease(root, sender, limits.peerConcurrency, movePriority);
    if (!release) throw Object.assign(new Error("Peer import is busy"), { retryable: true });
    try { return merge(); } finally { release(); }
  };
}

function byteProof(limit: number) {
  const hash = createHash("sha256");
  let byteLength = 0;
  return {
    stream: new Transform({ transform(bytes: Buffer, _encoding, done) {
      byteLength += bytes.length;
      if (byteLength > limit) { done(new InvalidBulkPayload("Roaming bulk stream exceeds its byte limit")); return; }
      hash.update(bytes);
      done(null, bytes);
    } }),
    finish: () => ({ byteLength, sha256: hash.digest("hex") }),
  };
}

/** Pin the checked input and write only to a new file under our private directory. */
async function transformFile(input: Pick<RawBulkFile, "file" | "byteLength">, file: string, transforms: Transform[], durable: boolean): Promise<void> {
  const source = openPrivateBatch(input.file, input.byteLength);
  let destination: number;
  try { destination = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) { closeSync(source); throw error; }
  try {
    await pipeline([createReadStream(input.file, { fd: source, start: 0, end: input.byteLength - 1 }),
      ...transforms, createWriteStream(file, { fd: destination, flush: durable })]);
  } catch (error) {
    try { unlinkSync(file); } catch { /* Preserve the original stream error. */ }
    throw error;
  }
}

function hasSpoolSpace(db: Db, maxBytes: number): boolean {
  try {
    const fs = statfsSync(dirname(db.raw.name), { bigint: true });
    return fs.bavail * fs.bsize >= bulkExportSpace(maxBytes);
  } catch { return false; }
}

type ExportRequest = { after: number; targetBytes: number; batchId: string; relayRefs?: true; bulkBytes?: number;
  sessions?: Readonly<Record<string, SessionStart>> };
export async function exportStoreBatch(db: Db, request: ExportRequest, policy: ExportPolicy, limits: Limits): Promise<StoreBatchArtifact> {
  const maxBytes = Math.min(request.bulkBytes ?? 0, bulkStagingCap(limits));
  const raw = maxBytes > limits.bulkCutoffBytes && hasSpoolSpace(db, maxBytes)
    ? await exportBulkRows(db, { ...request, cutoffBytes: limits.bulkCutoffBytes, maxBytes }, policy) : null;
  if (!raw) return exportBatch(db, request, policy);
  const file = `${raw.file}.gz`;
  let owned = false, keep = false;
  try {
    const encode = async (level: number) => {
      const input = byteProof(raw.byteLength), output = byteProof(bulkWireLimit(maxBytes));
      await transformFile(raw, file, [input.stream, createGzip({ level }), output.stream], true);
      owned = true;
      const info = input.finish();
      if (info.byteLength !== raw.byteLength) throw new Error("Bulk export changed while compressing");
      return { wire: output.finish(), bulk: { rawBytes: info.byteLength, rawSha256: info.sha256 } };
    };
    let encoded = await encode(1);
    if (raw.byteLength > encoded.wire.byteLength * BULK_MAX_RATIO) {
      // Exceptionally repetitive valid rows must still fit a receiver's expansion budget.
      unlinkSync(file); owned = false;
      encoded = await encode(0);
    }
    syncStagingDirectory(dirname(file));
    keep = true;
    return { header: raw.header, file, ...encoded.wire, bulk: encoded.bulk, ...(raw.memoryReplay && { memoryReplay: true }) };
  } finally {
    try { unlinkSync(raw.file); }
    finally { if (owned && !keep) unlinkSync(file); }
  }
}

type BulkSource = { staging: StagingStore; manifest: ArtifactManifest; attempt: string } | { file: string };

/** The caller serializes attempts on this artifact, not transfers to its peer. */
export async function receiveBulk<T>(artifact: Omit<StoreBatchArtifact, "file"> & { bulk: BulkEncoding }, limits: Limits,
  apply: (raw: RawBulkFile) => Promise<T>, source: BulkSource): Promise<T> {
  const stage = "staging" in source ? source : undefined;
  const { rawBytes, rawSha256 } = artifact.bulk;
  let reserved = false, decoded: string | undefined;
  try {
    if (!bulkOffer(rawBytes) || rawBytes > limits.bulkMaxBytes) throw new InvalidBulkPayload("Roaming bulk decoded size exceeds its limit");
    // Use the verified compressed file size, not a byte count from the gzip header.
    if (!Number.isSafeInteger(artifact.byteLength) || artifact.byteLength < 1 || artifact.byteLength > bulkWireLimit(limits.bulkMaxBytes) ||
        rawBytes > artifact.byteLength * BULK_MAX_RATIO) throw new InvalidBulkPayload("Roaming bulk compression ratio or wire size exceeds its limit");
    let inputFile: string;
    try {
      inputFile = "file" in source ? source.file : source.staging.reserveValidationCopy(source.manifest, source.attempt, rawBytes);
      reserved = !!stage;
    } catch (error) {
      if (stage && (error instanceof CorruptStagedArtifactError || (error as NodeJS.ErrnoException)?.code === "ENOENT"))
        throw new InvalidBulkPayload("The staged bulk artifact is missing or corrupt", { cause: error });
      throw error;
    }
    const file = join(dirname(inputFile), `${randomUUID()}.ndjson`);
    const input = byteProof(artifact.byteLength), output = byteProof(rawBytes);
    try { await transformFile({ ...artifact, file: inputFile }, file, [input.stream, createGunzip(), output.stream], false); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (typeof code === "string" && code.startsWith("Z_")) {
        throw new InvalidBulkPayload("Invalid roaming gzip stream", { cause: error });
      }
      throw error;
    }
    decoded = file;
    const wire = input.finish(), raw = output.finish();
    if (wire.byteLength !== artifact.byteLength || wire.sha256 !== artifact.sha256 || raw.byteLength !== rawBytes || raw.sha256 !== rawSha256) {
      throw new InvalidBulkPayload("Roaming bulk digest or length does not match");
    }
    return await apply({ file, ...raw });
  } catch (error) {
    if (stage && error instanceof InvalidBulkPayload) {
      // This immutable payload cannot succeed on retry. Do not retain it in the peer's quota.
      try {
        stage.staging.discard(stage.manifest.id, () => true);
        reserved = false;
      } catch { /* Preserve the refusal; the sender must not resume this payload. */ }
    }
    throw error;
  } finally {
    if (decoded && (reserved || !stage)) {
      try { unlinkSync(decoded); } catch { /* Staging cancellation can still clean the attempt. */ }
    }
    if (stage && reserved) {
      try { stage.staging.cancelValidationCopy(stage.manifest, stage.attempt, () => true, rawBytes); }
      catch { /* Receipt cleanup or the next validation attempt can retry. */ }
    }
  }
}
