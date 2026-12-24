import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string, global: string, agent: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "usage-bundle-"));
  global = join(root, "global"); agent = join(root, "agent");
  mkdirSync(global); mkdirSync(agent);
  writeFileSync(join(global, "usage.db"), "synthetic sentinel");
  env = { ...process.env, HOME: root, SPIDER_GLOBAL_ROOT: global, PI_CODING_AGENT_DIR: agent };
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it("exports the offline upgrade without writing data, and help leaves it untouched", () => {
  const bundle = pathToFileURL(resolve("dist/extension.js")).href;
  // Import-time behavior is the subject; the separate process isolates the bundle's existing signal handlers.
  const probe = `
    const before = process._getActiveHandles().map(h => h.constructor.name);
    const bundle = await import(${JSON.stringify(bundle)});
    const after = process._getActiveHandles().map(h => h.constructor.name);
    console.log(JSON.stringify({ kind: typeof bundle.upgradeUsage, before, after }));
  `;
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { env, encoding: "utf8" });
  expect(imported.status, imported.stderr).toBe(0);
  const result = JSON.parse(imported.stdout);
  expect(result.kind).toBe("function");
  for (const kind of ["Server", "ChildProcess", "Worker"]) {
    expect(result.after.filter((name: string) => name === kind)).toEqual(result.before.filter((name: string) => name === kind));
  }
  expect(readdirSync(root).sort()).toEqual(["agent", "global"]);
  expect(readdirSync(global)).toEqual(["usage.db"]);
  expect(readdirSync(agent)).toEqual([]);
  expect(readFileSync(join(global, "usage.db"), "utf8")).toBe("synthetic sentinel");

  const help = spawnSync(process.execPath, [resolve("scripts/usage-upgrade.mjs"), "--help"], { env, encoding: "utf8" });
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).toMatch(/usage:.*--backed-up/i);
  expect(readdirSync(root).sort()).toEqual(["agent", "global"]);
  expect(readdirSync(global)).toEqual(["usage.db"]);
  expect(readdirSync(agent)).toEqual([]);
  expect(readFileSync(join(global, "usage.db"), "utf8")).toBe("synthetic sentinel");
});
