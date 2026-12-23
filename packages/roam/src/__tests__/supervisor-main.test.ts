import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { main } from "../supervisor-main";
import { runLocalDoctor } from "../local-diagnostics";
import * as supervisor from "../production-supervisor";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it("shows the supported v0 supervisor option in help", async () => {
  let out = "";
  expect(await main(["--help"], { out: text => { out += text; }, err() {} })).toBe(0);
  expect(out).toContain("--v0");
}, 5000);

it("rejects the old no-flag supervisor without starting it", async () => {
  const base = resolve(".spider/scratch/roam-supervisor-doctor");
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, "case-")); roots.push(root);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  const legacy = vi.spyOn(supervisor, "startProductionSupervisor").mockRejectedValue(new Error("old-supervisor-started"));
  let out = "", err = "";
  expect(await main([], { out: text => { out += text; }, err: text => { err += text; } })).toBe(2);
  expect(legacy).not.toHaveBeenCalled();
  expect(err).toContain("Invalid arguments");
  expect(out).toBe("");
}, 5000);

it("doctor names the missing authoritative source on a box", async () => {
  const base = resolve(".spider/scratch/roam-supervisor-doctor");
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, "case-")); roots.push(root);
  await mkdir(join(root, "roam"), { mode: 0o700 });
  await writeFile(join(root, "roam", "config.json"), JSON.stringify({ enabled: true, role: "box",
    machineId: "10e674f6-9567-4109-a66c-a6870586c3e1", hubMachineId: "cc675f62-57b4-4c33-9a9d-cd2d3e711fa3",
    peers: [], discoveryRoots: [], coreUnit: "fixture" }), { mode: 0o600 });
  const report = await runLocalDoctor({ root });
  expect(report.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ severity: "block", reason: expect.stringContaining("running-intent-source-unavailable") })]));
}, 5000);
