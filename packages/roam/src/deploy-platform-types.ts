export type FileRow = { path: string; size: number; sha256: string; exec: boolean };
export type Platform = {
  os: "darwin" | "linux"; arch: "x64" | "arm64"; abi: string; node: string; nodeSha256: string;
  archiveSha256: string; lockSha256: string; bytes: number; sha256: string; inventorySha256: string;
  native: readonly (FileRow & { version: string })[]; inventory: readonly (FileRow & { version: string })[]
};
export type PlatformIndex = {
  version: 1; archiveSha256: string; manifestSha256: string; lockSha256: string; platforms: readonly Platform[];
  compatibility: readonly { hub: string; box: string; hubCliSha256: string; boxCliSha256: string; result: "pass" }[]
};
