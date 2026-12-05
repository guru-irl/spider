import { HARD_BULK_BYTES } from "@spider/db-core/roam/bulk-codec";
import type { BatchArtifact } from "@spider/db-core/roam/types";

/** A bulk header extends the ordinary batch header without changing its row format. */
export interface BulkEncoding { rawBytes: number; rawSha256: string }
export interface StoreBatchArtifact extends BatchArtifact { bulk?: BulkEncoding }
export const BULK_MAX_RATIO = 256;

/** Room for gzip framing and uncompressed blocks at level zero. */
export function bulkWireLimit(rawBytes: number): number { return rawBytes + Math.ceil(rawBytes / 1024) + 128; }

export function bulkOffer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= HARD_BULK_BYTES ? value : undefined;
}

export function parseBulkEncoding(value: unknown, limit: number = HARD_BULK_BYTES): BulkEncoding {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2 || !("rawBytes" in value) || !("rawSha256" in value) ||
      typeof value.rawBytes !== "number" || !Number.isSafeInteger(value.rawBytes) || value.rawBytes < 1 || value.rawBytes > limit ||
      typeof value.rawSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.rawSha256)) throw new Error("Invalid roaming bulk header");
  return { rawBytes: value.rawBytes, rawSha256: value.rawSha256 };
}

export function storeArtifactKind(bulk?: BulkEncoding): "batch" | "bulk-batch" { return bulk ? "bulk-batch" : "batch"; }
export function isStoreArtifactKind(value: unknown): value is ReturnType<typeof storeArtifactKind> {
  return value === "batch" || value === "bulk-batch";
}
