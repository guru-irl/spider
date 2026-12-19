import { expect, it, onTestFinished } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { probeLaunch, type LaunchInput } from "../preflight-launch.js";

function fixture(): { root: string; input: LaunchInput } {
  const root = mkdtempSync(join(tmpdir(), "launch-probe-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source", "package");
  const stageDir = join(root, "install", "node_modules", "@guru-irl", "spider");
  mkdirSync(join(source, "dist", "roam"), { recursive: true });
  writeFileSync(join(source, "package.json"), '{"name":"fixture","type":"module"}');
  writeFileSync(join(source, "dist", "roam", "cli.mjs"), 'if (process.argv[2] !== "--help") process.exit(1);');
  writeFileSync(join(source, "dist", "roam", "supervisor.mjs"), 'if (process.argv[2] !== "--help") process.exit(1);');
  mkdirSync(dirname(stageDir), { recursive: true });
  cpSync(source, stageDir, { recursive: true });
  const archivePath = join(root, "release.tgz");
  execFileSync("/usr/bin/tar", ["-czf", archivePath, "-C", dirname(source), "package"]);
  return { root, input: { node: process.execPath, path: dirname(process.execPath),
    activeCli: join(stageDir, "dist", "roam", "cli.mjs"), stageDir, archivePath,
    archiveSha256: createHash("sha256").update(readFileSync(archivePath)).digest("hex"), role: "box" } };
}

it("rejects a service PATH that cannot find node even when the parent can", async () => {
  const { root, input } = fixture();
  expect(await probeLaunch({ ...input, path: join(root, "missing") })).toEqual({ ok: false, reason: "service-path" });
});
