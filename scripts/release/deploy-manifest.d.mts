export interface ArchiveIdentity {
  archiveSha256: string;
  releaseSha256: string;
  build: string;
  pi: string;
  lockSha256: string;
}

export type ManifestEntry = { path: string; size: number; sha256: string; exec: boolean };
export function inspectArchive(bytes: Buffer): ArchiveIdentity & { files: Map<string, Buffer>; header: string };
export function sourceInventory(source: string, files: Map<string, Buffer>): ManifestEntry[];
export function validateManifestEntries(files: Map<string, Buffer>, entries: unknown): asserts entries is ManifestEntry[];
export function manifestInventorySha256(entries: ManifestEntry[]): string;
export function writeDeployManifest(tgz: string, verifiedAt: number, sourceRoot?: string): Promise<void>;
export function readBounded(file: string, limit: number): Buffer;
export function sha256(bytes: Buffer): string;
