export interface ArchiveIdentity {
  archiveSha256: string;
  releaseSha256: string;
  build: string;
  pi: string;
  lockSha256: string;
}

export function inspectArchive(bytes: Buffer): ArchiveIdentity & { files: Map<string, Buffer>; header: string };
export function writeDeployManifest(tgz: string, verifiedAt: number): Promise<void>;
export function readBounded(file: string, limit: number): Buffer;
export function sha256(bytes: Buffer): string;
