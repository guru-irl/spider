import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../packages/roam/src/synced-folder/checked-writer.c", import.meta.url));
const installedAdapter = fileURLToPath(new URL("../dist/synced-folder-writer/checked-writer.node", import.meta.url));

// Linux builds exercise the same interface in CI. The box bundle never carries the writer.
export function buildSyncedFolderWriter(output = installedAdapter) {
  const platformArgs = process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared"];
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Checked synced-folder writer unavailable");
  const headers = resolve(dirname(process.execPath), "../include/node");
  mkdirSync(dirname(output), { recursive: true });
  const buildDir = mkdtempSync(join(dirname(output), ".writer-build-"));
  const staged = join(buildDir, "checked-writer.node");
  try {
    execFileSync("/usr/bin/cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-fPIC", ...platformArgs,
      "-I", headers, "-x", "c", "-", "-o", staged], { input: readFileSync(source), stdio: ["pipe", "inherit", "inherit"] });
    renameSync(staged, output);
  } finally { rmSync(buildDir, { recursive: true, force: true }); }
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) buildSyncedFolderWriter();
