import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string, script: string, ledger: string, marker: string;
beforeEach(() => {
  root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-command-"));
  mkdirSync(join(root, "scripts")); mkdirSync(join(root, "dist"));
  script = join(root, "scripts", "usage-upgrade.mjs");
  ledger = join(root, "usage.db"); marker = join(root, "imported");
  copyFileSync(join(process.cwd(), "scripts/usage-upgrade.mjs"), script);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "dist", "extension.js"), `import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'imported');
    export function upgradeUsage(file) { return { status: file === ${JSON.stringify(ledger)} ? 'missing' : 'failed' }; }`);
  writeFileSync(ledger, "synthetic ledger");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it.each([["--help"], [], ["--unknown"], ["--backed-up", "--help"]])(
  "prints help without importing or modifying data for arguments %j", (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8", env: { ...process.env, SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: root },
    });
    expect(result.status).toBe(args.length === 1 && args[0] === "--help" ? 0 : 1);
    expect(result.stdout + result.stderr).toMatch(/usage:.*--backed-up/i);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(ledger, "utf8")).toBe("synthetic ledger");
  },
);

it("runs only with backup confirmation and identifies the ledger", () => {
  const result = spawnSync(process.execPath, [script, "--backed-up"], {
    encoding: "utf8", env: { ...process.env, SPIDER_GLOBAL_ROOT: root, PI_CODING_AGENT_DIR: root },
  });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ status: "missing" });
  expect(result.stderr).toContain(ledger);
  expect(existsSync(marker)).toBe(true);
});
