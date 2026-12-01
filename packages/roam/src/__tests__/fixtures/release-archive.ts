import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function writeReleaseArchive(root: string, file: string, pin?: string): Buffer {
  const entry = join(root, "archive-fixture", "package", "dist", "roam", "cli-main.mjs");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, `#!/usr/bin/env node\n${pin === undefined ? "" : `const runningPi = ${JSON.stringify(`spider-box-pi-pin:${pin}`)}.slice(18);\n`}throw new Error("must not execute the archived CLI");\n`);
  writeFileSync(file, "", { mode: 0o600 });
  execFileSync("tar", ["-czf", file, "-C", join(root, "archive-fixture"), "package"]);
  return readFileSync(file);
}
