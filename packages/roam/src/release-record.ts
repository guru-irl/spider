import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { privateDirectory, readPrivateJson, withProcessLock, writePrivateJson } from "@spider/herdr/sessions/registry";
import { parseBuildId } from "../../../scripts/build-id.mjs";

/** Read identity from the same archive bytes that are pinned for transfer. */
export async function recordRelease(root: string, sha256: string, bytes: Buffer): Promise<void> {
  const entry = spawnSync("tar", ["-xOzf", "-", "package/dist/extension.js"],
    { input: bytes, encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  const header = entry.status === 0 ? entry.stdout.slice(0, 16384) : "";
  await recordParsedRelease(root, sha256, header);
}

/** Persist an identity already checked against the pinned archive bytes. */
export async function recordParsedRelease(root: string, sha256: string, header: string): Promise<void> {
  const build = parseBuildId(header);
  const commits = [...header.matchAll(/^\/\/ SPIDER_BUILD_COMMIT=([^\r\n]*)$/gm)].map(match => match[1]);
  if (!build || build.sha === "unknown" || commits.length > 1 ||
      (commits.length === 1 && (!/^[0-9a-f]{40}$/.test(commits[0]) || !commits[0].startsWith(build.sha)))) {
    throw new Error("release-build-identity-unavailable");
  }
  const commit = commits[0] ?? build.sha;
  const directory = join(root, "roam"), file = join(directory, "releases.json");
  await privateDirectory(directory);
  await withProcessLock(directory, "release-records", async () => {
    const prior = await readPrivateJson(file, undefined, 16 * 1024 * 1024);
    if (prior !== null && (typeof prior !== "object" || Array.isArray(prior) || (prior as Record<string, unknown>).version !== 1 ||
      !(prior as Record<string, unknown>).releases || typeof (prior as Record<string, unknown>).releases !== "object" || Array.isArray((prior as Record<string, unknown>).releases))) {
      throw new Error("release-record-invalid");
    }
    const records = prior === null ? {} : (prior as { releases: Record<string, unknown> }).releases;
    if (Object.hasOwn(records, sha256)) return;
    await writePrivateJson(file, { version: 1, releases: { ...records, [sha256]: { commit, builtAt: build.builtAt, recordedAt: new Date().toISOString() } } }, undefined, 16 * 1024 * 1024);
  });
}
