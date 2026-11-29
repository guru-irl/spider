import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { systemctlBinary } from "../service-manager";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureFile(name = "systemctl"): string {
  const root = mkdtempSync(join(resolve(".spider/scratch"), "systemctl-")); roots.push(root);
  const file = join(root, name); writeFileSync(file, "#!/bin/sh\n", { mode: 0o700 });
  return file;
}

it("uses the system binary unless a fixture checkout names a replacement", () => {
  vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL", "");
  expect(systemctlBinary()).toBe("/usr/bin/systemctl");
  const file = fixtureFile();
  vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL", file);
  expect(systemctlBinary()).toBe(file);
  vi.stubEnv("SPIDER_TEST_FIXTURE_CHECKOUT", "");
  expect(systemctlBinary()).toBe("/usr/bin/systemctl");
});

it("refuses a relative, linked or out-of-fixture replacement", () => {
  vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL", "bin/systemctl");
  expect(() => systemctlBinary()).toThrow("No isolated systemctl fixture");
  const file = fixtureFile(), link = `${file}-link`;
  symlinkSync(file, link);
  vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL", link);
  expect(() => systemctlBinary()).toThrow("Unsafe systemctl fixture");
  vi.stubEnv("SPIDER_TEST_ROAM_SYSTEMCTL", process.execPath);
  expect(() => systemctlBinary()).toThrow(/refusing path outside a Vitest fixture/);
});
