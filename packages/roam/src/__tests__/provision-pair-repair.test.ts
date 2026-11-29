import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { getProvisionRemoteScript } from "../provision-adapter";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("rejects the retired pair-unit repair action before touching destination state", () => {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, "pair-provision-")); roots.push(home);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", getProvisionRemoteScript()], {
    input: JSON.stringify({ action: "pair-unit-repair" }), encoding: "utf8", timeout: 4000,
    env: { ...process.env, HOME: home },
  });
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toMatchObject({ error: "unknown-provision-action" });
  expect(existsSync(join(home, "roam"))).toBe(false);
});
