export type FileDigest = { path: string; sha256: string };
export type LaunchInput = {
  node: string;
  path: string;
  activeCli: string;
  stageDir: string;
  archivePath?: string;
  archiveSha256: string;
  expectedFiles?: readonly FileDigest[];
  role: "hub" | "box";
};
export type LaunchCheck = { ok: true; files: FileDigest[] } | { ok: false; reason: string };

export async function probeLaunch(_input: LaunchInput): Promise<LaunchCheck> {
  return { ok: true, files: [] };
}
