import { expect, it, onTestFinished } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "@spider/db-core";
import type { SessionId } from "@spider/herdr";
import { main } from "../cli";
import { createLocalExactHc } from "../launcher";

function boxRoot(): string {
  const root = mkdtempSync(join(paths.globalRoot, "private-entry-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "roam"));
  writeFileSync(join(root, "roam", "config.json"), "{}");
  return root;
}

it("runs an arriving box session with a private creation mask", async () => {
  const root = boxRoot(), created = join(root, "arrival");
  const local = createLocalExactHc({
    coreId: async () => "core",
    invoke: async () => ({}),
    async invokeTracked(argv) {
      const command = argv.slice(argv.indexOf("--") + 1);
      const result = spawnSync("/bin/sh", ["-c", "umask 002; exec \"$@\"", "sh", ...command], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return { address: "terminal" };
    },
  });
  await local.run({ sessionId: "session" as SessionId, sessionFile: join(root, "session"), cwd: root,
    environment: { agentDirectory: root, extensionArguments: [] },
    argv: [process.execPath, "-e", "const fs=require('fs'); fs.mkdirSync(process.argv[1]); fs.writeFileSync(process.argv[1]+'/file','x')", created],
    env: { SPIDER_GLOBAL_ROOT: root }, terminal: { background: true, noNotify: true, outliveParent: true, parent: null, labels: {} },
  }, { started() {}, exited() {} });
  expect(statSync(created).mode & 0o022).toBe(0);
  expect(statSync(join(created, "file")).mode & 0o022).toBe(0);
});

it("creates private files in a box-side agent command", async () => {
  const root = boxRoot(), file = join(root, "agent-file");
  const original = process.umask(0o002);
  onTestFinished(() => { process.umask(original); });
  const code = await main(["--global-root", root, "roam", "agent", "--v0"], { out() {}, err() {} }, {
    stdin: Buffer.from("{}"), v0: { agent: async () => { writeFileSync(file, "x"); return { ok: true, value: null }; } },
  });
  expect(code).toBe(0);
  expect(statSync(file).mode & 0o022).toBe(0);
});
